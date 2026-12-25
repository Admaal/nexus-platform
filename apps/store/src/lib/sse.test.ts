import { describe, expect, it, vi } from "vitest";
import { consumeSse, isSseProposal, MAX_SSE_BUFFER_CHARS } from "./sse";

function streamFrom(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("consumeSse", () => {
  it("despacha meta, delta, proposal y done en orden e ignora JSON inválido", async () => {
    const handlers = {
      onMeta: vi.fn(),
      onDelta: vi.fn(),
      onProposal: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const controller = new AbortController();

    await consumeSse(
      streamFrom([
        'event: meta\ndata: {"chatId":"c1"}\n\n',
        'event: delta\ndata: {roto\n\n',
        'event: delta\ndata: {"text":"Hola "}\n\n',
        'event: proposal\ndata: {"proposal":{"id":"p1","orderRef":"REF1","action":"cancel_order","refundMinor":100,"expiresAt":"2026-12-21T00:00:00Z"}}\n\n',
        'event: done\ndata: {"reply":"Hola mundo","proposals":[]}\n\n',
      ]),
      controller.signal,
      handlers,
    );

    expect(handlers.onMeta).toHaveBeenCalledWith("c1");
    expect(handlers.onDelta).toHaveBeenCalledWith("Hola ");
    expect(handlers.onProposal).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
    expect(handlers.onDone).toHaveBeenCalledWith({ reply: "Hola mundo", proposals: [] });
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it("no despacha eventos si la señal ya estaba abortada", async () => {
    const handlers = {
      onMeta: vi.fn(),
      onDelta: vi.fn(),
      onProposal: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const controller = new AbortController();
    controller.abort();

    await consumeSse(
      streamFrom(['event: delta\ndata: {"text":"no debe llegar"}\n\n']),
      controller.signal,
      handlers,
    );

    expect(handlers.onDelta).not.toHaveBeenCalled();
  });

  it("ignora payloads JSON primitivos o null sin lanzar TypeError", async () => {
    const handlers = {
      onMeta: vi.fn(),
      onDelta: vi.fn(),
      onProposal: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const controller = new AbortController();

    await expect(
      consumeSse(
        streamFrom([
          "event: meta\ndata: null\n\n",
          "event: delta\ndata: 123\n\n",
          'event: done\ndata: "texto"\n\n',
          'event: delta\ndata: {"text":"ok"}\n\n',
        ]),
        controller.signal,
        handlers,
      ),
    ).resolves.toBeUndefined();

    expect(handlers.onDelta).toHaveBeenCalledTimes(1);
    expect(handlers.onDelta).toHaveBeenCalledWith("ok");
  });

  it("corta el stream con error si el buffer excede MAX_SSE_BUFFER_CHARS y valida propuestas con isSseProposal", async () => {
    const handlers = {
      onMeta: vi.fn(),
      onDelta: vi.fn(),
      onProposal: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const controller = new AbortController();

    await consumeSse(
      streamFrom([
        'event: proposal\ndata: {"proposal":[1,2,3]}\n\n',
        'event: proposal\ndata: {"proposal":{"id":"p1","orderRef":"REF1","action":"cancel_order","refundMinor":"NaN","expiresAt":"x"}}\n\n',
        "x".repeat(MAX_SSE_BUFFER_CHARS + 100),
      ]),
      controller.signal,
      handlers,
    );

    expect(handlers.onProposal).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledWith("AGENT_FAILED");
    expect(isSseProposal({ id: "p1", orderRef: "REF1", action: "cancel_order", refundMinor: 100, expiresAt: "x" })).toBe(true);
    expect(isSseProposal({ id: "p1", orderRef: "REF1", action: "cancel_order", refundMinor: Number.NaN, expiresAt: "x" })).toBe(false);
    expect(isSseProposal([])).toBe(false);
  });
});
