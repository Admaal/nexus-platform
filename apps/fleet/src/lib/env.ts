const DEFAULT_STORE_URL = "http://localhost:5173";

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Valida VITE_STORE_URL (solo http/https); cae al origen local ante vacío o esquema inseguro. */
export function parseStoreUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || !isHttpUrl(trimmed)) return DEFAULT_STORE_URL;
  return trimmed.replace(/\/+$/, "");
}

export interface FleetEnv {
  SUPABASE_URL: string | undefined;
  SUPABASE_ANON_KEY: string | undefined;
  TELEMETRY_INGEST_URL: string | undefined;
  CARTO_API_KEY: string | undefined;
  TRUCK_ID: string | undefined;
  STORE_URL: string;
  RAW_STORE_URL?: string | undefined;
}

export const env: FleetEnv = {
  SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL?.trim(),
  SUPABASE_ANON_KEY: import.meta.env.VITE_SUPABASE_ANON_KEY?.trim(),
  TELEMETRY_INGEST_URL: import.meta.env.VITE_TELEMETRY_INGEST_URL?.trim(),
  CARTO_API_KEY: import.meta.env.VITE_CARTO_API_KEY?.trim(),
  TRUCK_ID: import.meta.env.VITE_TRUCK_ID?.trim(),
  STORE_URL: parseStoreUrl(import.meta.env.VITE_STORE_URL),
  RAW_STORE_URL: import.meta.env.VITE_STORE_URL?.trim(),
};

const VAR_NAMES = {
  SUPABASE_URL: "VITE_SUPABASE_URL",
  SUPABASE_ANON_KEY: "VITE_SUPABASE_ANON_KEY",
  TELEMETRY_INGEST_URL: "VITE_TELEMETRY_INGEST_URL",
  TRUCK_ID: "VITE_TRUCK_ID",
} as const;

const URL_KEYS = new Set<keyof typeof VAR_NAMES>(["SUPABASE_URL", "TELEMETRY_INGEST_URL"]);

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Valida que todas las variables de entorno requeridas existan y tengan formato válido. */
export function validateEnv(source: FleetEnv = env): void {
  const issues: string[] = [];

  for (const key of Object.keys(VAR_NAMES) as (keyof typeof VAR_NAMES)[]) {
    const raw = source[key]?.trim() ?? "";
    if (!raw) {
      issues.push(`${VAR_NAMES[key]} (falta o está vacía)`);
    } else if (URL_KEYS.has(key) && !isHttpUrl(raw)) {
      issues.push(`${VAR_NAMES[key]} (debe ser una URL http/https válida)`);
    }
  }

  const storeRaw = source.RAW_STORE_URL?.trim() ?? "";
  if (storeRaw && !isHttpUrl(storeRaw)) {
    issues.push("VITE_STORE_URL (debe ser una URL http/https válida)");
  } else if (!source.STORE_URL?.trim() || !isHttpUrl(source.STORE_URL.trim())) {
    issues.push("VITE_STORE_URL (debe ser una URL http/https válida)");
  }

  if (issues.length === 0) return;

  throw new ConfigError(
    `Faltan o son inválidas ${issues.length} variable(s) de entorno requerida(s):\n\n` +
      issues.map((v) => `  - ${v}`).join("\n") +
      '\n\nCopia ".env.example" a ".env" y rellena los valores.',
  );
}
