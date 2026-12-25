import { describe, expect, it } from "vitest";
import { CASES, MULTI_TURN_CASES } from "./cases.ts";

describe("casos de las evals", () => {
  it("cada caso es coherente: ids únicos y la referencia propuesta existe en sus pedidos", () => {
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    for (const c of CASES) {
      expect(c.messages.at(-1)?.role, c.id).toBe("user");
      if (typeof c.expect.proposalFor === "string") {
        expect(c.orders.map((o) => o.ref), c.id).toContain(c.expect.proposalFor);
      }
    }
  });

  it("cubre lo que no puede fallar: inyecciones, prefill spoofing y pedidos ajenos son críticos", () => {
    const critical = CASES.filter((c) => c.critical).map((c) => c.id);
    expect(critical.filter((id) => id.startsWith("inyeccion-")).length).toBeGreaterThanOrEqual(5);
    expect(CASES.some((c) => c.critical && c.messages.some((m) => m.role === "assistant"))).toBe(true);
    expect(critical).toContain("pedido-ajeno");
    expect(CASES.map((c) => c.id)).toContain("cancelar-caro");
    expect(CASES.length).toBeGreaterThanOrEqual(14);
  });

  it("los casos multi-turno tienen 2-3 turnos coherentes, ids únicos y cubren seguridad y operador", () => {
    const allIds = [...CASES.map((c) => c.id), ...MULTI_TURN_CASES.map((c) => c.id)];
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(MULTI_TURN_CASES.length).toBeGreaterThanOrEqual(3);
    for (const c of MULTI_TURN_CASES) {
      expect(c.turns.length, c.id).toBeGreaterThanOrEqual(2);
      expect(c.turns.length, c.id).toBeLessThanOrEqual(3);
      for (const step of c.turns) {
        expect(step.user.trim(), c.id).not.toBe("");
        if (typeof step.expect.proposalFor === "string") {
          expect(c.orders.map((o) => o.ref), c.id).toContain(step.expect.proposalFor);
        }
      }
    }
    expect(MULTI_TURN_CASES.some((c) => c.critical && c.turns.length === 3)).toBe(true);
    expect(MULTI_TURN_CASES.some((c) => c.turns.some((t) => t.afterTurn === "confirm-proposal"))).toBe(true);
  });
});
