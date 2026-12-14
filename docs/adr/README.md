# Decisiones de arquitectura

| ADR | Decisión |
| --- | --- |
| [0001](0001-cola-pgmq.md) | Cola de mensajes con pgmq (Supabase Queues) en lugar de Pub/Sub |
| [0002](0002-precio-en-servidor.md) | El servidor decide el precio: RPC place_order en lugar de INSERT con RLS |
| [0003](0003-evento-transaccional-idempotencia.md) | Evento encolado en la misma transacción y entrega al menos una vez con pasos idempotentes |
| [0004](0004-reintentos-y-dlq.md) | Reintentos con backoff, DLQ y clasificación de errores en el dominio |
| [0005](0005-dominio-puro.md) | Dominio puro compartido con mutation testing |
| [0006](0006-facturas-privadas.md) | Facturas en un bucket privado con URLs firmadas |
| [0007](0007-telemetria-publica.md) | El tracking_id es la capacidad: telemetría por canal privado e ingesta sin secreto |
| [0008](0008-tokens-y-accesibilidad.md) | Tokens de diseño compartidos y accesibilidad verificada automáticamente |
| [0009](0009-limites-y-retencion.md) | Límites de pedidos, reproceso acotado y retención de datos |
| [0010](0010-entrega-y-reapertura.md) | La entrega la decide el servidor y reabrir el seguimiento continúa el viaje |
| [0011](0011-cobro-checkout-webhook.md) | Cobro con Stripe Checkout: el webhook confirma y solo un pedido pagado entra en la cola |
| [0012](0012-cancelacion-y-reembolso.md) | Cancelación y reembolso por la cola: ningún cobro se queda sin pedido |
| [0013](0013-el-modelo-nunca-toca-el-dinero.md) | Agente de postventa: el modelo propone, la persona confirma |
| [0014](0014-freno-a-bots-y-retencion-del-asistente.md) | Asistente: chats separados, Turnstile, límites por IP y borrado a los 30 días |
| [0015](0015-trazas-del-asistente-sin-contenido.md) | Trazas OpenTelemetry del asistente en Langfuse, sin el texto de las conversaciones |
| [0016](0016-operador-aprueba-reembolsos-grandes.md) | Un operador aprueba los reembolsos del asistente de más de 200 € |
