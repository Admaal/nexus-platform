import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { OrderCard } from "./OrderCard";
import type { Order } from "../../types";

const baseOrder: Order = {
  id: "3f2a9c1e-1111-2222-3333-444455556666",
  customer_email: "ada@mail.com",
  customer_name: "Ada",
  shipping_address: "Calle Mayor 1",
  invoice_path: null,
  failure_reason: null,
  status: "PENDING",
  created_at: "2026-01-01T00:00:00Z",
  total: 284.5,
  items: [
    { product_id: "k", name: "Teclado", price: 189.5, quantity: 1 },
    { product_id: "m", name: "Ratón", price: 95, quantity: 1 },
  ],
  user_id: "u1",
};

describe("OrderCard", () => {
  it("resume el pedido: primer producto, resto, referencia y total", () => {
    render(<OrderCard order={baseOrder} />);

    expect(screen.getByText("Teclado y 1 más")).toBeInTheDocument();
    expect(screen.getByText("Ref: 3F2A9C1E")).toBeInTheDocument();
    expect(screen.getByText("284.50€")).toBeInTheDocument();
  });

  it("enlaza el seguimiento al panel de flota con el id del pedido", () => {
    render(<OrderCard order={baseOrder} />);

    const link = screen.getByRole("link", { name: /Rastrear Envío/ });
    expect(link).toHaveAttribute("href", expect.stringContaining(`/?tracking_id=${baseOrder.id}`));
  });

  it("un pedido completado ofrece la factura y la abre al pulsar", async () => {
    const onOpenInvoice = vi.fn();
    const order: Order = { ...baseOrder, status: "COMPLETED", invoice_path: "u1/o.pdf" };
    render(<OrderCard order={order} onOpenInvoice={onOpenInvoice} />);

    await userEvent.click(screen.getByRole("button", { name: /Descargar Factura PDF/ }));

    expect(onOpenInvoice).toHaveBeenCalledWith(order);
  });

  it.each(["PENDING", "PROCESSING"] as const)("un pedido %s avisa de que se genera y no ofrece reintento", (status) => {
    render(<OrderCard order={{ ...baseOrder, status }} />);

    expect(screen.queryByText(/Descargar Factura/)).not.toBeInTheDocument();
    expect(screen.getByText(/Generando factura/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Generando factura/ })).not.toBeInTheDocument();
  });

  it("si el servidor rechaza el reintento muestra el motivo", async () => {
    const onRetryProcess = vi.fn(() =>
      Promise.resolve({ error: { message: "Espera un minuto antes de volver a reintentar." } }),
    );
    render(<OrderCard order={{ ...baseOrder, status: "FAILED" }} onRetryProcess={onRetryProcess} />);

    await userEvent.click(screen.getByRole("button", { name: /No se pudo procesar/ }));

    expect(await screen.findByText("Espera un minuto antes de volver a reintentar.")).toBeInTheDocument();
  });

  it("un pedido fallido permite reintentar y bloquea el botón mientras reintenta", async () => {
    let finish: () => void = () => undefined;
    const onRetryProcess = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<OrderCard order={{ ...baseOrder, status: "FAILED" }} onRetryProcess={onRetryProcess} />);

    const button = screen.getByRole("button", { name: /No se pudo procesar/ });
    await userEvent.click(button);

    expect(onRetryProcess).toHaveBeenCalledWith(baseOrder.id);
    expect(screen.getByRole("button", { name: /Reenviando pedido/ })).toBeDisabled();

    finish();
    expect(await screen.findByRole("button", { name: /No se pudo procesar/ })).toBeEnabled();
  });

  it("un pedido sin pagar ofrece pagarlo", async () => {
    const onPay = vi.fn();
    render(<OrderCard order={{ ...baseOrder, status: "AWAITING_PAYMENT" }} onPay={onPay} />);

    await userEvent.click(screen.getByRole("button", { name: "Pagar ahora" }));

    expect(onPay).toHaveBeenCalledWith(baseOrder.id);
    expect(screen.queryByText(/Generando factura/)).not.toBeInTheDocument();
  });

  it("un pedido con el pago caducado lo indica y no ofrece reintento", () => {
    render(<OrderCard order={{ ...baseOrder, status: "CANCELLED" }} />);

    expect(screen.getByText("Pago caducado: el pedido se ha cancelado.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("un pedido pagado y sin entregar ofrece cancelarlo, pidiendo confirmación", async () => {
    const onCancel = vi.fn().mockResolvedValue({ error: null });
    render(<OrderCard order={{ ...baseOrder, shipments: { status: "IN_TRANSIT" } }} onCancel={onCancel} />);

    await userEvent.click(screen.getByRole("button", { name: "Cancelar pedido" }));
    expect(onCancel).not.toHaveBeenCalled();

    const confirm = screen.getByRole("group", { name: "¿Cancelar el pedido?" });
    expect(confirm).toHaveTextContent("Se te devolverán 284.50€");
    expect(screen.getByRole("button", { name: "Sí, cancelar" })).toHaveFocus();

    await userEvent.click(screen.getByRole("button", { name: "Sí, cancelar" }));
    expect(onCancel).toHaveBeenCalledWith(baseOrder.id);
  });

  it("se puede volver atrás sin cancelar", async () => {
    const onCancel = vi.fn();
    render(<OrderCard order={baseOrder} onCancel={onCancel} />);

    await userEvent.click(screen.getByRole("button", { name: "Cancelar pedido" }));
    await userEvent.click(screen.getByRole("button", { name: "No, mantener" }));

    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "¿Cancelar el pedido?" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancelar pedido" })).toHaveFocus();
  });

  it("un pedido sin pagar se cancela sin hablar de reembolso", async () => {
    render(<OrderCard order={{ ...baseOrder, status: "AWAITING_PAYMENT" }} onPay={vi.fn()} onCancel={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "Cancelar pedido" }));

    expect(screen.getByRole("group", { name: "¿Cancelar el pedido?" })).not.toHaveTextContent("devolverán");
  });

  it("tras la entrega ya no ofrece cancelar", () => {
    render(<OrderCard order={{ ...baseOrder, status: "COMPLETED", shipments: { status: "DELIVERED" } }} onCancel={vi.fn()} />);

    expect(screen.queryByRole("button", { name: "Cancelar pedido" })).not.toBeInTheDocument();
  });

  it("si el servidor no deja cancelar muestra el motivo", async () => {
    const onCancel = vi.fn().mockResolvedValue({ error: { message: "El pedido ya se entregó: no se puede cancelar." } });
    render(<OrderCard order={baseOrder} onCancel={onCancel} />);

    await userEvent.click(screen.getByRole("button", { name: "Cancelar pedido" }));
    await userEvent.click(screen.getByRole("button", { name: "Sí, cancelar" }));

    expect(await screen.findByText("El pedido ya se entregó: no se puede cancelar.")).toBeInTheDocument();
  });

  it("muestra el reembolso en curso y el pedido reembolsado", () => {
    const { rerender } = render(<OrderCard order={{ ...baseOrder, status: "REFUNDING" }} onCancel={vi.fn()} />);
    expect(screen.getByText("Reembolso en curso... (se actualiza solo)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancelar pedido" })).not.toBeInTheDocument();

    rerender(<OrderCard order={{ ...baseOrder, status: "REFUNDED" }} onCancel={vi.fn()} />);
    expect(screen.getByText("Pedido cancelado y reembolsado.")).toBeInTheDocument();
  });

  it("distingue un pedido cancelado por el cliente de un pago caducado", () => {
    render(<OrderCard order={{ ...baseOrder, status: "CANCELLED", failure_reason: "USER_CANCELLED" }} />);

    expect(screen.getByText("Pedido cancelado.")).toBeInTheDocument();
  });

  it("codifica el ID del pedido en el enlace de seguimiento y usa rel=noopener noreferrer", () => {
    render(<OrderCard order={{ ...baseOrder, id: "id&evil=1" }} />);

    const link = screen.getByRole("link", { name: /Rastrear Envío/ });
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link.getAttribute("href")).toContain("tracking_id=id%26evil%3D1");
  });

  it("muestra estado de carga y error si falla al abrir la factura", async () => {
    let finish: (value: { error: { message: string } }) => void = () => undefined;
    const onOpenInvoice = vi.fn(
      () => new Promise<{ error: { message: string } }>((resolve) => { finish = resolve; }),
    );
    const order: Order = { ...baseOrder, status: "COMPLETED", invoice_path: "u1/o.pdf" };
    render(<OrderCard order={order} onOpenInvoice={onOpenInvoice} />);

    await userEvent.click(screen.getByRole("button", { name: /Descargar Factura PDF/ }));
    expect(screen.getByRole("button", { name: /Abriendo factura/ })).toBeDisabled();

    finish({ error: { message: "No se pudo abrir la factura. Inténtalo de nuevo." } });
    expect(await screen.findByText("No se pudo abrir la factura. Inténtalo de nuevo.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Descargar Factura PDF/ })).toBeEnabled();
  });

  it("muestra la etiqueta de estado en español, captura excepciones en acciones y las anuncia con role=alert", async () => {
    const onRetryProcess = vi.fn().mockRejectedValue(new Error("rpc rejected"));
    render(<OrderCard order={{ ...baseOrder, status: "FAILED" }} onRetryProcess={onRetryProcess} />);

    expect(screen.getByText("Fallido")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /No se pudo procesar/ }));
    expect(await screen.findByText(/No se pudo completar la operación/)).toHaveAttribute("role", "alert");
  });

  it("mantiene «Pagar ahora» deshabilitado cuando payOrder indica redirecting: true y lo rehabilita al volver por bfcache (STORE-M5, STORE-A2)", async () => {
    const onPay = vi.fn().mockResolvedValue({ error: null, redirecting: true });
    render(<OrderCard order={{ ...baseOrder, status: "AWAITING_PAYMENT" }} onPay={onPay} />);

    await userEvent.click(screen.getByRole("button", { name: "Pagar ahora" }));

    expect(await screen.findByRole("button", { name: "Abriendo el pago..." })).toBeDisabled();

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

    const payAgain = await screen.findByRole("button", { name: "Pagar ahora" });
    expect(payAgain).toBeEnabled();
    await userEvent.click(payAgain);
    expect(onPay).toHaveBeenCalledTimes(2);
  });

  it("al confirmar cancelación no pierde el foco a document.body (STORE-M6)", async () => {
    const onCancel = vi.fn().mockResolvedValue({ error: null });
    render(<OrderCard order={baseOrder} onCancel={onCancel} />);

    await userEvent.click(screen.getByRole("button", { name: "Cancelar pedido" }));
    await userEvent.click(screen.getByRole("button", { name: "Sí, cancelar" }));

    expect(document.activeElement).not.toBe(document.body);
  });
});
