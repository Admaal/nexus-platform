import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OrdersDrawer } from "./OrdersDrawer";

describe("OrdersDrawer (accesibilidad)", () => {
  it("el botón de cierre tiene type=button, anuncia checkoutWarning con role=alert y gestiona el foco", () => {
    function Harness({ open }: { open: boolean }) {
      return (
        <>
          <button type="button">Ver pedidos</button>
          <OrdersDrawer
            isOpen={open}
            onClose={vi.fn()}
            orders={[]}
            checkoutWarning="El pago no se pudo iniciar automáticamente."
          />
        </>
      );
    }

    const { rerender } = render(<Harness open={false} />);
    const trigger = screen.getByRole("button", { name: "Ver pedidos" });
    trigger.focus();

    rerender(<Harness open />);
    const closeBtn = screen.getByRole("button", { name: "Cerrar" });
    expect(closeBtn).toHaveAttribute("type", "button");
    expect(closeBtn).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("El pago no se pudo iniciar automáticamente.");

    rerender(<Harness open={false} />);
    expect(trigger).toHaveFocus();
  });
});
