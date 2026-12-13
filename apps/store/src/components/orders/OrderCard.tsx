import { useState } from "react";
import { Badge } from "../ui/Badge";
import { FileIcon, TruckIcon } from "../ui/Icon";
import { orderRef, type OrderStep } from "@nexus/domain";
import { OrderTimeline } from "./OrderTimeline";
import type { Order } from "../../types";

interface OrderCardProps {
  order: Order;
  onRetryProcess?: ((orderId: string) => unknown) | undefined;
  onPay?: ((orderId: string) => unknown) | undefined;
  onOpenInvoice?: ((order: Order) => unknown) | undefined;
  steps?: readonly OrderStep[];
}

export function OrderCard({ order, onRetryProcess, onPay, onOpenInvoice, steps = [] }: OrderCardProps) {
  const isCompleted = order.status === "COMPLETED";
  const ref = orderRef(order.id);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const firstItem = order.items[0];

  const handleRetry = async () => {
    if (!onRetryProcess || retrying) return;
    setRetrying(true);
    setRetryError(null);
    try {
      const result = (await onRetryProcess(order.id)) as { error?: { message: string } | null } | undefined;
      setRetryError(result?.error?.message ?? null);
    } finally {
      setRetrying(false);
    }
  };

  const handlePay = async () => {
    if (!onPay || paying) return;
    setPaying(true);
    setPayError(null);
    try {
      const result = (await onPay(order.id)) as { error?: { message: string } | null } | undefined;
      setPayError(result?.error?.message ?? null);
    } finally {
      setPaying(false);
    }
  };

  return (
    <div className="order-card">
      <div className="order-card__header">
        <strong className="order-card__name">
          {firstItem
            ? `${firstItem.name}${order.items.length > 1 ? ` y ${order.items.length - 1} más` : ""}`
            : "Pedido Web"}
        </strong>
        <Badge status={order.status} />
      </div>
      <div className="order-card__meta-group">
        <p className="order-card__ref">Ref: {ref}</p>
        <p className="order-card__ref order-card__total">
          {order.total ? `${order.total.toFixed(2)}€` : ""}
        </p>
      </div>

      <details className="order-card__flow" open={!isCompleted}>
        <summary className="order-card__flow-summary">Cómo funciona</summary>
        <OrderTimeline order={order} steps={steps} />
      </details>

      <div className="order-card__actions-wrapper">
        <div className="order-card__action">
          {isCompleted && order.invoice_path ? (
            <button
              type="button"
              className="order-card__invoice-link"
              onClick={() => void onOpenInvoice?.(order)}
            >
              <FileIcon className="icon--inline" /> Descargar Factura PDF
            </button>
          ) : order.status === "AWAITING_PAYMENT" ? (
            <button type="button" className="order-card__processing" onClick={handlePay} disabled={paying}>
              {paying ? "Abriendo el pago..." : "Pagar ahora"}
            </button>
          ) : order.status === "CANCELLED" ? (
            <span className="order-card__processing">Pago caducado: el pedido se ha cancelado.</span>
          ) : order.status === "FAILED" ? (
            <button
              type="button"
              className="order-card__processing"
              onClick={handleRetry}
              disabled={retrying}
            >
              {retrying ? "Reenviando pedido..." : "No se pudo procesar. Pulsa para reintentar"}
            </button>
          ) : (
            !isCompleted && (
              <span className="order-card__processing">Generando factura... (se actualiza solo)</span>
            )
          )}
          {payError && order.status === "AWAITING_PAYMENT" && (
            <p className="form-error" role="status">{payError}</p>
          )}
          {retryError && order.status === "FAILED" && (
            <p className="form-error" role="status">{retryError}</p>
          )}
        </div>
        <a
          href={`${(import.meta.env.VITE_FLEET_URL || "http://localhost:5174").replace(/\/$/, "")}/?tracking_id=${order.id}`}
          target="_blank"
          rel="noreferrer"
          className="order-card__track-link"
        >
          <TruckIcon className="icon--inline" /> Rastrear Envío
        </a>
      </div>
    </div>
  );
}
