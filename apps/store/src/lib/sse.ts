/** Propuesta emitida por el asistente en un evento SSE. */
export interface SseProposal {
  id: string;
  orderRef: string;
  action: "cancel_order";
  refundMinor: number;
  expiresAt: string;
}

export const MAX_SSE_BUFFER_CHARS = 128_000;

export function isSseProposal(value: unknown): value is SseProposal {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.orderRef === "string" &&
    candidate.orderRef.length > 0 &&
    candidate.action === "cancel_order" &&
    typeof candidate.refundMinor === "number" &&
    Number.isFinite(candidate.refundMinor) &&
    candidate.refundMinor >= 0 &&
    typeof candidate.expiresAt === "string"
  );
}

export interface SseHandlers<P = SseProposal> {
  onMeta(chatId: string): void;
  onDelta(text: string): void;
  onProposal(proposal: P): void;
  onDone(payload: { reply: string; proposals: P[] }): void;
  onError(code: string): void;
}

/** Consume un flujo text/event-stream del asistente respetando AbortSignal y cota de buffer. */
export async function consumeSse<P = SseProposal>(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  handlers: SseHandlers<P>,
): Promise<void> {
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const payload = parsed as Record<string, unknown>;
    if (event === "meta" && typeof payload.chatId === "string") handlers.onMeta(payload.chatId);
    else if (event === "delta" && typeof payload.text === "string") handlers.onDelta(payload.text);
    else if (event === "proposal" && isSseProposal(payload.proposal)) {
      handlers.onProposal(payload.proposal as P);
    } else if (event === "done" && typeof payload.reply === "string") {
      handlers.onDone({
        reply: payload.reply,
        proposals: Array.isArray(payload.proposals) ? (payload.proposals.filter(isSseProposal) as P[]) : [],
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
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        await reader.cancel().catch(() => undefined);
        handlers.onError("AGENT_FAILED");
        return;
      }
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        if (signal.aborted) return;
        if (block.trim() !== "") dispatch(block);
      }
    }
    if (signal.aborted) return;
    const tail = buffer + decoder.decode();
    if (tail.length > MAX_SSE_BUFFER_CHARS) {
      handlers.onError("AGENT_FAILED");
      return;
    }
    if (tail.trim() !== "") dispatch(tail);
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
