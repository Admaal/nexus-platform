import { useCallback, useState } from "react";
import { AGENT_LIMITS } from "@nexus/domain";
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
  state: "open" | "working" | "done" | "failed" | "rejected";
  note?: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  proposals?: ProposalCard[];
}

export interface SupportChat {
  messages: ChatMessage[];
  pending: boolean;
  error: string | null;
  send(text: string): Promise<void>;
  confirm(proposalId: string): Promise<void>;
  reject(proposalId: string): Promise<void>;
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
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateProposal = useCallback((id: string, patch: Partial<ProposalCard>) => {
    setMessages((current) =>
      current.map((m) =>
        m.proposals?.some((p) => p.id === id)
          ? { ...m, proposals: m.proposals.map((p) => (p.id === id ? { ...p, ...patch } : p)) }
          : m
      )
    );
  }, []);

  const send = useCallback(async (text: string) => {
    const content = text.trim();
    if (!content) return;
    const history: ChatMessage[] = [...messages, { role: "user", content }];
    setMessages(history);
    setError(null);
    setPending(true);
    try {
      await ensureAuth();
      // Solo texto: las propuestas no vuelven al modelo, viven en la BD.
      const body = { messages: history.slice(-AGENT_LIMITS.maxMessages).map(({ role, content: c }) => ({ role, content: c })) };
      const { data, error: invokeError } = await supabase.functions.invoke("support-agent", { body });
      if (invokeError || !data) {
        setError(agentErrorMessage(invokeError ? await errorCode(invokeError) : "AGENT_FAILED"));
        return;
      }
      const reply = data as { reply: string; proposals: AgentProposal[] };
      setMessages((current) => [
        ...current,
        {
          role: "assistant",
          content: reply.reply,
          ...(reply.proposals.length ? { proposals: reply.proposals.map((p) => ({ ...p, state: "open" as const })) } : {}),
        },
      ]);
    } finally {
      setPending(false);
    }
  }, [messages, ensureAuth]);

  const confirm = useCallback(async (proposalId: string) => {
    updateProposal(proposalId, { state: "working" });
    const { data, error: rpcError } = await supabase.rpc("confirm_agent_proposal", { p_proposal_id: proposalId });
    if (rpcError) {
      updateProposal(proposalId, { state: "failed", note: "No se pudo confirmar. Inténtalo de nuevo." });
      return;
    }
    const outcome = proposalOutcome(String(data));
    updateProposal(proposalId, outcome);
    if (outcome.state === "done") await onOrdersChanged?.();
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

  return { messages, pending, error, send, confirm, reject };
}
