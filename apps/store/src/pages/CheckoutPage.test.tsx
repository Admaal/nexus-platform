import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { StoreLayout } from "../components/layout/StoreLayout";
import { CheckoutPage } from "./CheckoutPage";
import type { Cart } from "../hooks/useCart";
import type { CreateOrderResult, Orders } from "../hooks/useOrders";
import type { CartItem } from "../types";

vi.mock("../contexts/AuthContext", () => ({
  useAuth: () => ({ user: null, loadingAuth: false, ensureAuth: vi.fn() }),
}));

const item: CartItem = { id: "k", name: "Teclado Mecánico Pro", price: 189.5, description: null, quantity: 2 };

function makeCart(items: CartItem[]): Cart {
  return {
    items,
    itemCount: items.reduce((s, i) => s + i.quantity, 0),
    total: items.reduce((s, i) => s + i.price * i.quantity, 0),
    addItem: vi.fn(),
    removeItem: vi.fn(),
    updateQuantity: vi.fn(),
    clearCart: vi.fn(),
    notice: null,
    dismissNotice: vi.fn(),
    syncWithCatalog: vi.fn(),
  };
}

function makeOrders(createOrder: Orders["createOrder"]): Orders {
  return {
    orders: [],
    steps: {},
    ordersError: null,
    fetchOrders: vi.fn(() => Promise.resolve()),
    createOrder,
    retryProcessOrder: vi.fn(() => Promise.resolve({ data: { requested: true }, error: null })),
    payOrder: vi.fn(() => Promise.resolve({ error: null })),
    cancelOrder: vi.fn(() => Promise.resolve({ error: null, result: "cancel-unpaid" })),
    openInvoice: vi.fn(() => Promise.resolve({ error: null })),
  };
}

