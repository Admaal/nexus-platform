# 0010. La entrega la decide el servidor y reabrir el seguimiento continúa el viaje

Estado: aceptada

## Contexto

El panel anunciaba «Pedido entregado» al acabar el bucle del navegador, pero nada escribía `DELIVERED` en `shipments`: la tarjeta seguía en «En camino». Además, cada apertura del enlace arrancaba otro viaje desde Toledo.

## Decisión

**Entrega.** El navegador solo hace de GPS. Un trigger sobre `telemetry` pasa el envío de `IN_TRANSIT` a `DELIVERED` cuando recibe una posición a 500 m o menos del final de la ruta `toledo-peligros`. `DELIVERED` es final: otro trigger descarta cualquier cambio posterior, incluido el reintento del worker. `anon` y `authenticated` pierden la escritura en `shipments`.

**Reapertura.** El panel solo circula con el envío en `IN_TRANSIT` y continúa desde la última posición recibida, que lee con `get_last_position(tracking_id)`. Esa posición se ordena por `received_at`, que pone el servidor, no por la fecha que manda el cliente. Con el envío entregado no se envía nada.

## Consecuencias

- Quien conoce el `tracking_id` puede enviar una posición en destino y dar el pedido por entregado. Es la misma confianza que ya tiene la ingesta ([0007](0007-telemetria-publica.md)); un sistema real autenticaría al dispositivo o pediría prueba de entrega.
- Dos pestañas abiertas a la vez sobre el mismo pedido envían las dos.
- Si se purgó la telemetría (7 días) de un envío en tránsito, el viaje vuelve a empezar en Toledo.
- Los envíos ya en tránsito al migrar no se rellenan: se entregan con la siguiente posición en destino.

## Alternativas descartadas

- **No marcar la entrega** y cambiar solo el texto: sin migración, pero el envío queda «En camino» para siempre.
- **RPC «confirmar entrega» llamada por el cliente:** decide solo el navegador, sin comprobar nada.
- **Guardar el avance en `localStorage`:** no sirve al abrir el enlace en otro dispositivo.
- **Simular en el servidor:** sustituye al simulador entero.
