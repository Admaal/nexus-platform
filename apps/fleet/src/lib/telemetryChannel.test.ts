import { describe, expect, it } from "vitest";
import { positionLabel, readPosition, telemetryTopic } from "./telemetryChannel";

const TRUCK = "cccccccc-0000-0000-0000-00000000000a";

describe("telemetryTopic", () => {
  it("usa el mismo nombre que el trigger de la base de datos", () => {
    expect(telemetryTopic(TRUCK)).toBe(`telemetry:${TRUCK}`);
  });
});

describe("readPosition", () => {
  const message = { truck_id: TRUCK, lat: 39.86, lon: -4.02, is_deviated: true };

  it("lee la posición del camión seguido", () => {
    expect(readPosition(message, TRUCK)).toEqual({ lat: 39.86, lon: -4.02, isDeviated: true });
  });

  it("descarta la posición de otro camión", () => {
    expect(readPosition(message, "demo-truck-1")).toBeNull();
  });

  it.each([
    ["nada", undefined],
    ["null", null],
    ["un texto", "39.86,-4.02"],
    ["sin latitud", { ...message, lat: null }],
    ["longitud como texto", { ...message, lon: "-4.02" }],
    ["sin marca de desvío", { truck_id: TRUCK, lat: 1, lon: 1 }],
    ["latitud NaN", { ...message, lat: Number.NaN }],
    ["longitud Infinity", { ...message, lon: Number.POSITIVE_INFINITY }],
    ["latitud fuera de rango (>90)", { ...message, lat: 91 }],
    ["latitud fuera de rango (<-90)", { ...message, lat: -90.1 }],
    ["longitud fuera de rango (>180)", { ...message, lon: 180.5 }],
    ["longitud fuera de rango (<-180)", { ...message, lon: -181 }],
  ])("descarta un mensaje mal formado: %s", (_name, payload) => {
    expect(readPosition(payload, TRUCK)).toBeNull();
  });
});

describe("positionLabel", () => {
  it("muestra latitud y longitud con dos decimales", () => {
    expect(positionLabel({ lat: 39.8641, lon: -4, isDeviated: false })).toBe("39.86, -4.00");
  });

  it("indica que espera señal mientras no hay posición", () => {
    expect(positionLabel(null)).toBe("esperando señal…");
  });
});
