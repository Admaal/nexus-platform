import { useEffect, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { Navbar } from "./Navbar";
import { CartDrawer } from "../cart/CartDrawer";
import { OrdersDrawer } from "../orders/OrdersDrawer";
import { SupportWidget } from "../support/SupportWidget";
import { useSupportChat } from "../../hooks/useSupportChat";
import type { Cart } from "../../hooks/useCart";
import type { Orders } from "../../hooks/useOrders";

interface LocationState {
  ordersOpen?: boolean;
  checkoutWarning?: string;
}

type ActiveDrawer = "cart" | "orders" | null;

function stripCheckoutParams(search: string): { hasCheckoutParam: boolean; cleanedSearch: string } {
  const params = new URLSearchParams(search);
  const hasCheckoutParam = params.has("paid") || params.has("cancelled");
  if (!hasCheckoutParam) return { hasCheckoutParam: false, cleanedSearch: search };
  params.delete("paid");
  params.delete("cancelled");
  const next = params.toString();
  return { hasCheckoutParam: true, cleanedSearch: next ? `?${next}` : "" };
}

export function StoreLayout({ cart, orders }: { cart: Cart; orders: Orders }) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as LocationState | null;
  // Stripe vuelve con ?paid=<id> o ?cancelled=<id>: se abren los pedidos y se limpian solo esos parámetros.
  const { hasCheckoutParam: returnedFromCheckout, cleanedSearch } = stripCheckoutParams(location.search);
  const hasTransientState = Boolean(state?.ordersOpen || state?.checkoutWarning !== undefined);

  const [activeDrawer, setActiveDrawer] = useState<ActiveDrawer>(() =>
    state?.ordersOpen || returnedFromCheckout ? "orders" : null,
  );
  const [checkoutWarning, setCheckoutWarning] = useState<string | undefined>(() => state?.checkoutWarning);
  const [trackedLocationKey, setTrackedLocationKey] = useState(location.key);
  const [trackedPathname, setTrackedPathname] = useState(location.pathname);

  if (trackedLocationKey !== location.key) {
    setTrackedLocationKey(location.key);
    const pathnameChanged = trackedPathname !== location.pathname;
    if (pathnameChanged) {
      setTrackedPathname(location.pathname);
    }
    if (state?.ordersOpen || returnedFromCheckout) {
      setActiveDrawer("orders");
      setCheckoutWarning(state?.checkoutWarning);
    } else if (state?.checkoutWarning !== undefined) {
      setCheckoutWarning(state.checkoutWarning);
    } else if (pathnameChanged) {
      setActiveDrawer(null);
      setCheckoutWarning(undefined);
    }
  }

  useEffect(() => {
    if (returnedFromCheckout || hasTransientState) {
      navigate(`${location.pathname}${cleanedSearch}${location.hash}`, { replace: true, state: null });
    }
  }, [returnedFromCheckout, hasTransientState, location.pathname, cleanedSearch, location.hash, navigate]);

  // Al confirmar una propuesta del asistente se refrescan los pedidos.
  const chat = useSupportChat({ onOrdersChanged: orders.fetchOrders });

  return (
    <div className="page">
      <Navbar
        itemCount={cart.itemCount}
        onCartOpen={() => setActiveDrawer("cart")}
        onOrdersOpen={() => setActiveDrawer("orders")}
      />

      <Outlet />

      <CartDrawer
        isOpen={activeDrawer === "cart"}
        onClose={() => setActiveDrawer((curr) => (curr === "cart" ? null : curr))}
        items={cart.items}
        total={cart.total}
        onRemove={cart.removeItem}
        onUpdateQuantity={cart.updateQuantity}
        notice={cart.notice}
        onDismissNotice={cart.dismissNotice}
      />
      <OrdersDrawer
        isOpen={activeDrawer === "orders"}
        onClose={() => {
          setActiveDrawer((curr) => (curr === "orders" ? null : curr));
          setCheckoutWarning(undefined);
        }}
        orders={orders.orders}
        ordersError={orders.ordersError}
        onRetryOrders={orders.fetchOrders}
        onRetryProcess={orders.retryProcessOrder}
        onPay={orders.payOrder}
        onCancel={orders.cancelOrder}
        onOpenInvoice={orders.openInvoice}
        stepsByOrder={orders.steps}
        checkoutWarning={checkoutWarning}
      />
      <SupportWidget chat={chat} />
    </div>
  );
}
