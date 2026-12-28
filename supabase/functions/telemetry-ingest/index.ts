// Ingesta de telemetría del simulador. Es pública por diseño (demo): la defensa no es un secreto
// en el navegador sino (1) validación estricta, (2) límite por IP, (3) solo pedidos activos/demo y (4) límite por camión.

import { isLocalRuntime, requireHttpsOrLocalUrl } from "../_shared/env.ts";
import { allowedOriginsFromEnv, createTimedFetch, log, parsePositiveIntEnv } from "../_shared/http.ts";
import { createAdminClient } from "../_shared/supabase.ts";
import { handleTelemetryIngest } from "./handler.ts";

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const isLocal = isLocalRuntime(SUPABASE_URL);
const RATE_LIMIT_PER_MINUTE = parsePositiveIntEnv(Deno.env.get("TELEMETRY_RATE_LIMIT"), 60);
const demoTruckId = (Deno.env.get("DEMO_TRUCK_ID") ?? "").trim();
const ipSalt = (Deno.env.get("TELEMETRY_IP_SALT") ?? Deno.env.get("AGENT_IP_SALT") ?? "").trim();
const fleetUrl = requireHttpsOrLocalUrl(Deno.env.get("FLEET_TRACKING_URL"), SUPABASE_URL, "http://localhost:5174");
const envOrigins = allowedOriginsFromEnv((key) => Deno.env.get(key), ["FLEET_TRACKING_URL"], { allowHttp: isLocal });
const allowedOrigins = envOrigins.length > 0 ? envOrigins : fleetUrl ? [fleetUrl] : [];

const ACTIVE_ORDER_STATUSES = new Set(["PENDING", "PROCESSING", "COMPLETED"]);
const CLOSED_SHIPMENT_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

const supabase = createAdminClient(
  SUPABASE_URL,
  (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim(),
  createTimedFetch(10_000),
);

Deno.serve((req: Request) =>
  handleTelemetryIngest(req, {
    rateLimitPerMinute: RATE_LIMIT_PER_MINUTE,
    demoTruckId,
    allowedOrigins,
    ipSalt,
    requireIpSalt: !isLocal,
    async checkOrderExists(orderId) {
      const { data, error } = await supabase
        .from("orders")
        .select("status, shipments(status)")
        .eq("id", orderId)
        .maybeSingle();
      if (error) return { exists: false, error };
      if (!data) return { exists: false, error: null };
      if (!ACTIVE_ORDER_STATUSES.has(String(data.status))) return { exists: false, error: null };
      const shipments = data.shipments as { status: string }[] | { status: string } | null;
      const shipmentStatus = Array.isArray(shipments) ? shipments[0]?.status : shipments?.status;
      if (shipmentStatus && CLOSED_SHIPMENT_STATUSES.has(shipmentStatus)) {
        return { exists: false, error: null };
      }
      return { exists: true, error: null };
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
