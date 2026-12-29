import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { StoreLayout } from "./StoreLayout";
import type { Cart } from "../../hooks/useCart";
import type { Orders } from "../../hooks/useOrders";
import type { CartItem } from "../../types";

vi.mock("../../contexts/AuthContext", () => ({
  useAuth: () => ({ user: null, loadingAuth: false, ensureAuth: vi.fn() }),
}));

const sampleItem: CartItem = { id: "k", name: "Teclado", price: 100, description: null, quantity: 1 };

function makeCart(items: CartItem[] = []): Cart {
  return {
    items,
    itemCount: items.reduce((s, i) => s + i.quantity, 0),
    total: items.reduce((s, i) => s + i.price * i.quantity, 0),
    notice: null,
    addItem: vi.fn(),
    removeItem: vi.fn(),
    updateQuantity: vi.fn(),
    clearCart: vi.fn(),
    dismissNotice: vi.fn(),
    syncWithCatalog: vi.fn(),
  };
}

function makeOrders(): Orders {
  return {
    orders: [],
    steps: {},
    ordersError: null,
    fetchOrders: vi.fn(() => Promise.resolve()),
    createOrder: vi.fn(() => Promise.resolve({ error: null })),
    retryProcessOrder: vi.fn(() => Promise.resolve({ data: { requested: true }, error: null })),
    payOrder: vi.fn(() => Promise.resolve({ error: null })),
    cancelOrder: vi.fn(() => Promise.resolve({ error: null, result: "cancel-unpaid" })),
    openInvoice: vi.fn(() => Promise.resolve({ error: null })),
  };
}

function LocationProbe({ onUpdate }: { onUpdate: (loc: { search: string; state: unknown; pathname: string }) => void }) {
  const { search, state, pathname } = useLocation();
  onUpdate({ search, state, pathname });
  return null;
}

describe("StoreLayout (STORE-M2, STORE-M6)", () => {
  it("limpia solo paid/cancelled de la URL preservando otros parámetros y borra location.state tras consumirlo", async () => {
    let latest: { search: string; state: unknown; pathname: string } = { search: "", state: null, pathname: "/" };

    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/",
            search: "?paid=ord-1&utm_source=portfolio",
            state: { ordersOpen: true, checkoutWarning: "Aviso de pago" },
          },
        ]}
      >
        <Routes>
          <Route element={<StoreLayout cart={makeCart()} orders={makeOrders()} />}>
            <Route path="/" element={<p>Tienda</p>} />
          </Route>
        </Routes>
        <LocationProbe onUpdate={(loc) => { latest = loc; }} />
      </MemoryRouter>,
    );

    const dialog = screen.getByRole("dialog", { name: "Mis pedidos" });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Aviso de pago");

    await waitFor(() => {
      expect(latest.search).toBe("?utm_source=portfolio");
      expect(latest.state).toBeNull();
    });

    // El aviso permanece visible hasta que el usuario cierra el cajón.
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Aviso de pago");
  });

  it("al navegar a /checkout desde CartDrawer no devuelve el foco al botón del carrito en el Navbar", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route element={<StoreLayout cart={makeCart([sampleItem])} orders={makeOrders()} />}>
            <Route path="/" element={<p>Tienda</p>} />
            <Route path="/checkout" element={<main><h1>Checkout</h1></main>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const cartTrigger = screen.getByRole("button", { name: /Carrito/ });
    await userEvent.click(cartTrigger);

    await userEvent.click(screen.getByRole("button", { name: /Proceder al pago/ }));
    expect(await screen.findByRole("heading", { name: "Checkout" })).toBeInTheDocument();
    expect(cartTrigger).not.toHaveFocus();
  });
});
