// Inicia el cobro de un pedido propio. Con Stripe devuelve la URL de Checkout; con PAYMENTS_FAKE=true
// (solo local y CI) confirma el cobro por la misma RPC que el webhook. El importe sale de la BD.
// Sin configuración válida responde 503: nunca da un pedido por pagado sin cobro.

import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@23.3.0";
import { paymentProvider } from "../../../packages/domain/src/payments.ts";
import { allowedOriginsFromEnv, createTimedFetch, log } from "../_shared/http.ts";
import { handleCreateCheckout } from "./handler.ts";
import { checkoutIdempotencyKey, checkoutSessionParams } from "./sessionParams.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const secretKey = Deno.env.get("STRIPE_SECRET_KEY")?.trim();
const provider = paymentProvider({ secretKey, fakeEnabled: Deno.env.get("PAYMENTS_FAKE") });
const storeUrl = (Deno.env.get("STORE_URL") ?? "http://localhost:5173").trim().replace(/\/$/, "");
const ipSalt = (Deno.env.get("AGENT_IP_SALT") ?? "").trim();
// Cliente de Stripe (test) con la tarjeta de prueba guardada; sin él, Checkout pide escribirla.
const demoCustomerId = Deno.env.get("STRIPE_DEMO_CUSTOMER_ID");

const envOrigins = allowedOriginsFromEnv((key) => Deno.env.get(key));
const allowedOrigins = envOrigins.length > 0 ? envOrigins : [storeUrl];

const timedFetch = createTimedFetch(10_000);
const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
  global: { fetch: timedFetch },
});
const stripe = provider === "stripe" && secretKey
  ? new Stripe(secretKey, {
    httpClient: Stripe.createFetchHttpClient(),
    timeout: 15_000,
    maxNetworkRetries: 1,
  })
  : null;

Deno.serve((req: Request) =>
  handleCreateCheckout(req, {
    provider: provider === "stripe" && !stripe ? "disabled" : provider,
    allowedOrigins,
    ipSalt,
    async checkRate(key, limit) {
      const { data, error } = await admin.rpc("telemetry_rate_ok", {
        p_truck_id: key,
        p_limit: limit,
        p_window_seconds: 60,
      });
      return { allowed: data === true, error };
    },
    async readOrder(authorization, orderId) {
      // Cliente con el JWT de la persona: la RLS solo le deja ver sus pedidos.
      const asUser = createClient(SUPABASE_URL, ANON_KEY, {
        global: { headers: { Authorization: authorization }, fetch: timedFetch },
      });
      return await asUser
        .from("orders")
        .select("id, status, total")
        .eq("id", orderId)
        .maybeSingle();
    },
    async confirmFake(orderId, amountMinor, currency) {
      return await admin.rpc("confirm_order_payment", {
        p_event_id: `fake_${orderId}`,
        p_order_id: orderId,
        p_provider: "fake",
        p_provider_ref: `fake_${orderId}`,
        p_amount_minor: amountMinor,
        p_currency: currency,
      });
    },
    async createStripeSession(orderId, amountMinor) {
      if (!stripe) throw new Error("Stripe no inicializado");
      // Misma clave de idempotencia y mismos parámetros: un doble clic devuelve la misma sesión.
      const session = await stripe.checkout.sessions.create(
        checkoutSessionParams({ orderId, amountMinor, storeUrl, demoCustomerId }),
        { idempotencyKey: checkoutIdempotencyKey(orderId) },
      );
      return { id: session.id, url: session.url };
    },
    log,
  }));
