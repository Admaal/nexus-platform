import { useCallback, useEffect, useState } from "react";
import { getSupabase, STARTING_POINT } from "../lib/supabase";
import { env } from "../lib/env";
import { readPosition, telemetryTopic, TELEMETRY_EVENT, type Position } from "../lib/telemetryChannel";
import type { AddLog, LatLon } from "../types";

export function useSupabaseRealtime(addLog: AddLog, trackingId: string | null) {
  const [lastPosition, setLastPosition] = useState<Position | null>(null);
  const [isDeviated, setIsDeviated] = useState(false);

  const activeTruckId = trackingId || env.TRUCK_ID;

  useEffect(() => {
    const supabase = getSupabase();

    // La tabla no es legible: la base publica cada posición en el canal privado del camión.
    const channel = supabase
      .channel(telemetryTopic(activeTruckId), { config: { private: true } })
      .on("broadcast", { event: TELEMETRY_EVENT }, ({ payload }) => {
        const position = readPosition(payload, activeTruckId);
        if (!position) return;

        setLastPosition(position);
        setIsDeviated(position.isDeviated);

        if (position.isDeviated) {
          addLog(
            `Desvío crítico detectado (>2000m) en [${position.lat.toFixed(2)}, ${position.lon.toFixed(2)}]`,
            "warning",
          );
        }
      })
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [addLog, activeTruckId]);

  const truckPosition: LatLon = lastPosition ? [lastPosition.lat, lastPosition.lon] : STARTING_POINT;

  // Posición guardada en el servidor: se aplica al abrir y al entregarse, por si en vivo no llegó.
  const showPosition = useCallback(({ lat, lon }: { lat: number; lon: number }) => {
    setLastPosition({ lat, lon, isDeviated: false });
    setIsDeviated(false);
  }, []);

  const resetPosition = () => {
    setLastPosition(null);
    setIsDeviated(false);
  };

  const resetDeviation = () => setIsDeviated(false);

  return { truckPosition, lastPosition, isDeviated, showPosition, resetPosition, resetDeviation };
}
