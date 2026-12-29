import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { CartDrawer } from "./CartDrawer";

function renderDrawer(isOpen: boolean, onClose = vi.fn()) {
  render(
    <MemoryRouter>
      <CartDrawer isOpen={isOpen} onClose={onClose} items={[]} total={0} onRemove={vi.fn()} onUpdateQuantity={vi.fn()} />
    </MemoryRouter>,
  );
  return onClose;
}

describe("CartDrawer (accesibilidad)", () => {
  it("es un diálogo modal con nombre", () => {
    renderDrawer(true);
    const dialog = screen.getByRole("dialog", { name: "Tu carrito" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
  });

  it("cerrado queda inerte (atributo inert: sin foco ni lectura)", () => {
    renderDrawer(false);
    expect(document.querySelector("aside.drawer")).toHaveAttribute("inert");
  });

  it("se cierra con Escape solo cuando está abierto", async () => {
    const onClose = renderDrawer(true);
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("cerrado ignora Escape", async () => {
    const onClose = renderDrawer(false);
    await userEvent.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("el botón de cierre tiene type=button, mueve el foco al abrir, atrapa Tab y lo restaura al cerrar", async () => {
    function Harness({ open }: { open: boolean }) {
      return (
        <MemoryRouter>
          <button type="button">Abrir carrito</button>
          <CartDrawer isOpen={open} onClose={vi.fn()} items={[]} total={0} onRemove={vi.fn()} onUpdateQuantity={vi.fn()} />
        </MemoryRouter>
      );
    }

    const { rerender } = render(<Harness open={false} />);
    const trigger = screen.getByRole("button", { name: "Abrir carrito" });
    trigger.focus();
    expect(trigger).toHaveFocus();

    rerender(<Harness open />);
    const closeBtn = screen.getByRole("button", { name: "Cerrar" });
    const keepShoppingBtn = screen.getByRole("button", { name: "Seguir comprando" });
    expect(closeBtn).toHaveAttribute("type", "button");
    expect(closeBtn).toHaveFocus();

    // Tab desde el último elemento vuelve al primero; Shift+Tab desde el primero vuelve al último.
    keepShoppingBtn.focus();
    await userEvent.tab();
    expect(closeBtn).toHaveFocus();

    await userEvent.tab({ shift: true });
    expect(keepShoppingBtn).toHaveFocus();

    rerender(<Harness open={false} />);
    expect(trigger).toHaveFocus();
  });
});

describe("CartDrawer (aviso del catálogo)", () => {
  it("muestra el aviso como estado y permite descartarlo con onDismissNotice (STORE-B3)", async () => {
    const onDismissNotice = vi.fn();
    render(
      <MemoryRouter>
        <CartDrawer
          isOpen
          onClose={vi.fn()}
          items={[]}
          total={0}
          onRemove={vi.fn()}
          onUpdateQuantity={vi.fn()}
          notice="Ya no está disponible: Ratón."
          onDismissNotice={onDismissNotice}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Ya no está disponible: Ratón.");
    await userEvent.click(screen.getByRole("button", { name: "Descartar aviso" }));
    expect(onDismissNotice).toHaveBeenCalledOnce();
  });

  it("bloquea el scroll del body al abrir, aplica inert al contenido hermano y deshabilita botones de cantidad en los límites", () => {
    const { rerender } = render(
      <MemoryRouter>
        <main data-testid="bg">Fondo</main>
        <CartDrawer
          isOpen
          onClose={vi.fn()}
          items={[{ id: "k", name: "Teclado", price: 100, description: null, quantity: 1 }]}
          total={100}
          onRemove={vi.fn()}
          onUpdateQuantity={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(document.body.style.overflow).toBe("hidden");
    expect(screen.getByTestId("bg")).toHaveAttribute("inert");
    const decBtn = screen.getByRole("button", { name: "Disminuir cantidad de Teclado" });
    expect(decBtn).toHaveAttribute("type", "button");
    expect(decBtn).toBeDisabled();

    rerender(
      <MemoryRouter>
        <main data-testid="bg">Fondo</main>
        <CartDrawer
          isOpen={false}
          onClose={vi.fn()}
          items={[{ id: "k", name: "Teclado", price: 100, description: null, quantity: 100 }]}
          total={10000}
          onRemove={vi.fn()}
          onUpdateQuantity={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(document.body.style.overflow).toBe("");
    expect(screen.getByTestId("bg")).not.toHaveAttribute("inert");
  });
});
