import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSupportChat } from "./useSupportChat";

const rpc = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
const ensureAuth = vi.hoisted(() => vi.fn());

vi.mock("../lib/supabase", () => ({ supabase: { rpc, functions: { invoke } } }));
vi.mock("../contexts/AuthContext", () => ({ useAuth: () => ({ ensureAuth }) }));

const proposal = { id: "p1", orderRef: "3F2A9C1E", action: "cancel_order", refundMinor: 34999, expiresAt: "2026-12-14T10:15:00Z" };

/** Error de functions.invoke con el cuerpo JSON de la respuesta, como lo da supabase-js. */
function httpError(status: number, body: unknown) {
  return { data: null, error: { name: "FunctionsHttpError", context: new Response(JSON.stringify(body), { status }) } };
}

describe("useSupportChat", () => {
  beforeEach(() => {
    rpc.mockReset();
    invoke.mockReset();
    ensureAuth.mockReset().mockResolvedValue({ id: "u1" });
  });

  it("manda el historial al agente y muestra la respuesta con sus propuestas", async () => {
    invoke.mockResolvedValue({ data: { reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    const { result } = renderHook(() => useSupportChat());

    await act(() => result.current.send("  cancela mi pedido  "));

    expect(ensureAuth).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("support-agent", {
      body: { messages: [{ role: "user", content: "cancela mi pedido" }] },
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
    [502, { error: "AGENT_FAILED" }, "El asistente no ha podido responder. Inténtalo de nuevo."],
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

  it("rechazar llama a reject_agent_proposal y no cancela nada", async () => {
    invoke.mockResolvedValue({ data: { reply: "¿Lo cancelo?", proposals: [proposal] }, error: null });
    rpc.mockResolvedValue({ data: "rejected", error: null });
    const { result } = renderHook(() => useSupportChat());
    await act(() => result.current.send("cancela"));

    await act(() => result.current.reject("p1"));

    expect(rpc).toHaveBeenCalledWith("reject_agent_proposal", { p_proposal_id: "p1" });
    expect(result.current.messages[1]).toMatchObject({ proposals: [{ id: "p1", state: "rejected", note: "Vale, no se cancela." }] });
  });
});
