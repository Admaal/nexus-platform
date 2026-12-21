import { useEffect, useState } from "react";
import { getSupabase } from "../lib/supabase";

const POLL_MS = 5000;
const TERMINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

/** Estado de envío del pedido (RPC get_shipment): el tracking_id actúa como token de capacidad. */
export function useShipmentStatus(trackingId: string | null): string | null {
  const [entry, setEntry] = useState<{ trackingId: string; status: string } | null>(null);

  useEffect(() => {
    if (!trackingId) return undefined;
    let cancelled = false;
    let inFlight = false;
    let interval: ReturnType<typeof setInterval> | undefined;

    async function load() {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        const { data, error } = await getSupabase().rpc("get_shipment", { p_tracking_id: trackingId });
        if (cancelled || error) return;
        const row = (data as { status: string }[] | null)?.[0];
        if (row && trackingId) {
          setEntry({ trackingId, status: row.status });
          if (TERMINAL_STATUSES.has(row.status) && interval !== undefined) {
            clearInterval(interval);
            interval = undefined;
          }
        }
      } catch {
        // Error pasajero de red: el siguiente tick del intervalo reintentará.
      } finally {
        inFlight = false;
      }
    }

    interval = setInterval(() => void load(), POLL_MS);
    void load();
    return () => {
      cancelled = true;
      if (interval !== undefined) clearInterval(interval);
    };
  }, [trackingId]);

  return entry && entry.trackingId === trackingId ? entry.status : null;
}
