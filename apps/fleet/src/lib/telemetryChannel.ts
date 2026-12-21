/** Canal privado de Realtime donde la base publica las posiciones de un camión (ADR 0007). */
export const TELEMETRY_EVENT = "position";

export const telemetryTopic = (truckId: string): string => `telemetry:${truckId}`;

export type Position = { lat: number; lon: number; isDeviated: boolean };

/** Comprueba que lat/lon sean números finitos dentro de rangos geográficos válidos. */
export function isValidCoordinates(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

/** Valida el mensaje del canal; null si está mal formado o es de otro camión. */
export function readPosition(payload: unknown, truckId: string): Position | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { truck_id, lat, lon, is_deviated } = payload as Record<string, unknown>;
  if (truck_id !== truckId) return null;
  if (!isValidCoordinates(lat, lon) || typeof is_deviated !== "boolean") return null;
  return { lat: lat as number, lon: lon as number, isDeviated: is_deviated };
}

export function positionLabel(position: Position | null): string {
  return position ? `${position.lat.toFixed(2)}, ${position.lon.toFixed(2)}` : "esperando señal…";
}