function renderCheckout(cart: Cart, orders: Orders) {
  return render(
    <MemoryRouter initialEntries={["/checkout"]}>
      <Routes>
        <Route element={<StoreLayout cart={cart} orders={orders} />}>
          <Route path="/" element={<p>Página de la tienda</p>} />
          <Route path="/checkout" element={<CheckoutPage cart={cart} orders={orders} />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

async function fillForm() {
  await userEvent.type(screen.getByLabelText("Nombre completo"), "Ada Lovelace");
  await userEvent.type(screen.getByLabelText("Correo electrónico"), "ada@mail.com");
  await userEvent.type(screen.getByLabelText("Dirección de envío"), "Calle Mayor 1, Madrid");
}

describe("CheckoutPage", () => {
  it("valida sin que Zod pruebe new Function, que la CSP bloquea", () => {
    expect(z.config().jitless).toBe(true);
  });

  it("con el carrito vacío ofrece volver a la tienda", async () => {
    renderCheckout(makeCart([]), makeOrders(vi.fn()));

    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Tu carrito está vacío" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Volver a la tienda" }));
    expect(await screen.findByText("Página de la tienda")).toBeInTheDocument();
  });

  it("muestra el resumen con el total del carrito", () => {
    renderCheckout(makeCart([item]), makeOrders(vi.fn()));

    const summary = screen.getByRole("heading", { name: "Resumen del pedido" }).closest("aside");
    expect(summary).not.toBeNull();
    expect(within(summary as HTMLElement).getByText("Teclado Mecánico Pro")).toBeInTheDocument();
    expect(within(summary as HTMLElement).getByText("379.00€", { selector: ".checkout-summary__total-amount" })).toBeInTheDocument();
  });

  it("avisa en el resumen si el catálogo cambió el carrito, y también si lo dejó vacío", () => {
    const notice = "Ha cambiado el precio de Teclado Mecánico Pro.";
    const { unmount } = renderCheckout({ ...makeCart([item]), notice }, makeOrders(vi.fn()));
    const summary = screen.getByRole("heading", { name: "Resumen del pedido" }).closest("aside");
    expect(within(summary as HTMLElement).getByRole("status")).toHaveTextContent(notice);
    unmount();

    renderCheckout({ ...makeCart([]), notice }, makeOrders(vi.fn()));
    expect(screen.getAllByText(notice).length).toBeGreaterThan(0);
  });

  it("valida el formulario y no crea el pedido si hay errores", async () => {
    const createOrder = vi.fn();
    renderCheckout(makeCart([item]), makeOrders(createOrder));

    await userEvent.type(screen.getByLabelText("Correo electrónico"), "no-es-un-email");
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    expect(await screen.findByText("El nombre debe tener al menos 2 caracteres")).toBeInTheDocument();
    expect(screen.getByText("Correo electrónico inválido")).toBeInTheDocument();
    expect(screen.getByText("La dirección es obligatoria y debe ser real")).toBeInTheDocument();
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("limita los campos como el servidor y avisa de cuándo se borran los datos", () => {
    renderCheckout(makeCart([item]), makeOrders(vi.fn()));

    expect(screen.getByLabelText("Nombre completo")).toHaveAttribute("maxlength", "80");
    expect(screen.getByLabelText("Correo electrónico")).toHaveAttribute("maxlength", "254");
    expect(screen.getByLabelText("Dirección de envío")).toHaveAttribute("maxlength", "200");
    expect(screen.getByText(/se borran a los 30 días/)).toBeInTheDocument();
  });

  it("no acepta un nombre o una dirección rellenos solo de espacios", async () => {
    const createOrder = vi.fn();
    renderCheckout(makeCart([item]), makeOrders(createOrder));

    await userEvent.type(screen.getByLabelText("Nombre completo"), "  A  ");
    await userEvent.type(screen.getByLabelText("Correo electrónico"), "ada@mail.com");
    await userEvent.type(screen.getByLabelText("Dirección de envío"), "      ");
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    expect(await screen.findByText("El nombre debe tener al menos 2 caracteres")).toBeInTheDocument();
    expect(screen.getByText("La dirección es obligatoria y debe ser real")).toBeInTheDocument();
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("crea el pedido con los datos del formulario, vacía el carrito y vuelve a la tienda", async () => {
    const createOrder = vi.fn<Orders["createOrder"]>(() => Promise.resolve({ error: null }));
    const cart = makeCart([item]);
    renderCheckout(cart, makeOrders(createOrder));

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    expect(await screen.findByText("Página de la tienda")).toBeInTheDocument();
    expect(createOrder).toHaveBeenCalledWith(cart.items, {
      name: "Ada Lovelace",
      email: "ada@mail.com",
      address: "Calle Mayor 1, Madrid",
    });
    expect(cart.clearCart).toHaveBeenCalledOnce();
  });

  it("si el servidor rechaza el pedido muestra el error y conserva el carrito", async () => {
    const createOrder = vi.fn<Orders["createOrder"]>(() =>
      Promise.resolve<CreateOrderResult>({ error: { message: "UNKNOWN_PRODUCT" } }),
    );
    const cart = makeCart([item]);
    renderCheckout(cart, makeOrders(createOrder));

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    expect(await screen.findByText("UNKNOWN_PRODUCT")).toBeInTheDocument();
    expect(cart.clearCart).not.toHaveBeenCalled();
    expect(screen.queryByText("Página de la tienda")).not.toBeInTheDocument();
  });

  it.each([
    ["con el carrito vacío", [] as CartItem[]],
    ["con productos en el carrito", [{ id: "k", name: "Teclado", price: 189.5, description: null, quantity: 1 }]],
  ])("el panel de pedidos permite pagar y cancelar también desde el checkout (%s)", async (_, items) => {
    const orders = makeOrders(vi.fn());
    orders.orders = [{
      id: "fb1651f8-0000-0000-0000-000000000000",
      customer_email: "ada@mail.com",
      customer_name: "Ada",
      shipping_address: "Calle Mayor 1",
      invoice_path: null,
      failure_reason: null,
      status: "AWAITING_PAYMENT",
      created_at: "2026-01-01T00:00:00Z",
      total: 649,
      items: [{ product_id: "d", name: "Escritorio", price: 649, quantity: 1 }],
      user_id: "u1",
    }];
    renderCheckout(makeCart(items), orders);

    await userEvent.click(screen.getByRole("button", { name: /Pedidos/ }));
    await userEvent.click(screen.getByRole("button", { name: "Pagar ahora" }));
    expect(orders.payOrder).toHaveBeenCalledWith("fb1651f8-0000-0000-0000-000000000000");

    await userEvent.click(screen.getByRole("button", { name: "Cancelar pedido" }));
    await userEvent.click(screen.getByRole("button", { name: "Sí, cancelar" }));
    expect(orders.cancelOrder).toHaveBeenCalledWith("fb1651f8-0000-0000-0000-000000000000");
  });

  it("recorta espacios en el correo electrónico antes de validar y enviar", async () => {
    const createOrder = vi.fn<Orders["createOrder"]>(() => Promise.resolve({ error: null }));
    renderCheckout(makeCart([item]), makeOrders(createOrder));

    await userEvent.type(screen.getByLabelText("Nombre completo"), "Ada Lovelace");
    await userEvent.type(screen.getByLabelText("Correo electrónico"), "  ada@mail.com  ");
    await userEvent.type(screen.getByLabelText("Dirección de envío"), "Calle Mayor 1, Madrid");
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    expect(await screen.findByText("Página de la tienda")).toBeInTheDocument();
    expect(createOrder).toHaveBeenCalledWith([item], {
      name: "Ada Lovelace",
      email: "ada@mail.com",
      address: "Calle Mayor 1, Madrid",
    });
  });

  it("anuncia los errores de formulario con aria-invalid, aria-describedby y role=alert", async () => {
    const createOrder = vi.fn<Orders["createOrder"]>(() =>
      Promise.resolve<CreateOrderResult>({ error: { message: "FALLO_SERVIDOR" } }),
    );
    renderCheckout(makeCart([item]), makeOrders(createOrder));

    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    const nameInput = screen.getByLabelText("Nombre completo");
    const emailInput = screen.getByLabelText("Correo electrónico");
    const addressInput = screen.getByLabelText("Dirección de envío");
    expect(await screen.findByText("El nombre debe tener al menos 2 caracteres")).toBeInTheDocument();
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(emailInput).toHaveAttribute("aria-invalid", "true");
    expect(addressInput).toHaveAttribute("aria-invalid", "true");
    expect(nameInput).toHaveAccessibleDescription("El nombre debe tener al menos 2 caracteres");
    expect(emailInput).toHaveAccessibleDescription("Correo electrónico inválido");
    expect(addressInput).toHaveAccessibleDescription("La dirección es obligatoria y debe ser real");

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("FALLO_SERVIDOR");
  });

  it("cuando redirige a la pasarela no muestra el destello de carrito vacío aunque se vacíe el carrito", async () => {
    const createOrder = vi.fn<Orders["createOrder"]>(() => Promise.resolve({ error: null, redirecting: true }));
    let currentItems = [item];
    const cart = makeCart(currentItems);
    const orders = makeOrders(createOrder);
    const { rerender } = render(
      <MemoryRouter initialEntries={["/checkout"]}>
        <Routes>
          <Route element={<StoreLayout cart={cart} orders={orders} />}>
            <Route path="/" element={<p>Página de la tienda</p>} />
            <Route path="/checkout" element={<CheckoutPage cart={cart} orders={orders} />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    expect(cart.clearCart).toHaveBeenCalledOnce();
    currentItems = [];
    const nextCart = makeCart(currentItems);
    rerender(
      <MemoryRouter initialEntries={["/checkout"]}>
        <Routes>
          <Route element={<StoreLayout cart={nextCart} orders={orders} />}>
            <Route path="/" element={<p>Página de la tienda</p>} />
            <Route path="/checkout" element={<CheckoutPage cart={nextCart} orders={orders} />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByRole("heading", { name: "Tu carrito está vacío" })).not.toBeInTheDocument();
    // StoreLayout mantiene operativos los paneles de Navbar incluso durante redirecting
    await userEvent.click(screen.getByRole("button", { name: /Pedidos/ }));
    expect(screen.getByRole("dialog", { name: "Mis pedidos" })).toBeInTheDocument();
  });

  it("marca los campos obligatorios con aria-required=true", () => {
    renderCheckout(makeCart([item]), makeOrders(vi.fn()));
    expect(screen.getByLabelText("Nombre completo")).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Correo electrónico")).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Dirección de envío")).toHaveAttribute("aria-required", "true");
  });

  it("limpia checkoutWarning al cerrar el panel de pedidos o al completar otro pedido sin aviso", async () => {
    const createOrder = vi
      .fn<Orders["createOrder"]>()
      .mockResolvedValueOnce({ error: null, warning: "No se pudo iniciar la pasarela" })
      .mockResolvedValueOnce({ error: null });
    const cart = makeCart([item]);
    const orders = makeOrders(createOrder);
    renderCheckout(cart, orders);

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    expect(await screen.findByText("No se pudo iniciar la pasarela")).toBeInTheDocument();

    // Al cerrar y volver a abrir el panel de pedidos, el aviso anterior ya no aparece.
    const ordersDialog = screen.getByRole("dialog", { name: "Mis pedidos" });
    await userEvent.click(within(ordersDialog).getByRole("button", { name: "Cerrar" }));
    await userEvent.click(screen.getByRole("button", { name: /Pedidos/ }));
    expect(screen.queryByText("No se pudo iniciar la pasarela")).not.toBeInTheDocument();
  });

  it("STORE-A1 y STORE-A2: en redirecting mantiene landmark <main> limpio y recupera al volver por bfcache (pageshow)", async () => {
    const createOrder = vi.fn<Orders["createOrder"]>(() => Promise.resolve({ error: null, redirecting: true }));
    const cart = makeCart([item]);
    renderCheckout(cart, makeOrders(createOrder));

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: /Confirmar Pedido/ }));

    const heading = await screen.findByRole("heading", { name: "Redirigiendo a la pasarela de pago…" });
    expect(heading.closest('[role="status"]')).not.toBeNull();
    expect(screen.getByRole("main")).not.toHaveAttribute("role");

    const ev = Object.assign(new Event("pageshow"), { persisted: true });
    window.dispatchEvent(ev);

    expect(await screen.findByRole("heading", { name: "Finalizar compra" })).toBeInTheDocument();
  });
});
