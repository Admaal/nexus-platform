import { useRef } from "react";
import type { OrderStep } from "@nexus/domain";
import { OrderCard } from "./OrderCard";
import { useDrawerFocus, useEscapeToClose } from "../../hooks/useDrawer";
import { Button } from "../ui/Button";
import { PackageIcon } from "../ui/Icon";
import type { Order } from "../../types";

type OrderAction = (orderId: string) => Promise<{ error?: { message: string } | null } | void> | { error?: { message: string } | null } | void;
type InvoiceAction = (order: Order) => Promise<{ error?: { message: string } | null } | void> | { error?: { message: string } | null } | void;

interface OrdersDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  orders: Order[];
  ordersError?: string | null;
  onRetryOrders?: () => unknown;
  onRetryProcess?: OrderAction;
  onPay?: OrderAction;
  onCancel?: OrderAction;
  onOpenInvoice?: InvoiceAction;
  checkoutWarning?: string | undefined;
  stepsByOrder?: Record<string, OrderStep[]>;
}

export function OrdersDrawer({
  isOpen,
  onClose,
  orders,
  ordersError = null,
  onRetryOrders,
  onRetryProcess,
  onPay,
  onCancel,
  onOpenInvoice,
  checkoutWarning,
  stepsByOrder = {},
}: OrdersDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null);
  useEscapeToClose(isOpen, onClose);
  useDrawerFocus(isOpen, drawerRef);

  return (
    <>
      {isOpen && <div className="overlay" onClick={onClose} />}
      <aside
        ref={drawerRef}
        tabIndex={-1}
        className={`drawer drawer--right ${isOpen ? "drawer--open" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="Mis pedidos"
        inert={!isOpen}
      >
        <div className="drawer__header">
          <h2 className="drawer__title">Mis Pedidos</h2>
          <button type="button" className="drawer__close" onClick={onClose} aria-label="Cerrar">×</button>
        </div>

        <div className="drawer__body">
          {checkoutWarning && (
            <p className="form-error form-error--global" role="alert">
              {checkoutWarning}
            </p>
          )}
          {ordersError && (
            <div className="drawer__error" role="alert">
              <p className="form-error form-error--global">{ordersError}</p>
              {onRetryOrders && (
                <Button size="sm" variant="secondary" onClick={() => void onRetryOrders()}>
                  Reintentar
                </Button>
              )}
            </div>
          )}
          {orders.length === 0 && !ordersError ? (
            <div className="drawer__empty">
              <PackageIcon className="drawer__empty-icon" />
              <p>No tienes pedidos todavía</p>
            </div>
          ) : (
            <div className="orders-list">
              {orders.map((order) => (
                <OrderCard key={order.id} order={order} onRetryProcess={onRetryProcess} onPay={onPay} onCancel={onCancel} onOpenInvoice={onOpenInvoice} steps={stepsByOrder[order.id] ?? []} />
              ))}
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
