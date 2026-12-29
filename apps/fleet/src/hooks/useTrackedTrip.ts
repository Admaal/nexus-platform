import { useEffect } from "react";
import { getPublicSupabase } from "../lib/supabase";
import { getRoutePoints, nextPointIndex } from "../lib/route";
import { isValidCoordinates } from "../lib/telemetryChannel";

const BASE_RETRY_MS = 5000;
const MAX_RETRY_MS = 30_000;
const POSITION_STATUSES = new Set(["IN_TRANSIT", "DELIVERED", "CANCELLED", "FAILED"]);

type LatLonPosition = { lat: number; lon: number };

interface Trip {
  start: (fromIndex: number) => void;
  stop: () => void;
  showPosition: (position: LatLonPosition, options?: { preserveLive?: boolean }) => void;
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
    let settled = false;
    let inFlight = false;
    let failures = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const scheduleRetry = () => {
      if (cancelled || settled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const delay = Math.min(BASE_RETRY_MS * 2 ** Math.max(0, failures - 1), MAX_RETRY_MS);
      clearTimeout(retry);
      retry = setTimeout(() => void open(), delay);
    };

    async function open() {
      if (cancelled || settled || inFlight) return;
      inFlight = true;
      try {
        const { data, error } = await getPublicSupabase().rpc("get_last_position", { p_tracking_id: trackingId });
        if (cancelled) return;
        // Sin saber dónde iba no se arranca: volver a Toledo sería inventar otro viaje.
        if (error) {
          failures += 1;
          scheduleRetry();
          return;
        }
        settled = true;
        failures = 0;
        const raw = (data as LatLonPosition[] | null)?.[0] ?? null;
        const position = raw && isValidCoordinates(raw.lat, raw.lon) ? raw : null;
        if (position) {
          if (status === "IN_TRANSIT") {
            showPosition(position, { preserveLive: true });
          } else {
            showPosition(position);
          }
        }
        if (status === "IN_TRANSIT") start(nextPointIndex(getRoutePoints(), position));
      } catch {
        if (!cancelled) {
          failures += 1;
          scheduleRetry();
        }
      } finally {
        inFlight = false;
      }
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearTimeout(retry);
      } else if (!settled) {
        void open();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    void open();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (status === "IN_TRANSIT") stop();
    };
  }, [trackingId, status, start, stop, showPosition]);
}
