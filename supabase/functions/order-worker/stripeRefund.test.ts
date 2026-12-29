import { describe, expect, it, vi } from "vitest";
import { StepError } from "./errors.ts";
import { refundWithStripe, type StripeRefundClient } from "./stripeRefund.ts";

const refund = { id: "rf_1", order_id: "o_1", amount_minor: 34999, reason: "USER_CANCELLED", provider_ref: "cs_test_1" };

function fakeStripe(overrides: {
  retrieve?: StripeRefundClient["checkout"]["sessions"]["retrieve"];
  create?: StripeRefundClient["refunds"]["create"];
  retrieveRefund?: StripeRefundClient["refunds"]["retrieve"];
} = {}) {
  const retrieve = vi.fn(overrides.retrieve ?? (() => Promise.resolve({ payment_intent: "pi_1" })));
  const create = vi.fn(overrides.create ?? (() => Promise.resolve({ id: "re_1", status: "succeeded" })));
  const retrieveRefund = vi.fn(overrides.retrieveRefund ?? ((id: string) => Promise.resolve({ id, status: "succeeded" })));
  return {
    client: {
      checkout: { sessions: { retrieve } },
      refunds: { create, retrieve: retrieveRefund },
    } satisfies StripeRefundClient,
    retrieve,
    create,
    retrieveRefund,
  };
}

async function failure(promise: Promise<unknown>): Promise<StepError> {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(StepError);
  return error as StepError;
}

