import { describe, expect, it, vi } from "vitest";
import { type CreateCheckoutDeps, handleCreateCheckout } from "./handler.ts";

const ORDER_ID = "11111111-2222-4333-8444-555555555555";
const ALLOWED = ["https://tienda.example.com"];

function req(body: string, extraHeaders: Record<string, string> = {}) {
  return new Request("https://api.test/create-checkout", {
    method: "POST",
    headers: {
      Origin: "https://tienda.example.com",
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body,
  });
}

function makeDeps(overrides: Partial<CreateCheckoutDeps> = {}): CreateCheckoutDeps {
  return {
    provider: "stripe",
    allowedOrigins: ALLOWED,
    readOrder: vi.fn(async () => ({ data: { id: ORDER_ID, status: "AWAITING_PAYMENT", total: 49.99 }, error: null })),
    confirmFake: vi.fn(async () => ({ data: "mark-paid", error: null })),
    createStripeSession: vi.fn(async () => ({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" })),
    log: vi.fn(),
    ...overrides,
  };
}

describe("create-checkout/handler", () => {
  it("envuelve errores de Stripe en 502 CHECKOUT_FAILED con CORS sin lanzar excepción", async () => {
    const deps = makeDeps({
      createStripeSession: vi.fn(async () => {
        throw new Error("Stripe 503 internal details");
      }),
    });

    const res = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), deps);
    expect(res.status).toBe(502);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://tienda.example.com");
    expect(await res.json()).toEqual({ error: "CHECKOUT_FAILED" });
  });

  it("rechaza respuestas de Stripe sin session.url con 502 CHECKOUT_FAILED", async () => {
    const deps = makeDeps({
      createStripeSession: vi.fn(async () => ({ id: "cs_test_1", url: null })),
    });

    const res = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), deps);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "CHECKOUT_FAILED" });
  });

  it("en modo fake oculta rpcError.message devolviendo 502 PAYMENT_FAILED", async () => {
    const deps = makeDeps({
      provider: "fake",
      confirmFake: vi.fn(async () => ({ data: null, error: { message: "relation payments_secret violated" } })),
    });

    const res = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), deps);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: "PAYMENT_FAILED" });
    expect(JSON.stringify(body)).not.toContain("payments_secret");
  });

  it("devuelve 413 si el cuerpo excede el límite", async () => {
    const deps = makeDeps();
    const res = await handleCreateCheckout(req("x".repeat(5_000)), deps);
    expect(res.status).toBe(413);
  });
});
