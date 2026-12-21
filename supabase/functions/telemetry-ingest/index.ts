// Ingesta de telemetría del simulador. Es pública por diseño (demo): la defensa no es un secreto
// en el navegador sino (1) validación estricta, (2) límite por IP, (3) solo camiones conocidos y (4) límite por camión.

import { createClient } from "npm:@supabase/supabase-js@2";
import { allowedOriginsFromEnv, createTimedFetch, log, parsePositiveIntEnv } from "../_shared/http.ts";
import { handleTelemetryIngest } from "./handler.ts";

const RATE_LIMIT_PER_MINUTE = parsePositiveIntEnv(Deno.env.get("TELEMETRY_RATE_LIMIT"), 60);
const demoTruckId = Deno.env.get("DEMO_TRUCK_ID") ?? "";
const ipSalt = (Deno.env.get("TELEMETRY_IP_SALT") ?? Deno.env.get("AGENT_IP_SALT") ?? "").trim();
const fleetUrl = (Deno.env.get("FLEET_TRACKING_URL") ?? "http://localhost:5174").replace(/\/$/, "");
const envOrigins = allowedOriginsFromEnv((key) => Deno.env.get(key));
const allowedOrigins = envOrigins.length > 0 ? envOrigins : [fleetUrl];

const supabase = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  { global: { fetch: createTimedFetch(10_000) } },
);

Deno.serve((req: Request) =>
  handleTelemetryIngest(req, {
    rateLimitPerMinute: RATE_LIMIT_PER_MINUTE,
    demoTruckId,
    allowedOrigins,
    ipSalt,
    async checkOrderExists(orderId) {
      const { data, error } = await supabase.from("orders").select("id").eq("id", orderId).maybeSingle();
      return { exists: data !== null, error };
    },
    async checkRate(key, limit) {
      const { data, error } = await supabase.rpc("telemetry_rate_ok", {
        p_truck_id: key,
        p_limit: limit,
        p_window_seconds: 60,
      });
      return { allowed: data === true, error };
    },
    async insertTelemetry(row) {
      const { error } = await supabase.from("telemetry").insert(row);
      return { error };
    },
    log,
  }));
