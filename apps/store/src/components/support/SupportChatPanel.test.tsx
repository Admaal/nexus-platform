import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SupportChatPanel } from "./SupportChatPanel";
import type { SupportChat } from "../../hooks/useSupportChat";

function chat(overrides: Partial<SupportChat> = {}): SupportChat {
  return {
    messages: [],
    pending: false,
    error: null,
    send: vi.fn(async () => undefined),
    confirm: vi.fn(async () => undefined),
    reject: vi.fn(async () => undefined),
    ...overrides,
  };
}

const proposal = {
  id: "p1",
  orderRef: "3F2A9C1E",
  action: "cancel_order" as const,
  refundMinor: 34999,
  expiresAt: "2026-12-14T10:15:00Z",
};

describe("SupportChatPanel", () => {
  it("es un diálogo con nombre y la conversación se anuncia a lectores de pantalla", () => {
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat()} />);

    expect(screen.getByRole("dialog", { name: "Asistente" })).toBeInTheDocument();
    expect(screen.getByRole("log")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByText(/no cancela nada sin que lo confirmes/i)).toBeInTheDocument();
  });

  it("envía lo escrito y vacía el campo", async () => {
    const c = chat();
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    await userEvent.type(screen.getByLabelText("Tu mensaje"), "¿dónde está mi pedido?");
    await userEvent.click(screen.getByRole("button", { name: "Enviar" }));

    expect(c.send).toHaveBeenCalledWith("¿dónde está mi pedido?");
    expect(screen.getByLabelText("Tu mensaje")).toHaveValue("");
  });

  it("limita el mensaje a 500 caracteres y bloquea el envío mientras responde", () => {
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat({ pending: true })} />);

    expect(screen.getByLabelText("Tu mensaje")).toHaveAttribute("maxLength", "500");
    expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
    expect(screen.getByText("Pensando…")).toBeInTheDocument();
  });

  it("muestra la propuesta con el importe y los botones de confirmar y rechazar", async () => {
    const c = chat({
      messages: [
        { role: "user", content: "cancela" },
        { role: "assistant", content: "¿Lo cancelo?", proposals: [{ ...proposal, state: "open" }] },
      ],
    });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    const card = screen.getByRole("group", { name: "Cancelar el pedido 3F2A9C1E" });
    expect(card).toHaveTextContent("Se te devolverán 349,99 €");
    await userEvent.click(screen.getByRole("button", { name: "Confirmar cancelación" }));
    await userEvent.click(screen.getByRole("button", { name: "No, gracias" }));

    expect(c.confirm).toHaveBeenCalledWith("p1");
    expect(c.reject).toHaveBeenCalledWith("p1");
  });

  it("sin cobro no promete reembolso", () => {
    const c = chat({
      messages: [{ role: "assistant", content: "¿Lo cancelo?", proposals: [{ ...proposal, refundMinor: 0, state: "open" }] }],
    });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    expect(screen.getByRole("group", { name: "Cancelar el pedido 3F2A9C1E" })).toHaveTextContent("No hay nada que devolver");
  });

  it("una propuesta decidida ya no tiene botones y muestra el resultado", () => {
    const c = chat({
      messages: [{
        role: "assistant",
        content: "¿Lo cancelo?",
        proposals: [{ ...proposal, state: "done", note: "Pedido cancelado. El reembolso ya está en marcha." }],
      }],
    });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    expect(screen.queryByRole("button", { name: "Confirmar cancelación" })).not.toBeInTheDocument();
    expect(screen.getByText("Pedido cancelado. El reembolso ya está en marcha.")).toBeInTheDocument();
  });

  it("muestra el error como alerta", () => {
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat({ error: "El asistente no está disponible ahora mismo." })} />);

    expect(screen.getByRole("alert")).toHaveTextContent("El asistente no está disponible ahora mismo.");
  });

  it("es una ventana flotante no modal: sin overlay y con la cabecera del asistente", () => {
    const { container } = render(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat()} />);

    const dialog = screen.getByRole("dialog", { name: "Asistente" });
    // <dialog> nativo abierto sin showModal(): no modal, sin inert ni trampa de foco.
    expect(dialog.tagName).toBe("DIALOG");
    expect(container.querySelector(".overlay")).toBeNull();
    expect(screen.getByRole("heading", { name: "Asistente Nexus" })).toBeInTheDocument();
    expect(screen.getByText("Responde una IA")).toBeInTheDocument();
  });

  it("al abrirse pone el foco en el campo de texto", () => {
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat()} />);

    expect(screen.getByLabelText("Tu mensaje")).toHaveFocus();
  });

  it("Escape cierra el panel", async () => {
    const onClose = vi.fn();
    render(<SupportChatPanel isOpen onClose={onClose} chat={chat()} />);

    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
  });

  it("cerrado no aparece en el árbol accesible", () => {
    render(<SupportChatPanel isOpen={false} onClose={vi.fn()} chat={chat()} />);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
