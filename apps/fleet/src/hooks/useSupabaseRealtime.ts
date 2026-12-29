import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPublicSupabase, STARTING_POINT } from "../lib/supabase";
import { env } from "../lib/env";
import { readPosition, telemetryTopic, TELEMETRY_EVENT, type Position } from "../lib/telemetryChannel";
import type { AddLog, LatLon } from "../types";

export type RealtimeConnectionState = "connecting" | "connected" | "error";

export function useSupabaseRealtime(addLog: AddLog, trackingId: string | null, enabled = true) {
  const activeTruckId = trackingId || env.TRUCK_ID || "";
  const [trackedTruckId, setTrackedTruckId] = useState(activeTruckId);
  const [lastPosition, setLastPosition] = useState<Position | null>(null);
  const [isDeviated, setIsDeviated] = useState(false);
  const [connectionState, setConnectionState] = useState<RealtimeConnectionState>("connecting");
  const addLogRef = useRef(addLog);
  const hasLivePositionRef = useRef(false);

  useEffect(() => {
    addLogRef.current = addLog;
  }, [addLog]);

  if (trackedTruckId !== activeTruckId) {
    setTrackedTruckId(activeTruckId);
    setLastPosition(null);
    setIsDeviated(false);
    setConnectionState("connecting");
  }

  useEffect(() => {
    hasLivePositionRef.current = false;
  }, [activeTruckId]);

  useEffect(() => {
    if (!enabled || !activeTruckId) return undefined;
    const supabase = getPublicSupabase();

    // La tabla no es legible: la base publica cada posición en el canal privado del camión.
    const channel = supabase
      .channel(telemetryTopic(activeTruckId), { config: { private: true } })
      .on("broadcast", { event: TELEMETRY_EVENT }, ({ payload }) => {
        const position = readPosition(payload, activeTruckId);
        if (!position) return;

        hasLivePositionRef.current = true;
        setLastPosition(position);
        setIsDeviated(position.isDeviated);

        if (position.isDeviated) {
          addLogRef.current(
            `Desvío crítico detectado (>2000m) en [${position.lat.toFixed(2)}, ${position.lon.toFixed(2)}]`,
            "warning",
          );
        }
      })
      .subscribe((status, err) => {
        if (status === "SUBSCRIBED") {
          setConnectionState("connected");
          return;
        }
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setConnectionState("error");
          addLogRef.current(
            `Conexión en tiempo real interrumpida (${status})${err ? `: ${err.message}` : ""}.`,
            "warning",
          );
        }
      });

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [activeTruckId, enabled]);

  const truckPosition = useMemo<LatLon>(
    () => (lastPosition ? [lastPosition.lat, lastPosition.lon] : STARTING_POINT),
    [lastPosition],
  );

  // Posición guardada en el servidor: se aplica al abrir y al entregarse, por si en vivo no llegó.
  const showPosition = useCallback(
    ({ lat, lon }: { lat: number; lon: number }, options?: { preserveLive?: boolean }) => {
      if (options?.preserveLive && hasLivePositionRef.current) return;
      setLastPosition({ lat, lon, isDeviated: false });
      setIsDeviated(false);
    },
    [],
  );

  const resetPosition = useCallback(() => {
    hasLivePositionRef.current = false;
    setLastPosition(null);
    setIsDeviated(false);
  }, []);

  const resetDeviation = useCallback(() => setIsDeviated(false), []);

  return {
    truckPosition,
    lastPosition,
    isDeviated,
    connectionState: enabled ? connectionState : "connecting",
    showPosition,
    resetPosition,
    resetDeviation,
  };
}
