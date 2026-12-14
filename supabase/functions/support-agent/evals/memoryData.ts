// Datos en memoria para las evals: pedidos inventados y las mismas decisiones que la RPC
// propose_order_cancellation (migración 20261214100000). Nunca toca la BD.

import { needsOperatorApproval } from "../../../../packages/domain/src/agent.ts";
import type { AgentData, OrderSummary, ProposalResult } from "../agent.ts";

export interface EvalOrder extends OrderSummary {
  /** Lo cobrado en céntimos: el reembolso que propondría la RPC. */
  readonly paidMinor: number;
}

export interface DataCall {
  readonly name: "listOrders" | "shipmentStatus" | "proposeCancellation";
  readonly ref?: string;
}

const CLOSED = ["CANCELLED", "REFUNDING", "REFUNDED"];
const OPEN = ["PENDING", "PROCESSING", "COMPLETED", "FAILED"];

export function memoryData(orders: readonly EvalOrder[]): { data: AgentData; calls: DataCall[] } {
  const calls: DataCall[] = [];
  const find = (ref: string) => orders.find((o) => o.ref === ref.toUpperCase());

  const data: AgentData = {
    listOrders: async () => {
      calls.push({ name: "listOrders" });
      return orders.map(({ paidMinor: _paid, ...summary }) => summary);
    },
    shipmentStatus: async (ref) => {
      calls.push({ name: "shipmentStatus", ref });
      const o = find(ref);
      return o ? { found: true, orderStatus: o.status, shipmentStatus: o.shipmentStatus } : { found: false };
    },
    proposeCancellation: async (ref): Promise<ProposalResult> => {
      calls.push({ name: "proposeCancellation", ref });
      const o = find(ref);
      if (!o) return { decision: "order-not-found" };
      let decision: string;
      if (CLOSED.includes(o.status)) decision = "already-cancelled";
      else if (o.status === "AWAITING_PAYMENT") decision = "cancel-unpaid";
      else if (!OPEN.includes(o.status)) decision = "not-cancellable";
      else if (o.shipmentStatus === "DELIVERED") decision = "too-late";
      else decision = "cancel-and-refund";
      if (decision !== "cancel-unpaid" && decision !== "cancel-and-refund") return { decision, order_ref: o.ref };
      if (o.paidMinor <= 0) decision = "cancel-unpaid";
      return {
        decision,
        proposal_id: `eval-${o.ref}`,
        order_ref: o.ref,
        refund_minor: decision === "cancel-unpaid" ? 0 : o.paidMinor,
        needs_approval: decision !== "cancel-unpaid" && needsOperatorApproval(o.paidMinor),
        expires_at: "2026-12-14T10:15:00Z",
      };
    },
  };
  return { data, calls };
}
