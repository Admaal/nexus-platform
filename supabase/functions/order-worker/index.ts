// Worker de pedidos: consume order_events (pgmq), ejecuta los pasos de forma idempotente
// (factura -> email -> envío), reintenta con backoff y manda a la DLQ lo irrecuperable.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@23.3.0";
import {
  decideOnFailure,
  type ErrorClass,
  type OrderStep,
  pendingSteps,
} from "../../../packages/domain/src/events.ts";
import { paymentProvider } from "../../../packages/domain/src/payments.ts";
import { refundRoute } from "../../../packages/domain/src/refunds.ts";
import {
  buildOrderEmail,
  createMailer,
  errorFromStatus,
  type Mailer,
  type OrderRecord,
  refundWithStripe,
  renderInvoicePdf,
  shortRef,
  StepError,
  type StripeRefundClient,
} from "./adapters.ts";
import type { Context } from "@opentelemetry/api";
import { otlpConfig, startWorkerTelemetry } from "./telemetry.ts";

const MAX_ATTEMPTS = Number(Deno.env.get("ORDER_MAX_ATTEMPTS") ?? "5");
const BATCH_SIZE = 5;
const VISIBILITY_SECONDS = 60;
const TIME_BUDGET_MS = 50_000;
const INVOICE_LINK_TTL_SECONDS = 60 * 60 * 24 * 7;
const PURGE_BATCH_SIZE = 50; // las rutas viajan en la URL del DELETE

const workerSecret = Deno.env.get("ORDER_WORKER_SECRET") ?? "";
const fleetTrackingUrl = (Deno.env.get("FLEET_TRACKING_URL") ?? "http://localhost:5174").replace(/\/$/, "");

const supabase: SupabaseClient = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
);
const mailer: Mailer = createMailer((key) => Deno.env.get(key));

// El proveedor configurado decide si se puede devolver un cobro de Stripe (refundRoute).
const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
const configuredProvider = paymentProvider({ secretKey: stripeKey, fakeEnabled: Deno.env.get("PAYMENTS_FAKE") });
const stripe: StripeRefundClient | null = configuredProvider === "stripe" && stripeKey
  ? (new Stripe(stripeKey, { httpClient: Stripe.createFetchHttpClient() }) as unknown as StripeRefundClient)
  : null;

const otlp = otlpConfig((key) => Deno.env.get(key));
const otel = otlp ? startWorkerTelemetry(otlp, (msg, fields) => log("warn", msg, fields)) : null;
const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil(promise: Promise<unknown>): void } }).EdgeRuntime;

interface QueueMessage {
  msg_id: number;
  read_ct: number;
  payload: { event_id: string; type: string; order_id: string; correlation_id: string; refund_id?: string; traceparent?: string };
}

function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level, msg, ...fields }));
}

function storageErrorClass(error: { status?: number; statusCode?: string | number }): ErrorClass {
  const status = Number(error.status ?? error.statusCode);
  return Number.isFinite(status) ? errorFromStatus("storage", status).errorClass : "transient";
}

// ---------- Pasos (cada uno idempotente) ----------
async function stepInvoice(order: OrderRecord): Promise<void> {
  const path = `${order.user_id}/${order.id}.pdf`;
  const pdf = await renderInvoicePdf(order);

  const { error: uploadError } = await supabase.storage
    .from("invoices")
    .upload(path, pdf, { contentType: "application/pdf", upsert: true });
  if (uploadError) {
    throw new StepError(`Subida de factura: ${uploadError.message}`, storageErrorClass(uploadError as never));
  }

  const { error } = await supabase.from("orders").update({ invoice_path: path }).eq("id", order.id);
  if (error) throw new StepError(`Registrar factura: ${error.message}`, "transient");
}

async function stepEmail(order: OrderRecord): Promise<void> {
  const path = `${order.user_id}/${order.id}.pdf`;
  const { data, error } = await supabase.storage.from("invoices").createSignedUrl(path, INVOICE_LINK_TTL_SECONDS);
  if (error || !data?.signedUrl) {
    throw new StepError(`Firmar URL de factura: ${error?.message ?? "sin URL"}`, "transient");
  }

  await mailer.send(
    order.customer_email,
    `Factura de tu pedido #${order.id.split("-")[0]?.toUpperCase() ?? order.id}`,
    buildOrderEmail(order, data.signedUrl, `${fleetTrackingUrl}/?tracking_id=${order.id}`),
  );
}

