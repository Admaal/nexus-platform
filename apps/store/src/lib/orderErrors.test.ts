import { describe, expect, it } from "vitest";
import { orderErrorMessage } from "./orderErrors";

describe("orderErrorMessage", () => {
  it("traduce códigos de dominio conocidos", () => {
    expect(orderErrorMessage("RATE_LIMITED")).toContain("límite");
    expect(orderErrorMessage("UNKNOWN_PRODUCT")).toContain("catálogo");
  });

  it("oculta códigos internos o mensajes SQL desconocidos", () => {
    const out = orderErrorMessage('insert or update on table "orders" violates foreign key constraint');
    expect(out).not.toContain("orders");
    expect(out).not.toContain("foreign key");
    expect(out).toBe("No se pudo completar la operación. Inténtalo de nuevo.");
  });
});