describe("refundWithStripe", () => {
  it("devuelve el importe guardado del cobro de esa sesión, con clave de idempotencia por reembolso", async () => {
    const stripe = fakeStripe();

    await expect(refundWithStripe(stripe.client, refund)).resolves.toBe("re_1");

    expect(stripe.retrieve).toHaveBeenCalledWith("cs_test_1");
    expect(stripe.create).toHaveBeenCalledWith(
      { payment_intent: "pi_1", amount: 34999, metadata: { refund_id: "rf_1", order_id: "o_1", reason: "USER_CANCELLED" } },
      { idempotencyKey: "refund:rf_1" },
    );
  });

  it("dos ejecuciones del mismo reembolso usan la misma clave", async () => {
    const stripe = fakeStripe();

    await refundWithStripe(stripe.client, refund);
    await refundWithStripe(stripe.client, refund);

    const keys = stripe.create.mock.calls.map((call) => call[1].idempotencyKey);
    expect(keys).toEqual(["refund:rf_1", "refund:rf_1"]);
  });

  it("acepta el payment_intent expandido", async () => {
    const stripe = fakeStripe({ retrieve: () => Promise.resolve({ payment_intent: { id: "pi_2" } }) });

    await refundWithStripe(stripe.client, refund);

    expect(stripe.create.mock.calls[0]?.[0].payment_intent).toBe("pi_2");
  });

  it("una sesión sin cobro es un error permanente y no reembolsa", async () => {
    const stripe = fakeStripe({ retrieve: () => Promise.resolve({ payment_intent: null }) });

    expect((await failure(refundWithStripe(stripe.client, refund))).errorClass).toBe("permanent");
    expect(stripe.create).not.toHaveBeenCalled();
  });

  it.each([
    [429, "transient"],
    [503, "transient"],
    [400, "permanent"],
    [404, "permanent"],
  ])("un HTTP %i de Stripe es %s", async (statusCode, errorClass) => {
    const stripe = fakeStripe({ create: () => Promise.reject(Object.assign(new Error("stripe"), { statusCode })) });

    expect((await failure(refundWithStripe(stripe.client, refund))).errorClass).toBe(errorClass);
  });

  it("un fallo de red sin código se reintenta", async () => {
    const stripe = fakeStripe({ retrieve: () => Promise.reject(new Error("ECONNRESET")) });

    expect((await failure(refundWithStripe(stripe.client, refund))).errorClass).toBe("transient");
  });

  it.each(["failed", "canceled", "requires_action"])("un reembolso %s en Stripe va a la DLQ", async (status) => {
    const stripe = fakeStripe({ create: () => Promise.resolve({ id: "re_x", status }) });

    expect((await failure(refundWithStripe(stripe.client, refund))).errorClass).toBe("permanent");
  });

  it("un reembolso pending consulta el estado vivo con refunds.retrieve y se resuelve si ya succeeded, falla si failed o reintenta si sigue pending", async () => {
    const resolved = fakeStripe({
      create: () => Promise.resolve({ id: "re_p", status: "pending" }),
      retrieveRefund: () => Promise.resolve({ id: "re_p", status: "succeeded" }),
    });
    await expect(refundWithStripe(resolved.client, refund)).resolves.toBe("re_p");
    expect(resolved.retrieveRefund).toHaveBeenCalledWith("re_p");

    const stillPending = fakeStripe({
      create: () => Promise.resolve({ id: "re_p2", status: "pending" }),
      retrieveRefund: () => Promise.resolve({ id: "re_p2", status: "pending" }),
    });
    expect((await failure(refundWithStripe(stillPending.client, refund))).errorClass).toBe("transient");

    const failedLater = fakeStripe({
      create: () => Promise.resolve({ id: "re_p3", status: "pending" }),
      retrieveRefund: () => Promise.resolve({ id: "re_p3", status: "failed" }),
    });
    expect((await failure(refundWithStripe(failedLater.client, refund))).errorClass).toBe("permanent");
  });

  it.each([null, "unknown_status"])(
    "EF-A2: falla cerrado (transient) si Stripe devuelve status %s sin confirmar succeeded",
    async (status) => {
      const fromCreate = fakeStripe({ create: () => Promise.resolve({ id: "re_null", status }) });
      expect((await failure(refundWithStripe(fromCreate.client, refund))).errorClass).toBe("transient");

      const fromRetrieve = fakeStripe({
        create: () => Promise.resolve({ id: "re_p_null", status: "pending" }),
        retrieveRefund: () => Promise.resolve({ id: "re_p_null", status }),
      });
      expect((await failure(refundWithStripe(fromRetrieve.client, refund))).errorClass).toBe("transient");
    },
  );

  it.each([
    { label: "HTTP 409 lock_timeout", extra: { statusCode: 409, code: "lock_timeout" } },
    { label: "HTTP 409 genérico", extra: { statusCode: 409 } },
    { label: "HTTP 400 rate_limit", extra: { statusCode: 400, code: "rate_limit" } },
    { label: "StripeRateLimitError", extra: { statusCode: 400, type: "StripeRateLimitError" } },
    { label: "StripeConnectionError", extra: { statusCode: 400, type: "StripeConnectionError" } },
  ])("EF-M1: clasifica $label como error transitorio", async ({ extra }) => {
    const stripe = fakeStripe({
      create: () => Promise.reject(Object.assign(new Error("stripe transient"), extra)),
    });
    expect((await failure(refundWithStripe(stripe.client, refund))).errorClass).toBe("transient");
  });

  it("si llega traceparent válido, añade trace_id a metadata y mantiene idempotencyKey en reintentos", async () => {
    const stripe = fakeStripe();
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    await refundWithStripe(stripe.client, { ...refund, traceparent });
    await refundWithStripe(stripe.client, { ...refund, traceparent });

    expect(stripe.create).toHaveBeenNthCalledWith(
      1,
      {
        payment_intent: "pi_1",
        amount: 34999,
        metadata: {
          refund_id: "rf_1",
          order_id: "o_1",
          reason: "USER_CANCELLED",
          trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        },
      },
      { idempotencyKey: "refund:rf_1" },
    );
    expect(stripe.create.mock.calls.map((c) => c[1].idempotencyKey)).toEqual(["refund:rf_1", "refund:rf_1"]);
  });
});
