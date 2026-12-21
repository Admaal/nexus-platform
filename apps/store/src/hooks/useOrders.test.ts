import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOrders } from "./useOrders";

const rpc = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
const single = vi.hoisted(() => vi.fn());
const createSignedUrl = vi.hoisted(() => vi.fn());

vi.mock("../lib/supabase", () => ({
  supabase: {
    rpc,
    functions: { invoke },
    from: () => ({ select: () => ({ eq: () => ({ single }) }) }),
    storage: { from: () => ({ createSignedUrl }) },
  },
}));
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
    ["NOT_PAID", "Este pedido aún no está pagado."],
    ["ORDER_CANCELLED", "Este pedido está cancelado."],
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

describe("useOrders: cobro", () => {
  const assign = vi.fn();

  beforeEach(() => {
    rpc.mockReset();
    invoke.mockReset();
    single.mockReset();
    assign.mockReset();
    vi.stubGlobal("location", { ...window.location, assign });
    rpc.mockResolvedValue({ data: "o1", error: null });
    single.mockResolvedValue({ data: { id: "o1", status: "PENDING" }, error: null });
  });

  it("tras crear el pedido inicia el cobro de ese pedido", async () => {
    invoke.mockResolvedValue({ data: { mode: "fake", result: "mark-paid" }, error: null });
    const { result } = renderHook(() => useOrders());

    await act(() => result.current.createOrder([item], customer));

    expect(invoke).toHaveBeenCalledWith("create-checkout", { body: { order_id: "o1" } });
  });

  it("con Stripe redirige a Checkout", async () => {
    invoke.mockResolvedValue({ data: { mode: "stripe", url: "https://checkout.stripe.com/c/pay/cs_test_1" }, error: null });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.createOrder([item], customer));

    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_test_1");
    expect(outcome).toEqual({ error: null, redirecting: true });
  });

  it("no redirige a una URL que no sea de Stripe", async () => {
    invoke.mockResolvedValue({ data: { mode: "stripe", url: "https://evil.example/pay" }, error: null });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.createOrder([item], customer));

    expect(assign).not.toHaveBeenCalled();
    expect(outcome.warning).toBe("Pedido creado, pero no se pudo iniciar el pago. Puedes pagarlo desde Mis Pedidos.");
  });

  it("en modo de prueba no redirige y devuelve el pedido", async () => {
    invoke.mockResolvedValue({ data: { mode: "fake", result: "mark-paid" }, error: null });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.createOrder([item], customer));

    expect(assign).not.toHaveBeenCalled();
    expect(outcome.order).toEqual({ id: "o1", status: "PENDING" });
  });

  it("si el cobro no arranca, el pedido queda creado con un aviso", async () => {
    invoke.mockResolvedValue({ data: null, error: new Error("boom") });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.createOrder([item], customer));

    expect(outcome.error).toBeNull();
    expect(outcome.warning).toBe("Pedido creado, pero no se pudo iniciar el pago. Puedes pagarlo desde Mis Pedidos.");
  });

  it("payOrder reintenta el cobro de un pedido pendiente de pago", async () => {
    invoke.mockResolvedValue({ data: { mode: "stripe", url: "https://checkout.stripe.com/c/pay/cs_test_2" }, error: null });
    const { result } = renderHook(() => useOrders());

    await act(() => result.current.payOrder("o9"));

    expect(invoke).toHaveBeenCalledWith("create-checkout", { body: { order_id: "o9" } });
    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_test_2");
  });
});

describe("useOrders: cancelación", () => {
  beforeEach(() => rpc.mockReset());

  it("pide al servidor cancelar el pedido y devuelve su decisión", async () => {
    rpc.mockResolvedValue({ data: "cancel-and-refund", error: null });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.cancelOrder("o1"));

    expect(rpc).toHaveBeenCalledWith("request_order_cancellation", { p_order_id: "o1" });
    expect(outcome).toEqual({ error: null, result: "cancel-and-refund" });
  });

  it("cancelar sin pagar no es un error", async () => {
    rpc.mockResolvedValue({ data: "cancel-unpaid", error: null });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.cancelOrder("o1"));

    expect(outcome).toEqual({ error: null, result: "cancel-unpaid" });
  });

  it.each([
    ["too-late", "El pedido ya se entregó: no se puede cancelar."],
    ["already-cancelled", "Este pedido ya está cancelado."],
    ["order-not-found", "No se encontró el pedido."],
    ["not-cancellable", "Este pedido no se puede cancelar."],
  ])("explica por qué no se cancela (%s)", async (decision, message) => {
    rpc.mockResolvedValue({ data: decision, error: null });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.cancelOrder("o1"));

    expect(outcome.error).toEqual({ message });
  });

  it("un fallo de red se muestra como error", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "Failed to fetch" } });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() => result.current.cancelOrder("o1"));

    expect(outcome.error).toEqual({ message: "Failed to fetch" });
  });
});

describe("useOrders: factura", () => {
  beforeEach(() => {
    createSignedUrl.mockReset();
  });

  it("devuelve error y cierra la ventana previa si createSignedUrl falla", async () => {
    const popup = { opener: window, location: { replace: vi.fn() }, close: vi.fn() };
    vi.stubGlobal("open", vi.fn(() => popup));
    createSignedUrl.mockResolvedValue({ data: null, error: { message: "boom" } });
    const { result } = renderHook(() => useOrders());

    const outcome = await act(() =>
      result.current.openInvoice({
        id: "o1",
        customer_email: "ada@mail.com",
        customer_name: "Ada",
        shipping_address: "Calle Mayor 1",
        invoice_path: "u1/o1.pdf",
        failure_reason: null,
        status: "COMPLETED",
        created_at: "2026-01-01T00:00:00Z",
        total: 100,
        items: [],
        user_id: "u1",
      }),
    );

    expect(popup.close).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ error: { message: "No se pudo abrir la factura. Inténtalo de nuevo." } });
  });
});
