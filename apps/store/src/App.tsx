import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, useLocation } from "react-router-dom";
import { useCart } from "./hooks/useCart";
import { useCartCatalogSync } from "./hooks/useCartCatalogSync";
import { useOrders } from "./hooks/useOrders";
import { StorePage } from "./pages/StorePage";
import { AuthProvider } from "./contexts/AuthContext";

const CheckoutPage = lazy(() =>
  import("./pages/CheckoutPage").then((m) => ({ default: m.CheckoutPage })),
);

function AppRoutes() {
  const cart = useCart();
  const orders = useOrders();
  const { pathname } = useLocation();
  // En "/" el catálogo ya lo carga StorePage y sincroniza el carrito sin duplicar la consulta.
  useCartCatalogSync(pathname, cart.items.length > 0, cart.syncWithCatalog, pathname === "/");

  return (
    <Routes>
      <Route path="/" element={<StorePage cart={cart} orders={orders} />} />
      <Route
        path="/checkout"
        element={
          <Suspense fallback={<main className="container checkout-empty" role="status">Cargando checkout…</main>}>
            <CheckoutPage cart={cart} orders={orders} />
          </Suspense>
        }
      />
    </Routes>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </AuthProvider>
  );
}