import { useCallback, useEffect, useRef, useState } from "react";
import { AGENT_LIMITS, chatTitle } from "@nexus/domain";
import { supabase } from "../lib/supabase";
import { agentErrorMessage, proposalOutcome } from "../lib/orderErrors";
import { consumeSse, isSseProposal } from "../lib/sse";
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
  /** Error transitorio de red/RPC: los botones siguen disponibles para reintentar. */
  error?: string | undefined;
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function useSupportChat({ onOrdersChanged }: { onOrdersChanged?: () => unknown } = {}): SupportChat {
  const { user, ensureAuth } = useAuth();
  const [chats, setChats] = useState<ChatState[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const workingProposalsRef = useRef<Set<string>>(new Set());
  const userId = user?.id ?? null;
  const [trackedUserId, setTrackedUserId] = useState<string | null>(userId);
  const prevUserIdRef = useRef<string | null>(userId);

  if (trackedUserId !== userId) {
    setTrackedUserId(userId);
    if (trackedUserId !== null) {
      setChats([]);
      setActiveId(null);
      setError(null);
      setPending(false);
    }
  }

  const cancelInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPending(false);
  }, []);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  useEffect(() => {
    const prev = prevUserIdRef.current;
    prevUserIdRef.current = userId;
    if (prev !== null && prev !== userId) {
      abortRef.current?.abort();
      abortRef.current = null;
    }
  }, [userId]);

  const active = chats.find((c) => c.id === activeId) ?? null;
  const activeRef = useRef<ChatState | null>(active);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);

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
    cancelInFlight();
    if (activeRef.current && activeRef.current.messages.length === 0) return;
    const chat = emptyChat();
    setChats((current) => [chat, ...current]);
    setActiveId(chat.id);
    setError(null);
  }, [cancelInFlight]);

  const selectChat = useCallback((id: string) => {
    cancelInFlight();
    setActiveId(id);
    setError(null);
  }, [cancelInFlight]);

  const send = useCallback(async (text: string, captchaToken?: string) => {
    const content = text.trim();
    if (!content) return;
    cancelInFlight();
    const controller = new AbortController();
    abortRef.current = controller;

    let chat = activeRef.current;
    if (!chat) {
      chat = emptyChat();
      const created = chat;
      setChats((current) => [created, ...current]);
      setActiveId(created.id);
    }
    const chatId = chat.id;
    const history: ChatMessage[] = [...chat.messages, { role: "user", content }];
    const assistantIndex = history.length;
    const title = chat.messages.length === 0 ? chatTitle(content) : chat.title;
    patchChat(chatId, (c) => ({ ...c, title, messages: history }));
    setError(null);
    setPending(true);

    const upsertAssistant = (message: ChatMessage) => {
      patchChat(chatId, (c) => {
        const next = [...c.messages];
        next[assistantIndex] = message;
        return { ...c, messages: next };
      });
    };

    try {
      await ensureAuth();
      if (controller.signal.aborted) return;
      // Solo texto: las propuestas no vuelven al modelo, viven en la BD.
      const messages = history.slice(-AGENT_LIMITS.maxMessages).map(({ role, content: c }) => ({ role, content: c }));
      const body = chat.serverId ? { chatId: chat.serverId, messages } : { captchaToken, messages };
      const { data, error: invokeError } = await supabase.functions.invoke("support-agent", {
        body,
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (invokeError || !data) {
        const code = invokeError ? await errorCode(invokeError) : "AGENT_FAILED";
        if (controller.signal.aborted) return;
        setError(agentErrorMessage(code));
        return;
      }

      if (data instanceof Response && data.body) {
        let contentAcc = "";
        let settled = false;
        const proposalCards: ProposalCard[] = [];
        const addProposal = (p: AgentProposal) => {
          if (!proposalCards.some((existing) => existing.id === p.id)) {
            proposalCards.push({ ...p, state: "open" });
          }
        };
        const snapshot = (): ChatMessage => ({
          role: "assistant",
          content: contentAcc,
          ...(proposalCards.length ? { proposals: [...proposalCards] } : {}),
        });

        await consumeSse(data.body, controller.signal, {
          onMeta(serverId) {
            patchChat(chatId, (c) => ({ ...c, serverId }));
          },
          onDelta(delta) {
            contentAcc += delta;
            upsertAssistant(snapshot());
          },
          onProposal(proposal) {
            addProposal(proposal);
            upsertAssistant(snapshot());
          },
          onDone(donePayload) {
            settled = true;
            contentAcc = donePayload.reply;
            for (const p of donePayload.proposals) addProposal(p);
            upsertAssistant(snapshot());
          },
          onError(code) {
            settled = true;
            setError(agentErrorMessage(code));
          },
        });
        if (!settled && !controller.signal.aborted) {
          setError(agentErrorMessage("AGENT_FAILED"));
        }
        return;
      }

      const reply = data as { chatId?: string; reply?: unknown; proposals?: unknown[] };
      if (typeof reply.reply !== "string") {
        setError(agentErrorMessage("AGENT_FAILED"));
        return;
      }
      const replyText = reply.reply;
      const proposals = Array.isArray(reply.proposals) ? reply.proposals.filter(isSseProposal) : [];
      patchChat(chatId, (c) => {
        const serverId = reply.chatId ?? c.serverId;
        return {
          ...c,
          ...(serverId !== undefined ? { serverId } : {}),
          messages: [
            ...c.messages,
            {
              role: "assistant",
              content: replyText,
              ...(proposals.length ? { proposals: proposals.map((p) => ({ ...p, state: "open" as const })) } : {}),
            },
          ],
        };
      });
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return;
      setError(agentErrorMessage("AGENT_FAILED"));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setPending(false);
      }
    }
  }, [cancelInFlight, ensureAuth, patchChat]);

  const confirm = useCallback(async (proposalId: string) => {
    if (workingProposalsRef.current.has(proposalId)) return;
    workingProposalsRef.current.add(proposalId);
    updateProposal(proposalId, { state: "working", error: undefined });
    try {
      const { data, error: rpcError } = await supabase.rpc("confirm_agent_proposal", { p_proposal_id: proposalId });
      if (rpcError) {
        updateProposal(proposalId, { state: "open", error: "No se pudo confirmar. Inténtalo de nuevo." });
        return;
      }
      const decision = String(data);
      updateProposal(proposalId, (card) => ({ ...proposalOutcome(decision, card.refundMinor), error: undefined }));
      if (proposalOutcome(decision, 0).state === "done") await onOrdersChanged?.();
    } catch {
      updateProposal(proposalId, { state: "open", error: "No se pudo confirmar. Inténtalo de nuevo." });
    } finally {
      workingProposalsRef.current.delete(proposalId);
    }
  }, [updateProposal, onOrdersChanged]);

  const reject = useCallback(async (proposalId: string) => {
    if (workingProposalsRef.current.has(proposalId)) return;
    workingProposalsRef.current.add(proposalId);
    updateProposal(proposalId, { state: "working", error: undefined });
    try {
      const { data, error: rpcError } = await supabase.rpc("reject_agent_proposal", { p_proposal_id: proposalId });
      if (rpcError) {
        updateProposal(proposalId, { state: "open", error: "No se pudo rechazar. Inténtalo de nuevo." });
        return;
      }
      updateProposal(
        proposalId,
        data === "rejected"
          ? { state: "rejected", note: "Vale, no se cancela.", error: undefined }
          : { state: "failed", note: "Esta propuesta ya se decidió.", error: undefined },
      );
    } catch {
      updateProposal(proposalId, { state: "open", error: "No se pudo rechazar. Inténtalo de nuevo." });
    } finally {
      workingProposalsRef.current.delete(proposalId);
    }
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
