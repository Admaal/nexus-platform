// Utilidades HTTP y criptográficas compartidas por las Edge Functions.

const BASE_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  Vary: "Origin",
};

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const encoder = new TextEncoder();

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function allowedOriginsFromEnv(env: (key: string) => string | undefined): string[] {
  const rawList = [
    env("STORE_URL"),
    env("FLEET_TRACKING_URL"),
    ...(env("ALLOWED_ORIGINS")?.split(",") ?? []),
  ];
  const seen = new Set<string>();
  const origins: string[] = [];
  for (const raw of rawList) {
    const origin = normalizeOrigin(raw);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      origins.push(origin);
    }
  }
  return origins;
}

export function corsHeadersFor(req: Request, allowed: readonly string[]): Record<string, string> {
  const origin = normalizeOrigin(req.headers.get("Origin") ?? undefined);
  if (origin && allowed.includes(origin)) {
    return { ...BASE_CORS_HEADERS, "Access-Control-Allow-Origin": origin };
  }
  return { ...BASE_CORS_HEADERS };
}

export function preflight(req: Request, allowed: readonly string[]): Response {
  return new Response(null, { status: 204, headers: corsHeadersFor(req, allowed) });
}

export interface JsonOptions {
  readonly req?: Request;
  readonly allowedOrigins?: readonly string[];
  readonly cors?: boolean;
  readonly headers?: Record<string, string>;
}

export function json(body: unknown, status = 200, opts: JsonOptions = {}): Response {
  const cors = opts.cors === false
    ? {}
    : opts.req && opts.allowedOrigins
      ? corsHeadersFor(opts.req, opts.allowedOrigins)
      : {};
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      ...SECURITY_HEADERS,
      "Content-Type": "application/json",
      ...(opts.headers ?? {}),
    },
  });
}

export type ReadBodyResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly status: 413 };

/** Lee el cuerpo como texto con cota estricta de bytes para frenar payloads sobredimensionados. */
export async function readTextWithLimit(req: Request, maxBytes: number): Promise<ReadBodyResult> {
  const declared = req.headers.get("Content-Length");
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed > maxBytes) return { ok: false, status: 413 };
  }
  if (!req.body) return { ok: true, text: "" };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}

export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) return fallback;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Comparación en tiempo constante mediante hash fijo de 32 bytes y XOR sin cortocircuito. */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
}

function isValidIpv6(value: string): boolean {
  if (value.length < 2 || value.length > 45 || !value.includes(":")) return false;
  if (value.includes(":::")) return false;
  const doubleColon = value.split("::");
  if (doubleColon.length > 2) return false;
  const hasCompression = doubleColon.length === 2;

  const parseSide = (side: string, allowIpv4Tail: boolean): number | null => {
    if (side === "") return 0;
    const parts = side.split(":");
    let groups = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        if (!isValidIpv4(part)) return null;
        groups += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        groups += 1;
      } else {
        return null;
      }
    }
    return groups;
  };

  const left = parseSide(doubleColon[0] ?? "", !hasCompression);
  if (left === null) return false;
  if (!hasCompression) return left === 8;
  const right = parseSide(doubleColon[1] ?? "", true);
  if (right === null) return false;
  return left + right < 8;
}

function validIp(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  if (isValidIpv4(trimmed)) return trimmed;
  if (isValidIpv6(trimmed)) return trimmed.toLowerCase();
  return null;
}

/**
 * IP del cliente validada. En Supabase, cf-connecting-ip la fija Cloudflare y sustituye
 * lo que mande el cliente. Si no está (o no es una IP válida), usa la última entrada de x-forwarded-for.
 */
export function clientIp(headers: Headers): string | null {
  const cf = validIp(headers.get("cf-connecting-ip") ?? undefined);
  if (cf) return cf;
  const forwarded = (headers.get("x-forwarded-for") ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  return validIp(forwarded.at(-1));
}

/** Redacta secretos y credenciales que nunca deben llegar a logs ni a errores persistidos. */
export function redact(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted]")
    .replace(/\b(sk|rk)_(test|live)_[0-9A-Za-z]{8,}/g, "[redacted]")
    .replace(/\bwhsec_[0-9A-Za-z]{8,}/g, "[redacted]")
    .replace(/\b(pk|sk)[-_]lf[-_][0-9A-Za-z_-]{8,}/g, "[redacted]")
    .replace(/\bxkeysib-[0-9A-Za-z_-]{8,}/g, "[redacted]")
    .replace(/\beyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[0-9A-Za-z._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\bBasic\s+[0-9A-Za-z+/=]{8,}/gi, "Basic [redacted]")
    .replace(/([?&](?:api_?)?key=)[^&\s"']+/gi, "$1[redacted]");
}

/** Envuelve fetch con un timeout máximo cuando el llamador no pasa su propio AbortSignal. */
export function createTimedFetch(timeoutMs = 10_000, baseFetch: typeof fetch = fetch): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) =>
    baseFetch(input, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
    });
}

export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level, msg, ...fields }));
}
