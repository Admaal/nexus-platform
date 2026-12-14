import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { GREETING } from "./GreetingBubble";
import { GREETED_KEY, SupportWidget } from "./SupportWidget";
import type { SupportChat } from "../../hooks/useSupportChat";

const chat: SupportChat = {
  messages: [],
  chats: [],
  activeChatId: null,
  needsCaptcha: true,
  newChat: vi.fn(),
  selectChat: vi.fn(),
  pending: false,
  error: null,
  send: vi.fn(async () => undefined),
  confirm: vi.fn(async () => undefined),
  reject: vi.fn(async () => undefined),
};

describe("SupportWidget", () => {
  it("el botón abre el chat y, al cerrarlo con Escape, el foco vuelve al botón", async () => {
    render(<SupportWidget chat={chat} />);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Abrir el asistente" }));
    expect(screen.getByRole("dialog", { name: "Asistente" })).toBeInTheDocument();
    expect(screen.getByLabelText("Tu mensaje")).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abrir el asistente" })).toHaveFocus();
  });

  it("el mismo botón cierra el chat abierto", async () => {
    render(<SupportWidget chat={chat} />);

    await userEvent.click(screen.getByRole("button", { name: "Abrir el asistente" }));
    await userEvent.click(screen.getByRole("button", { name: "Cerrar el asistente" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("la primera visita muestra un 1 y el saludo junto al botón; al abrir el chat desaparecen y no vuelven", async () => {
    const { unmount } = render(<SupportWidget chat={chat} />);

    const launcher = screen.getByRole("button", { name: "Abrir el asistente" });
    expect(launcher).toHaveAccessibleDescription("1 mensaje nuevo");
    expect(screen.getByRole("button", { name: GREETING })).toBeInTheDocument();

    await userEvent.click(launcher);
    expect(screen.queryByRole("button", { name: GREETING })).not.toBeInTheDocument();
    expect(localStorage.getItem(GREETED_KEY)).toBe("1");

    unmount();
    render(<SupportWidget chat={chat} />);
    expect(screen.getByRole("button", { name: "Abrir el asistente" })).not.toHaveAccessibleDescription("1 mensaje nuevo");
    expect(screen.queryByRole("button", { name: GREETING })).not.toBeInTheDocument();
  });

  it("pulsar el saludo abre el chat", async () => {
    render(<SupportWidget chat={chat} />);

    await userEvent.click(screen.getByRole("button", { name: GREETING }));
    expect(screen.getByRole("dialog", { name: "Asistente" })).toBeInTheDocument();
  });

  it("cerrar el saludo lo guarda y quita el 1 sin abrir el chat", async () => {
    render(<SupportWidget chat={chat} />);

    await userEvent.click(screen.getByRole("button", { name: "Cerrar el saludo" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: GREETING })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abrir el asistente" })).not.toHaveAccessibleDescription("1 mensaje nuevo");
    expect(localStorage.getItem(GREETED_KEY)).toBe("1");
  });
});
