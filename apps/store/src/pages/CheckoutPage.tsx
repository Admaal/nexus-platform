import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { ORDER_LIMITS } from "@nexus/domain";
import { Navbar } from "../components/layout/Navbar";
import { Button } from "../components/ui/Button";
import { ResponsiveImage } from "../components/ui/ResponsiveImage";
import { ArrowRightIcon, CartIcon, InfoIcon } from "../components/ui/Icon";
import { getProductImageSources } from "../lib/constants";
import { CartDrawer } from "../components/cart/CartDrawer";
import { OrdersDrawer } from "../components/orders/OrdersDrawer";
import type { Cart } from "../hooks/useCart";
import type { Orders } from "../hooks/useOrders";

// Sin JIT, Zod no prueba `new Function`, que la CSP bloquea. Antes de crear el esquema.
z.config({ jitless: true });

const checkoutSchema = z.object({
  name: z
    .string()
    .trim()
    .min(ORDER_LIMITS.name.min, "El nombre debe tener al menos 2 caracteres")
    .max(ORDER_LIMITS.name.max, "El nombre admite como máximo 80 caracteres"),
  email: z
    .string()
    .trim()
    .email("Correo electrónico inválido")
    .max(ORDER_LIMITS.email.max, "El correo admite como máximo 254 caracteres"),
  address: z
    .string()
    .trim()
    .min(ORDER_LIMITS.address.min, "La dirección es obligatoria y debe ser real")
    .max(ORDER_LIMITS.address.max, "La dirección admite como máximo 200 caracteres"),
});

type CheckoutFormData = z.infer<typeof checkoutSchema>;

