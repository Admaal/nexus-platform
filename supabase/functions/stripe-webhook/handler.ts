// Handler puro de stripe-webhook: sin CORS (S2S), rechaza livemode y usa schema mínimo en expired.

import { z } from "zod";
import { json, readTextWithLimit, redact } from "../_shared/http.ts";

const MAX_BODY_BYTES = 262_144; // 256 KB

const expiredSessionSchema = z.object({
  id: z.string().min(1),
  client_reference_id: z.uuid(),
});

const completedSessionSchema = z.object({
  id: z.string().min(1),
  client_reference_id: z.uuid(),
  payment_status: z.string(),
  amount_total: z.number().int().positive(),
  currency: z.string().length(3),
});

export interface VerifiedStripeEvent {
  readonly id: string;
  readonly type: string;
  readonly livemode?: boolean;
  readonly data: { readonly object: unknown };
}

export interface StripeWebhookDeps {
  readonly configured: boolean;
  verifySignature(payload: string, signature: string): Promise<VerifiedStripeEvent>;
  expireOrder(eventId: string, orderId: string): Promise<{ data: unknown; error: { message: string } | null }>;
  confirmOrder(params: {
    eventId: string;
    orderId: string;
    sessionId: string;
    amountMinor: number;
    currency: string;
  }): Promise<{ data: unknown; error: { message: string } | null }>;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

const s2s = (body: unknown, status = 200) => json(body, status, { cors: false });

export async function handleStripeWebhook(req: Request, deps: StripeWebhookDeps): Promise<Response> {
  if (req.method !== "POST") return s2s({ error: "Method Not Allowed" }, 405);
  if (!deps.configured) {
    deps.log("error", "webhook.misconfigured", { missing: "STRIPE_WEBHOOK_SECRET" });
    return s2s({ error: "NOT_CONFIGURED" }, 503);
  }

  const signature = req.headers.get("Stripe-Signature");
  if (!signature) return s2s({ error: "MISSING_SIGNATURE" }, 400);

  let raw: Awaited<ReturnType<typeof readTextWithLimit>>;
  try {
    raw = await readTextWithLimit(req, MAX_BODY_BYTES);
  } catch {
    return s2s({ error: "INVALID_BODY" }, 400);
  }
  if (!raw.ok) return s2s({ error: "PAYLOAD_TOO_LARGE" }, 413);

  let event: VerifiedStripeEvent;
  try {
    event = await deps.verifySignature(raw.text, signature);
  } catch (error) {
    deps.log("warn", "webhook.bad_signature", { error: redact(error instanceof Error ? error.message : String(error)) });
    return s2s({ error: "INVALID_SIGNATURE" }, 400);
  }

  // Este proyecto solo opera con Stripe en modo test (ADR 0011): falla cerrado si livemode no es explícitamente false.
  if (event.livemode !== false) {
    deps.log("error", "webhook.livemode_rejected", { event_id: event.id, type: event.type, livemode: event.livemode ?? null });
    return s2s({ received: true, result: "ignored" });
  }

  if (event.type === "checkout.session.expired") {
    const parsed = expiredSessionSchema.safeParse(event.data.object);
    if (!parsed.success) {
      deps.log("warn", "webhook.unexpected_session", {
        event_id: event.id,
        issues: parsed.error.issues.map((i) => i.path.join(".")),
      });
      return s2s({ received: true, result: "ignored" });
    }
    const session = parsed.data;
    const base = { event_id: event.id, order_id: session.client_reference_id, session_id: session.id };
    try {
      const { data: result, error } = await deps.expireOrder(event.id, session.client_reference_id);
      if (error) {
        deps.log("error", "webhook.expire_failed", { ...base, error: redact(error.message) });
        return s2s({ error: "RETRY" }, 500);
      }
      deps.log("info", "payment.expired", { ...base, result });
      return s2s({ received: true, result });
    } catch (error) {
      deps.log("error", "webhook.expire_failed", { ...base, error: redact(error instanceof Error ? error.message : String(error)) });
      return s2s({ error: "RETRY" }, 500);
    }
  }

  if (event.type !== "checkout.session.completed") {
    return s2s({ received: true, result: "ignored" });
  }

  const parsed = completedSessionSchema.safeParse(event.data.object);
  if (!parsed.success) {
    deps.log("warn", "webhook.unexpected_session", {
      event_id: event.id,
      issues: parsed.error.issues.map((i) => i.path.join(".")),
    });
    return s2s({ received: true, result: "ignored" });
  }
  const session = parsed.data;
  const base = { event_id: event.id, order_id: session.client_reference_id, session_id: session.id };

  // Métodos de pago diferidos: la sesión se completa sin cobro. Este flujo solo acepta cobro inmediato.
  if (session.payment_status !== "paid") {
    deps.log("info", "payment.not_paid", { ...base, payment_status: session.payment_status });
    return s2s({ received: true, result: "ignored" });
  }

  try {
    const { data: result, error } = await deps.confirmOrder({
      eventId: event.id,
      orderId: session.client_reference_id,
      sessionId: session.id,
      amountMinor: session.amount_total,
      currency: session.currency,
    });
    if (error) {
      deps.log("error", "webhook.confirm_failed", { ...base, error: redact(error.message) });
      return s2s({ error: "RETRY" }, 500);
    }

    deps.log(result === "mark-paid" || result === "duplicate" ? "info" : "warn", "payment.confirmed", { ...base, result });
    return s2s({ received: true, result });
  } catch (error) {
    deps.log("error", "webhook.confirm_failed", { ...base, error: redact(error instanceof Error ? error.message : String(error)) });
    return s2s({ error: "RETRY" }, 500);
  }
}
