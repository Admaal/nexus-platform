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

export function StoreLayout({ cart, orders }: { cart: Cart; orders: Orders }) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as LocationState | null;
  // Stripe vuelve con ?paid=<id> o ?cancelled=<id>: se abren los pedidos y se limpia la URL.
  const returnedFromCheckout = /[?&](paid|cancelled)=/.test(location.search);

  const [cartOpen, setCartOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(() => !!state?.ordersOpen || returnedFromCheckout);
  const [checkoutWarning, setCheckoutWarning] = useState<string | undefined>(() => state?.checkoutWarning);
  const [trackedLocationKey, setTrackedLocationKey] = useState(location.key);

  if (trackedLocationKey !== location.key) {
    setTrackedLocationKey(location.key);
    if (state?.ordersOpen || returnedFromCheckout) {
      setOrdersOpen(true);
    }
    setCheckoutWarning(state?.checkoutWarning);
  }

  useEffect(() => {
    if (returnedFromCheckout) {
      navigate(`${location.pathname}${location.hash}`, { replace: true, state: location.state });
    }
  }, [returnedFromCheckout, location.pathname, location.hash, location.state, navigate]);

  // Al confirmar una propuesta del asistente se refrescan los pedidos.
  const chat = useSupportChat({ onOrdersChanged: orders.fetchOrders });

  return (
    <div className="page">
      <Navbar
        itemCount={cart.itemCount}
        onCartOpen={() => setCartOpen(true)}
        onOrdersOpen={() => setOrdersOpen(true)}
      />

      <Outlet />

      <CartDrawer
        isOpen={cartOpen}
        onClose={() => setCartOpen(false)}
        items={cart.items}
        total={cart.total}
        onRemove={cart.removeItem}
        onUpdateQuantity={cart.updateQuantity}
        notice={cart.notice}
      />
      <OrdersDrawer
        isOpen={ordersOpen}
        onClose={() => {
          setOrdersOpen(false);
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
