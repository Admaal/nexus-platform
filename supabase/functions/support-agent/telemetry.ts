// Trazas OpenTelemetry del asistente (fase 5, ADR 0015). Se mandan por OTLP a Langfuse, pero solo
// hablan OTLP estándar: cambiar de backend es cambiar los secretos. Nunca llevan el texto de la
// conversación ni lo que devuelven las herramientas; sin las claves de Langfuse no se registra nada.

import { OpenTelemetry } from "@ai-sdk/otel";
import type { Context, Span, SpanOptions, Tracer } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { Telemetry } from "ai";
import { formatTraceparent } from "../../../packages/domain/src/traceparent.ts";
import { type OtlpConfig, otlpConfig } from "../_shared/otel.ts";

export { type OtlpConfig, otlpConfig };

/** Contexto de un turno que va a las trazas: nada que identifique a la persona ni su texto. */
export interface TraceContext {
  /** Hash del chatId con sal: agrupa los turnos de un chat sin exponer su id. */
  readonly sessionId: string;
  /** Modelo saturado del que vino el respaldo, si lo hubo. */
  readonly fallbackFrom?: string;
}

/** Telemetría por turno: integración AI SDK + lectura de traceparent activo + registro de TTFT. */
export interface TurnTelemetry {
  readonly integration: Telemetry;
  readonly context: TraceContext;
  readonly getTraceparent?: () => string | null;
  readonly recordTtft?: (ms: number) => void;
}

const FLUSH_TIMEOUT_MS = 3_000;

export async function sessionHash(chatId: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:chat:${chatId}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Integración del AI SDK: spans GenAI con la sesión y el respaldo como atributos propios. */
export function agentTelemetry(tracer: Tracer): Telemetry {
  return new OpenTelemetry({
    tracer,
    agentSpanName: "functionId",
    enrichSpan: ({ runtimeContext }) => {
      const ctx = runtimeContext as Partial<TraceContext> | undefined;
      if (!ctx?.sessionId) return undefined;
      return {
        "session.id": ctx.sessionId,
        ...(ctx.fallbackFrom ? { "nexus.agent.fallback_from": ctx.fallbackFrom } : {}),
      };
    },
  });
}

/**
 * Envuelve el tracer para un turno concreto: captura el span raíz y el span de herramienta activo
 * para emitir W3C `traceparent` hacia `agent_proposals` y registrar `nexus.agent.ttft_ms` sin depender
 * de contexto global (seguro ante concurrencia en Deno y Node).
 */
export function createTurnTelemetry(tracer: Tracer, context: TraceContext): TurnTelemetry {
  let rootSpan: Span | null = null;
  let activeToolSpan: Span | null = null;

  const trackSpan = (name: string, span: Span): Span => {
    if (!rootSpan) rootSpan = span;
    if (name.includes("proponer_cancelacion")) {
      activeToolSpan = span;
      const originalEnd = span.end.bind(span);
      span.end = (...args) => {
        if (activeToolSpan === span) activeToolSpan = null;
        return originalEnd(...args);
      };
    }
    return span;
  };

  const scopedTracer: Tracer = {
    startSpan(name: string, options?: SpanOptions, ctx?: Context): Span {
      return trackSpan(name, tracer.startSpan(name, options, ctx));
    },
    startActiveSpan(name: string, ...rest: unknown[]): unknown {
      const fn = rest[rest.length - 1] as (span: Span) => unknown;
      const wrapped = (span: Span) => fn(trackSpan(name, span));
      // deno-lint-ignore no-explicit-any
      return (tracer.startActiveSpan as (...args: any[]) => unknown)(name, ...rest.slice(0, -1), wrapped);
    },
  };

  return {
    integration: agentTelemetry(scopedTracer),
    context,
    getTraceparent() {
      const span = activeToolSpan ?? rootSpan;
      if (!span) return null;
      return formatTraceparent(span.spanContext());
    },
    recordTtft(ms: number) {
      if (!rootSpan || !Number.isFinite(ms)) return;
      rootSpan.setAttribute("nexus.agent.ttft_ms", Math.max(0, Math.round(ms)));
    },
  };
}

/** Exportador por lotes. flush() nunca lanza ni espera más de 3 s: un backend caído no frena nada. */
export function startTelemetry(config: OtlpConfig, log: (msg: string, fields: Record<string, unknown>) => void) {
  const provider = new TracerProvider({
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: config.url, headers: config.headers }) })],
  });
  const tracer = provider.getTracer("support-agent");
  return {
    tracer,
    integration: agentTelemetry(tracer),
    forTurn(context: TraceContext): TurnTelemetry {
      return createTurnTelemetry(tracer, context);
    },
    async flush(): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), FLUSH_TIMEOUT_MS);
      });
      try {
        await Promise.race([provider.forceFlush(), timeout]);
      } catch (error) {
        log("otel.export", { error: error instanceof Error ? error.message : "unknown" });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
