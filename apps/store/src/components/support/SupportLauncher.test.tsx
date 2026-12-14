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
});
