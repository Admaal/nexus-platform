// Handler puro de create-checkout: valida, limita tamaño, protege Stripe con try/catch y oculta errores internos.

import { z } from "zod";
import { PAYMENT_CURRENCY, type paymentProvider, toMinorUnits } from "../../../packages/domain/src/payments.ts";
import { json, preflight, readTextWithLimit } from "../_shared/http.ts";

const MAX_BODY_BYTES = 4_096;
const bodySchema = z.object({ order_id: z.uuid() });

export interface OrderSummaryRow {
  readonly id: string;
  readonly status: string;
  readonly total: number | string;
}

export interface CreateCheckoutDeps {
  readonly provider: ReturnType<typeof paymentProvider>;
  readonly allowedOrigins: readonly string[];
  readOrder(authorization: string, orderId: string): Promise<{ data: OrderSummaryRow | null; error: { message: string } | null }>;
  confirmFake(orderId: string, amountMinor: number, currency: string): Promise<{ data: unknown; error: { message: string } | null }>;
  createStripeSession(orderId: string, amountMinor: number): Promise<{ id: string; url: string | null }>;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

export async function handleCreateCheckout(req: Request, deps: CreateCheckoutDeps): Promise<Response> {
  const corsOpts = { req, allowedOrigins: deps.allowedOrigins };

  if (req.method === "OPTIONS") return preflight(req, deps.allowedOrigins);
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, corsOpts);
  if (deps.provider === "disabled") {
    deps.log("error", "checkout.disabled", { reason: "STRIPE_SECRET_KEY de test o PAYMENTS_FAKE=true" });
    return json({ error: "PAYMENTS_DISABLED" }, 503, corsOpts);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "AUTH_REQUIRED" }, 401, corsOpts);

  const raw = await readTextWithLimit(req, MAX_BODY_BYTES);
  if (!raw.ok) return json({ error: "PAYLOAD_TOO_LARGE" }, 413, corsOpts);

  let parsedJson: unknown = null;
  try {
    parsedJson = JSON.parse(raw.text);
  } catch {
    return json({ error: "INVALID_BODY" }, 400, corsOpts);
  }

  const parsed = bodySchema.safeParse(parsedJson);
  if (!parsed.success) return json({ error: "INVALID_BODY" }, 400, corsOpts);
  const orderId = parsed.data.order_id;

  const { data: order, error } = await deps.readOrder(authorization, orderId);
  if (error) {
    deps.log("error", "checkout.order_read_failed", { order_id: orderId, error: error.message });
    return json({ error: "ORDER_READ_FAILED" }, 502, corsOpts);
  }
  if (!order) return json({ error: "ORDER_NOT_FOUND" }, 404, corsOpts);
  if (order.status !== "AWAITING_PAYMENT") {
    return json({ error: "NOT_AWAITING_PAYMENT", status: order.status }, 409, corsOpts);
  }

  let amountMinor: number;
  try {
    amountMinor = toMinorUnits(Number(order.total));
  } catch (err) {
    deps.log("error", "checkout.invalid_total", {
      order_id: orderId,
      error: err instanceof Error ? err.message : String(err),
    });
    return json({ error: "CHECKOUT_FAILED" }, 502, corsOpts);
  }

  if (deps.provider === "fake") {
    const { data: result, error: rpcError } = await deps.confirmFake(orderId, amountMinor, PAYMENT_CURRENCY);
    if (rpcError) {
      deps.log("error", "payment.fake_failed", { order_id: orderId, error: rpcError.message });
      return json({ error: "PAYMENT_FAILED" }, 502, corsOpts);
    }
    deps.log("info", "payment.fake", { order_id: orderId, result });
    return json({ mode: "fake", result }, 200, corsOpts);
  }

  try {
    const session = await deps.createStripeSession(orderId, amountMinor);
    if (!session.url) {
      deps.log("error", "checkout.missing_url", { order_id: orderId, session_id: session.id });
      return json({ error: "CHECKOUT_FAILED" }, 502, corsOpts);
    }
    deps.log("info", "checkout.created", { order_id: orderId, session_id: session.id });
    return json({ mode: "stripe", url: session.url }, 200, corsOpts);
  } catch (err) {
    deps.log("error", "checkout.stripe_failed", {
      order_id: orderId,
      error: err instanceof Error ? err.message : String(err),
    });
    return json({ error: "CHECKOUT_FAILED" }, 502, corsOpts);
  }
}
