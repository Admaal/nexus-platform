# Fases

Historial de fases del proyecto.

| Fase | Resultado |
| --- | --- |
| 0 · Base y CI | TypeScript estricto en apps y funciones, CI con job agregador, dominio puro con mutation testing |
| 1 · Seguridad en servidor | `place_order`, RLS cerrada, bucket de facturas privado, sin secretos de `process-order` en el frontend |
| 2 · Flujo por eventos | pgmq, `order-worker` idempotente con reintentos y DLQ, `telemetry-ingest` validada y con límite de ritmo |
| 3 · Tests reales | Carrito en el dominio, tests de comportamiento, integración del worker y E2E Playwright en CI |
| 4 · Diseño y producto | Línea temporal en vivo, tokens compartidos, accesibilidad AA con axe |
| 5 · Documentación | README con diagramas, ocho ADRs y guía de despliegue |
| 6 · Cobro con Stripe | Checkout en modo test, webhook firmado e idempotente por `event_id`, importe validado en BD y proveedor fake solo con `PAYMENTS_FAKE=true` para local y CI ([ADR 0011](adr/0011-cobro-checkout-webhook.md)) |
| 7 · Cancelación y reembolso | El cliente cancela hasta la entrega, el reembolso va por la cola con idempotencia y DLQ, y todo cobro que no paga un pedido se devuelve solo ([ADR 0012](adr/0012-cancelacion-y-reembolso.md)) |
| 8 · Agente de postventa | Asistente con el Vercel AI SDK y Gemini que consulta y propone; solo el clic de la persona ejecuta, por la misma RPC. Turnos auditados y coste acotado en la BD ([ADR 0013](adr/0013-el-modelo-nunca-toca-el-dinero.md)) |
| 8b · Chats y freno a bots | Un chat por asunto, Cloudflare Turnstile al abrirlo, límites por IP con su hash y borrado de lo del asistente a los 30 días ([ADR 0014](adr/0014-freno-a-bots-y-retencion-del-asistente.md)) |
| 9 · Evals del asistente | 17 casos de un turno + 3 conversaciones multi-turno fijos contra Gemini real con nota determinista: los críticos (pedido ajeno, inyecciones simples/prefill/diferidas, importes inventados) no pueden fallar y el resto necesita un 85 %. Workflow propio en los PR que tocan el agente |
| 10 · Trazas OpenTelemetry | Cada turno del asistente deja spans GenAI en Langfuse por OTLP (turno, modelo y herramientas), sin el texto de la conversación y con el chat como hash. Se envían tras responder y nunca rompen un turno ([ADR 0015](adr/0015-trazas-del-asistente-sin-contenido.md)) |
| 11 · Aprobación por operador | Por encima de 200 €, el reembolso que confirma la persona en el chat espera a que un operador lo apruebe o lo rechace en `/aprobaciones` del panel de flota. El rol sale de `app_metadata` y lo da solo `service_role`; la cancelación vive en una función que nadie ejecuta directamente ([ADR 0016](adr/0016-operador-aprueba-reembolsos-grandes.md)) |
