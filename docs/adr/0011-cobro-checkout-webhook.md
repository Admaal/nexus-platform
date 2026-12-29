# 0011. Cobro con Stripe Checkout: el webhook confirma y solo un pedido pagado entra en la cola

Estado: aceptada

## Contexto

Hasta ahora `place_order` encolaba `order.created` al instante: se facturaba, se enviaba el correo y arrancaba el envío de un pedido que nadie había pagado. Al añadir el cobro aparecen tres problemas. El navegador no es fiable para decir «ya he pagado». Stripe entrega los webhooks al menos una vez, a veces fuera de orden y reenviados a mano. Y el importe cobrado tiene que ser el que calculó el servidor.

## Decisión

- `place_order` crea el pedido en `AWAITING_PAYMENT` y ya no encola nada.
- `create-checkout` (Edge Function con el JWT de la persona) lee el pedido con RLS, calcula los céntimos desde `orders.total` y crea la sesión de Checkout con la clave de idempotencia `checkout:<order_id>`. El cliente nunca envía un importe.
- `stripe-webhook` verifica la firma sobre el cuerpo crudo y llama a `confirm_order_payment`, una RPC que solo ejecuta `service_role`. En una sola transacción:
  1. bloquea el pedido (`FOR UPDATE`);
  2. inserta el `event_id` en `stripe_events`, cuya PK descarta los reenvíos;
  3. decide como `decidePayment` del dominio: pagado, duplicado, importe o moneda que no cuadran, o pedido que ya no se puede pagar;
  4. si está pagado, lo pasa a `PENDING`, guarda el cobro en `payments` y encola `order.created` con la función de siempre.
- Lo que se cobró pero no cuadra queda en `payments` como `unmatched` para conciliarlo. El pedido no avanza.
- `checkout.session.expired` cancela el pedido sin pagar (`CANCELLED`).
- El proveedor `fake` solo existe con `PAYMENTS_FAKE=true` (local y CI): `create-checkout` llama a la misma RPC con un evento sintético, así que CI recorre sin red el mismo camino de base de datos. Sin esa marca ni una `STRIPE_SECRET_KEY` de test, el cobro queda desactivado y `create-checkout` responde 503. Una clave `sk_live_` también lo desactiva: esto es una demo. Que el fake sea la opción por defecto regalaría pedidos en cualquier despliegue sin configurar.

## Consecuencias

- Para quien prueba la demo, `create-checkout` puede abrir la sesión con un cliente de Stripe (modo test) que tiene la tarjeta de prueba guardada (`STRIPE_DEMO_CUSTOMER_ID`): el pago es un clic. La sesión solo admite tarjeta, no deja guardar ni borrar tarjetas en ese cliente compartido y explica encima del botón que no se cobra nada. El email del pedido sigue siendo el del formulario.

- La idempotencia vive en la base de datos y no en la memoria de la función: dos instancias del webhook o un reenvío manual no duplican ni el cobro ni el encolado (pgTAP en `payments.test.sql` e integración en `scripts/e2e-events.mjs`).
- El webhook responde 2xx a lo que reintentar no arregla (firma válida pero sesión ajena, métodos diferidos) y 5xx solo si falla la base de datos, para que Stripe reintente.
- Un pedido abandonado queda en `AWAITING_PAYMENT` hasta que caduca la sesión (24 h por defecto en Stripe) y cuenta para los límites del [ADR 0009](0009-limites-y-retencion.md).
- Un pago tardío sobre un pedido cancelado queda `unmatched`: devolverlo es trabajo de la fase de reembolsos.
- Los secretos de Stripe solo están en los secretos de las funciones. `noStripeSecrets.test.ts` falla si aparecen en el código de las apps; el build solo se revisa si existe al correr los tests (en CI los tests van antes del build).

## Alternativas descartadas

- **Cobrar en el worker con un `PaymentMethod` de prueba:** era más sencillo, pero no hay pantalla de pago ni webhook, que es lo que hay que resolver en una integración real.
- **Confirmar el pago desde la URL de retorno (`?paid=`):** cualquiera puede escribir esa URL. Solo sirve para abrir la lista de pedidos.
- **Deduplicar en memoria o con caché en la función:** las Edge Functions no comparten estado entre instancias ni entre arranques.
- **Payment Element embebido:** daría más control de la interfaz, pero añade más código cliente sin cambiar la parte que interesa aquí.

## Enmienda (2026-12)

- Un cron (`expire_unpaid_orders`) cancela automáticamente los pedidos abandonados en `AWAITING_PAYMENT` tras 2 h y esos pedidos no consumen el cupo global diario del ADR 0009.
- En CI, `npm run build:store` y `npm run build:fleet` corren antes de `npm test` para que `noStripeSecrets.test.ts` inspeccione también el bundle generado.
- Reenvíos del mismo `provider_ref` cuando el pedido ya está en `REFUNDING`/`REFUNDED` se clasifican como `duplicate` tanto en el dominio (`decidePayment`) como en `confirm_order_payment`.
