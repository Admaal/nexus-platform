import { describe, expect, it } from "vitest";
import { shipmentLabel, trackingProgress } from "./shipmentStatus";

describe("shipmentLabel", () => {
  it.each([
    ["PENDING", "Preparando el envío"],
    ["IN_TRANSIT", "En camino"],
    ["DELIVERED", "Entregado"],
    ["FAILED", "Incidencia con el envío"],
    ["CANCELLED", "Envío cancelado"],
  ])("%s → %s", (status, label) => {
    expect(shipmentLabel(status)).toBe(label);
  });

  it("indica que está consultando mientras no hay dato", () => {
    expect(shipmentLabel(null)).toBe("Consultando el estado…");
  });

  it("no inventa texto para estados desconocidos", () => {
    expect(shipmentLabel("OTRO")).toBe("Estado desconocido");
  });
});

describe("trackingProgress con el pedido cancelado", () => {
  it("un envío cancelado lo dice y no aparenta movimiento", () => {
    expect(trackingProgress("CANCELLED", { isSimulating: true, isFinished: false })).toEqual({
      label: "Pedido cancelado: el envío se ha detenido.",
      tone: "waiting",
    });
  });

  it("FLEET-M5: not-found, error y FAILED muestran mensajes coherentes en lugar de Preparando ruta...", () => {
    expect(trackingProgress(null, { isSimulating: false, isFinished: false }, "not-found").label).not.toBe("Preparando ruta...");
    expect(trackingProgress(null, { isSimulating: false, isFinished: false }, "error").label).not.toBe("Preparando ruta...");
    expect(trackingProgress("FAILED", { isSimulating: false, isFinished: false }, "ready").label).not.toBe("Preparando ruta...");
  });
});
