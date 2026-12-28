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

function normalizeOrigin(raw: string | undefined, allowHttp = true): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && (!allowHttp || url.protocol !== "http:")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function allowedOriginsFromEnv(
  env: (key: string) => string | undefined,
  originKeys: readonly string[] = ["STORE_URL", "FLEET_TRACKING_URL"],
  options: { readonly allowHttp?: boolean } = {},
): string[] {
  const allowHttp = options.allowHttp ?? true;
  const rawList = [
    ...originKeys.map((key) => env(key)),
    ...(env("ALLOWED_ORIGINS")?.split(",") ?? []),
  ];
  const seen = new Set<string>();
  const origins: string[] = [];
  for (const raw of rawList) {
    const origin = normalizeOrigin(raw, allowHttp);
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

export type ReadJsonResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: 413; readonly reason: "too-large" }
  | { readonly ok: false; readonly status: 400; readonly reason: "invalid-json" | "invalid-schema"; readonly issues?: string[] };

/** Lee, acota en bytes, parsea JSON y valida contra un esquema Zod compatible con safeParse. */
export async function readJsonWithLimit<T>(
  req: Request,
  maxBytes: number,
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[] }[] } } },
): Promise<ReadJsonResult<T>> {
  let raw: ReadBodyResult;
  try {
    raw = await readTextWithLimit(req, maxBytes);
  } catch {
    return { ok: false, status: 400, reason: "invalid-json" };
  }
  if (!raw.ok) return { ok: false, status: 413, reason: "too-large" };

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw.text);
  } catch {
    return { ok: false, status: 400, reason: "invalid-json" };
  }

  const parsed = schema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      reason: "invalid-schema",
      issues: parsed.error.issues.map((i) => i.path.map(String).join(".")),
    };
  }
  return { ok: true, data: parsed.data };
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

function canonicalizeIpv6(value: string): string {
  const lower = value.toLowerCase();
  const [leftRaw = "", rightRaw] = lower.split("::");
  const hasCompression = rightRaw !== undefined;

  const expandPart = (side: string, allowIpv4Tail: boolean): string[] => {
    if (!side) return [];
    const parts = side.split(":");
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        out.push(part);
      } else {
        out.push(Number.parseInt(part, 16).toString(16));
      }
    }
    return out;
  };

  const left = expandPart(leftRaw, !hasCompression);
  const right = hasCompression ? expandPart(rightRaw, true) : [];
  const ipv4Tail = (hasCompression ? right : left).at(-1)?.includes(".") ? (hasCompression ? right : left).pop() : undefined;
  const targetGroups = ipv4Tail ? 6 : 8;
  const missing = hasCompression ? targetGroups - (left.length + right.length) : 0;
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => "0"), ...right];

  // RFC 5952: comprime la secuencia más larga de >=2 ceros consecutivos.
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < groups.length; i++) {
    if (groups[i] === "0") {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  let formatted: string;
  if (bestLen >= 2) {
    const head = groups.slice(0, bestStart).join(":");
    const tail = groups.slice(bestStart + bestLen).join(":");
    formatted = `${head}::${tail}`;
  } else {
    formatted = groups.join(":");
  }
  if (!ipv4Tail) return formatted;
  return formatted.endsWith("::") ? `${formatted}${ipv4Tail}` : `${formatted}:${ipv4Tail}`;
}

function validIp(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  if (isValidIpv4(trimmed)) return trimmed;
  if (isValidIpv6(trimmed)) return canonicalizeIpv6(trimmed);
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
    .replace(/\b(sb_secret|sbp)_[0-9A-Za-z_-]{8,}/g, "[redacted]")
    .replace(/\b0x4[0-9A-Za-z_-]{10,}\b/g, "[redacted]")
    .replace(/\beyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[0-9A-Za-z._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\bBasic\s+[0-9A-Za-z+/=]{8,}/gi, "Basic [redacted]")
    .replace(/(\bX-API-Key\s*[:=]\s*)[^\s"',}]+/gi, "$1[redacted]")
    .replace(/([?&](?:api_?)?key=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]");
}

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[truncated]";
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, depth + 1);
    return out;
  }
  return value;
}

/** Envuelve fetch con un timeout máximo, combinándolo con AbortSignal.any si el llamador ya pasa una señal. */
export function createTimedFetch(timeoutMs = 10_000, baseFetch: typeof fetch = fetch): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return baseFetch(input, { ...init, signal });
  };
}

export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level, msg, ...(redactValue(fields) as Record<string, unknown>) }));
}
