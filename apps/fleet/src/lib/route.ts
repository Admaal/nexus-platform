import rutaData from "../ruta_toledo_peligros.json";
import type { LatLon } from "../types";

/** Índice por el que seguir: el posterior al más cercano a la última posición (0 si no hay). */
export function nextPointIndex(points: LatLon[], last: { lat: number; lon: number } | null): number {
  if (!last) return 0;
  // Basta comparar: un grado de longitud mide unos 0,8 de latitud en esta ruta.
  const distance = ([lat, lon]: LatLon) => Math.hypot(lat - last.lat, (lon - last.lon) * 0.8);
  let nearest = 0;
  points.forEach((point, i) => {
    const best = points[nearest];
    if (best && distance(point) < distance(best)) nearest = i;
  });
  return Math.min(nearest + 1, points.length - 1);
}

/** Puntos de la ruta Toledo → Peligros como [lat, lon]. */
export function getRoutePoints(): LatLon[] {
  const coordinates = rutaData.features[0]?.geometry.coordinates ?? [];
  return coordinates.flatMap((point): LatLon[] => {
    const [lon, lat] = point;
    return lon === undefined || lat === undefined ? [] : [[lat, lon]];
  });
}
