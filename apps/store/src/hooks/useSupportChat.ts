import { useCallback, useState } from "react";
import { AGENT_LIMITS, chatTitle } from "@nexus/domain";
import { supabase } from "../lib/supabase";
import { agentErrorMessage, proposalOutcome } from "../lib/orderErrors";
import { useAuth } from "../contexts/AuthContext";

/** Propuesta del agente (ADR 0013): no cambia nada hasta que la persona la confirma. */
export interface AgentProposal {
  id: string;
  orderRef: string;
  action: "cancel_order";
  refundMinor: number;
  expiresAt: string;
}

export interface ProposalCard extends AgentProposal {
  /** review: más de 200 €, espera a un operador (ADR 0016). */
  state: "open" | "working" | "done" | "review" | "failed" | "rejected";
  note?: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  proposals?: ProposalCard[];
}

/** Un chat en la lista: los mensajes viven solo en el navegador (ADR 0014). */
export interface ChatSummary {
  id: string;
  title: string;
  createdAt: string;
}

interface ChatState extends ChatSummary {
  /** Id del chat en el servidor: llega con la primera respuesta, tras Turnstile. */
  serverId?: string;
  messages: ChatMessage[];
}

export interface SupportChat {
  /** Mensajes del chat activo. */
  messages: ChatMessage[];
  /** Chats de esta visita, el más reciente primero. */
  chats: ChatSummary[];
  activeChatId: string | null;
  /** El chat activo aún no existe en el servidor: su primer mensaje lleva un token de Turnstile. */
  needsCaptcha: boolean;
  pending: boolean;
  error: string | null;
  send(text: string, captchaToken?: string): Promise<void>;
  newChat(): void;
  selectChat(id: string): void;
  confirm(proposalId: string): Promise<void>;
  reject(proposalId: string): Promise<void>;
}

let localIds = 0;
function emptyChat(): ChatState {
  localIds += 1;
  return { id: `chat-${Date.now()}-${localIds}`, title: chatTitle(""), createdAt: new Date().toISOString(), messages: [] };
}

async function errorCode(error: unknown): Promise<string> {
  const context = (error as { context?: unknown }).context;
  if (context instanceof Response) {
    const body = (await context.json().catch(() => null)) as { error?: unknown } | null;
    if (typeof body?.error === "string") return body.error;
  }
  return "AGENT_FAILED";
}

export function useSupportChat({ onOrdersChanged }: { onOrdersChanged?: () => unknown } = {}): SupportChat {
  const { ensureAuth } = useAuth();
  const [chats, setChats] = useState<ChatState[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const active = chats.find((c) => c.id === activeId) ?? null;

  const patchChat = useCallback((id: string, patch: (chat: ChatState) => ChatState) => {
    setChats((current) => current.map((c) => (c.id === id ? patch(c) : c)));
  }, []);

  const updateProposal = useCallback((id: string, patch: Partial<ProposalCard> | ((card: ProposalCard) => Partial<ProposalCard>)) => {
    setChats((current) =>
      current.map((chat) => ({
        ...chat,
        messages: chat.messages.map((m) =>
          m.proposals?.some((p) => p.id === id)
            ? { ...m, proposals: m.proposals.map((p) => (p.id === id ? { ...p, ...(typeof patch === "function" ? patch(p) : patch) } : p)) }
            : m
        ),
      }))
    );
  }, []);

  const newChat = useCallback(() => {
    if (active && active.messages.length === 0) return;
    const chat = emptyChat();
    setChats((current) => [chat, ...current]);
    setActiveId(chat.id);
    setError(null);
  }, [active]);

  const selectChat = useCallback((id: string) => {
    setActiveId(id);
    setError(null);
  }, []);

  const send = useCallback(async (text: string, captchaToken?: string) => {
    const content = text.trim();
    if (!content) return;
    let chat = active;
    if (!chat) {
      chat = emptyChat();
      const created = chat;
      setChats((current) => [created, ...current]);
      setActiveId(created.id);
    }
    const chatId = chat.id;
    const history: ChatMessage[] = [...chat.messages, { role: "user", content }];
    const title = chat.messages.length === 0 ? chatTitle(content) : chat.title;
    patchChat(chatId, (c) => ({ ...c, title, messages: history }));
    setError(null);
    setPending(true);
    try {
      await ensureAuth();
      // Solo texto: las propuestas no vuelven al modelo, viven en la BD.
      const messages = history.slice(-AGENT_LIMITS.maxMessages).map(({ role, content: c }) => ({ role, content: c }));
      const body = chat.serverId ? { chatId: chat.serverId, messages } : { captchaToken, messages };
      const { data, error: invokeError } = await supabase.functions.invoke("support-agent", { body });
      if (invokeError || !data) {
        setError(agentErrorMessage(invokeError ? await errorCode(invokeError) : "AGENT_FAILED"));
        return;
      }
      const reply = data as { chatId: string; reply: string; proposals: AgentProposal[] };
      patchChat(chatId, (c) => ({
        ...c,
        serverId: reply.chatId ?? c.serverId,
        messages: [
          ...c.messages,
          {
            role: "assistant",
            content: reply.reply,
            ...(reply.proposals.length ? { proposals: reply.proposals.map((p) => ({ ...p, state: "open" as const })) } : {}),
          },
        ],
      }));
    } finally {
      setPending(false);
    }
  }, [active, ensureAuth, patchChat]);

  const confirm = useCallback(async (proposalId: string) => {
    updateProposal(proposalId, { state: "working" });
    const { data, error: rpcError } = await supabase.rpc("confirm_agent_proposal", { p_proposal_id: proposalId });
    if (rpcError) {
      updateProposal(proposalId, { state: "failed", note: "No se pudo confirmar. Inténtalo de nuevo." });
      return;
    }
    const decision = String(data);
    updateProposal(proposalId, (card) => proposalOutcome(decision, card.refundMinor));
    if (proposalOutcome(decision, 0).state === "done") await onOrdersChanged?.();
  }, [updateProposal, onOrdersChanged]);

  const reject = useCallback(async (proposalId: string) => {
    updateProposal(proposalId, { state: "working" });
    const { data, error: rpcError } = await supabase.rpc("reject_agent_proposal", { p_proposal_id: proposalId });
    updateProposal(
      proposalId,
      !rpcError && data === "rejected"
        ? { state: "rejected", note: "Vale, no se cancela." }
        : { state: "failed", note: "Esta propuesta ya se decidió." },
    );
  }, [updateProposal]);

  return {
    messages: active?.messages ?? [],
    chats: chats.map(({ id, title, createdAt }) => ({ id, title, createdAt })),
    activeChatId: active?.id ?? null,
    needsCaptcha: !active?.serverId,
    pending,
    error,
    send,
    newChat,
    selectChat,
    confirm,
    reject,
  };
}
