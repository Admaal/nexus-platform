import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { Navbar } from "../components/layout/Navbar";
import { Footer } from "../components/layout/Footer";
import { HeroSection } from "../components/sections/HeroSection";
import { FeaturesSection } from "../components/sections/FeaturesSection";
import { ReviewsSection } from "../components/sections/ReviewsSection";
import { ProductGrid } from "../components/products/ProductGrid";
import { CartDrawer } from "../components/cart/CartDrawer";
import { OrdersDrawer } from "../components/orders/OrdersDrawer";
import { SupportWidget } from "../components/support/SupportWidget";
import { useSupportChat } from "../hooks/useSupportChat";
import { useProducts } from "../hooks/useProducts";
import type { Cart } from "../hooks/useCart";
import type { Orders } from "../hooks/useOrders";

interface LocationState {
  ordersOpen?: boolean;
  checkoutWarning?: string;
}

export function StorePage({ cart, orders }: { cart: Cart; orders: Orders }) {
  const { products, loading, error, reload } = useProducts();
  const { syncWithCatalog } = cart;
  useEffect(() => {
    if (products.length > 0) syncWithCatalog(products);
  }, [products, syncWithCatalog]);
  const location = useLocation();
  const state = location.state as LocationState | null;
  const [cartOpen, setCartOpen] = useState(false);
  // Stripe vuelve con ?paid=<id> o ?cancelled=<id>: se abren los pedidos para ver su estado.
  const returnedFromCheckout = /[?&](paid|cancelled)=/.test(location.search);
  const [ordersOpen, setOrdersOpen] = useState(() => !!state?.ordersOpen || returnedFromCheckout);
  // Al confirmar una propuesta del asistente se refrescan los pedidos.
  const chat = useSupportChat({ onOrdersChanged: orders.fetchOrders });

  const scrollToProducts = () => {
    document.getElementById("productos")?.scrollIntoView({ behavior: "smooth" });
  };

  return (
    <div className="page">
      <Navbar
        itemCount={cart.itemCount}
        onCartOpen={() => setCartOpen(true)}
        onOrdersOpen={() => setOrdersOpen(true)}
      />

      <main>
        <HeroSection onShopClick={scrollToProducts} />

        <section className="section catalog" id="productos" aria-labelledby="catalog-title">
          <div className="container">
            <h2 className="section__title" id="catalog-title">Productos destacados</h2>
            <ProductGrid products={products} loading={loading} error={error} onRetry={reload} onAddToCart={cart.addItem} />
          </div>
        </section>

        <div id="reviews">
          <ReviewsSection />
        </div>

        <div id="features">
          <FeaturesSection />
        </div>
      </main>

      <Footer />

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
        onClose={() => setOrdersOpen(false)}
        orders={orders.orders}
        onRetryProcess={orders.retryProcessOrder}
        onPay={orders.payOrder}
        onCancel={orders.cancelOrder}
        onOpenInvoice={orders.openInvoice}
        stepsByOrder={orders.steps}
        checkoutWarning={state?.checkoutWarning}
      />
      <SupportWidget chat={chat} />
    </div>
  );
}
