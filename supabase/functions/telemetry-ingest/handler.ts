// Handler puro de telemetry-ingest: límite de tamaño, ventana temporal, rate limit por IP y errores opacos.

import { z } from "zod";
import { clientIp, json, preflight, readJsonWithLimit, redact, sha256Hex } from "../_shared/http.ts";

const MAX_BODY_BYTES = 4_096;
const MAX_TIMESTAMP_DRIFT_MS = 5 * 60_000;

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
  readonly ipSalt?: string;
  readonly requireIpSalt?: boolean;
  readonly now?: () => number;
  checkOrderExists(orderId: string): Promise<{ exists: boolean; error: { message: string } | null }>;
  checkRate(key: string, limit: number): Promise<{ allowed: boolean; error: { message: string } | null }>;
  insertTelemetry(row: { truck_id: string; lat: number; lon: number; timestamp: string }): Promise<{ error: { message: string } | null }>;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

export async function handleTelemetryIngest(req: Request, deps: TelemetryIngestDeps): Promise<Response> {
  const corsOpts = { req, allowedOrigins: deps.allowedOrigins };

  if (req.method === "OPTIONS") return preflight(req, deps.allowedOrigins);
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, corsOpts);

  const parsed = await readJsonWithLimit(req, MAX_BODY_BYTES, payloadSchema);
  if (!parsed.ok) {
    if (parsed.status === 413) return json({ error: "PAYLOAD_TOO_LARGE" }, 413, corsOpts);
    if (parsed.reason === "invalid-json") return json({ error: "JSON inválido" }, 400, corsOpts);
    return json({ error: "Invalid payload", issues: parsed.issues ?? [] }, 400, corsOpts);
  }
  const { truck_id, location, timestamp } = parsed.data;

  const nowMs = (deps.now ?? Date.now)();
  if (timestamp !== undefined) {
    const parsedTs = Date.parse(timestamp);
    if (!Number.isFinite(parsedTs) || Math.abs(parsedTs - nowMs) > MAX_TIMESTAMP_DRIFT_MS) {
      return json({ error: "Invalid payload", issues: ["timestamp"] }, 400, corsOpts);
    }
  }

  try {
    // Límite por IP previo a tocar orders: frena barridos de UUIDs y oráculos 404 (fail-closed si falta IP o sal en prod).
    const salt = deps.ipSalt?.trim() ?? "";
    if (deps.requireIpSalt && !salt) {
      deps.log("error", "telemetry.missing_ip_salt");
      return json({ error: "Service unavailable" }, 503, corsOpts);
    }
    const ip = clientIp(req.headers);
    const ipKey = ip ? `ip:${await sha256Hex(salt ? `${salt}:${ip}` : ip)}` : "ip:unknown";
    const ipLimit = ip ? deps.rateLimitPerMinute * 2 : deps.rateLimitPerMinute;
    const { allowed: ipAllowed, error: ipRateError } = await deps.checkRate(ipKey, ipLimit);
    if (ipRateError) {
      deps.log("error", "telemetry.ip_rate_failed", { error: redact(ipRateError.message) });
      return json({ error: "Rate limiter unavailable" }, 503, corsOpts);
    }
    if (!ipAllowed) {
      return json({ error: "Too Many Requests" }, 429, { ...corsOpts, headers: { "Retry-After": "60" } });
    }

    const isDemo = deps.demoTruckId !== "" && truck_id === deps.demoTruckId;
    if (!isDemo) {
      if (!z.uuid().safeParse(truck_id).success) return json({ error: "Unknown truck" }, 404, corsOpts);
      const { exists, error: lookupError } = await deps.checkOrderExists(truck_id);
      if (lookupError) {
        deps.log("error", "telemetry.order_lookup_failed", { error: redact(lookupError.message) });
        return json({ error: "Service unavailable" }, 503, corsOpts);
      }
      if (!exists) return json({ error: "Unknown truck" }, 404, corsOpts);
    }

    const { allowed, error: rateError } = await deps.checkRate(truck_id, deps.rateLimitPerMinute);
    if (rateError) {
      deps.log("error", "telemetry.rate_failed", { error: redact(rateError.message) });
      return json({ error: "Rate limiter unavailable" }, 503, corsOpts);
    }
    if (!allowed) return json({ error: "Too Many Requests" }, 429, { ...corsOpts, headers: { "Retry-After": "60" } });

    const { error } = await deps.insertTelemetry({
      truck_id,
      lat: location.lat,
      lon: location.lon,
      timestamp: timestamp ?? new Date(nowMs).toISOString(),
    });
    if (error) {
      deps.log("error", "telemetry.insert_failed", { truck_id, error: redact(error.message) });
      return json({ error: "TELEMETRY_WRITE_FAILED" }, 502, corsOpts);
    }

    return json({ success: true }, 200, corsOpts);
  } catch (err) {
    deps.log("error", "telemetry.unexpected", { error: redact(err instanceof Error ? err.message : String(err)) });
    return json({ error: "Service unavailable" }, 503, corsOpts);
  }
}
