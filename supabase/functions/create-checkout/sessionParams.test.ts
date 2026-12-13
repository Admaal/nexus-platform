import { describe, expect, it } from "vitest";
import { checkoutIdempotencyKey, checkoutSessionParams } from "./sessionParams.ts";

const base = {
  orderId: "3f2a9c1e-1111-2222-3333-444455556666",
  amountMinor: 34999,
  storeUrl: "https://tienda.example",
};

describe("checkoutSessionParams", () => {
  it("cobra el importe del servidor por el pedido y vuelve a la tienda", () => {
    const params = checkoutSessionParams(base);

    expect(params.mode).toBe("payment");
    expect(params.client_reference_id).toBe(base.orderId);
    expect(params.metadata).toEqual({ order_id: base.orderId });
    expect(params.line_items).toEqual([{
      quantity: 1,
      price_data: { currency: "eur", unit_amount: 34999, product_data: { name: "Pedido Nexus 3F2A9C1E" } },
    }]);
    expect(params.success_url).toBe(`https://tienda.example/?paid=${base.orderId}`);
    expect(params.cancel_url).toBe(`https://tienda.example/?cancelled=${base.orderId}`);
  });

  it("solo ofrece tarjeta, para que la demo no despiste con otros métodos", () => {
    const params = checkoutSessionParams(base);
    expect(params.allowed_payment_method_types).toEqual(["card"]);
    expect(params).not.toHaveProperty("payment_method_types");
  });

  it("con el cliente demo, la tarjeta de prueba guardada sale elegida y nadie guarda ni borra tarjetas", () => {
    const params = checkoutSessionParams({ ...base, demoCustomerId: "cus_Demo123" });

    expect(params.customer).toBe("cus_Demo123");
    expect(params.saved_payment_method_options).toEqual({
      allow_redisplay_filters: ["always"],
      payment_method_save: "disabled",
      payment_method_remove: "disabled",
    });
    expect(params.custom_text?.submit?.message).toBe(
      "Demo en modo de prueba: no se cobra nada. La tarjeta de prueba ya está elegida, solo pulsa «Pagar».",
    );
  });

  it("sin cliente demo explica qué tarjeta de prueba escribir", () => {
    const params = checkoutSessionParams(base);

    expect(params.customer).toBeUndefined();
    expect(params.saved_payment_method_options).toBeUndefined();
    expect(params.custom_text?.submit?.message).toBe(
      "Demo en modo de prueba: no se cobra nada. Usa la tarjeta 4242 4242 4242 4242, cualquier fecha futura y cualquier CVC.",
    );
  });

  it.each(["", "   ", "cus_", "pm_123", "cus_123; drop", "acct_1"])("ignora un id de cliente demo no válido (%j)", (id) => {
    expect(checkoutSessionParams({ ...base, demoCustomerId: id }).customer).toBeUndefined();
  });
});

describe("checkoutIdempotencyKey", () => {
  it("es estable por pedido y distinta de la de la versión sin cliente demo", () => {
    expect(checkoutIdempotencyKey(base.orderId)).toBe(`checkout:v2:${base.orderId}`);
  });
});
