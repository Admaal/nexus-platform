import { useEffect, useState } from "react";
import { getPublicSupabase } from "../lib/supabase";

const BASE_POLL_MS = 5000;
const MAX_POLL_MS = 30_000;
const TERMINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

export type ShipmentStatusKind = "idle" | "loading" | "ready" | "not-found" | "error";

export interface ShipmentStatusResult {
  readonly kind: ShipmentStatusKind;
  readonly status: string | null;
}

interface InternalEntry {
  trackingId: string;
  kind: ShipmentStatusKind;
  status: string | null;
}

/** Estado de envío del pedido (RPC get_shipment): backoff ante fallos y pausa en pestaña oculta. */
export function useShipmentStatus(trackingId: string | null): ShipmentStatusResult {
  const [entry, setEntry] = useState<InternalEntry | null>(null);

  useEffect(() => {
    if (!trackingId) return undefined;
    let cancelled = false;
    let inFlight = false;
    let failures = 0;
    let terminal = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = (delayMs: number) => {
      if (cancelled || terminal) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), delayMs);
    };

    async function load() {
      if (inFlight || cancelled || terminal) return;
      inFlight = true;
      try {
        const { data, error } = await getPublicSupabase().rpc("get_shipment", { p_tracking_id: trackingId });
        if (cancelled) return;
        if (error) {
          failures += 1;
          setEntry((prev) =>
            prev?.trackingId === trackingId && prev.kind === "ready"
              ? prev
              : { trackingId: trackingId!, kind: "error", status: null },
          );
          scheduleNext(Math.min(BASE_POLL_MS * 2 ** failures, MAX_POLL_MS));
          return;
        }
        failures = 0;
        const row = (data as { status: string }[] | null)?.[0];
        if (row && trackingId) {
          setEntry({ trackingId, kind: "ready", status: row.status });
          if (TERMINAL_STATUSES.has(row.status)) {
            terminal = true;
            clearTimeout(timer);
            return;
          }
        } else if (trackingId) {
          setEntry({ trackingId, kind: "not-found", status: null });
        }
        scheduleNext(BASE_POLL_MS);
      } catch {
        if (cancelled) return;
        failures += 1;
        setEntry((prev) =>
          prev?.trackingId === trackingId && prev.kind === "ready"
            ? prev
            : { trackingId: trackingId!, kind: "error", status: null },
        );
        scheduleNext(Math.min(BASE_POLL_MS * 2 ** failures, MAX_POLL_MS));
      } finally {
        inFlight = false;
      }
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearTimeout(timer);
      } else if (!terminal) {
        void load();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    void load();

    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [trackingId]);

  if (!trackingId) return { kind: "idle", status: null };
  if (entry && entry.trackingId === trackingId) return { kind: entry.kind, status: entry.status };
  return { kind: "loading", status: null };
}
