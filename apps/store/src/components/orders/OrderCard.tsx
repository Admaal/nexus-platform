import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "../ui/Badge";
import { FileIcon, TruckIcon } from "../ui/Icon";
import { isCancellable, orderRef, type OrderStep } from "@nexus/domain";
import { OrderTimeline } from "./OrderTimeline";
import type { Order } from "../../types";

interface OrderCardProps {
  order: Order;
  onRetryProcess?: ((orderId: string) => unknown) | undefined;
  onPay?: ((orderId: string) => unknown) | undefined;
  onCancel?: ((orderId: string) => unknown) | undefined;
  onOpenInvoice?: ((order: Order) => unknown) | undefined;
  steps?: readonly OrderStep[];
}

export function OrderCard({ order, onRetryProcess, onPay, onCancel, onOpenInvoice, steps = [] }: OrderCardProps) {
  const isCompleted = order.status === "COMPLETED";
  const ref = orderRef(order.id);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [openingInvoice, setOpeningInvoice] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const reopenFocus = useRef(false);
  const confirmTitleId = useId();
  const firstItem = order.items[0];
  const canCancel = !!onCancel && isCancellable({ orderStatus: order.status, shipmentStatus: order.shipments?.status });
  const isPaid = order.status !== "AWAITING_PAYMENT";

  // Al abrir la confirmación el foco va a «Sí, cancelar»; al cerrarla vuelve a «Cancelar pedido».
  useEffect(() => {
    if (confirming) confirmButton.current?.focus();
    else if (reopenFocus.current) cancelButton.current?.focus();
    reopenFocus.current = false;
  }, [confirming]);

  const closeConfirm = () => {
    reopenFocus.current = true;
    setConfirming(false);
  };

  const handleCancel = async () => {
    if (!onCancel || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const result = (await onCancel(order.id)) as { error?: { message: string } | null } | undefined;
      setCancelError(result?.error?.message ?? null);
      setConfirming(false);
    } finally {
      setCancelling(false);
    }
  };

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

  const handleOpenInvoice = async () => {
    if (!onOpenInvoice || openingInvoice) return;
    setOpeningInvoice(true);
    setInvoiceError(null);
    try {
      const result = (await onOpenInvoice(order)) as { error?: { message: string } | null } | undefined;
      setInvoiceError(result?.error?.message ?? null);
    } finally {
      setOpeningInvoice(false);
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
              onClick={() => void handleOpenInvoice()}
              disabled={openingInvoice}
            >
              <FileIcon className="icon--inline" /> {openingInvoice ? "Abriendo factura..." : "Descargar Factura PDF"}
            </button>
          ) : order.status === "AWAITING_PAYMENT" ? (
            <button type="button" className="order-card__processing" onClick={handlePay} disabled={paying}>
              {paying ? "Abriendo el pago..." : "Pagar ahora"}
            </button>
          ) : order.status === "CANCELLED" ? (
            <span className="order-card__processing">
              {order.failure_reason === "USER_CANCELLED" ? "Pedido cancelado." : "Pago caducado: el pedido se ha cancelado."}
            </span>
          ) : order.status === "REFUNDING" ? (
            <span className="order-card__processing">Reembolso en curso... (se actualiza solo)</span>
          ) : order.status === "REFUNDED" ? (
            <span className="order-card__processing">Pedido cancelado y reembolsado.</span>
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
          {invoiceError && isCompleted && (
            <p className="form-error" role="status">{invoiceError}</p>
          )}
          {payError && order.status === "AWAITING_PAYMENT" && (
            <p className="form-error" role="status">{payError}</p>
          )}
          {retryError && order.status === "FAILED" && (
            <p className="form-error" role="status">{retryError}</p>
          )}
          {canCancel && !confirming && (
            <button
              ref={cancelButton}
              type="button"
              className="order-card__cancel"
              onClick={() => setConfirming(true)}
            >
              Cancelar pedido
            </button>
          )}
          {canCancel && confirming && (
            <div className="order-card__confirm" role="group" aria-labelledby={confirmTitleId}>
              <p id={confirmTitleId} className="order-card__confirm-title">¿Cancelar el pedido?</p>
              <p className="order-card__confirm-text">
                {isPaid
                  ? `Se te devolverán ${order.total.toFixed(2)}€ al mismo medio de pago.`
                  : "No se te cobrará nada."}
              </p>
              <div className="order-card__confirm-actions">
                <button
                  ref={confirmButton}
                  type="button"
                  className="order-card__cancel order-card__cancel--confirm"
                  onClick={handleCancel}
                  disabled={cancelling}
                >
                  {cancelling ? "Cancelando..." : "Sí, cancelar"}
                </button>
                <button type="button" className="order-card__cancel" onClick={closeConfirm} disabled={cancelling}>
                  No, mantener
                </button>
              </div>
            </div>
          )}
          {cancelError && <p className="form-error" role="status">{cancelError}</p>}
        </div>
        <a
          href={fleetTrackingUrl(order.id)}
          target="_blank"
          rel="noopener noreferrer"
          className="order-card__track-link"
        >
          <TruckIcon className="icon--inline" /> Rastrear Envío
        </a>
      </div>
    </div>
  );
}

const DEFAULT_FLEET_URL = "http://localhost:5174";

function fleetTrackingUrl(orderId: string): string {
  const raw = import.meta.env.VITE_FLEET_URL || DEFAULT_FLEET_URL;
  let base = DEFAULT_FLEET_URL;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      base = raw.replace(/\/$/, "");
    }
  } catch {
    base = DEFAULT_FLEET_URL;
  }
  return `${base}/?tracking_id=${encodeURIComponent(orderId)}`;
}
