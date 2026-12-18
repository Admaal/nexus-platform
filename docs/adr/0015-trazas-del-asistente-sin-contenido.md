# 0015. Trazas OpenTelemetry del asistente, sin el contenido de las conversaciones

Estado: aceptada

## Contexto

Cada turno del asistente ([ADR 0013](0013-el-modelo-nunca-toca-el-dinero.md)) se audita en `agent_turns`, una tabla que solo ve `service_role` y que se borra a los 30 días ([ADR 0014](0014-freno-a-bots-y-retencion-del-asistente.md)). La auditoría dice qué pasó, pero no cuánto tardó cada paso ni cómo evolucionan la latencia, los tokens y el uso del modelo de respaldo.

Supabase no exporta trazas desde las Edge Functions: si se quieren, la función tiene que mandarlas.

## Decisión

- **OpenTelemetry por OTLP, con Langfuse como backend.**
  - `support-agent` crea los spans GenAI del AI SDK (`@ai-sdk/otel`), con `functionId` `support-agent`:
    - `invoke_agent support-agent`, el turno;
    - `chat <modelo>`, cada llamada al modelo;
    - un span por herramienta.
  - Se exportan por OTLP http/protobuf a `LANGFUSE_BASE_URL/api/public/otel/v1/traces`, con autenticación Basic.
  - El código solo habla OTLP: otro backend es otra URL y otras cabeceras.
- **Sin contenido.**
  - Las trazas no llevan el texto de la persona, ni el del modelo, ni la entrada o la salida de las herramientas (`recordInputs: false` y `recordOutputs: false`).
  - Llevan el modelo, los tokens, la latencia, el motivo de fin y los nombres de las herramientas.
  - Agrupan los turnos de un chat con `session.id`, el sha256 del `chatId` con la sal de la IP: el id real del chat no sale de Supabase.
  - El texto sigue solo en `agent_turns`, que se borra a los 30 días. Langfuse es un tercero con su propia retención.
- **El respaldo y la latencia inicial se ven.** Si respondió el modelo de respaldo, el span del turno lleva `nexus.agent.fallback_from` con el modelo saturado. En streaming SSE, el span raíz registra `nexus.agent.ttft_ms` con el tiempo hasta el primer fragmento de texto.
- **Propagación `traceparent` end-to-end hasta el reembolso.** Al ejecutar `proponer_cancelacion`, `support-agent` guarda el W3C `traceparent` activo (`packages/domain/src/traceparent.ts`) en `agent_proposals.traceparent`. Al confirmar la persona (o aprobar el operador por encima de 200 €), ese `traceparent` viaja en el payload `pgmq` (`order_events`) y `order-worker` lo restaura como padre de los spans `order-worker.refund` y `stripe.refund` (además de añadir `trace_id` en `metadata` de Stripe), siempre sin PII.
- **Nunca frena ni rompe un turno.**
  - Los spans salen por lotes, después de responder (`EdgeRuntime.waitUntil`), y el envío se corta a los 3 s.
  - Un fallo del exportador solo deja un log `otel.export`.
  - Sin `LANGFUSE_PUBLIC_KEY` y `LANGFUSE_SECRET_KEY` no se registra nada. Así funcionan local y CI.

## Consecuencias

- Las trazas sirven para la latencia y el coste, no para releer conversaciones. Para eso está la auditoría, con su borrado a los 30 días.
- Quitar los dos secretos apaga las trazas sin redesplegar ni tocar el código.
- La función carga el SDK de OpenTelemetry. Arranca algo más pesada, pero el envío no añade latencia a la respuesta.
- Fuera de alcance: métricas y logs OTel, trazas del flujo de compra/factura (`order.created`) y propagar `traceparent` desde el navegador.
