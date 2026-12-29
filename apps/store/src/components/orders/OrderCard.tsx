import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Badge } from "../ui/Badge";
import { FileIcon, TruckIcon } from "../ui/Icon";
import { isCancellable, orderRef, type OrderStep } from "@nexus/domain";
import { OrderTimeline } from "./OrderTimeline";
import type { Order } from "../../types";

export type ActionOutcome = { error?: { message: string } | null; redirecting?: boolean } | undefined;
export type ActionHandler<Args extends unknown[]> =
  | ((...args: Args) => Promise<ActionOutcome> | Promise<void> | ActionOutcome)
  | ((...args: Args) => void);

function isRedirectingOutcome(result: unknown): boolean {
  return Boolean(
    result &&
      typeof result === "object" &&
      "redirecting" in result &&
      (result as { redirecting?: unknown }).redirecting === true,
  );
}

function extractErrorMessage(result: unknown): string | null {
  if (result && typeof result === "object" && "error" in result) {
    const err = (result as { error?: unknown }).error;
    if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
      return (err as { message: string }).message;
    }
  }
  return null;
}

function useAsyncAction<Args extends unknown[]>(action: ActionHandler<Args> | undefined) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  // Al volver atrás desde Stripe Checkout por bfcache, rehabilitamos el botón retenido por keepBusy.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        busyRef.current = false;
        setBusy(false);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const run = useCallback(async (...args: Args): Promise<boolean> => {
    if (!action || busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    let keepBusy = false;
    try {
      const result = await action(...args);
      const message = extractErrorMessage(result);
      setError(message);
      keepBusy = message === null && isRedirectingOutcome(result);
      return message === null;
    } catch {
      setError("No se pudo completar la operación. Inténtalo de nuevo.");
      return false;
    } finally {
      if (!keepBusy) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [action]);

  return { busy, error, run };
}

interface OrderCardProps {
  order: Order;
  onRetryProcess?: ActionHandler<[orderId: string]> | undefined;
  onPay?: ActionHandler<[orderId: string]> | undefined;
  onCancel?: ActionHandler<[orderId: string]> | undefined;
  onOpenInvoice?: ActionHandler<[order: Order]> | undefined;
  steps?: readonly OrderStep[];
}

export function OrderCard({ order, onRetryProcess, onPay, onCancel, onOpenInvoice, steps = [] }: OrderCardProps) {
  const isCompleted = order.status === "COMPLETED";
  const ref = orderRef(order.id);
  const retryAction = useAsyncAction(onRetryProcess);
  const payAction = useAsyncAction(onPay);
  const cancelAction = useAsyncAction(onCancel);
  const invoiceAction = useAsyncAction(onOpenInvoice);
  const [confirming, setConfirming] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const closeFocusTarget = useRef<"cancel" | "card" | null>(null);
  const confirmTitleId = useId();
  const firstItem = order.items[0];
  const canCancel = !!onCancel && isCancellable({ orderStatus: order.status, shipmentStatus: order.shipments?.status });
  const isPaid = order.status !== "AWAITING_PAYMENT";

  // Al abrir la confirmación el foco va a «Sí, cancelar»; al cerrarla vuelve a «Cancelar pedido» o a la tarjeta.
  useEffect(() => {
    if (confirming) {
      confirmButton.current?.focus();
    } else if (closeFocusTarget.current === "cancel") {
      (cancelButton.current ?? cardRef.current)?.focus();
    } else if (closeFocusTarget.current === "card") {
      cardRef.current?.focus();
    }
    closeFocusTarget.current = null;
  }, [confirming]);

  const closeConfirm = () => {
    closeFocusTarget.current = "cancel";
    setConfirming(false);
  };

  const handleCancel = async () => {
    const ok = await cancelAction.run(order.id);
    closeFocusTarget.current = ok ? "card" : "cancel";
    setConfirming(false);
  };

  return (
    <div ref={cardRef} tabIndex={-1} className="order-card">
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
              onClick={() => void invoiceAction.run(order)}
              disabled={invoiceAction.busy}
            >
              <FileIcon className="icon--inline" /> {invoiceAction.busy ? "Abriendo factura..." : "Descargar Factura PDF"}
            </button>
          ) : order.status === "AWAITING_PAYMENT" ? (
            <button type="button" className="order-card__processing" onClick={() => void payAction.run(order.id)} disabled={payAction.busy}>
              {payAction.busy ? "Abriendo el pago..." : "Pagar ahora"}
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
              onClick={() => void retryAction.run(order.id)}
              disabled={retryAction.busy}
            >
              {retryAction.busy ? "Reenviando pedido..." : "No se pudo procesar. Pulsa para reintentar"}
            </button>
          ) : (
            !isCompleted && (
              <span className="order-card__processing">Generando factura... (se actualiza solo)</span>
            )
          )}
          {invoiceAction.error && isCompleted && (
            <p className="form-error" role="alert">{invoiceAction.error}</p>
          )}
          {payAction.error && order.status === "AWAITING_PAYMENT" && (
            <p className="form-error" role="alert">{payAction.error}</p>
          )}
          {retryAction.error && order.status === "FAILED" && (
            <p className="form-error" role="alert">{retryAction.error}</p>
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
                  onClick={() => void handleCancel()}
                  disabled={cancelAction.busy}
                >
                  {cancelAction.busy ? "Cancelando..." : "Sí, cancelar"}
                </button>
                <button type="button" className="order-card__cancel" onClick={closeConfirm} disabled={cancelAction.busy}>
                  No, mantener
                </button>
              </div>
            </div>
          )}
          {cancelAction.error && <p className="form-error" role="alert">{cancelAction.error}</p>}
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
  let target: URL;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      target = new URL(parsed.pathname.replace(/\/+$/, "") || "/", parsed.origin);
    } else {
      target = new URL("/", DEFAULT_FLEET_URL);
    }
  } catch {
    target = new URL("/", DEFAULT_FLEET_URL);
  }
  target.searchParams.set("tracking_id", orderId);
  return target.toString();
}
