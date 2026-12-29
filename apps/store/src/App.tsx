import { lazy, Suspense, useEffect } from "react";
import { BrowserRouter, Link, Routes, Route, useLocation } from "react-router-dom";
import { useCart } from "./hooks/useCart";
import { useCartCatalogSync } from "./hooks/useCartCatalogSync";
import { useOrders } from "./hooks/useOrders";
import { StoreLayout } from "./components/layout/StoreLayout";
import { ErrorBoundary } from "./components/ui/ErrorBoundary";
import { StorePage } from "./pages/StorePage";
import { AuthProvider } from "./contexts/AuthContext";

const CheckoutPage = lazy(() =>
  import("./pages/CheckoutPage").then((m) => ({ default: m.CheckoutPage })),
);

const ROUTE_TITLES: Record<string, string> = {
  "/": "Nexus Commerce | Equipamiento Premium",
  "/checkout": "Finalizar compra | Nexus Commerce",
};

function NotFoundPage() {
  return (
    <main className="container checkout-empty">
      <h1>Página no encontrada</h1>
      <p>La dirección que buscas no existe o ha cambiado.</p>
      <Link to="/" className="btn btn--primary">Volver a la tienda</Link>
    </main>
  );
}

export function AppRoutes() {
  const cart = useCart();
  const orders = useOrders();
  const { pathname } = useLocation();
  // En "/" el catálogo ya lo carga StorePage y sincroniza el carrito sin duplicar la consulta.
  useCartCatalogSync(pathname, cart.items.length > 0, cart.syncWithCatalog, pathname === "/");

  useEffect(() => {
    document.title = ROUTE_TITLES[pathname] ?? "Página no encontrada | Nexus Commerce";
  }, [pathname]);

  return (
    <Routes>
      <Route element={<StoreLayout cart={cart} orders={orders} />}>
        <Route path="/" element={<StorePage cart={cart} />} />
        <Route
          path="/checkout"
          element={
            <Suspense fallback={<main className="container checkout-empty" role="status">Cargando checkout…</main>}>
              <CheckoutPage cart={cart} orders={orders} />
            </Suspense>
          }
        />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </AuthProvider>
    </ErrorBoundary>
  );
}