export function CheckoutPage({ cart, orders }: { cart: Cart; orders: Orders }) {
  const navigate = useNavigate();
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<CheckoutFormData>({
    resolver: zodResolver(checkoutSchema),
    defaultValues: {
      name: "",
      email: "",
      address: "",
    },
  });

  const onSubmit = async (data: CheckoutFormData) => {
    setGlobalError(null);
    const { error, warning, redirecting } = await orders.createOrder(cart.items, data);

    if (error) {
      setGlobalError(error.message || "Error al procesar el pedido. Inténtalo de nuevo.");
      return;
    }

    if (redirecting) {
      setRedirecting(true);
      cart.clearCart();
      return;
    }

    cart.clearCart();
    navigate("/", { state: { ordersOpen: true, checkoutWarning: warning } });
  };

  if (redirecting) {
    return (
      <div className="page">
        <Navbar itemCount={0} onCartOpen={() => setCartOpen(true)} onOrdersOpen={() => setOrdersOpen(true)} />
        <main className="container checkout-empty" role="status" aria-live="polite">
          <h1>Redirigiendo a la pasarela de pago…</h1>
        </main>
      </div>
    );
  }

  if (cart.items.length === 0) {
    return (
      <div className="page">
        <Navbar itemCount={0} onCartOpen={() => setCartOpen(true)} onOrdersOpen={() => setOrdersOpen(true)} />
        <main className="container checkout-empty">
          <CartIcon className="checkout-empty__icon" />
          <h1>Tu carrito está vacío</h1>
          {cart.notice && <p className="cart-notice" role="status">{cart.notice}</p>}
          <Button variant="primary" onClick={() => navigate("/")}>Volver a la tienda</Button>
        </main>
        <CartDrawer
          isOpen={cartOpen}
          onClose={() => setCartOpen(false)}
          items={cart.items}
          total={cart.total}
          onRemove={cart.removeItem}
          onUpdateQuantity={cart.updateQuantity}
          notice={cart.notice}
        />
        <CheckoutOrdersDrawer isOpen={ordersOpen} onClose={() => setOrdersOpen(false)} orders={orders} />
      </div>
    );
  }

  return (
    <div className="page">
      <Navbar itemCount={cart.itemCount} onCartOpen={() => setCartOpen(true)} onOrdersOpen={() => setOrdersOpen(true)} />

      <main className="container checkout-layout">
        <section className="checkout-form-section">
          <h1 className="checkout-title">Finalizar compra</h1>
          <form className="checkout-form" onSubmit={handleSubmit(onSubmit)} noValidate>
            {globalError && <p className="form-error form-error--global" role="alert">{globalError}</p>}

            <div className="form-group">
              <label className="form-label" htmlFor="name">Nombre completo</label>
              <input
                id="name"
                type="text"
                className={`form-input ${errors.name ? "form-input--error" : ""}`}
                placeholder="Ada Lovelace"
                autoComplete="name"
                maxLength={ORDER_LIMITS.name.max}
                aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? "name-error" : undefined}
                {...register("name")}
              />
              {errors.name && <p id="name-error" className="form-error">{errors.name.message}</p>}
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="email">Correo electrónico</label>
              <input
                id="email"
                type="email"
                className={`form-input ${errors.email ? "form-input--error" : ""}`}
                placeholder="ada@mail.com"
                autoComplete="email"
                maxLength={ORDER_LIMITS.email.max}
                aria-invalid={Boolean(errors.email)}
                aria-describedby={errors.email ? "email-error" : undefined}
                {...register("email")}
              />
              {errors.email && <p id="email-error" className="form-error">{errors.email.message}</p>}
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="address">Dirección de envío</label>
              <input
                id="address"
                type="text"
                className={`form-input ${errors.address ? "form-input--error" : ""}`}
                placeholder="Calle Mayor 1, 28001 Madrid"
                autoComplete="street-address"
                maxLength={ORDER_LIMITS.address.max}
                aria-invalid={Boolean(errors.address)}
                aria-describedby={errors.address ? "address-error" : undefined}
                {...register("address")}
              />
              {errors.address && <p id="address-error" className="form-error">{errors.address.message}</p>}
            </div>

            <div className="checkout__privacy-wrap">
              <p className="checkout__privacy-notice">
                <InfoIcon className="icon--inline" /> <strong>Privacidad:</strong> Al usar este portfolio, aceptas que los datos introducidos (nombre, email, dirección)
                se guarden en una base de datos pública de prueba y se borran a los 30 días. <strong>Usa datos ficticios.</strong>
              </p>
            </div>

            <Button
              variant="primary"
              type="submit"
              disabled={isSubmitting}
              className="btn--full checkout-submit"
            >
              {isSubmitting ? (
                "Procesando..."
              ) : (
                <>Confirmar Pedido <ArrowRightIcon className="icon--inline" /></>
              )}
            </Button>
          </form>
        </section>

        <aside className="checkout-summary">
          <h2 className="checkout-summary__title">Resumen del pedido</h2>
          {cart.notice && <p className="cart-notice" role="status">{cart.notice}</p>}
          <div className="checkout-items">
            {cart.items.map((item) => {
              const image = getProductImageSources(item.name);

              return (
                <div key={item.id} className="checkout-item">
                  <ResponsiveImage
                    {...image}
                    alt={item.name}
                    className="checkout-item__img"
                    sizes="48px"
                    decoding="async"
                    width={48}
                    height={60}
                  />
                  <div className="checkout-item__info">
                    <p className="checkout-item__name">{item.name}</p>
                    <p className="checkout-item__meta">× {item.quantity}</p>
                  </div>
                  <span className="checkout-item__price">{(item.price * item.quantity).toFixed(2)}€</span>
                </div>
              );
            })}
          </div>
          <div className="checkout-summary__total">
            <span>Total</span>
            <span className="checkout-summary__total-amount">{cart.total.toFixed(2)}€</span>
          </div>
        </aside>
      </main>
      <CartDrawer
        isOpen={cartOpen}
        onClose={() => setCartOpen(false)}
        items={cart.items}
        total={cart.total}
        onRemove={cart.removeItem}
        onUpdateQuantity={cart.updateQuantity}
        notice={cart.notice}
      />
      <CheckoutOrdersDrawer isOpen={ordersOpen} onClose={() => setOrdersOpen(false)} orders={orders} />
    </div>
  );
}

/** Mismo panel de pedidos que en la tienda: pagar, reintentar, cancelar y factura. */
function CheckoutOrdersDrawer({ isOpen, onClose, orders }: { isOpen: boolean; onClose: () => void; orders: Orders }) {
  return (
    <OrdersDrawer
      isOpen={isOpen}
      onClose={onClose}
      orders={orders.orders}
      onRetryProcess={orders.retryProcessOrder}
      onPay={orders.payOrder}
      onCancel={orders.cancelOrder}
      onOpenInvoice={orders.openInvoice}
      stepsByOrder={orders.steps}
    />
  );
}
