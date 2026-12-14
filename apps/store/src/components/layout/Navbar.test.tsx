import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Navbar } from "./Navbar";

function renderNavbar() {
  return render(
    <MemoryRouter>
      <Navbar itemCount={0} onCartOpen={() => undefined} onOrdersOpen={() => undefined} />
    </MemoryRouter>,
  );
}

describe("Navbar", () => {
  it("el botón de pedidos se lee como texto, no solo como icono", () => {
    renderNavbar();
    const button = screen.getByRole("button", { name: "Pedidos" });
    expect(button).toHaveTextContent("Pedidos");
  });

  it("el botón de pedidos usa el icono de caja, no la silueta de usuario", () => {
    renderNavbar();
    const button = screen.getByRole("button", { name: "Pedidos" });
    expect(button.querySelector("circle")).toBeNull();
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("el botón de ayuda abre el asistente y se lee como texto", async () => {
    const onHelpOpen = vi.fn();
    render(
      <MemoryRouter>
        <Navbar itemCount={0} onCartOpen={() => undefined} onOrdersOpen={() => undefined} onHelpOpen={onHelpOpen} />
      </MemoryRouter>,
    );

    const button = screen.getByRole("button", { name: "Ayuda" });
    expect(button).toHaveTextContent("Ayuda");
    await userEvent.click(button);
    expect(onHelpOpen).toHaveBeenCalled();
  });

  it("sin onHelpOpen no muestra el botón de ayuda", () => {
    renderNavbar();
    expect(screen.queryByRole("button", { name: "Ayuda" })).not.toBeInTheDocument();
  });
});
