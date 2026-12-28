// Lógica pura de consumo de cola para order-worker: validable con tests unitarios sin Supabase.

import { z } from "zod";
import { decideOnFailure, type ErrorClass } from "../../../packages/domain/src/events.ts";
import { json, redact } from "../_shared/http.ts";
import { StepError } from "./errors.ts";

export interface QueuePayload {
  readonly event_id: string;
  readonly type: string;
  readonly order_id: string;
  readonly correlation_id: string;
  readonly refund_id?: string;
  readonly traceparent?: string;
}

export interface QueueMessage {
  readonly msg_id: number;
  readonly read_ct: number;
  readonly payload: QueuePayload;
}

const payloadSchema = z.discriminatedUnion("type", [
  z.object({
    event_id: z.string().min(1),
    type: z.literal("order.created"),
    order_id: z.uuid(),
    correlation_id: z.string().min(1),
    traceparent: z.string().optional(),
  }),
  z.object({
    event_id: z.string().min(1),
    type: z.literal("refund.requested"),
    order_id: z.uuid(),
    correlation_id: z.string().min(1),
    refund_id: z.uuid(),
    traceparent: z.string().optional(),
  }),
]);

export interface ReadBudgetInput {
  readonly startedAt: number;
  readonly timeBudgetMs: number;
  readonly safetyMarginMs: number;
  readonly now: number;
}

/** Evita pedir otro lote si no queda margen suficiente para procesarlo sin quemar read_ct. */
export function hasReadBudget({ startedAt, timeBudgetMs, safetyMarginMs, now }: ReadBudgetInput): boolean {
  return now - startedAt < timeBudgetMs - safetyMarginMs;
}

/** Decide cómo ejecutar un reembolso sin caer jamás a fake_re_ cuando la ruta exige Stripe. */
export function resolveRefundExecution(
  route: "stripe" | "fake" | "misconfigured",
  hasStripeClient: boolean,
): "stripe" | "fake" {
  if (route === "fake") return "fake";
  if (route === "stripe") {
    if (!hasStripeClient) {
      throw new StepError("Cliente de Stripe no inicializado para reembolso", "permanent");
    }
    return "stripe";
  }
  throw new StepError("Proveedor de reembolso no configurado para este cobro", "permanent");
}

export interface RpcOutcome {
  readonly error: { readonly message: string } | null;
}

export interface WorkerDeps {
  readonly maxAttempts: number;
  processOrder(orderId: string, correlationId: string): Promise<void>;
  processRefund(msg: QueueMessage): Promise<void>;
  ack(msgId: number): Promise<RpcOutcome>;
  retry(msgId: number, delaySeconds: number): Promise<RpcOutcome>;
  deadLetter(msgId: number, payload: QueuePayload, reason: string, error: string): Promise<RpcOutcome>;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

export type MessageOutcome = "ack" | "retry" | "dead-letter" | "failed";

export interface BatchTotals {
  ack: number;
  retry: number;
  "dead-letter": number;
  released: number;
  failed: number;
}

/** Resume un error para persistirlo en orders.failure_reason sin filtrar cuerpos HTTP ni secretos. */
function sanitizeDlqError(message: string): string {
  const clean = redact(message);
  const httpMatch = clean.match(/^([^:]+:\s*HTTP\s+\d{3})\b/);
  if (httpMatch?.[1]) return httpMatch[1];
  const withoutJson = clean.replace(/\{[\s\S]*$/, "").trim();
  return (withoutJson || "PROCESSING_ERROR").slice(0, 140);
}

export async function handleQueueMessage(msg: QueueMessage, deps: WorkerDeps): Promise<MessageOutcome> {
  const safePayload = msg.payload && typeof msg.payload === "object"
    ? msg.payload
    : ({ event_id: "", type: "invalid", order_id: "", correlation_id: "" } as QueuePayload);
  const { order_id: orderId, correlation_id: correlationId, type } = safePayload;
  const base = { msg_id: msg.msg_id, correlation_id: correlationId, order_id: orderId, attempt: msg.read_ct, type };

  try {
    const parsed = payloadSchema.safeParse(msg.payload);
    if (!parsed.success) {
      throw new StepError(`Payload de cola inválido (type=${String(type)})`, "permanent");
    }

    if (parsed.data.type === "refund.requested") {
      await deps.processRefund(msg);
    } else {
      await deps.processOrder(parsed.data.order_id, parsed.data.correlation_id);
    }

    const { error } = await deps.ack(msg.msg_id);
    if (error) {
      deps.log("error", "queue.ack_failed", { ...base, error: redact(error.message) });
      return "failed";
    }
    deps.log("info", parsed.data.type === "refund.requested" ? "refund.acked" : "order.completed", base);
    return "ack";
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const loggedMessage = redact(rawMessage);
    const clientSafeMessage = sanitizeDlqError(rawMessage);
    const errorClass: ErrorClass = error instanceof StepError ? error.errorClass : "transient";
    const decision = decideOnFailure({ readCount: msg.read_ct, maxAttempts: deps.maxAttempts, errorClass });

    if (decision.action === "retry") {
      const { error: retryError } = await deps.retry(msg.msg_id, decision.delaySeconds);
      if (retryError) {
        deps.log("error", "queue.retry_failed", { ...base, error: redact(retryError.message) });
        return "failed";
      }
      deps.log("warn", "order.retry", { ...base, error: loggedMessage, error_class: errorClass, delay_seconds: decision.delaySeconds });
      return "retry";
    }

    const { error: dlqError } = await deps.deadLetter(msg.msg_id, safePayload, decision.reason, clientSafeMessage);
    if (dlqError) {
      deps.log("error", "queue.dead_letter_failed", { ...base, error: redact(dlqError.message) });
      return "failed";
    }
    deps.log("error", "order.dead_letter", { ...base, error: loggedMessage, error_class: errorClass, reason: decision.reason });
    return "dead-letter";
  }
}

export async function drainQueueBatch(
  messages: readonly QueueMessage[],
  deps: WorkerDeps,
  budget: { readonly startedAt: number; readonly timeBudgetMs: number; now(): number },
): Promise<BatchTotals> {
  const totals: BatchTotals = { ack: 0, retry: 0, "dead-letter": 0, released: 0, failed: 0 };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    if (budget.now() - budget.startedAt >= budget.timeBudgetMs) {
      const { error } = await deps.retry(msg.msg_id, 0);
      if (error) {
        deps.log("error", "queue.release_failed", { msg_id: msg.msg_id, error: redact(error.message) });
        totals.failed++;
      } else {
        totals.released++;
      }
      continue;
    }

    const outcome = await handleQueueMessage(msg, deps);
    totals[outcome]++;
  }

  return totals;
}

export function buildWorkerResponse(totals: BatchTotals, purged: number): Response {
  const ok = totals.failed === 0;
  return json({ success: ok, ...totals, purged }, ok ? 200 : 502, { cors: false });
}
