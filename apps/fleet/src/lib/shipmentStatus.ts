export type ShipmentStatus = "PENDING" | "IN_TRANSIT" | "DELIVERED" | "FAILED";

const LABELS: Record<ShipmentStatus, string> = {
  PENDING: "Preparando el envío",
  IN_TRANSIT: "En camino",
  DELIVERED: "Entregado",
  FAILED: "Incidencia con el envío",
};

/** Texto para el cliente a partir del estado de envío guardado en base de datos. */
export function shipmentLabel(status: string | null): string {
  if (status === null) return "Consultando el estado…";
  return LABELS[status as ShipmentStatus] ?? "Estado desconocido";
}

export type TrackingProgress = { label: string; tone: "done" | "moving" | "waiting" };

/** Aviso de la tarjeta del cliente. Solo el estado del servidor puede decir que está entregado. */
export function trackingProgress(
  status: string | null,
  trip: { isSimulating: boolean; isFinished: boolean },
): TrackingProgress {
  if (status === "DELIVERED") return { label: "¡Pedido Entregado con éxito!", tone: "done" };
  if (trip.isFinished) return { label: "Vehículo en destino. Confirmando entrega…", tone: "waiting" };
  if (trip.isSimulating) return { label: "En tránsito hacia Peligros", tone: "moving" };
  return { label: "Preparando ruta...", tone: "waiting" };
}
