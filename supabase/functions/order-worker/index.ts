// Worker de pedidos: consume order_events (pgmq), ejecuta los pasos de forma idempotente
// (factura -> email -> envío), reintenta con backoff y manda a la DLQ lo irrecuperable.

import type { SupabaseClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import type { Context } from "@opentelemetry/api";
import { type ErrorClass, type OrderStep, pendingSteps } from "../../../packages/domain/src/events.ts";
import { paymentProvider } from "../../../packages/domain/src/payments.ts";
import { refundRoute } from "../../../packages/domain/src/refunds.ts";
import { isFakeAllowed, requireHttpsOrLocalUrl } from "../_shared/env.ts";
import { createTimedFetch, json, log, parsePositiveIntEnv, redact, timingSafeEqualStrings } from "../_shared/http.ts";
import { createAdminClient } from "../_shared/supabase.ts";
import {
  buildOrderEmail,
  createMailer,
  errorFromStatus,
  type Mailer,
  type OrderRecord,
  orderRecordSchema,
  refundWithStripe,
  renderInvoicePdf,
  shortRef,
  StepError,
  type StripeRefundClient,
} from "./adapters.ts";
import { MAX_PURGE_ATTEMPTS, PURGE_BATCH_SIZE, purgeInvoiceBatch, type PurgeQueueRow } from "./purge.ts";
import { otlpConfig, startWorkerTelemetry } from "./telemetry.ts";
import { buildWorkerResponse, drainQueueBatch, hasReadBudget, type QueueMessage, resolveRefundExecution, type WorkerDeps } from "./worker.ts";

const MAX_ATTEMPTS = parsePositiveIntEnv(Deno.env.get("ORDER_MAX_ATTEMPTS"), 5);
const BATCH_SIZE = 2;
const VISIBILITY_SECONDS = 120;
const TIME_BUDGET_MS = 50_000;
const READ_SAFETY_MARGIN_MS = 15_000;
const PURGE_SAFETY_MARGIN_MS = 5_000;
const INVOICE_LINK_TTL_SECONDS = 60 * 60 * 24 * 7;

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const workerSecret = (Deno.env.get("ORDER_WORKER_SECRET") ?? "").trim();
const fleetTrackingUrl = requireHttpsOrLocalUrl(
  Deno.env.get("FLEET_TRACKING_URL"),
  SUPABASE_URL,
  "http://localhost:5174",
);

const supabase: SupabaseClient = createAdminClient(
  SUPABASE_URL,
  (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim(),
  createTimedFetch(10_000),
);
const mailer: Mailer = createMailer((key) => Deno.env.get(key));

// El proveedor configurado decide si se puede devolver un cobro de Stripe (refundRoute).
const stripeKey = (Deno.env.get("STRIPE_SECRET_KEY") ?? "").trim() || undefined;
const fakeEnabled = isFakeAllowed(Deno.env.get("PAYMENTS_FAKE"), SUPABASE_URL) ? "true" : "false";
const configuredProvider = paymentProvider({ secretKey: stripeKey, fakeEnabled });
const stripe: StripeRefundClient | null = configuredProvider === "stripe" && stripeKey
  ? (new Stripe(stripeKey, {
    httpClient: Stripe.createFetchHttpClient(),
    timeout: 15_000,
    maxNetworkRetries: 0,
  }) as unknown as StripeRefundClient)
  : null;

const otlp = otlpConfig((key) => Deno.env.get(key));
const otel = otlp ? startWorkerTelemetry(otlp, (msg, fields) => log("warn", msg, fields)) : null;
const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil(promise: Promise<unknown>): void } }).EdgeRuntime;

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
  if (!fleetTrackingUrl) {
    throw new StepError("FLEET_TRACKING_URL sin configurar", "permanent");
  }
  const path = `${order.user_id}/${order.id}.pdf`;
  const { data, error } = await supabase.storage.from("invoices").createSignedUrl(path, INVOICE_LINK_TTL_SECONDS);
  if (error || !data?.signedUrl) {
    throw new StepError(`Firmar URL de factura: ${error?.message ?? "sin URL"}`, "transient");
  }

  await mailer.send(
    order.customer_email,
    `Factura de tu pedido #${shortRef(order.id)}`,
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

  const parsedOrder = orderRecordSchema.safeParse(order);
  if (!parsedOrder.success) {
    throw new StepError("Pedido con formato inválido en BD", "permanent");
  }
  const record: OrderRecord = parsedOrder.data;
  if (record.status === "COMPLETED") return;

  const { error: startError } = await supabase
    .from("orders")
    .update({ status: "PROCESSING" })
    .eq("id", orderId)
    .eq("status", "PENDING");
  if (startError) throw new StepError(`Marcar pedido en curso: ${startError.message}`, "transient");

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
  const payment = row.payments;
  if (!payment) throw new StepError("Reembolso sin cobro", "permanent");

  const route = refundRoute({ paymentProvider: payment.provider, configured: configuredProvider });
  const executionRoute = resolveRefundExecution(route, stripe !== null);
  const executeProviderRefund = () => {
    if (executionRoute === "stripe") {
      if (!stripe) throw new StepError("Proveedor de reembolsos Stripe no disponible", "permanent");
      return refundWithStripe(stripe, { ...row, provider_ref: payment.provider_ref, ...(traceparent ? { traceparent } : {}) });
    }
    return Promise.resolve(`fake_re_${row.id}`);
  };
  const providerRefundId = otel && spanCtx
    ? await otel.withStripeRefundSpan(spanCtx, { refundId: row.id, route: executionRoute }, executeProviderRefund)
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

const workerDeps: WorkerDeps = {
  maxAttempts: MAX_ATTEMPTS,
  processOrder,
  async processRefund(msg) {
    if (otel) {
      await otel.withRefundSpan(
        {
          traceparent: msg.payload.traceparent,
          refundId: msg.payload.refund_id,
          orderRef: shortRef(msg.payload.order_id),
          attempt: msg.read_ct,
        },
        (ctx) => processRefund(msg.payload.refund_id, msg.payload.correlation_id, msg.payload.traceparent, ctx),
      );
    } else {
      await processRefund(msg.payload.refund_id, msg.payload.correlation_id, msg.payload.traceparent);
    }
  },
  ack: async (msgId) => {
    const { error } = await supabase.rpc("worker_ack_event", { p_msg_id: msgId });
    return { error };
  },
  retry: async (msgId, delaySeconds) => {
    const { error } = await supabase.rpc("worker_retry_event", { p_msg_id: msgId, p_delay_seconds: delaySeconds });
    return { error };
  },
  deadLetter: async (msgId, payload, reason, errorText) => {
    const { error } = await supabase.rpc("worker_dead_letter", {
      p_msg_id: msgId,
      p_payload: payload,
      p_reason: reason,
      p_error: errorText,
    });
    return { error };
  },
  log,
};

// ---------- Retención ----------
/** Borra de Storage las facturas de pedidos purgados (SQL no puede). Si falla, pospone con backoff exponencial. */
function purgeInvoices(): Promise<number> {
  return purgeInvoiceBatch({
    batchSize: PURGE_BATCH_SIZE,
    maxAttempts: MAX_PURGE_ATTEMPTS,
    now: () => Date.now(),
    async readDue(nowIso, maxAttempts, limit) {
      const { data, error } = await supabase
        .from("invoice_purge_queue")
        .select("path, attempts")
        .lte("next_retry_at", nowIso)
        .lt("attempts", maxAttempts)
        .order("next_retry_at", { ascending: true })
        .limit(limit);
      return { data: (data ?? null) as PurgeQueueRow[] | null, error };
    },
    async removeStorage(paths) {
      const { error } = await supabase.storage.from("invoices").remove(paths);
      return { error };
    },
    async deleteQueued(paths) {
      const { error } = await supabase.from("invoice_purge_queue").delete().in("path", paths);
      return { error };
    },
    async scheduleRetry(updates) {
      for (const item of updates) {
        const { error } = await supabase
          .from("invoice_purge_queue")
          .update({ attempts: item.attempts, next_retry_at: item.nextRetryAt })
          .eq("path", item.path);
        if (error) return { error };
      }
      return { error: null };
    },
    log,
  });
}

// ---------- HTTP ----------
Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, { cors: false });
  const providedKey = req.headers.get("X-API-Key") ?? "";
  if (!workerSecret || !(await timingSafeEqualStrings(providedKey, workerSecret))) {
    return json({ error: "Unauthorized" }, 401, { cors: false });
  }

  const started = Date.now();
  const totals = { ack: 0, retry: 0, "dead-letter": 0, released: 0, failed: 0 };

  try {
    while (hasReadBudget({
      startedAt: started,
      timeBudgetMs: TIME_BUDGET_MS,
      safetyMarginMs: READ_SAFETY_MARGIN_MS,
      now: Date.now(),
    })) {
      const { data, error } = await supabase.rpc("worker_read_events", {
        p_qty: BATCH_SIZE,
        p_visibility_seconds: VISIBILITY_SECONDS,
      });
      if (error) {
        log("error", "queue.read_failed", { error: redact(error.message) });
        return json({ error: "QUEUE_READ_FAILED", ...totals }, 502, { cors: false });
      }

      const messages = (data ?? []) as QueueMessage[];
      if (messages.length === 0) break;

      const batch = await drainQueueBatch(messages, workerDeps, {
        startedAt: started,
        timeBudgetMs: TIME_BUDGET_MS,
        now: () => Date.now(),
      });
      totals.ack += batch.ack;
      totals.retry += batch.retry;
      totals["dead-letter"] += batch["dead-letter"];
      totals.released += batch.released;
      totals.failed += batch.failed;
    }

    const purged = hasReadBudget({
      startedAt: started,
      timeBudgetMs: TIME_BUDGET_MS,
      safetyMarginMs: PURGE_SAFETY_MARGIN_MS,
      now: Date.now(),
    })
      ? await purgeInvoices()
      : 0;
    return buildWorkerResponse(totals, purged);
  } catch (err) {
    log("error", "worker.unexpected", { error: redact(err instanceof Error ? err.message : String(err)) });
    return json({ error: "WORKER_FAILED", ...totals }, 502, { cors: false });
  } finally {
    if (otel) {
      const flush = otel.flush();
      if (edgeRuntime) edgeRuntime.waitUntil(flush);
    }
  }
});
