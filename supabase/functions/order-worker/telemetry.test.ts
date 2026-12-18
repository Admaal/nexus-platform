import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import { createWorkerTracer, otlpConfig } from "./telemetry.ts";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN_ID = "00f067aa0ba902b7";
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;

describe("order-worker telemetry", () => {
  it("enlaza order-worker.refund y stripe.refund bajo el mismo traceId y parentSpanId del traceparent", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const workerTracer = createWorkerTracer(provider.getTracer("order-worker"));

    await workerTracer.withRefundSpan(
      { traceparent: TRACEPARENT, refundId: "rf_1", orderRef: "3F2A9C1E", attempt: 1 },
      async (ctx) => {
        await workerTracer.withStripeRefundSpan(ctx, { refundId: "rf_1", route: "stripe" }, async () => "re_1");
      },
    );

    const spans = exporter.getFinishedSpans();
    const refundSpan = spans.find((s) => s.name === "order-worker.refund");
    const stripeSpan = spans.find((s) => s.name === "stripe.refund");
    expect(refundSpan?.spanContext().traceId).toBe(TRACE_ID);
    expect(refundSpan?.parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
    expect(stripeSpan?.spanContext().traceId).toBe(TRACE_ID);
    expect(stripeSpan?.parentSpanContext?.spanId).toBe(refundSpan?.spanContext().spanId);
    expect(stripeSpan?.attributes["nexus.payment.route"]).toBe("stripe");
  });

  it("sin traceparent o con formato inválido abre una traza raíz nueva sin fallar y sin PII", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const workerTracer = createWorkerTracer(provider.getTracer("order-worker"));

    await workerTracer.withRefundSpan(
      { traceparent: "invalido", refundId: "rf_2", orderRef: "7C1D0B42", attempt: 2 },
      async () => "ok",
    );

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.parentSpanContext).toBeUndefined();
    const dump = JSON.stringify(spans.map((s) => s.attributes));
    expect(dump).not.toContain("@");
  });

  it("sin claves de Langfuse queda desactivado", () => {
    expect(otlpConfig(() => undefined)).toBeNull();
  });
});
