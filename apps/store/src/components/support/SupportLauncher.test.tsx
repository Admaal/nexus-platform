import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SupportLauncher } from "./SupportLauncher";

describe("SupportLauncher", () => {
  it("cerrado invita a abrir el asistente y enlaza el panel", async () => {
    const onToggle = vi.fn();
    render(<SupportLauncher isOpen={false} onToggle={onToggle} controls="support-panel" />);

    const button = screen.getByRole("button", { name: "Abrir el asistente" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-controls", "support-panel");
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    await userEvent.click(button);
    expect(onToggle).toHaveBeenCalled();
  });

  it("abierto se convierte en el botón de cerrar", () => {
    render(<SupportLauncher isOpen onToggle={vi.fn()} controls="support-panel" />);

    const button = screen.getByRole("button", { name: "Cerrar el asistente" });
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  it("con un mensaje sin leer muestra un 1 y lo anuncia, sin cambiar el nombre del botón", () => {
    render(<SupportLauncher isOpen={false} unread onToggle={vi.fn()} controls="support-panel" />);

    const button = screen.getByRole("button", { name: "Abrir el asistente" });
    expect(button).toHaveAccessibleDescription("1 mensaje nuevo");
    expect(button).toHaveClass("support-launcher--unread");
  });

  it("sin mensajes sin leer no hay 1", () => {
    render(<SupportLauncher isOpen={false} onToggle={vi.fn()} controls="support-panel" />);

    const button = screen.getByRole("button", { name: "Abrir el asistente" });
    expect(button).not.toHaveClass("support-launcher--unread");
    expect(button).not.toHaveAccessibleDescription("1 mensaje nuevo");
  });
});
