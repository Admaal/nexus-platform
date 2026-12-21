// Webhook de Stripe. Verifica la firma sobre el cuerpo crudo y delega en la BD, donde
// stripe_events.event_id hace que cada evento se aplique una sola vez (ADR 0011).
// Responde 2xx a lo que no hay que reintentar y 5xx solo ante fallos transitorios.

import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@23.3.0";
import { createTimedFetch, log } from "../_shared/http.ts";
import { handleStripeWebhook } from "./handler.ts";

const WEBHOOK_TOLERANCE_SECONDS = 300;
const webhookSecret = (Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "").trim();
// Para verificar firmas no se llama a la API: no hace falta leer STRIPE_SECRET_KEY.
const stripe = new Stripe("sk_test_verify_only", {
  httpClient: Stripe.createFetchHttpClient(),
});
const cryptoProvider = Stripe.createSubtleCryptoProvider();

const admin = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  { global: { fetch: createTimedFetch(10_000) } },
);

Deno.serve((req: Request) =>
  handleStripeWebhook(req, {
    configured: webhookSecret !== "",
    verifySignature: (payload, signature) =>
      stripe.webhooks.constructEventAsync(payload, signature, webhookSecret, WEBHOOK_TOLERANCE_SECONDS, cryptoProvider),
    async expireOrder(eventId, orderId) {
      const { data, error } = await admin.rpc("expire_order_payment", {
        p_event_id: eventId,
        p_order_id: orderId,
      });
      return { data, error };
    },
    async confirmOrder({ eventId, orderId, sessionId, amountMinor, currency }) {
      const { data, error } = await admin.rpc("confirm_order_payment", {
        p_event_id: eventId,
        p_order_id: orderId,
        p_provider: "stripe",
        p_provider_ref: sessionId,
        p_amount_minor: amountMinor,
        p_currency: currency,
      });
      return { data, error };
    },
    log,
  }));
