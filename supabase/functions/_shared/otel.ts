// Configuración OTLP estándar compartida entre Edge Functions (ADR 0015).
// Sin claves de Langfuse o sin URL HTTPS válida devuelve null y no se exporta ninguna traza.

import { redact } from "./http.ts";

export interface OtlpConfig {
  readonly url: string;
  readonly headers: Record<string, string>;
}

const EU = "https://cloud.langfuse.com";
const DEFAULT_FLUSH_TIMEOUT_MS = 3_000;

export function otlpConfig(env: (key: string) => string | undefined): OtlpConfig | null {
  const publicKey = env("LANGFUSE_PUBLIC_KEY")?.trim();
  const secretKey = env("LANGFUSE_SECRET_KEY")?.trim();
  if (!publicKey || !secretKey) return null;
  const base = (env("LANGFUSE_BASE_URL")?.trim() || EU).replace(/\/+$/, "");
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return {
    url: `${base}/api/public/otel/v1/traces`,
    headers: {
      Authorization: `Basic ${btoa(`${publicKey}:${secretKey}`)}`,
      "x-langfuse-ingestion-version": "4",
    },
  };
}

/** Envuelve forceFlush() con un timeout máximo y logueo redactado: un backend caído no frena nada. */
export function createOtlpFlush(
  provider: { forceFlush(): Promise<void> },
  log: (msg: string, fields: Record<string, unknown>) => void,
  timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS,
): () => Promise<void> {
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    });
    try {
      const flush = provider.forceFlush();
      // Absorbe un rechazo tardío si vence antes el timeout para evitar unhandledrejection.
      flush.catch(() => undefined);
      await Promise.race([flush, timeout]);
    } catch (error) {
      log("otel.export", { error: redact(error instanceof Error ? error.message : "unknown") });
    } finally {
      clearTimeout(timer);
    }
  };
}
