/** Canal privado de Realtime donde la base publica las posiciones de un camión (ADR 0007). */
export const TELEMETRY_EVENT = "position";

export const telemetryTopic = (truckId: string): string => `telemetry:${truckId}`;

export type Position = { lat: number; lon: number; isDeviated: boolean };

/** Valida el mensaje del canal; null si está mal formado o es de otro camión. */
export function readPosition(payload: unknown, truckId: string): Position | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { truck_id, lat, lon, is_deviated } = payload as Record<string, unknown>;
  if (truck_id !== truckId) return null;
  if (typeof lat !== "number" || typeof lon !== "number" || typeof is_deviated !== "boolean") return null;
  return { lat, lon, isDeviated: is_deviated };
}

export function positionLabel(position: Position | null): string {
  return position ? `${position.lat.toFixed(2)}, ${position.lon.toFixed(2)}` : "esperando señal…";
}
