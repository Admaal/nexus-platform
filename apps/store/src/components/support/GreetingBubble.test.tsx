import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { GREETING, GreetingBubble } from "./GreetingBubble";

describe("GreetingBubble", () => {
  it("saluda y, al pulsarlo, abre el chat", async () => {
    const onOpen = vi.fn();
    render(<GreetingBubble onOpen={onOpen} onDismiss={vi.fn()} />);

    expect(GREETING).toBe("¡Hola! Soy el asistente de Nexus. Puedo decirte dónde está tu pedido o ayudarte a cancelarlo.");
    await userEvent.click(screen.getByRole("button", { name: GREETING }));
    expect(onOpen).toHaveBeenCalled();
  });

  it("se puede cerrar sin abrir el chat", async () => {
    const onOpen = vi.fn();
    const onDismiss = vi.fn();
    render(<GreetingBubble onOpen={onOpen} onDismiss={onDismiss} />);

    await userEvent.click(screen.getByRole("button", { name: "Cerrar el saludo" }));
    expect(onDismiss).toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });
});
