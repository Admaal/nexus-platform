# 0012. Cancelación y reembolso por la cola: ningún cobro se queda sin pedido

Estado: aceptada

## Contexto

Con el cobro del [ADR 0011](0011-cobro-checkout-webhook.md) el cliente paga, pero después no puede deshacer nada. Además, hay dinero que se queda sin pedido: un pago que llega a un pedido ya cancelado y un pago con importe o moneda que no cuadran se guardan como `unmatched` y nadie los devuelve. Devolver dinero tiene los mismos riesgos que cobrarlo: reintentos, peticiones repetidas, carreras con el worker que procesa el pedido y acciones sobre pedidos ajenos.

## Decisión

- **Plazo:** el cliente puede cancelar hasta la entrega. La regla está en `decideCancellation` (dominio) y `request_order_cancellation` (SQL) la aplica:
  - sin pagar → `CANCELLED`, sin reembolso;
  - pagado y sin entregar → `REFUNDING`, el envío pasa a `CANCELLED` y se crea el reembolso;
  - envío entregado → `too-late`;
  - ya cancelado → `already-cancelled`, sin efecto.
- **La RPC decide en una sola transacción.** Es SECURITY DEFINER, solo la ejecuta `authenticated` y solo actúa si `user_id = auth.uid()`. Bloquea pedido y envío con `FOR UPDATE`, así que una segunda pulsación, el worker y el trigger de entrega esperan y ven el resultado. Si cancela un pedido pagado, inserta el reembolso y encola `refund.requested` en la misma transacción (como `order.created` en el [ADR 0003](0003-evento-transaccional-idempotencia.md)).
- **El worker ejecuta el reembolso**, con los mismos reintentos y DLQ que los pasos del pedido ([ADR 0004](0004-reintentos-y-dlq.md)):
  - Con Stripe, recupera la sesión de Checkout para obtener el `payment_intent` y crea el reembolso con la clave de idempotencia `refund:<refund_id>`. Así, dos entregas del mismo mensaje crean un único reembolso.
  - Después, `complete_refund` (solo `service_role`, idempotente) marca el reembolso como hecho y el pedido como `REFUNDED`.
- **Importe:** siempre total y siempre el que se guardó en `payments`, nunca uno que mande el cliente. `UNIQUE (payment_id)` impide un segundo reembolso del mismo cobro.
- **Cobros huérfanos:** `confirm_order_payment` devuelve solo todo cobro que no marca un pedido como pagado:
  - un pago tardío sobre un pedido cancelado;
  - un importe o una moneda que no cuadran;
  - un segundo cobro de otra sesión sobre un pedido ya pagado (`already-paid`, que antes se descartaba como duplicado sin guardarlo).

  La regla es `paymentNeedsRefund` en el dominio.
- **Nunca un reembolso fingido** (`refundRoute`):
  - Un cobro `fake` no movió dinero y se cierra sin llamar a nadie.
  - Un cobro de Stripe solo se devuelve por Stripe. Si el worker no tiene clave, es un error permanente: el mensaje va a la DLQ y el reembolso queda `pending`, a la vista.
- **Carreras:**
  - El worker relee el estado del pedido antes de cada paso y para si ya no está en `PENDING` o `PROCESSING`.
  - El paso de envío solo sale desde `PENDING`.
  - `COMPLETED` solo se escribe desde `PENDING` o `PROCESSING`.
  - Un trigger hace `CANCELLED` final en `shipments`, igual que `DELIVERED`.
- **DLQ:** `worker_dead_letter` solo marca `FAILED` un pedido por un `order.created`, y solo si sigue en curso. Un reembolso que falla no estropea un pedido completado o cancelado.

## Consecuencias

- La misma RPC es la herramienta que usará el agente de soporte (fase 3): decide el servidor, no el modelo.
- `request_order_processing` rechaza los pedidos en reembolso o reembolsados (`ORDER_CANCELLED`).
- Los pedidos anteriores al cobro no tienen fila en `payments`: se cancelan sin reembolso.
- En local y en CI el webhook registra los cobros como `stripe` y el worker solo tiene el proveedor fake. Por eso un cobro huérfano llegado por el webhook queda pendiente en la DLQ, y la integración lo comprueba.
- No se recoge `refund.updated`: si Stripe rechaza más tarde un reembolso que aceptó, la base de datos no se entera.

## Alternativas descartadas

- **Reembolsar en la propia RPC o en una Edge Function:** si Stripe falla, el pedido queda a medias y sin reintento.
- **Guardar el `payment_intent` al confirmar el cobro:** cambia la firma de `confirm_order_payment` y deja sin dato los cobros anteriores. Una lectura de la sesión por reembolso es barata.
- **Expirar la sesión de Checkout al cancelar sin pagar:** es otra llamada a Stripe que puede fallar. El reembolso huérfano ya cubre el pago tardío.
- **Devoluciones tras la entrega y reembolsos parciales:** necesitan logística y otra regla de importe. Quedan fuera.
