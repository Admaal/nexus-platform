// Handler puro de telemetry-ingest: límite de tamaño, rate limit por IP antes de consultar orders y errores opacos.

import { z } from "zod";
import { clientIp, json, preflight, readTextWithLimit, sha256Hex } from "../_shared/http.ts";

const MAX_BODY_BYTES = 4_096;

const payloadSchema = z.object({
  truck_id: z.string().min(1).max(64),
  location: z.object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  }),
  timestamp: z.iso.datetime({ offset: true }).optional(),
});

export interface TelemetryIngestDeps {
  readonly rateLimitPerMinute: number;
  readonly demoTruckId: string;
  readonly allowedOrigins: readonly string[];
  checkOrderExists(orderId: string): Promise<{ exists: boolean; error: { message: string } | null }>;
  checkRate(key: string, limit: number): Promise<{ allowed: boolean; error: { message: string } | null }>;
  insertTelemetry(row: { truck_id: string; lat: number; lon: number; timestamp: string }): Promise<{ error: { message: string } | null }>;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

export async function handleTelemetryIngest(req: Request, deps: TelemetryIngestDeps): Promise<Response> {
  const corsOpts = { req, allowedOrigins: deps.allowedOrigins };

  if (req.method === "OPTIONS") return preflight(req, deps.allowedOrigins);
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, corsOpts);

  const raw = await readTextWithLimit(req, MAX_BODY_BYTES);
  if (!raw.ok) return json({ error: "PAYLOAD_TOO_LARGE" }, 413, corsOpts);

  let body: unknown;
  try {
    body = JSON.parse(raw.text);
  } catch {
    return json({ error: "JSON inválido" }, 400, corsOpts);
  }

  const parsed = payloadSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: "Invalid payload", issues: parsed.error.issues.map((i) => i.path.join(".")) }, 400, corsOpts);
  }
  const { truck_id, location, timestamp } = parsed.data;

  // Límite por IP previo a tocar orders: frena barridos de UUIDs y oráculos 404.
  const ip = clientIp(req.headers);
  if (ip) {
    const ipKey = `ip:${await sha256Hex(ip)}`;
    const { allowed: ipAllowed, error: ipRateError } = await deps.checkRate(ipKey, deps.rateLimitPerMinute * 2);
    if (ipRateError) {
      deps.log("error", "telemetry.ip_rate_failed", { error: ipRateError.message });
      return json({ error: "Rate limiter unavailable" }, 503, corsOpts);
    }
    if (!ipAllowed) {
      return json({ error: "Too Many Requests" }, 429, { ...corsOpts, headers: { "Retry-After": "60" } });
    }
  }

  const isDemo = deps.demoTruckId !== "" && truck_id === deps.demoTruckId;
  if (!isDemo) {
    if (!z.uuid().safeParse(truck_id).success) return json({ error: "Unknown truck" }, 404, corsOpts);
    const { exists, error: lookupError } = await deps.checkOrderExists(truck_id);
    if (lookupError) {
      deps.log("error", "telemetry.order_lookup_failed", { error: lookupError.message });
      return json({ error: "Service unavailable" }, 503, corsOpts);
    }
    if (!exists) return json({ error: "Unknown truck" }, 404, corsOpts);
  }

  const { allowed, error: rateError } = await deps.checkRate(truck_id, deps.rateLimitPerMinute);
  if (rateError) {
    deps.log("error", "telemetry.rate_failed", { error: rateError.message });
    return json({ error: "Rate limiter unavailable" }, 503, corsOpts);
  }
  if (!allowed) return json({ error: "Too Many Requests" }, 429, { ...corsOpts, headers: { "Retry-After": "60" } });

  const { error } = await deps.insertTelemetry({
    truck_id,
    lat: location.lat,
    lon: location.lon,
    timestamp: timestamp ?? new Date().toISOString(),
  });
  if (error) {
    deps.log("error", "telemetry.insert_failed", { truck_id, error: error.message });
    return json({ error: "TELEMETRY_WRITE_FAILED" }, 502, corsOpts);
  }

  return json({ success: true }, 200, corsOpts);
}
