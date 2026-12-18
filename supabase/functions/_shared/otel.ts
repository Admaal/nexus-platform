// Configuración OTLP estándar compartida entre Edge Functions (ADR 0015).
// Sin claves de Langfuse devuelve null y no se exporta ninguna traza.

export interface OtlpConfig {
  readonly url: string;
  readonly headers: Record<string, string>;
}

const EU = "https://cloud.langfuse.com";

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
