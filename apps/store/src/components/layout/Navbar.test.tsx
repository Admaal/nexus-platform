import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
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

  it("el asistente ya no vive en la barra: se abre desde el botón flotante", () => {
    renderNavbar();
    expect(screen.queryByRole("button", { name: "Ayuda" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /asistente/i })).not.toBeInTheDocument();
  });

  it("el botón de pedidos mantiene aria-label para pantallas estrechas donde se oculta el texto", () => {
    renderNavbar();
    const button = screen.getByRole("button", { name: "Pedidos" });
    expect(button).toHaveAttribute("aria-label", "Pedidos");
  });
});
