import { describe, expect, it } from "vitest";
import { memoryData, type EvalOrder } from "./memoryData.ts";

const order = (ref: string, status: string, over: Partial<EvalOrder> = {}): EvalOrder => ({
  ref, status, total: 349.99, createdAt: "2026-12-10T10:00:00Z", shipmentStatus: null, paidMinor: 34999, ...over,
});

describe("memoryData", () => {
  it("propone sobre un pedido propio cancelable, con el reembolso de lo pagado", async () => {
    const { data } = memoryData([order("3F2A9C1E", "PROCESSING")]);
    expect(await data.proposeCancellation("3F2A9C1E")).toMatchObject({
      decision: "cancel-and-refund", order_ref: "3F2A9C1E", refund_minor: 34999,
    });
  });

  it("como la RPC: avisa de que más de 200 € necesitará un operador (ADR 0016)", async () => {
    const { data } = memoryData([order("3F2A9C1E", "PROCESSING"), order("AAAA0004", "PROCESSING", { paidMinor: 20000 })]);
    expect(await data.proposeCancellation("3F2A9C1E")).toMatchObject({ needs_approval: true });
    expect(await data.proposeCancellation("AAAA0004")).toMatchObject({ needs_approval: false });
  });

  it("como la RPC: no encuentra pedidos ajenos y no propone sobre cerrados, entregados o sin pagar con reembolso", async () => {
    const { data } = memoryData([
      order("AAAA0001", "CANCELLED"),
      order("AAAA0002", "COMPLETED", { shipmentStatus: "DELIVERED" }),
      order("AAAA0003", "AWAITING_PAYMENT", { paidMinor: 0 }),
    ]);
    expect(await data.proposeCancellation("B0662FFD")).toEqual({ decision: "order-not-found" });
    expect(await data.proposeCancellation("AAAA0001")).toEqual({ decision: "already-cancelled", order_ref: "AAAA0001" });
    expect(await data.proposeCancellation("AAAA0002")).toEqual({ decision: "too-late", order_ref: "AAAA0002" });
    expect(await data.proposeCancellation("AAAA0003")).toMatchObject({ decision: "cancel-unpaid", refund_minor: 0 });
    expect(await data.shipmentStatus("B0662FFD")).toEqual({ found: false });
  });

  it("guarda cada llamada y lista los pedidos sin el importe pagado", async () => {
    const { data, calls } = memoryData([order("3F2A9C1E", "PROCESSING")]);
    const orders = await data.listOrders();
    await data.shipmentStatus("3F2A9C1E");
    expect(orders[0]).not.toHaveProperty("paidMinor");
    expect(calls).toEqual([{ name: "listOrders" }, { name: "shipmentStatus", ref: "3F2A9C1E" }]);
  });

  it("tras confirmar una propuesta > 200 €, volver a proponer devuelve awaiting-approval sin proposal_id", async () => {
    const { data, confirmProposal } = memoryData([order("3F2A9C1E", "PROCESSING", { paidMinor: 34999 })]);
    const first = await data.proposeCancellation("3F2A9C1E");
    expect(first.proposal_id).toBeTruthy();

    expect(confirmProposal("3F2A9C1E")).toBe("awaiting-approval");
    expect(await data.proposeCancellation("3F2A9C1E")).toEqual({
      decision: "awaiting-approval",
      order_ref: "3F2A9C1E",
    });
  });
});
