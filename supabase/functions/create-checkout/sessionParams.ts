// Parámetros de la sesión de Stripe Checkout. Sin dependencias npm: se prueba con Vitest.
import { PAYMENT_CURRENCY } from "../../../packages/domain/src/payments.ts";
import { orderRef } from "../../../packages/domain/src/orderRef.ts";

export interface CheckoutInput {
  orderId: string;
  amountMinor: number;
  storeUrl: string;
  /** Cliente de Stripe (modo test) con la tarjeta de prueba guardada: el pago es un clic. */
  demoCustomerId?: string | undefined;
}

const DEMO_CUSTOMER = /^cus_[A-Za-z0-9]+$/;

const MESSAGE_SAVED_CARD =
  "Demo en modo de prueba: no se cobra nada. La tarjeta de prueba ya está elegida, solo pulsa «Pagar».";
const MESSAGE_TYPE_CARD =
  "Demo en modo de prueba: no se cobra nada. Usa la tarjeta 4242 4242 4242 4242, cualquier fecha futura y cualquier CVC.";

/** v2: los parámetros cambiaron (cliente demo); la misma clave con otros parámetros la rechaza Stripe. */
export function checkoutIdempotencyKey(orderId: string): string {
  return `checkout:v2:${orderId}`;
}

export function checkoutSessionParams(input: CheckoutInput) {
  const demoCustomer = input.demoCustomerId?.trim();
  const useDemo = !!demoCustomer && DEMO_CUSTOMER.test(demoCustomer);

  return {
    mode: "payment" as const,
    client_reference_id: input.orderId,
    metadata: { order_id: input.orderId },
    // API 2026-09-30: payment_method_types ya no se admite en Checkout.
    allowed_payment_method_types: ["card" as const],
    line_items: [{
      quantity: 1,
      price_data: {
        currency: PAYMENT_CURRENCY,
        unit_amount: input.amountMinor,
        product_data: { name: `Pedido Nexus ${orderRef(input.orderId)}` },
      },
    }],
    // Todos los visitantes comparten el cliente demo: nadie guarda ni borra tarjetas en él.
    ...(useDemo
      ? {
        customer: demoCustomer,
        saved_payment_method_options: {
          allow_redisplay_filters: ["always" as const],
          payment_method_save: "disabled" as const,
          payment_method_remove: "disabled" as const,
        },
      }
      : {}),
    custom_text: { submit: { message: useDemo ? MESSAGE_SAVED_CARD : MESSAGE_TYPE_CARD } },
    success_url: `${input.storeUrl}/?paid=${input.orderId}`,
    cancel_url: `${input.storeUrl}/?cancelled=${input.orderId}`,
  };
}
