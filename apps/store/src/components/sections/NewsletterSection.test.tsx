import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { NewsletterSection } from "./NewsletterSection";

describe("NewsletterSection (STORE-B2)", () => {
  it("declara autoComplete=email, mantiene una región role=status persistente y mueve el foco al confirmar", async () => {
    render(<NewsletterSection />);

    const input = screen.getByLabelText("Correo electrónico");
    expect(input).toHaveAttribute("autocomplete", "email");

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("");

    await userEvent.type(input, "ada@mail.com");
    await userEvent.click(screen.getByRole("button", { name: "Suscribirme" }));

    expect(status).toHaveTextContent(/no está conectada/i);
    expect(status).toHaveFocus();
  });
});
