import { describe, expect, it, vi } from "vitest";
import { type CreateCheckoutDeps, handleCreateCheckout } from "./handler.ts";

const ORDER_ID = "11111111-2222-4333-8444-555555555555";
const ALLOWED_ORIGIN = "https://tienda.example.com";
const ALLOWED = [ALLOWED_ORIGIN];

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

  it("aplica rate limit devolviendo 429 con Retry-After y captura excepciones en readOrder/confirmFake", async () => {
    const limited = makeDeps({
      checkRate: vi.fn(async () => ({ allowed: false, error: null })),
    });
    const res429 = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), limited);
    expect(res429.status).toBe(429);
    expect(res429.headers.get("Retry-After")).toBe("60");
    expect(limited.readOrder).not.toHaveBeenCalled();

    const throwRead = makeDeps({
      readOrder: vi.fn(async () => {
        throw new Error("db unreachable");
      }),
    });
    const res502 = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), throwRead);
    expect(res502.status).toBe(502);
    expect(res502.headers.get("Access-Control-Allow-Origin")).toBe("https://tienda.example.com");
  });

  it("cubre happy paths stripe/fake y códigos 204, 405, 503, 401, 400, 404, 409", async () => {
    const deps = makeDeps();
    expect((await handleCreateCheckout(new Request("https://api.test/create-checkout", { method: "OPTIONS", headers: { Origin: ALLOWED_ORIGIN } }), deps)).status).toBe(204);
    expect((await handleCreateCheckout(new Request("https://api.test/create-checkout", { method: "GET" }), deps)).status).toBe(405);
    expect((await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), makeDeps({ provider: "disabled" }))).status).toBe(503);
    expect((await handleCreateCheckout(new Request("https://api.test/create-checkout", { method: "POST", body: "{}" }), deps)).status).toBe(401);
    expect((await handleCreateCheckout(req("{bad"), deps)).status).toBe(400);
    expect((await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), makeDeps({ readOrder: vi.fn(async () => ({ data: null, error: null })) }))).status).toBe(404);
    expect((await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), makeDeps({ readOrder: vi.fn(async () => ({ data: { id: ORDER_ID, status: "PENDING", total: 10 }, error: null })) }))).status).toBe(409);

    const stripeOk = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), deps);
    expect(stripeOk.status).toBe(200);
    expect(await stripeOk.json()).toEqual({ mode: "stripe", url: "https://checkout.stripe.com/c/pay/cs_test_1" });

    const fakeOk = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), makeDeps({ provider: "fake" }));
    expect(fakeOk.status).toBe(200);
    expect(await fakeOk.json()).toEqual({ mode: "fake", result: "mark-paid" });
  });

  it("rechaza con 401 tokens inválidos/anon vía verifyUser antes de rate-limit y hace checkRate fail-closed (503)", async () => {
    const checkRate = vi.fn(async () => ({ allowed: true, error: null }));
    const readOrder = vi.fn(async () => ({ data: null, error: null }));
    const unauth = makeDeps({
      verifyUser: vi.fn(async () => ({ ok: false as const, status: 401 as const })),
      checkRate,
      readOrder,
    });
    const res401 = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), unauth);
    expect(res401.status).toBe(401);
    expect(checkRate).not.toHaveBeenCalled();
    expect(readOrder).not.toHaveBeenCalled();

    const rateErr = makeDeps({
      checkRate: vi.fn(async () => ({ allowed: false, error: { message: "rpc down" } })),
      readOrder,
    });
    const res503 = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), rateErr);
    expect(res503.status).toBe(503);
    expect(readOrder).not.toHaveBeenCalled();
  });

  it("falla cerrado con 503 si requireIpSalt es true y falta ipSalt", async () => {
    const readOrder = vi.fn(async () => ({ data: null, error: null }));
    const checkRate = vi.fn(async () => ({ allowed: true, error: null }));
    const deps = makeDeps({ requireIpSalt: true, ipSalt: "", checkRate, readOrder });

    const res = await handleCreateCheckout(req(JSON.stringify({ order_id: ORDER_ID })), deps);
    expect(res.status).toBe(503);
    expect(checkRate).not.toHaveBeenCalled();
    expect(readOrder).not.toHaveBeenCalled();
  });
});
