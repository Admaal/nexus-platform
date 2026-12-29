# 0009. Límites de pedidos, reproceso acotado y retención de datos

Estado: aceptada

## Contexto

La demo es pública y el login es anónimo. `place_order` no limitaba líneas, longitudes ni frecuencia, así que con correo real servía para escribir a direcciones ajenas. `request_order_processing` encolaba otro evento en cada llamada, incluso con el pedido en `PROCESSING`, y dos eventos en paralelo podían duplicar el correo. Nada se borraba, aunque la web decía que la base era temporal.

## Decisión

**Tamaños**, validados en `place_order` y repetidos en la interfaz (`ORDER_LIMITS`): de 1 a 20 líneas sin producto repetido, 1 a 100 unidades por línea, nombre de 2 a 80, email de hasta 254 y dirección de 5 a 200 caracteres; nombre y dirección sin caracteres de control.

**Frecuencia**, solo en servidor y bajo un cerrojo consultivo: por usuario 3 pedidos en 10 minutos y 10 en 24 horas; 5 en 24 horas por email destinatario; 100 en 24 horas en total. Se responde `RATE_LIMITED` (HTTP 429).

**Reproceso:** no hace nada con el pedido `COMPLETED` o `PROCESSING`, ni si su evento sigue en la cola. Entre reintentos pasan 60 segundos y cada pedido admite 3.

**Correo:** el worker solo envía si `EMAIL_PROVIDER=brevo`. Sin la variable, registra en el log.

**Retención**, con un `pg_cron` diario (`purge_expired_data`, 03:23 UTC):

| Dato | Plazo |
| --- | --- |
| Pedidos, con envío, pasos y factura PDF | 30 días |
| Telemetría (también la fechada a más de un día en el futuro) | 7 días |
| Archivo pgmq de `order_events` | 7 días |
| DLQ y su archivo | 30 días |
| Usuarios anónimos sin pedidos y sin sesión usada | 30 días |
| Historial de `pg_cron` | 7 días |

Storage no permite borrar objetos por SQL: al borrar un pedido, un trigger anota la ruta en `invoice_purge_queue` y `order-worker` elimina el PDF con la API.

## Consecuencias

- El login anónimo permite estrenar usuario, así que el límite por usuario no basta; los topes por destinatario y global reducen el abuso, no lo impiden.
- Quien abuse puede agotar el cupo diario de la demo y dejar fuera a los demás hasta el día siguiente.
- El cerrojo serializa la creación de pedidos. Con este volumen no se nota.
- El borrado de facturas depende de que `order-worker` se ejecute; si falla, la ruta queda anotada y se reintenta.
- Los datos purgados no se recuperan. La reversión del esquema está en `supabase/rollbacks/` y el CI la ejecuta.

## Alternativas descartadas

Captcha o límite por IP: exige un servicio o un proxy delante. Verificar la propiedad del email: rompe la compra anónima de la demo. Lista de destinatarios permitidos: innecesaria mientras la demo no envíe correo.

## Enmienda (2026-12)

- El cupo global de `place_order` (100/24 h) solo cuenta pedidos que avanzaron más allá de `AWAITING_PAYMENT` (desacoplado de un tope independiente sobre `AWAITING_PAYMENT` activos), de modo que los abandonos expirados cada 2 h (`expire_unpaid_orders`) no bloquean a otros usuarios.
- `purge_expired_data()` conserva `stripe_events` vinculados a pedidos vivos y no purga pedidos con propuestas en `awaiting_approval`; `invoice_purge_queue` aplica `attempts` y `next_retry_at` con backoff exponencial.
