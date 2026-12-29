import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SupportChatPanel } from "./SupportChatPanel";
import type { SupportChat } from "../../hooks/useSupportChat";

const getToken = vi.hoisted(() => vi.fn(async () => "tok-turnstile"));
const cancelTurnstile = vi.hoisted(() => vi.fn());
vi.mock("./TurnstileWidget", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    TurnstileWidget: forwardRef(function TurnstileWidget(_props, ref) {
      useImperativeHandle(ref, () => ({ getToken, cancel: cancelTurnstile }));
      return <div data-testid="turnstile" />;
    }),
  };
});

function chat(overrides: Partial<SupportChat> = {}): SupportChat {
  return {
    messages: [],
    chats: [],
    activeChatId: null,
    needsCaptcha: false,
    newChat: vi.fn(),
    selectChat: vi.fn(),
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

  it("el saludo es el primer mensaje del asistente, solo visible: no entra en el historial que se envía", async () => {
    const c = chat({ messages: [{ role: "user", content: "hola" }] });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    const log = screen.getByRole("log");
    const first = log.firstElementChild;
    expect(first).toHaveTextContent("¡Hola! Soy el asistente de Nexus. Puedo decirte dónde está tu pedido o ayudarte a cancelarlo.");
    expect(first).toHaveClass("support__msg--assistant");
    await userEvent.type(screen.getByLabelText("Tu mensaje"), "¿y mi pedido?");
    await userEvent.click(screen.getByRole("button", { name: "Enviar" }));
    expect(c.send).toHaveBeenCalledWith("¿y mi pedido?", undefined);
    expect(c.messages).toEqual([{ role: "user", content: "hola" }]);
  });

  it("envía lo escrito y vacía el campo", async () => {
    const c = chat();
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    await userEvent.type(screen.getByLabelText("Tu mensaje"), "¿dónde está mi pedido?");
    await userEvent.click(screen.getByRole("button", { name: "Enviar" }));

    expect(c.send).toHaveBeenCalledWith("¿dónde está mi pedido?", undefined);
    expect(screen.getByLabelText("Tu mensaje")).toHaveValue("");
  });

  it("limita el mensaje a 500 caracteres, marca aria-busy y bloquea el envío mientras responde", () => {
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat({ pending: true })} />);

    expect(screen.getByRole("log")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByLabelText("Tu mensaje")).toHaveAttribute("maxLength", "500");
    expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
    expect(screen.getByText("Pensando…")).toBeInTheDocument();
  });

  it("oculta «Pensando…» en cuanto empieza a llegar texto en streaming del asistente", () => {
    render(
      <SupportChatPanel
        isOpen
        onClose={vi.fn()}
        chat={chat({
          pending: true,
          messages: [
            { role: "user", content: "hola" },
            { role: "assistant", content: "Puedo " },
          ],
        })}
      />,
    );

    expect(screen.getByText("Puedo")).toBeInTheDocument();
    expect(screen.queryByText("Pensando…")).not.toBeInTheDocument();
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

  it("el primer mensaje de un chat nuevo pide el token de Turnstile y lo envía", async () => {
    const c = chat({ needsCaptcha: true });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    await userEvent.type(screen.getByLabelText("Tu mensaje"), "hola");
    await userEvent.click(screen.getByRole("button", { name: "Enviar" }));

    expect(getToken).toHaveBeenCalled();
    expect(c.send).toHaveBeenCalledWith("hola", "tok-turnstile");
  });

  it("mientras se comprueba que no es un bot se avisa y no se puede volver a enviar", async () => {
    let finish: (token: string) => void = () => undefined;
    getToken.mockImplementationOnce(() => new Promise<string>((resolve) => (finish = resolve)));
    const c = chat({ needsCaptcha: true });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    await userEvent.type(screen.getByLabelText("Tu mensaje"), "hola");
    await userEvent.click(screen.getByRole("button", { name: "Enviar" }));

    expect(screen.getByRole("status")).toHaveTextContent("Comprobando que no eres un bot…");
    expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
    expect(c.send).not.toHaveBeenCalled();

    finish("tok-tarde");
    await vi.waitFor(() => expect(c.send).toHaveBeenCalledWith("hola", "tok-tarde"));
    expect(screen.queryByText("Comprobando que no eres un bot…")).not.toBeInTheDocument();
  });

  it("«Nuevo chat» empieza otra conversación", async () => {
    const c = chat();
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    await userEvent.click(screen.getByRole("button", { name: "Nuevo chat" }));
    expect(c.newChat).toHaveBeenCalled();
  });

  it("«Tus chats» lista los chats con el activo marcado y permite volver a uno", async () => {
    const c = chat({
      activeChatId: "b",
      chats: [
        { id: "b", title: "cancela el otro", createdAt: "2026-12-14T11:00:00Z" },
        { id: "a", title: "¿dónde está mi pedido?", createdAt: "2026-12-14T10:00:00Z" },
      ],
    });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    await userEvent.click(screen.getByRole("button", { name: "Tus chats" }));
    const list = screen.getByRole("list", { name: "Tus chats" });
    expect(screen.getByRole("button", { name: /cancela el otro/ })).toHaveAttribute("aria-current", "true");
    expect(list).toHaveTextContent("¿dónde está mi pedido?");

    await userEvent.click(screen.getByRole("button", { name: /dónde está mi pedido/ }));
    expect(c.selectChat).toHaveBeenCalledWith("a");
    expect(screen.queryByRole("list", { name: "Tus chats" })).not.toBeInTheDocument();
  });

  it("monta TurnstileWidget solo cuando el panel está abierto y necesita captcha", () => {
    const { rerender } = render(<SupportChatPanel isOpen={false} onClose={vi.fn()} chat={chat({ needsCaptcha: true })} />);
    expect(screen.queryByTestId("turnstile")).not.toBeInTheDocument();

    rerender(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat({ needsCaptcha: false })} />);
    expect(screen.queryByTestId("turnstile")).not.toBeInTheDocument();

    rerender(<SupportChatPanel isOpen onClose={vi.fn()} chat={chat({ needsCaptcha: true })} />);
    expect(screen.getByTestId("turnstile")).toBeInTheDocument();
  });

  it("si se cambia de chat mientras verifica Turnstile, cancela inmediatamente sin esperar al timeout (STORE-M1)", async () => {
    cancelTurnstile.mockClear();
    getToken.mockImplementationOnce(() => new Promise<string>(() => undefined));
    const c = chat({ needsCaptcha: true, activeChatId: "chat-1" });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    await userEvent.type(screen.getByLabelText("Tu mensaje"), "mensaje original");
    await userEvent.click(screen.getByRole("button", { name: "Enviar" }));
    expect(screen.getByRole("status")).toHaveTextContent("Comprobando que no eres un bot…");

    await userEvent.click(screen.getByRole("button", { name: "Nuevo chat" }));

    expect(cancelTurnstile).toHaveBeenCalled();
    expect(screen.queryByText("Comprobando que no eres un bot…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enviar" })).toBeEnabled();
    expect(c.send).not.toHaveBeenCalled();
  });

  it("ante un error transitorio en una propuesta mantiene botones habilitados y anuncia el error con role=alert (STORE-A3)", async () => {
    const c = chat({
      messages: [{
        role: "assistant",
        content: "¿Lo cancelo?",
        proposals: [{ ...proposal, state: "open", error: "No se pudo confirmar. Inténtalo de nuevo." }],
      }],
    });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    const confirmBtn = screen.getByRole("button", { name: "Confirmar cancelación" });
    const rejectBtn = screen.getByRole("button", { name: "No, gracias" });
    expect(confirmBtn).toBeEnabled();
    expect(rejectBtn).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("No se pudo confirmar. Inténtalo de nuevo.");

    await userEvent.click(confirmBtn);
    expect(c.confirm).toHaveBeenCalledWith("p1");
  });

  it("no cierra el panel con Escape si hay un cajón modal abierto encima", async () => {
    const onClose = vi.fn();
    render(
      <>
        <aside role="dialog" aria-modal="true" aria-label="Tu carrito">Carrito</aside>
        <SupportChatPanel isOpen onClose={onClose} chat={chat()} />
      </>,
    );

    await userEvent.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("al salir de «Tus chats» devuelve el foco al campo de texto", async () => {
    const c = chat({
      activeChatId: "a",
      chats: [{ id: "a", title: "Consulta", createdAt: "2026-12-14T10:00:00Z" }],
    });
    render(<SupportChatPanel isOpen onClose={vi.fn()} chat={c} />);

    const toggle = screen.getByRole("button", { name: "Tus chats" });
    await userEvent.click(toggle);
    await userEvent.click(toggle);

    expect(screen.getByLabelText("Tu mensaje")).toHaveFocus();
  });
});
