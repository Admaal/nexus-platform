import { describe, expect, it, vi } from "vitest";
import { handleStripeWebhook, type StripeWebhookDeps, type VerifiedStripeEvent } from "./handler.ts";

const ORDER_ID = "11111111-2222-4333-8444-555555555555";

function req(body = "{}", signature: string | null = "t=1,v1=abc") {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (signature) headers["Stripe-Signature"] = signature;
  return new Request("https://api.test/stripe-webhook", { method: "POST", headers, body });
}

function makeDeps(event: VerifiedStripeEvent, overrides: Partial<StripeWebhookDeps> = {}): StripeWebhookDeps {
  return {
    configured: true,
    verifySignature: vi.fn(async () => event),
    expireOrder: vi.fn(async () => ({ data: "cancelled", error: null })),
    confirmOrder: vi.fn(async () => ({ data: "mark-paid", error: null })),
    log: vi.fn(),
    ...overrides,
  };
}

describe("stripe-webhook/handler", () => {
  it("rechaza eventos con livemode=true sin invocar RPCs de BD", async () => {
    const deps = makeDeps({
      id: "evt_live_1",
      type: "checkout.session.completed",
      livemode: true,
      data: {
        object: {
          id: "cs_live_1",
          client_reference_id: ORDER_ID,
          payment_status: "paid",
          amount_total: 1000,
          currency: "eur",
        },
      },
    });

    const res = await handleStripeWebhook(req(), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, result: "ignored" });
    expect(deps.confirmOrder).not.toHaveBeenCalled();
    expect(deps.expireOrder).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith("error", "webhook.livemode_rejected", expect.objectContaining({ event_id: "evt_live_1" }));
  });

  it("acepta checkout.session.expired aunque amount_total y currency sean null", async () => {
    const deps = makeDeps({
      id: "evt_exp_1",
      type: "checkout.session.expired",
      livemode: false,
      data: {
        object: {
          id: "cs_exp_1",
          client_reference_id: ORDER_ID,
          payment_status: "unpaid",
          amount_total: null,
          currency: null,
        },
      },
    });

    const res = await handleStripeWebhook(req(), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, result: "cancelled" });
    expect(deps.expireOrder).toHaveBeenCalledWith("evt_exp_1", ORDER_ID);
  });

  it("no emite cabeceras CORS y devuelve 413 si el cuerpo excede el límite", async () => {
    const deps = makeDeps({ id: "evt_1", type: "ping", livemode: false, data: { object: {} } });

    const ok = await handleStripeWebhook(req(), deps);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(ok.headers.get("Cache-Control")).toBe("no-store");

    const huge = await handleStripeWebhook(req("x".repeat(300_000)), deps);
    expect(huge.status).toBe(413);
  });

  it("cubre 405, 503, firma ausente/inválida, completed paid/unpaid y 500 RETRY", async () => {
    const baseEvent: VerifiedStripeEvent = {
      id: "evt_ok_1",
      type: "checkout.session.completed",
      livemode: false,
      data: {
        object: {
          id: "cs_ok_1",
          client_reference_id: ORDER_ID,
          payment_status: "paid",
          amount_total: 2500,
          currency: "eur",
        },
      },
    };
    const deps = makeDeps(baseEvent);
    expect((await handleStripeWebhook(new Request("https://api.test/stripe-webhook", { method: "GET" }), deps)).status).toBe(405);
    expect((await handleStripeWebhook(req(), makeDeps(baseEvent, { configured: false }))).status).toBe(503);
    expect((await handleStripeWebhook(req("{}", null), deps)).status).toBe(400);
    expect((await handleStripeWebhook(req(), makeDeps(baseEvent, { verifySignature: vi.fn(async () => { throw new Error("bad sig"); }) }))).status).toBe(400);

    const ok = await handleStripeWebhook(req(), deps);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ received: true, result: "mark-paid" });

    const retry = await handleStripeWebhook(req(), makeDeps(baseEvent, { confirmOrder: vi.fn(async () => ({ data: null, error: { message: "deadlock" } })) }));
    expect(retry.status).toBe(500);
    expect(await retry.json()).toEqual({ error: "RETRY" });
  });

  it("falla cerrado e ignora eventos donde livemode no es explícitamente false", async () => {
    const deps = makeDeps({
      id: "evt_no_live_flag",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          client_reference_id: ORDER_ID,
          payment_status: "paid",
          amount_total: 2500,
          currency: "eur",
        },
      },
    });
    const res = await handleStripeWebhook(req(), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, result: "ignored" });
    expect(deps.confirmOrder).not.toHaveBeenCalled();
  });
});
