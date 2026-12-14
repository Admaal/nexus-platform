import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SupportWidget } from "./SupportWidget";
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
});
