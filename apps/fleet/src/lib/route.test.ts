import { describe, expect, it } from "vitest";
import type { LatLon } from "../types";
import { getRoutePoints, nextPointIndex } from "./route";

const points: LatLon[] = [
  [39.0, -4.0],
  [38.5, -4.0],
  [38.0, -4.0],
];

describe("nextPointIndex", () => {
  it("AC-11: sin posición guardada empieza en el origen", () => {
    expect(nextPointIndex(points, null)).toBe(0);
  });

  it("AC-10: sigue por el punto posterior al más cercano a la última posición", () => {
    expect(nextPointIndex(points, { lat: 38.5, lon: -4.0 })).toBe(2);
    expect(nextPointIndex(points, { lat: 38.99, lon: -4.01 })).toBe(1);
  });

  it("AC-10: si ya está en destino reenvía el último punto", () => {
    expect(nextPointIndex(points, { lat: 38.0, lon: -4.0 })).toBe(2);
  });
});

describe("getRoutePoints", () => {
  it("cachea los puntos de la ruta para no reconstruir el array en cada ping", () => {
    const first = getRoutePoints();
    const second = getRoutePoints();
    expect(first.length).toBeGreaterThan(0);
    expect(second).toBe(first);
  });
});
