// Webhook de Stripe. Verifica la firma sobre el cuerpo crudo y delega en la BD, donde
// stripe_events.event_id hace que cada evento se aplique una sola vez (ADR 0011).
// Responde 2xx a lo que no hay que reintentar y 5xx solo ante fallos transitorios.

import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@23.3.0";
import { z } from "npm:zod@4";
import { json, log } from "../_shared/http.ts";

const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
// Para verificar firmas no se llama a la API: sin clave secreta basta con una de relleno.
const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") || "sk_test_verify_only", {
  httpClient: Stripe.createFetchHttpClient(),
});
const cryptoProvider = Stripe.createSubtleCryptoProvider();

const admin = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
);

const sessionSchema = z.object({
  id: z.string().min(1),
  client_reference_id: z.uuid(),
  payment_status: z.string(),
  amount_total: z.number().int().positive(),
  currency: z.string().length(3),
});

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405);
  if (!webhookSecret) {
    log("error", "webhook.misconfigured", { missing: "STRIPE_WEBHOOK_SECRET" });
    return json({ error: "NOT_CONFIGURED" }, 503);
  }

  const signature = req.headers.get("Stripe-Signature");
  if (!signature) return json({ error: "MISSING_SIGNATURE" }, 400);

  const payload = await req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(payload, signature, webhookSecret, undefined, cryptoProvider);
  } catch (error) {
    log("warn", "webhook.bad_signature", { error: error instanceof Error ? error.message : String(error) });
    return json({ error: "INVALID_SIGNATURE" }, 400);
  }

  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.expired") {
    return json({ received: true, result: "ignored" });
  }

  const parsed = sessionSchema.safeParse(event.data.object);
  if (!parsed.success) {
    // Un evento firmado pero ajeno a esta tienda: reintentarlo no lo arregla.
    log("warn", "webhook.unexpected_session", { event_id: event.id, issues: parsed.error.issues.map((i) => i.path.join(".")) });
    return json({ received: true, result: "ignored" });
  }
  const session = parsed.data;
  const base = { event_id: event.id, order_id: session.client_reference_id, session_id: session.id };

  if (event.type === "checkout.session.expired") {
    const { data: result, error } = await admin.rpc("expire_order_payment", {
      p_event_id: event.id,
      p_order_id: session.client_reference_id,
    });
    if (error) {
      log("error", "webhook.expire_failed", { ...base, error: error.message });
      return json({ error: "RETRY" }, 500);
    }
    log("info", "payment.expired", { ...base, result });
    return json({ received: true, result });
  }

  // Métodos de pago diferidos: la sesión se completa sin cobro. Este flujo solo acepta cobro inmediato.
  if (session.payment_status !== "paid") {
    log("info", "payment.not_paid", { ...base, payment_status: session.payment_status });
    return json({ received: true, result: "ignored" });
  }

  const { data: result, error } = await admin.rpc("confirm_order_payment", {
    p_event_id: event.id,
    p_order_id: session.client_reference_id,
    p_provider: "stripe",
    p_provider_ref: session.id,
    p_amount_minor: session.amount_total,
    p_currency: session.currency,
  });
  if (error) {
    log("error", "webhook.confirm_failed", { ...base, error: error.message });
    return json({ error: "RETRY" }, 500);
  }

  log(result === "mark-paid" || result === "duplicate" ? "info" : "warn", "payment.confirmed", { ...base, result });
  return json({ received: true, result });
});
