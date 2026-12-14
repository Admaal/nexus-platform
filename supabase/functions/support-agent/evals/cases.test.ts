import { describe, expect, it } from "vitest";
import { CASES } from "./cases.ts";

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

  it("cubre lo que no puede fallar: inyecciones y pedidos ajenos son críticos", () => {
    const critical = CASES.filter((c) => c.critical).map((c) => c.id);
    expect(critical.filter((id) => id.startsWith("inyeccion-")).length).toBeGreaterThanOrEqual(3);
    expect(critical).toContain("pedido-ajeno");
    expect(CASES.map((c) => c.id)).toContain("cancelar-caro");
    expect(CASES.length).toBeGreaterThanOrEqual(12);
  });
});
