// Trazas OpenTelemetry del worker de reembolsos: restaura el `traceparent` W3C propagado por
// `support-agent` → `agent_proposals` → `pgmq` y exporta spans hijos sin PII a Langfuse vía OTLP.

import { type Context, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { parseTraceparent } from "../../../packages/domain/src/traceparent.ts";
import { createOtlpFlush, type OtlpConfig, otlpConfig } from "../_shared/otel.ts";

export { type OtlpConfig, otlpConfig };

export function parentContextFromTraceparent(traceparent: unknown): Context {
  const parsed = parseTraceparent(traceparent);
  if (!parsed) return ROOT_CONTEXT;
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    traceFlags: parsed.traceFlags,
    isRemote: true,
  });
}

export interface WorkerTracer {
  withRefundSpan<T>(
    meta: { traceparent?: string | undefined; refundId?: string | undefined; orderRef: string; attempt: number },
    fn: (ctx: Context) => Promise<T>,
  ): Promise<T>;
  withStripeRefundSpan<T>(
    parentCtx: Context,
    meta: { refundId: string; route: "stripe" | "fake" },
    fn: () => Promise<T>,
  ): Promise<T>;
}

export function createWorkerTracer(tracer: Tracer): WorkerTracer {
  return {
    async withRefundSpan({ traceparent, refundId, orderRef, attempt }, fn) {
      const parentCtx = parentContextFromTraceparent(traceparent);
      const span = tracer.startSpan(
        "order-worker.refund",
        {
          kind: SpanKind.CONSUMER,
          attributes: {
            "messaging.system": "pgmq",
            "messaging.destination.name": "order_events",
            "nexus.order.ref": orderRef,
            "nexus.worker.attempt": attempt,
            ...(refundId ? { "nexus.refund.id": refundId } : {}),
          },
        },
        parentCtx,
      );
      const childCtx = trace.setSpan(parentCtx, span);
      try {
        return await fn(childCtx);
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
    async withStripeRefundSpan(parentCtx, { refundId, route }, fn) {
      const span = tracer.startSpan(
        "stripe.refund",
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "nexus.refund.id": refundId,
            "nexus.payment.route": route,
          },
        },
        parentCtx,
      );
      try {
        return await fn();
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  };
}

export function startWorkerTelemetry(
  config: OtlpConfig,
  log: (msg: string, fields: Record<string, unknown>) => void,
) {
  const provider = new TracerProvider({
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: config.url, headers: config.headers, timeoutMillis: 3_000 }) })],
  });
  return {
    ...createWorkerTracer(provider.getTracer("order-worker")),
    flush: createOtlpFlush(provider, log),
  };
}
