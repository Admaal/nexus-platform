import { useCallback, useEffect, useRef, useState } from "react";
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

interface SseHandlers {
  onMeta(chatId: string): void;
  onDelta(text: string): void;
  onProposal(proposal: AgentProposal): void;
  onDone(payload: { reply: string; proposals: AgentProposal[] }): void;
  onError(code: string): void;
}

async function consumeSse(stream: ReadableStream<Uint8Array>, signal: AbortSignal, handlers: SseHandlers): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatch = (block: string) => {
    if (signal.aborted) return;
    const lines = block.split(/\r?\n/);
    let event = "message";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event === "meta" && typeof payload.chatId === "string") handlers.onMeta(payload.chatId);
    else if (event === "delta" && typeof payload.text === "string") handlers.onDelta(payload.text);
    else if (event === "proposal" && payload.proposal && typeof payload.proposal === "object") {
      handlers.onProposal(payload.proposal as AgentProposal);
    } else if (event === "done" && typeof payload.reply === "string") {
      handlers.onDone({
        reply: payload.reply,
        proposals: Array.isArray(payload.proposals) ? (payload.proposals as AgentProposal[]) : [],
      });
    } else if (event === "error") {
      handlers.onError(typeof payload.error === "string" ? payload.error : "AGENT_FAILED");
    }
  };

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done || signal.aborted) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        if (signal.aborted) return;
        if (block.trim() !== "") dispatch(block);
      }
    }
    if (signal.aborted) return;
    const tail = buffer + decoder.decode();
    if (tail.trim() !== "") dispatch(tail);
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export function useSupportChat({ onOrdersChanged }: { onOrdersChanged?: () => unknown } = {}): SupportChat {
  const { ensureAuth } = useAuth();
  const [chats, setChats] = useState<ChatState[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cancelInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPending(false);
  }, []);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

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
    cancelInFlight();
    if (active && active.messages.length === 0) return;
    const chat = emptyChat();
    setChats((current) => [chat, ...current]);
    setActiveId(chat.id);
    setError(null);
  }, [active, cancelInFlight]);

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

    let chat = active;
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
        setError(agentErrorMessage(invokeError ? await errorCode(invokeError) : "AGENT_FAILED"));
        return;
      }

      if (data instanceof Response && data.body) {
        let contentAcc = "";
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
            contentAcc = donePayload.reply;
            for (const p of donePayload.proposals) addProposal(p);
            upsertAssistant(snapshot());
          },
          onError(code) {
            setError(agentErrorMessage(code));
          },
        });
        return;
      }

      const reply = data as { chatId?: string; reply: string; proposals?: AgentProposal[] };
      const proposals = Array.isArray(reply.proposals) ? reply.proposals : [];
      patchChat(chatId, (c) => {
        const serverId = reply.chatId ?? c.serverId;
        return {
          ...c,
          ...(serverId !== undefined ? { serverId } : {}),
          messages: [
            ...c.messages,
            {
              role: "assistant",
              content: reply.reply,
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
  }, [active, cancelInFlight, ensureAuth, patchChat]);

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
    if (rpcError) {
      updateProposal(proposalId, { state: "failed", note: "No se pudo rechazar. Inténtalo de nuevo." });
      return;
    }
    updateProposal(
      proposalId,
      data === "rejected"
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