async function stepShipment(order: OrderRecord): Promise<void> {
  // Solo desde PENDING: un envío cancelado (o ya en camino) no se toca.
  const { error } = await supabase
    .from("shipments")
    .update({ status: "IN_TRANSIT" })
    .eq("order_id", order.id)
    .eq("status", "PENDING");
  if (error) throw new StepError(`Actualizar envío: ${error.message}`, "transient");
}

const STEP_HANDLERS: Record<OrderStep, (order: OrderRecord) => Promise<void>> = {
  invoice: stepInvoice,
  email: stepEmail,
  shipment: stepShipment,
};

// ---------- Procesado de un mensaje ----------
async function processOrder(orderId: string, correlationId: string): Promise<void> {
  const { data: order, error } = await supabase.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (error) throw new StepError(`Leer pedido: ${error.message}`, "transient");
  if (!order) throw new StepError("Pedido inexistente", "permanent");

  const record = order as OrderRecord;
  if (record.status === "COMPLETED") return;

  await supabase.from("orders").update({ status: "PROCESSING" }).eq("id", orderId).eq("status", "PENDING");

  const { data: doneRows, error: stepsError } = await supabase
    .from("order_event_steps")
    .select("step")
    .eq("order_id", orderId);
  if (stepsError) throw new StepError(`Leer pasos: ${stepsError.message}`, "transient");

  const done = (doneRows ?? []).map((r: { step: string }) => r.step as OrderStep);

  for (const step of pendingSteps(done)) {
    // Una cancelación puede llegar entre pasos: se relee el estado y se para.
    if (!(await stillProcessing(orderId))) {
      log("info", "order.stopped", { correlation_id: correlationId, order_id: orderId, step });
      return;
    }
    await STEP_HANDLERS[step](record);
    // on conflict do nothing: si otra entrega concurrente ya lo registró, no pasa nada.
    const { error: markError } = await supabase
      .from("order_event_steps")
      .upsert({ order_id: orderId, step }, { onConflict: "order_id,step", ignoreDuplicates: true });
    if (markError) throw new StepError(`Registrar paso ${step}: ${markError.message}`, "transient");
    log("info", "step.done", { correlation_id: correlationId, order_id: orderId, step });
  }

  const { error: completeError } = await supabase
    .from("orders")
    .update({ status: "COMPLETED", failure_reason: null })
    .eq("id", orderId)
    .in("status", ["PENDING", "PROCESSING"]);
  if (completeError) throw new StepError(`Completar pedido: ${completeError.message}`, "transient");
}

async function stillProcessing(orderId: string): Promise<boolean> {
  const { data, error } = await supabase.from("orders").select("status").eq("id", orderId).maybeSingle();
  if (error) throw new StepError(`Releer pedido: ${error.message}`, "transient");
  return data?.status === "PENDING" || data?.status === "PROCESSING";
}

// ---------- Reembolso ----------
async function processRefund(
  refundId: string | undefined,
  correlationId: string,
  traceparent?: string,
  spanCtx?: Context,
): Promise<void> {
  if (!refundId) throw new StepError("refund.requested sin refund_id", "permanent");

  const { data, error } = await supabase
    .from("refunds")
    .select("id, order_id, amount_minor, reason, status, payments(provider, provider_ref)")
    .eq("id", refundId)
    .maybeSingle();
  if (error) throw new StepError(`Leer reembolso: ${error.message}`, "transient");
  if (!data) throw new StepError("Reembolso inexistente", "permanent");

  const row = data as unknown as {
    id: string;
    order_id: string;
    amount_minor: number;
    reason: string;
    status: string;
    payments: { provider: string; provider_ref: string } | null;
  };
  if (row.status === "succeeded") return;
  if (!row.payments) throw new StepError("Reembolso sin cobro", "permanent");

  const route = refundRoute({ paymentProvider: row.payments.provider, configured: configuredProvider });
  if (route === "misconfigured") {
    throw new StepError(`No se puede devolver un cobro ${row.payments.provider} con el proveedor ${configuredProvider}`, "permanent");
  }

  const executeProviderRefund = () =>
    route === "stripe" && stripe
      ? refundWithStripe(stripe, { ...row, provider_ref: row.payments!.provider_ref, ...(traceparent ? { traceparent } : {}) })
      : Promise.resolve(`fake_re_${row.id}`);
  const providerRefundId = otel && spanCtx
    ? await otel.withStripeRefundSpan(spanCtx, { refundId: row.id, route: route === "stripe" && stripe ? "stripe" : "fake" }, executeProviderRefund)
    : await executeProviderRefund();

  const { data: result, error: completeError } = await supabase.rpc("complete_refund", {
    p_refund_id: row.id,
    p_provider_refund_id: providerRefundId,
  });
  if (completeError) throw new StepError(`Completar reembolso: ${completeError.message}`, "transient");
  log("info", "refund.completed", {
    correlation_id: correlationId,
    order_id: row.order_id,
    refund_id: row.id,
    reason: row.reason,
    result,
  });
}

