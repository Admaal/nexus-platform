// Trazas OpenTelemetry del asistente (fase 5, ADR 0015). Se mandan por OTLP a Langfuse, pero solo
// hablan OTLP estándar: cambiar de backend es cambiar los secretos. Nunca llevan el texto de la
// conversación ni lo que devuelven las herramientas; sin las claves de Langfuse no se registra nada.

import { OpenTelemetry } from "@ai-sdk/otel";
import type { Tracer } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { Telemetry } from "ai";

export interface OtlpConfig {
  readonly url: string;
  readonly headers: Record<string, string>;
}

/** Contexto de un turno que va a las trazas: nada que identifique a la persona ni su texto. */
export interface TraceContext {
  /** Hash del chatId con sal: agrupa los turnos de un chat sin exponer su id. */
  readonly sessionId: string;
  /** Modelo saturado del que vino el respaldo, si lo hubo. */
  readonly fallbackFrom?: string;
}

const EU = "https://cloud.langfuse.com";
const FLUSH_TIMEOUT_MS = 3_000;

export function otlpConfig(env: (key: string) => string | undefined): OtlpConfig | null {
  const publicKey = env("LANGFUSE_PUBLIC_KEY")?.trim();
  const secretKey = env("LANGFUSE_SECRET_KEY")?.trim();
  if (!publicKey || !secretKey) return null;
  const base = (env("LANGFUSE_BASE_URL")?.trim() || EU).replace(/\/+$/, "");
  return {
    url: `${base}/api/public/otel/v1/traces`,
    headers: {
      Authorization: `Basic ${btoa(`${publicKey}:${secretKey}`)}`,
      "x-langfuse-ingestion-version": "4",
    },
  };
}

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

/** Exportador por lotes. flush() nunca lanza ni espera más de 3 s: un backend caído no frena nada. */
export function startTelemetry(config: OtlpConfig, log: (msg: string, fields: Record<string, unknown>) => void) {
  const provider = new TracerProvider({
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: config.url, headers: config.headers }) })],
  });
  return {
    integration: agentTelemetry(provider.getTracer("support-agent")),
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
