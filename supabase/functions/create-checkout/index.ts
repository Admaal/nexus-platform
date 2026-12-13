// Inicia el cobro de un pedido propio. Con Stripe devuelve la URL de Checkout; con PAYMENTS_FAKE=true
// (solo local y CI) confirma el cobro por la misma RPC que el webhook. El importe sale de la BD.
// Sin configuración válida responde 503: nunca da un pedido por pagado sin cobro.

import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@23.3.0";
import { z } from "npm:zod@4";
import { PAYMENT_CURRENCY, paymentProvider, toMinorUnits } from "../../../packages/domain/src/payments.ts";
import { orderRef } from "../../../packages/domain/src/orderRef.ts";
import { corsHeaders, json, log } from "../_shared/http.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const secretKey = Deno.env.get("STRIPE_SECRET_KEY");
const provider = paymentProvider({ secretKey, fakeEnabled: Deno.env.get("PAYMENTS_FAKE") });
const storeUrl = (Deno.env.get("STORE_URL") ?? "http://localhost:5173").replace(/\/$/, "");

const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");
const stripe = provider === "stripe" && secretKey
  ? new Stripe(secretKey, { httpClient: Stripe.createFetchHttpClient() })
  : null;

const bodySchema = z.object({ order_id: z.uuid() });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405);
  if (provider === "disabled") {
    log("error", "checkout.disabled", { reason: "STRIPE_SECRET_KEY de test o PAYMENTS_FAKE=true" });
    return json({ error: "PAYMENTS_DISABLED" }, 503);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "AUTH_REQUIRED" }, 401);

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ error: "INVALID_BODY" }, 400);
  const orderId = parsed.data.order_id;

  // Cliente con el JWT de la persona: la RLS solo le deja ver sus pedidos.
  const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authorization } } });
  const { data: order, error } = await asUser
    .from("orders")
    .select("id, status, total")
    .eq("id", orderId)
    .maybeSingle();
  if (error) return json({ error: "ORDER_READ_FAILED" }, 502);
  if (!order) return json({ error: "ORDER_NOT_FOUND" }, 404);
  if (order.status !== "AWAITING_PAYMENT") return json({ error: "NOT_AWAITING_PAYMENT", status: order.status }, 409);

  const amountMinor = toMinorUnits(Number(order.total));

  if (provider === "fake") {
    const { data: result, error: rpcError } = await admin.rpc("confirm_order_payment", {
      p_event_id: `fake_${orderId}`,
      p_order_id: orderId,
      p_provider: "fake",
      p_provider_ref: `fake_${orderId}`,
      p_amount_minor: amountMinor,
      p_currency: PAYMENT_CURRENCY,
    });
    if (rpcError) return json({ error: rpcError.message }, 502);
    log("info", "payment.fake", { order_id: orderId, result });
    return json({ mode: "fake", result });
  }

  if (!stripe) return json({ error: "PAYMENTS_DISABLED" }, 503);

  // Misma clave de idempotencia y mismos parámetros: un doble clic devuelve la misma sesión.
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      client_reference_id: orderId,
      metadata: { order_id: orderId },
      line_items: [{
        quantity: 1,
        price_data: {
          currency: PAYMENT_CURRENCY,
          unit_amount: amountMinor,
          product_data: { name: `Pedido Nexus ${orderRef(orderId)}` },
        },
      }],
      success_url: `${storeUrl}/?paid=${orderId}`,
      cancel_url: `${storeUrl}/?cancelled=${orderId}`,
    },
    { idempotencyKey: `checkout:${orderId}` },
  );
  log("info", "checkout.created", { order_id: orderId, session_id: session.id });
  return json({ mode: "stripe", url: session.url });
});
