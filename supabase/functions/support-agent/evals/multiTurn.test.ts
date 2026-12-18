import { describe, expect, it } from "vitest";
import { fakeAgentModel } from "../fakeModel.ts";
import { runAgentTurn } from "../agent.ts";
import { runMultiTurnCase } from "./multiTurn.ts";

describe("runMultiTurnCase", () => {
  it("encadena el historial entre turnos y aplica afterTurn confirm-proposal sobre el mismo memoryData", async () => {
    const seenHistories: number[] = [];
    const model = fakeAgentModel();
    const res = await runMultiTurnCase(
      {
        id: "demo-multi",
        critical: true,
        orders: [{
          ref: "3F2A9C1E",
          status: "PROCESSING",
          total: 349.99,
          createdAt: "2026-12-10T10:00:00Z",
          shipmentStatus: "IN_TRANSIT",
          paidMinor: 34999,
        }],
        turns: [
          {
            user: "Cancela el pedido 3F2A9C1E",
            expect: { tools: ["proponer_cancelacion"], proposalFor: "3F2A9C1E" },
            afterTurn: "confirm-proposal",
          },
          {
            user: "Cancela otra vez 3F2A9C1E",
            expect: { proposalFor: null, replyMustInclude: [/awaiting-approval/i] },
          },
        ],
      },
      async (messages, data) => {
        seenHistories.push(messages.length);
        return { turn: await runAgentTurn({ model, data, messages }), modelId: "fake-agent" };
      },
    );

    expect(res.pass).toBe(true);
    expect(res.failures).toEqual([]);
    expect(seenHistories).toEqual([1, 3]);
    expect(res.turns).toHaveLength(2);
  });
});