async function handleMessage(msg: QueueMessage): Promise<"ack" | "retry" | "dead-letter"> {
  const { order_id: orderId, correlation_id: correlationId, type } = msg.payload;
  const base = { correlation_id: correlationId, order_id: orderId, attempt: msg.read_ct, type };

  try {
    if (type === "refund.requested") {
      if (otel) {
        await otel.withRefundSpan(
          { traceparent: msg.payload.traceparent, refundId: msg.payload.refund_id, orderRef: shortRef(orderId), attempt: msg.read_ct },
          (ctx) => processRefund(msg.payload.refund_id, correlationId, msg.payload.traceparent, ctx),
        );
      } else {
        await processRefund(msg.payload.refund_id, correlationId, msg.payload.traceparent);
      }
    } else {
      await processOrder(orderId, correlationId);
    }
    await supabase.rpc("worker_ack_event", { p_msg_id: msg.msg_id });
    log("info", type === "refund.requested" ? "refund.acked" : "order.completed", base);
    return "ack";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorClass: ErrorClass = error instanceof StepError ? error.errorClass : "transient";
    const decision = decideOnFailure({ readCount: msg.read_ct, maxAttempts: MAX_ATTEMPTS, errorClass });

    if (decision.action === "retry") {
      await supabase.rpc("worker_retry_event", { p_msg_id: msg.msg_id, p_delay_seconds: decision.delaySeconds });
      log("warn", "order.retry", { ...base, error: message, error_class: errorClass, delay_seconds: decision.delaySeconds });
      return "retry";
    }

    await supabase.rpc("worker_dead_letter", {
      p_msg_id: msg.msg_id,
      p_payload: msg.payload,
      p_reason: decision.reason,
      p_error: message,
    });
    log("error", "order.dead_letter", { ...base, error: message, error_class: errorClass, reason: decision.reason });
    return "dead-letter";
  }
}

// ---------- Retención ----------
/** Borra de Storage las facturas de pedidos purgados (SQL no puede). Si falla, quedan anotadas. */
async function purgeInvoices(): Promise<number> {
  const { data, error } = await supabase.from("invoice_purge_queue").select("path").limit(PURGE_BATCH_SIZE);
  if (error) {
    log("warn", "purge.read_failed", { error: error.message });
    return 0;
  }
  const paths = (data ?? []).map((r: { path: string }) => r.path);
  if (paths.length === 0) return 0;

  const { error: removeError } = await supabase.storage.from("invoices").remove(paths);
  if (removeError) {
    log("warn", "purge.remove_failed", { error: removeError.message });
    return 0;
  }
  const { error: deleteError } = await supabase.from("invoice_purge_queue").delete().in("path", paths);
  if (deleteError) {
    log("warn", "purge.ack_failed", { error: deleteError.message });
    return 0;
  }
  return paths.length;
}

// ---------- HTTP ----------
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405);
  if (!workerSecret || req.headers.get("X-API-Key") !== workerSecret) return json({ error: "Unauthorized" }, 401);

  const started = Date.now();
  const totals = { ack: 0, retry: 0, "dead-letter": 0 };

  while (Date.now() - started < TIME_BUDGET_MS) {
    const { data, error } = await supabase.rpc("worker_read_events", {
      p_qty: BATCH_SIZE,
      p_visibility_seconds: VISIBILITY_SECONDS,
    });
    if (error) {
      log("error", "queue.read_failed", { error: error.message });
      return json({ error: error.message, ...totals }, 502);
    }

    const messages = (data ?? []) as QueueMessage[];
    if (messages.length === 0) break;

    for (const msg of messages) totals[await handleMessage(msg)]++;
  }

  const purged = await purgeInvoices();
  if (otel) {
    const flush = otel.flush();
    if (edgeRuntime) edgeRuntime.waitUntil(flush);
  }

  return json({ success: true, ...totals, purged });
});
