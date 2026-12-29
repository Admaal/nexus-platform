export type ShipmentStatus = "PENDING" | "IN_TRANSIT" | "DELIVERED" | "FAILED" | "CANCELLED";

const LABELS: Record<ShipmentStatus, string> = {
  PENDING: "Preparando el envío",
  IN_TRANSIT: "En camino",
  DELIVERED: "Entregado",
  FAILED: "Incidencia con el envío",
  CANCELLED: "Envío cancelado",
};

/** Texto para el cliente a partir del estado de envío guardado en base de datos. */
export function shipmentLabel(status: string | null): string {
  if (status === null) return "Consultando el estado…";
  return LABELS[status as ShipmentStatus] ?? "Estado desconocido";
}

export type TrackingProgress = { label: string; tone: "done" | "moving" | "waiting" };
export type TrackingShipmentKind = "idle" | "loading" | "ready" | "not-found" | "error";

/** Aviso de la tarjeta del cliente. Solo el estado del servidor puede decir que está entregado. */
export function trackingProgress(
  status: string | null,
  trip: { isSimulating: boolean; isFinished: boolean },
  kind?: TrackingShipmentKind,
): TrackingProgress {
  if (kind === "not-found") return { label: "No encontramos un envío con ese identificador.", tone: "waiting" };
  if (kind === "error") return { label: "No se pudo consultar el estado del envío. Reintentando…", tone: "waiting" };
  if (status === "DELIVERED") return { label: "¡Pedido Entregado con éxito!", tone: "done" };
  if (status === "CANCELLED") return { label: "Pedido cancelado: el envío se ha detenido.", tone: "waiting" };
  if (status === "FAILED") return { label: "Hay una incidencia con el envío.", tone: "waiting" };
  if (trip.isFinished) return { label: "Vehículo en destino. Confirmando entrega…", tone: "waiting" };
  if (trip.isSimulating) return { label: "En tránsito hacia Peligros", tone: "moving" };
  return { label: "Preparando ruta...", tone: "waiting" };
}
