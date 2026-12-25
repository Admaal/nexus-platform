import { useEffect } from "react";
import { getPublicSupabase } from "../lib/supabase";
import { getRoutePoints, nextPointIndex } from "../lib/route";
import { isValidCoordinates } from "../lib/telemetryChannel";

const RETRY_MS = 5000;
const POSITION_STATUSES = new Set(["IN_TRANSIT", "DELIVERED", "CANCELLED", "FAILED"]);

type LatLonPosition = { lat: number; lon: number };

interface Trip {
  start: (fromIndex: number) => void;
  stop: () => void;
  showPosition: (position: LatLonPosition) => void;
}

/**
 * Enlaza el viaje del navegador con el estado del envío: solo circula en IN_TRANSIT, continúa
 * desde la última posición que guardó el servidor y muestra la última posición también en
 * DELIVERED, CANCELLED o FAILED.
 */
export function useTrackedTrip(trackingId: string | null, status: string | null, trip: Trip): void {
  const { start, stop, showPosition } = trip;

  useEffect(() => {
    if (!trackingId || !status || !POSITION_STATUSES.has(status)) return undefined;

    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    async function open() {
      try {
        const { data, error } = await getPublicSupabase().rpc("get_last_position", { p_tracking_id: trackingId });
        if (cancelled) return;
        // Sin saber dónde iba no se arranca: volver a Toledo sería inventar otro viaje.
        if (error) {
          retry = setTimeout(() => void open(), RETRY_MS);
          return;
        }
        const raw = (data as LatLonPosition[] | null)?.[0] ?? null;
        const position = raw && isValidCoordinates(raw.lat, raw.lon) ? raw : null;
        if (position) showPosition(position);
        if (status === "IN_TRANSIT") start(nextPointIndex(getRoutePoints(), position));
      } catch {
        if (!cancelled) retry = setTimeout(() => void open(), RETRY_MS);
      }
    }

    void open();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      if (status === "IN_TRANSIT") stop();
    };
  }, [trackingId, status, start, stop, showPosition]);
}
