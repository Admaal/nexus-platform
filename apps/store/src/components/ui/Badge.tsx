import type { OrderStatus } from "../../types";

const STATUS_META: Record<OrderStatus, { className: string; label: string }> = {
  AWAITING_PAYMENT: { className: "badge--pending", label: "Esperando pago" },
  PENDING: { className: "badge--pending", label: "Pendiente" },
  PROCESSING: { className: "badge--processing", label: "En proceso" },
  COMPLETED: { className: "badge--completed", label: "Completado" },
  FAILED: { className: "badge--failed", label: "Fallido" },
  CANCELLED: { className: "badge--failed", label: "Cancelado" },
  REFUNDING: { className: "badge--processing", label: "Reembolsando" },
  REFUNDED: { className: "badge--failed", label: "Reembolsado" },
};

export function Badge({ status }: { status: OrderStatus }) {
  const meta = STATUS_META[status] ?? { className: "badge--pending", label: status };
  return (
    <span className={`badge ${meta.className}`}>
      {meta.label}
    </span>
  );
}
