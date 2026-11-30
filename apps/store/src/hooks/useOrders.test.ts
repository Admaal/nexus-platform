import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOrders } from "./useOrders";

const rpc = vi.hoisted(() => vi.fn());

vi.mock("../lib/supabase", () => ({ supabase: { rpc } }));
vi.mock("../contexts/AuthContext", () => ({
  useAuth: () => ({ user: null, ensureAuth: () => Promise.resolve({ id: "u1" }) }),
}));

const item = { id: "k", name: "Teclado", price: 189.5, description: null, quantity: 1 };
const customer = { name: "Ada", email: "ada@mail.com", address: "Calle Mayor 1" };

describe("useOrders: rechazos del servidor", () => {
  beforeEach(() => rpc.mockReset());

  it.each([
    ["RATE_LIMITED", "Has llegado al límite de pedidos de la demo. Inténtalo más tarde."],
    ["INVALID_NAME", "El nombre debe tener entre 2 y 80 caracteres."],
    ["INVALID_EMAIL", "Correo electrónico inválido."],
    ["INVALID_ADDRESS", "La dirección debe tener entre 5 y 200 caracteres."],
    ["TOO_MANY_LINES", "Un pedido admite como máximo 20 productos distintos."],
  ])("al crear, traduce %s", async (code, message) => {
    rpc.mockResolvedValue({ data: null, error: { message: code } });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.createOrder([item], customer));

    expect(outcome.error).toEqual({ message });
  });

  it.each([
    ["RETRY_TOO_SOON", "Espera un minuto antes de volver a reintentar."],
    ["RETRY_LIMIT", "Este pedido ya no admite más reintentos."],
  ])("al reintentar, traduce %s", async (code, message) => {
    rpc.mockResolvedValue({ data: null, error: { message: code } });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.retryProcessOrder("o1"));

    expect(outcome.error).toEqual({ message });
  });

  it("un error desconocido se muestra tal cual", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "algo raro" } });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.createOrder([item], customer));

    expect(outcome.error).toEqual({ message: "algo raro" });
  });
});
