// Reembolsos con Stripe (ADR 0012). Sin dependencias npm: el cliente se inyecta y se prueba con Vitest.
import { parseTraceparent } from "../../../packages/domain/src/traceparent.ts";
import { errorFromStatus, StepError } from "./errors.ts";

/** Lo mínimo de Stripe que necesita el reembolso: inyectable para no depender de la red. */
export interface StripeRefundClient {
  checkout: { sessions: { retrieve(id: string): Promise<{ payment_intent: string | { id: string } | null }> } };
  refunds: {
    create(
      params: { payment_intent: string; amount: number; metadata: Record<string, string> },
      options: { idempotencyKey: string },
    ): Promise<{ id: string; status: string | null }>;
    retrieve(id: string): Promise<{ id: string; status: string | null }>;
  };
}

export interface RefundToExecute {
  id: string;
  order_id: string;
  amount_minor: number;
  reason: string;
  provider_ref: string;
  traceparent?: string;
}

/** Errores de Stripe: por código HTTP/error; sin código (red, timeout) o concurrencia/rate-limit se reintenta. */
export function stripeError(context: string, error: unknown): StepError {
  const errObj = error as { statusCode?: unknown; code?: unknown; type?: unknown } | null | undefined;
  const status = Number(errObj?.statusCode);
  const code = typeof errObj?.code === "string" ? errObj.code : "";
  const type = typeof errObj?.type === "string" ? errObj.type : "";
  const detail = error instanceof Error ? error.message : String(error);
  if (
    status === 409 ||
    code === "lock_timeout" ||
    code === "rate_limit" ||
    type === "StripeRateLimitError" ||
    type === "StripeConnectionError"
  ) {
    return new StepError(`${context}: ${detail}`, "transient");
  }
  return Number.isFinite(status) && status > 0
    ? errorFromStatus(context, status, detail)
    : new StepError(`${context}: ${detail}`, "transient");
}

/**
 * Devuelve el cobro en Stripe. La clave refund:<id> hace que un reintento del worker
 * (o dos entregas del mismo mensaje) creen un único reembolso.
 */
export async function refundWithStripe(stripe: StripeRefundClient, refund: RefundToExecute): Promise<string> {
  let paymentIntent: string;
  try {
    const session = await stripe.checkout.sessions.retrieve(refund.provider_ref);
    const pi = session.payment_intent;
    if (!pi) throw new StepError(`Sesión ${refund.provider_ref} sin payment_intent`, "permanent");
    paymentIntent = typeof pi === "string" ? pi : pi.id;
  } catch (error) {
    if (error instanceof StepError) throw error;
    throw stripeError("Leer sesión de Checkout", error);
  }

  const parsedTrace = parseTraceparent(refund.traceparent);
  try {
    const created = await stripe.refunds.create(
      {
        payment_intent: paymentIntent,
        amount: refund.amount_minor,
        metadata: {
          refund_id: refund.id,
          order_id: refund.order_id,
          reason: refund.reason,
          ...(parsedTrace ? { trace_id: parsedTrace.traceId } : {}),
        },
      },
      { idempotencyKey: `refund:${refund.id}` },
    );
    // Stripe cachea 24 h la respuesta original de create() por idempotencyKey: si devuelve pending, consultamos el estado vivo.
    const resolved = created.status === "pending"
      ? await stripe.refunds.retrieve(created.id)
      : created;
    if (resolved.status === "failed" || resolved.status === "canceled" || resolved.status === "requires_action") {
      throw new StepError(`Stripe rechazó el reembolso ${resolved.id}: ${resolved.status}`, "permanent");
    }
    if (resolved.status === "succeeded") {
      return resolved.id;
    }
    throw new StepError(`Reembolso ${resolved.id} sin confirmar en Stripe (${resolved.status ?? "sin estado"})`, "transient");
  } catch (error) {
    if (error instanceof StepError) throw error;
    throw stripeError("Crear reembolso", error);
  }
}
