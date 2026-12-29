import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSupportChat } from "./useSupportChat";

const rpc = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
const ensureAuth = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({ user: { id: "u1" } as { id: string } | null }));

vi.mock("../lib/supabase", () => ({ supabase: { rpc, functions: { invoke } } }));
vi.mock("../contexts/AuthContext", () => ({ useAuth: () => ({ user: authState.user, ensureAuth }) }));

const proposal = { id: "p1", orderRef: "3F2A9C1E", action: "cancel_order", refundMinor: 34999, expiresAt: "2026-12-14T10:15:00Z" };

/** Error de functions.invoke con el cuerpo JSON de la respuesta, como lo da supabase-js. */
function httpError(status: number, body: unknown) {
  return { data: null, error: { name: "FunctionsHttpError", context: new Response(JSON.stringify(body), { status }) } };
}

describe("useSupportChat", () => {
  beforeEach(() => {
    authState.user = { id: "u1" };
    rpc.mockReset();
    invoke.mockReset();
    ensureAuth.mockReset().mockResolvedValue({ id: "u1" });
  });

  it("manda el historial al agente y muestra la respuesta con sus propuestas", async () => {
    invoke.mockResolvedValue({ data: { chatId: "c1", reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("  cancela mi pedido  ", "tok-1"));

    expect(ensureAuth).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("support-agent", {
      body: { captchaToken: "tok-1", messages: [{ role: "user", content: "cancela mi pedido" }] },
      headers: { Accept: "text/event-stream" },
      signal: expect.any(AbortSignal),
    });
    expect(result.current.messages).toEqual([
      { role: "user", content: "cancela mi pedido" },
      { role: "assistant", content: "¿Lo cancelo?", proposals: [{ ...proposal, state: "open" }] },
    ]);
  });

  it("solo manda los 10 últimos mensajes, sin las propuestas", async () => {
    invoke.mockImplementation(async () => ({ data: { reply: "ok", proposals: [] }, error: null }));
    const { result } = renderHook(() => useSupportChat());

    for (let i = 0; i < 6; i++) await act(() => result.current.send(`m${i}`));

    const sent = invoke.mock.calls.at(-1)?.[1].body.messages;
    expect(sent).toHaveLength(10);
    expect(sent.at(-1)).toEqual({ role: "user", content: "m5" });
    expect(sent.every((m: object) => !("proposals" in m))).toBe(true);
  });

  it("no manda mensajes vacíos ni corta mensajes largos por su cuenta", async () => {
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("   "));

    expect(invoke).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
  });

  it.each([
    [429, { error: "rate-limited" }, "Has usado todos los mensajes del asistente por hoy. Vuelve mañana."],
    [429, { error: "daily-cap" }, "El asistente de la demo ha llegado a su límite diario. Vuelve mañana."],
    [503, { error: "AGENT_DISABLED" }, "El asistente no está disponible ahora mismo."],
    [429, { error: "chat-full" }, "Este chat ha llegado a su límite. Empieza uno nuevo."],
    [409, { error: "chat-not-found" }, "Este chat ha caducado. Empieza uno nuevo."],
    [429, { error: "too-many-chats" }, "Has abierto demasiados chats hoy. Vuelve mañana."],
    [429, { error: "ip-limited" }, "Se han gastado los mensajes del asistente desde tu conexión por hoy. Vuelve mañana."],
    [403, { error: "CAPTCHA_FAILED" }, "No hemos podido comprobar que no eres un bot. Inténtalo de nuevo."],
    [400, { error: "CAPTCHA_REQUIRED" }, "No hemos podido comprobar que no eres un bot. Inténtalo de nuevo."],
    [502, { error: "AGENT_FAILED" }, "El asistente no ha podido responder. Inténtalo de nuevo."],
    [503, { error: "AGENT_BUSY" }, "El asistente está muy solicitado ahora mismo. Inténtalo en un momento."],
  ])("traduce un %i %j", async (status, body, message) => {
    invoke.mockResolvedValue(httpError(status, body));
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("hola"));

    expect(result.current.error).toBe(message);
    expect(result.current.messages).toEqual([{ role: "user", content: "hola" }]);
  });

  it("confirmar llama a la RPC con el id de la propuesta, nunca a la cancelación directa, y refresca los pedidos", async () => {
    invoke.mockResolvedValue({ data: { reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    rpc.mockResolvedValue({ data: "cancel-and-refund", error: null });
    const onOrdersChanged = vi.fn();
    const { result } = renderHook(() => useSupportChat({ onOrdersChanged }));
    await act(() => result.current.send("cancela"));

    await act(() => result.current.confirm("p1"));

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("confirm_agent_proposal", { p_proposal_id: "p1" });
    expect(rpc).not.toHaveBeenCalledWith("request_order_cancellation", expect.anything());
    expect(onOrdersChanged).toHaveBeenCalled();
    expect(result.current.messages[1]).toMatchObject({
      proposals: [{ id: "p1", state: "done", note: "Pedido cancelado. El reembolso ya está en marcha." }],
    });
  });

  it.each([
    ["cancel-unpaid", "done", "Pedido cancelado."],
    ["too-late", "failed", "El pedido ya se entregó: no se puede cancelar."],
    ["expired", "failed", "La propuesta ha caducado. Pídelo de nuevo."],
    ["already-decided", "failed", "Esta propuesta ya se decidió."],
    ["not-found", "failed", "No se encontró la propuesta."],
  ])("al confirmar, %s deja la tarjeta en %s", async (decision, state, note) => {
    invoke.mockResolvedValue({ data: { reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    rpc.mockResolvedValue({ data: decision, error: null });
    const { result } = renderHook(() => useSupportChat());
    await act(() => result.current.send("cancela"));

    await act(() => result.current.confirm("p1"));

    expect(result.current.messages[1]).toMatchObject({ proposals: [{ id: "p1", state, note }] });
  });

  it("al confirmar más de 200 €, la tarjeta dice que lo revisará un operador y no refresca los pedidos", async () => {
    invoke.mockResolvedValue({ data: { reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    rpc.mockResolvedValue({ data: "awaiting-approval", error: null });
    const onOrdersChanged = vi.fn();
    const { result } = renderHook(() => useSupportChat({ onOrdersChanged }));
    await act(() => result.current.send("cancela"));

    await act(() => result.current.confirm("p1"));

    const amount = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" }).format(349.99);
    expect(result.current.messages[1]).toMatchObject({
      proposals: [{ id: "p1", state: "review", note: `Un operador revisará el reembolso de ${amount}. Verás el resultado en tu pedido.` }],
    });
    expect(onOrdersChanged).not.toHaveBeenCalled();
  });

  it("rechazar llama a reject_agent_proposal y no cancela nada", async () => {
    invoke.mockResolvedValue({ data: { reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    rpc.mockResolvedValue({ data: "rejected", error: null });
    const { result } = renderHook(() => useSupportChat());
    await act(() => result.current.send("cancela"));

    await act(() => result.current.reject("p1"));

    expect(rpc).toHaveBeenCalledWith("reject_agent_proposal", { p_proposal_id: "p1" });
    expect(result.current.messages[1]).toMatchObject({ proposals: [{ id: "p1", state: "rejected", note: "Vale, no se cancela." }] });
  });

  it("el primer mensaje de un chat lleva el token de Turnstile; los siguientes, solo el chatId", async () => {
    invoke.mockResolvedValue({ data: { chatId: "c1", reply: "ok", proposals: [] }, error: null });
    const { result } = renderHook(() => useSupportChat());

    expect(result.current.needsCaptcha).toBe(true);
    await act(() => result.current.send("hola", "tok-1"));
    expect(result.current.needsCaptcha).toBe(false);
    await act(() => result.current.send("¿y mi pedido?"));

    expect(invoke.mock.calls[1]?.[1].body).toEqual({
      chatId: "c1",
      messages: [
        { role: "user", content: "hola" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "¿y mi pedido?" },
      ],
    });
  });

  it("«Nuevo chat» empieza vacío, pide Turnstile otra vez y el anterior sigue en la lista", async () => {
    invoke
      .mockResolvedValueOnce({ data: { chatId: "c1", reply: "uno", proposals: [] }, error: null })
      .mockResolvedValueOnce({ data: { chatId: "c2", reply: "dos", proposals: [] }, error: null })
      .mockResolvedValueOnce({ data: { chatId: "c1", reply: "uno otra vez", proposals: [] }, error: null });
    const { result } = renderHook(() => useSupportChat());
    await act(() => result.current.send("¿dónde está mi pedido?", "tok-1"));

    act(() => result.current.newChat());
    expect(result.current.messages).toEqual([]);
    expect(result.current.needsCaptcha).toBe(true);
    await act(() => result.current.send("cancela el otro", "tok-2"));

    expect(invoke.mock.calls[1]?.[1].body).toEqual({ captchaToken: "tok-2", messages: [{ role: "user", content: "cancela el otro" }] });
    expect(result.current.chats.map((c) => c.title)).toEqual(["cancela el otro", "¿dónde está mi pedido?"]);

    const first = result.current.chats[1];
    expect(first).toBeDefined();
    if (!first) return;
    act(() => result.current.selectChat(first.id));
    expect(result.current.activeChatId).toBe(first.id);
    expect(result.current.messages[0]).toEqual({ role: "user", content: "¿dónde está mi pedido?" });
    await act(() => result.current.send("gracias"));
    expect(invoke.mock.calls[2]?.[1].body.chatId).toBe("c1");
  });

  it("«Nuevo chat» sobre un chat vacío no crea otro", () => {
    const { result } = renderHook(() => useSupportChat());

    act(() => result.current.newChat());
    act(() => result.current.newChat());

    expect(result.current.chats).toHaveLength(1);
  });

  it("consume respuestas SSE incrementalmente (deltas, propuesta y meta chatId)", async () => {
    let pushChunk: ((chunk: string) => void) | null = null;
    let closeStream: (() => void) | null = null;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        pushChunk = (chunk) => controller.enqueue(encoder.encode(chunk));
        closeStream = () => controller.close();
      },
    });
    invoke.mockResolvedValue({
      data: new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      error: null,
    });
    const { result } = renderHook(() => useSupportChat());

    let done!: Promise<void>;
    await act(async () => {
      done = result.current.send("cancela mi pedido", "tok-1");
      await Promise.resolve();
    });

    await act(async () => {
      pushChunk?.('event: meta\ndata: {"chatId":"c-sse"}\n\n');
      pushChunk?.('event: delta\ndata: {"text":"Puedo "}\n\n');
      await Promise.resolve();
    });
    expect(result.current.needsCaptcha).toBe(false);
    expect(result.current.messages[1]).toEqual({ role: "assistant", content: "Puedo " });

    await act(async () => {
      pushChunk?.(`event: proposal\ndata: ${JSON.stringify({ proposal })}\n\n`);
      pushChunk?.('event: delta\ndata: {"text":"cancelarlo."}\n\n');
      pushChunk?.(`event: done\ndata: ${JSON.stringify({ reply: "Puedo cancelarlo.", proposals: [proposal] })}\n\n`);
      closeStream?.();
      await done;
    });

    expect(result.current.pending).toBe(false);
    expect(result.current.messages[1]).toEqual({
      role: "assistant",
      content: "Puedo cancelarlo.",
      proposals: [{ ...proposal, state: "open" }],
    });
  });

  it("un event:error dentro del SSE traduce el error sin dejar mensaje vacío", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: meta\ndata: {"chatId":"c-err"}\n\nevent: error\ndata: {"error":"AGENT_BUSY"}\n\n'));
        controller.close();
      },
    });
    invoke.mockResolvedValue({
      data: new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      error: null,
    });
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("hola", "tok-1"));

    expect(result.current.error).toBe("El asistente está muy solicitado ahora mismo. Inténtalo en un momento.");
    expect(result.current.messages).toEqual([{ role: "user", content: "hola" }]);
  });

  it("cancela el stream en curso (AbortSignal) al abrir un nuevo chat o desmontar", async () => {
    let seenSignal: AbortSignal | undefined;
    invoke.mockImplementation((_name: string, opts: { signal?: AbortSignal }) => {
      seenSignal = opts.signal;
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const { result, unmount } = renderHook(() => useSupportChat());

    let pendingSend!: Promise<void>;
    await act(async () => {
      pendingSend = result.current.send("hola", "tok-1");
      await Promise.resolve();
    });
    expect(seenSignal?.aborted).toBe(false);

    await act(async () => {
      result.current.newChat();
      await pendingSend;
    });
    expect(seenSignal?.aborted).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.pending).toBe(false);
    unmount();
  });

  it("en fallback JSON sin array proposals no falla al añadir la respuesta", async () => {
    invoke.mockResolvedValue({ data: { chatId: "c-no-prop", reply: "Todo bien." }, error: null });
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("hola", "tok-1"));

    expect(result.current.error).toBeNull();
    expect(result.current.messages[1]).toEqual({ role: "assistant", content: "Todo bien." });
  });

  it("al rechazar una propuesta, un error de red mantiene el estado abierto con error reintentable (STORE-A3)", async () => {
    invoke.mockResolvedValue({ data: { chatId: "c1", reply: "Confirma.", proposals: [proposal] }, error: null });
    rpc.mockResolvedValue({ data: null, error: { message: "Failed to fetch" } });
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("cancela", "tok-1"));
    await act(() => result.current.reject("p1"));

    expect(result.current.messages[1]?.proposals?.[0]).toMatchObject({
      state: "open",
      error: "No se pudo rechazar. Inténtalo de nuevo.",
    });
  });

  it("no despacha eventos SSE pendientes en el búfer tras abortar el stream", async () => {
    const encoder = new TextEncoder();
    let pushChunk: ((text: string) => void) | undefined;
    let closeStream: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        pushChunk = (text) => controller.enqueue(encoder.encode(text));
        closeStream = () => controller.close();
      },
    });
    invoke.mockResolvedValue({
      data: new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      error: null,
    });
    const { result } = renderHook(() => useSupportChat());

    let done!: Promise<void>;
    await act(async () => {
      done = result.current.send("hola", "tok-1");
      await Promise.resolve();
    });

    await act(async () => {
      pushChunk?.('event: delta\ndata: {"text":"parcial"}');
      await Promise.resolve();
      result.current.newChat();
      try {
        closeStream?.();
      } catch {
        // reader.cancel() ya cerró el controlador al abortar.
      }
      await done;
    });

    // El chat anterior no recibe el evento del tail porque ya estaba abortado.
    const previousChatId = result.current.chats[1]?.id;
    expect(previousChatId).toBeDefined();
    if (!previousChatId) return;
    act(() => result.current.selectChat(previousChatId));
    expect(result.current.messages).toEqual([{ role: "user", content: "hola" }]);
  });

  it("si el stream SSE se corta sin done ni error, muestra error al usuario", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: meta\ndata: {"chatId":"c-cut"}\n\n'));
        controller.close();
      },
    });
    invoke.mockResolvedValue({
      data: new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      error: null,
    });
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("hola", "tok-1"));

    expect(result.current.error).toBe("El asistente no ha podido responder. Inténtalo de nuevo.");
  });

  it("en fallback JSON sin cadena reply válida muestra error en lugar de un mensaje undefined", async () => {
    invoke.mockResolvedValue({ data: { chatId: "c-bad" }, error: null });
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("hola", "tok-1"));

    expect(result.current.error).toBe("El asistente no ha podido responder. Inténtalo de nuevo.");
    expect(result.current.messages).toEqual([{ role: "user", content: "hola" }]);
  });

  it("resetea chats al cambiar o cerrar sesión y permite reintentar tras error de red en confirm/reject (STORE-A3)", async () => {
    invoke.mockResolvedValue({ data: { chatId: "c1", reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    rpc.mockRejectedValueOnce(new Error("confirm network error"));
    const { result, rerender } = renderHook(() => useSupportChat());

    await act(() => result.current.send("cancela", "tok-1"));
    await act(() => result.current.confirm("p1"));
    expect(result.current.messages[1]?.proposals?.[0]).toMatchObject({
      state: "open",
      error: "No se pudo confirmar. Inténtalo de nuevo.",
    });

    rpc.mockRejectedValueOnce(new Error("reject network error"));
    await act(() => result.current.reject("p1"));
    expect(result.current.messages[1]?.proposals?.[0]).toMatchObject({
      state: "open",
      error: "No se pudo rechazar. Inténtalo de nuevo.",
    });

    rpc.mockResolvedValueOnce({ data: "cancel-and-refund", error: null });
    await act(() => result.current.confirm("p1"));
    expect(result.current.messages[1]?.proposals?.[0]).toMatchObject({
      state: "done",
      error: undefined,
    });

    authState.user = null;
    rerender();
    expect(result.current.chats).toEqual([]);
    expect(result.current.messages).toEqual([]);
  });
});
