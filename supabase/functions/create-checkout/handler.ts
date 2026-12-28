// Handler puro de create-checkout: valida usuario, limita tamaño, rate limit fail-closed y oculta errores internos.

import { z } from "zod";
import { PAYMENT_CURRENCY, type paymentProvider, toMinorUnits } from "../../../packages/domain/src/payments.ts";
import { clientIp, json, preflight, readJsonWithLimit, redact, sha256Hex } from "../_shared/http.ts";

const MAX_BODY_BYTES = 4_096;
const CHECKOUT_RATE_LIMIT_PER_MINUTE = 30;
const bodySchema = z.object({ order_id: z.uuid() });

export interface OrderSummaryRow {
  readonly id: string;
  readonly status: string;
  readonly total: number | string;
}

export type VerifyCheckoutUserResult =
  | { readonly ok: true; readonly userId: string }
  | { readonly ok: false; readonly status: 401 }
  | { readonly ok: false; readonly status: 503; readonly error?: string };

export interface CreateCheckoutDeps {
  readonly provider: ReturnType<typeof paymentProvider>;
  readonly allowedOrigins: readonly string[];
  readonly ipSalt?: string;
  readonly requireIpSalt?: boolean;
  verifyUser?(authorization: string): Promise<VerifyCheckoutUserResult>;
  checkRate?(key: string, limit: number): Promise<{ allowed: boolean; error: { message: string } | null }>;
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

  const salt = deps.ipSalt?.trim() ?? "";
  if (deps.requireIpSalt && !salt) {
    deps.log("error", "checkout.missing_ip_salt");
    return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503, corsOpts);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "AUTH_REQUIRED" }, 401, corsOpts);

  if (deps.verifyUser) {
    try {
      const verified = await deps.verifyUser(authorization);
      if (!verified.ok) {
        if (verified.status === 503) {
          deps.log("error", "checkout.auth_unavailable", { error: redact(verified.error ?? "auth_unavailable") });
          return json({ error: "AUTH_UNAVAILABLE" }, 503, corsOpts);
        }
        return json({ error: "AUTH_REQUIRED" }, 401, corsOpts);
      }
    } catch (err) {
      deps.log("error", "checkout.auth_unavailable", { error: redact(err instanceof Error ? err.message : String(err)) });
      return json({ error: "AUTH_UNAVAILABLE" }, 503, corsOpts);
    }
  }

  const parsed = await readJsonWithLimit(req, MAX_BODY_BYTES, bodySchema);
  if (!parsed.ok) {
    return json({ error: parsed.status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_BODY" }, parsed.status, corsOpts);
  }
  const orderId = parsed.data.order_id;

  if (deps.checkRate) {
    try {
      const ip = clientIp(req.headers);
      const key = ip ? `checkout:${await sha256Hex(salt ? `${salt}:${ip}` : ip)}` : "checkout:unknown";
      const { allowed, error: rateErr } = await deps.checkRate(key, CHECKOUT_RATE_LIMIT_PER_MINUTE);
      if (rateErr) {
        deps.log("error", "checkout.rate_check_failed", { error: redact(rateErr.message) });
        return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503, corsOpts);
      }
      if (!allowed) {
        return json({ error: "RATE_LIMITED" }, 429, { ...corsOpts, headers: { "Retry-After": "60" } });
      }
    } catch (err) {
      deps.log("error", "checkout.rate_check_failed", { error: redact(err instanceof Error ? err.message : String(err)) });
      return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503, corsOpts);
    }
  }

  let order: OrderSummaryRow | null;
  try {
    const res = await deps.readOrder(authorization, orderId);
    if (res.error) {
      deps.log("error", "checkout.order_read_failed", { order_id: orderId, error: redact(res.error.message) });
      return json({ error: "ORDER_READ_FAILED" }, 502, corsOpts);
    }
    order = res.data;
  } catch (err) {
    deps.log("error", "checkout.order_read_failed", {
      order_id: orderId,
      error: redact(err instanceof Error ? err.message : String(err)),
    });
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
      error: redact(err instanceof Error ? err.message : String(err)),
    });
    return json({ error: "CHECKOUT_FAILED" }, 502, corsOpts);
  }

  if (deps.provider === "fake") {
    try {
      const { data: result, error: rpcError } = await deps.confirmFake(orderId, amountMinor, PAYMENT_CURRENCY);
      if (rpcError) {
        deps.log("error", "payment.fake_failed", { order_id: orderId, error: redact(rpcError.message) });
        return json({ error: "PAYMENT_FAILED" }, 502, corsOpts);
      }
      deps.log("info", "payment.fake", { order_id: orderId, result });
      return json({ mode: "fake", result }, 200, corsOpts);
    } catch (err) {
      deps.log("error", "payment.fake_failed", {
        order_id: orderId,
        error: redact(err instanceof Error ? err.message : String(err)),
      });
      return json({ error: "PAYMENT_FAILED" }, 502, corsOpts);
    }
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
      error: redact(err instanceof Error ? err.message : String(err)),
    });
    return json({ error: "CHECKOUT_FAILED" }, 502, corsOpts);
  }
}
