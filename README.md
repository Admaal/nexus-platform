# Nexus Platform

[![CI](https://github.com/Admaal/nexus-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/Admaal/nexus-platform/actions/workflows/ci.yml)
![TypeScript estricto](https://img.shields.io/badge/TypeScript-estricto-3178c6)
![Mutation gate](https://img.shields.io/badge/mutation%20gate-%E2%89%A5%2075%25-brightgreen)
![Accesibilidad](https://img.shields.io/badge/WCAG%202.1-AA%20(axe)-blueviolet)
[![Licencia: MIT](https://img.shields.io/badge/licencia-MIT-lightgrey)](LICENSE)

Una tienda online y un panel de seguimiento de flota enlazados por el id del pedido. Lo interesante no es la tienda, sino lo que ocurre al pulsar «Confirmar pedido»: un **flujo event-driven** con cola, pasos idempotentes, reintentos con backoff y cola de mensajes fallidos (DLQ), cuyo progreso se ve en vivo. [English summary below](#in-english).

> Demo pública con datos de prueba. No uses datos personales reales.

## Demo en vivo

- **Tienda:** https://nexus-store-nu.vercel.app
- **Panel de seguimiento:** https://nexus-platform-fleet.vercel.app (se abre desde «Rastrear Envío» en un pedido)

Haz un pedido con datos ficticios, págalo en la página de Stripe (modo de prueba: la tarjeta de prueba ya está elegida, solo pulsa «Pagar», no se cobra nada) y mira cómo avanza la línea temporal. Desde «Mis pedidos» también puedes cancelarlo y ver el reembolso. La demo no envía correos (`EMAIL_PROVIDER=log`): la factura y el seguimiento funcionan igual.

![Demo: de la compra al seguimiento del envío](docs/img/demo.gif)

![Línea temporal del pedido en vivo](docs/img/store-order-completed.png)

*El pedido avanza por los eventos del backend y la interfaz lo refleja en tiempo real.*

![Seguimiento del envío en el panel de flota](docs/img/fleet-tracking.png)

## Qué demuestra

- **Backend event-driven sobre Postgres:** el pedido y el evento `order.created` se guardan en la misma transacción; un worker los consume con reintentos y DLQ ([ADR 0001](docs/adr/0001-cola-pgmq.md), [0003](docs/adr/0003-evento-transaccional-idempotencia.md), [0004](docs/adr/0004-reintentos-y-dlq.md)).
- **Cobro idempotente con Stripe:** Checkout en modo test; el webhook firmado confirma el pago en una transacción que deduplica por `event_id`, comprueba el importe y solo entonces encola el pedido ([ADR 0011](docs/adr/0011-cobro-checkout-webhook.md)).
- **Cancelación y reembolso:** el cliente cancela hasta la entrega; el reembolso se encola en la misma transacción y el worker lo ejecuta en Stripe con clave de idempotencia. Todo cobro que no paga un pedido se devuelve solo ([ADR 0012](docs/adr/0012-cancelacion-y-reembolso.md)).
- **El agente nunca mueve dinero: propone, la persona confirma y, por encima de 200 €, aprueba un operador.** Un asistente (Vercel AI SDK + Gemini) consulta pedidos y propone cancelaciones. Solo un clic de la persona las ejecuta, por la misma RPC y con su JWT. Si el reembolso pasa de 200 €, además espera a un operador con un rol que solo da el servidor. Una inyección en el mensaje no alcanza pedidos ajenos ni inventa importes. Los turnos se auditan, se trazan en Langfuse sin el texto de la conversación y tienen evals con Gemini real en CI ([ADR 0013](docs/adr/0013-el-modelo-nunca-toca-el-dinero.md), [0015](docs/adr/0015-trazas-del-asistente-sin-contenido.md), [0016](docs/adr/0016-operador-aprueba-reembolsos-grandes.md)).
- **Seguridad en el servidor:** el cliente no decide el precio, no hay secretos en el navegador, las facturas son privadas ([0002](docs/adr/0002-precio-en-servidor.md), [0006](docs/adr/0006-facturas-privadas.md)).
- **Calidad medible:** dominio puro con mutation testing, tests de RLS con pgTAP, E2E con Playwright y auditoría de accesibilidad con axe, todo en CI ([0005](docs/adr/0005-dominio-puro.md), [0008](docs/adr/0008-tokens-y-accesibilidad.md)).

![El asistente propone cancelar un pedido de 349,99 €, la persona confirma, un operador lo aprueba en el panel y el pedido acaba reembolsado](docs/img/agent-approval.gif)

*Del chat al reembolso: el asistente propone, la persona confirma y, como pasa de 200 €, un operador lo aprueba en `/aprobaciones`.*

## Flujo de un pedido

```mermaid
sequenceDiagram
  autonumber
  actor U as Usuario
  participant S as Tienda (React)
  participant DB as Postgres (RPC + pgmq)
  participant P as Stripe Checkout
  participant H as stripe-webhook (Edge Function)
  participant W as order-worker (Edge Function)
  participant X as Storage y Brevo
  participant F as Fleet (React)

  U->>S: Confirma el pedido
  S->>DB: rpc place_order(ids y cantidades)
  Note over DB: Calcula el total con el catálogo<br/>y guarda el pedido en AWAITING_PAYMENT
  DB-->>S: order_id
  S->>P: create-checkout (importe desde la BD) y redirección
  U->>P: paga con la tarjeta de prueba
  P-)H: checkout.session.completed (firmado, al menos una vez)
  H->>DB: confirm_order_payment(event_id, importe)
  Note over DB: Una transacción: descarta event_id repetidos, comprueba el importe,<br/>pasa a PENDING y encola order.created
  DB-)W: pg_net avisa (y pg_cron barre cada minuto)
  W->>DB: worker_read_events (visibility timeout 120 s)
  loop pasos pendientes: invoice, email, shipment
    W->>X: ejecuta el paso
    W->>DB: registra (order_id, step)
  end
  alt error transitorio
    W->>DB: worker_retry_event con backoff
  else error permanente o intentos agotados
    W->>DB: worker_dead_letter, el pedido pasa a FAILED
  end
  DB-->>S: Realtime sobre order_event_steps
  S-->>U: línea temporal en vivo
  U->>F: abre el seguimiento con tracking_id
  F->>DB: telemetry-ingest (Zod y límite de ritmo)
  DB-->>F: Broadcast por el canal privado telemetry:tracking_id
```

### Cancelación y reembolso

```mermaid
sequenceDiagram
  autonumber
  actor U as Usuario
  participant S as Tienda (React)
  participant DB as Postgres (RPC + pgmq)
  participant W as order-worker
  participant P as Stripe

  U->>S: Cancelar pedido y confirmar
  S->>DB: rpc request_order_cancellation(order_id)
  Note over DB: Solo el propietario. FOR UPDATE sobre pedido y envío.<br/>Pagado y sin entregar: REFUNDING, envío CANCELLED,<br/>reembolso pending y refund.requested en la misma transacción
  DB-)W: pg_net avisa
  W->>P: refunds.create (idempotencia refund:id)
  W->>DB: complete_refund: reembolso hecho y pedido REFUNDED
  DB-->>S: Realtime: «Pedido cancelado y reembolsado»
  Note over DB,W: Un cobro que no paga un pedido (tardío, importe distinto,<br/>segunda sesión) crea su reembolso igual, desde el webhook
```

## Arquitectura por capas

El dominio no depende de nada: lo comprueba una regla de ESLint. Los adaptadores (correo, PDF, almacenamiento) viven en el worker.

```mermaid
flowchart LR
  subgraph Dominio["packages/domain (puro)"]
    limits["limits.ts<br/>límites del pedido"]
    cart["cart.ts"]
    events["events.ts<br/>reintentos y DLQ"]
    timeline["timeline.ts"]
  end
  subgraph Aplicacion["Aplicación"]
    hooks["Tienda: useCart, useOrders"]
    worker["order-worker<br/>orquesta los pasos"]
  end
  subgraph Infra["Infraestructura"]
    pg[("Postgres + pgmq<br/>RPC y RLS")]
    storage[("Storage privado")]
    brevo["Brevo"]
    pdf["pdf-lib"]
  end
  hooks --> cart
  hooks --> timeline
  hooks --> pg
  worker --> events
  worker --> pg
  worker --> storage
  worker --> brevo
  worker --> pdf
```

### Asistente: propone el modelo, confirma la persona

```mermaid
sequenceDiagram
  autonumber
  actor U as Usuario
  participant S as Tienda (React)
  participant A as support-agent
  participant M as Gemini
  participant DB as Postgres (RLS + RPC)
  actor O as Operador

  U->>S: «Cancela mi pedido»
  S->>A: historial corto + JWT
  A->>DB: start_agent_turn (límite por persona y diario)
  A->>M: streamText (SSE) con herramientas de leer y proponer
  M->>A: proponer_cancelacion(ref)
  A->>DB: propose_order_cancellation(ref, traceparent) con el JWT
  Note over DB: Solo pedidos propios. Importe desde payments.<br/>Una propuesta abierta por pedido. No cambia el pedido.
  A->>DB: auditoría del turno (agent_turns)
  A-->>S: stream SSE (deltas + propuesta)
  U->>S: Confirmar cancelación
  S->>DB: rpc confirm_agent_proposal(id)
  Note over DB: Dueño, abierta y sin caducar →<br/>request_order_cancellation (cola y reembolso del ADR 0012)
  opt Reembolso de más de 200 €
    Note over DB: La propuesta queda en awaiting_approval.<br/>El pedido no cambia.
    O->>DB: /aprobaciones (flota) → decide_agent_approval(id)
    Note over DB: Solo app_metadata.role = operator →<br/>la misma cancelación que el botón
  end
```

Si el reembolso pasa de 200 €, no sale al confirmar: lo aprueba o lo rechaza un operador desde `/aprobaciones` en el panel de flota ([ADR 0016](docs/adr/0016-operador-aprueba-reembolsos-grandes.md)).

Cada turno deja una traza OpenTelemetry en Langfuse: el turno (con `nexus.agent.ttft_ms` en streaming), cada llamada al modelo y cada herramienta, con latencia, tokens y modelo. Si la propuesta acaba en reembolso, el W3C `traceparent` se propaga por `agent_proposals` → `pgmq` → `order-worker` → Stripe bajo el mismo `traceId`. Nunca lleva el texto de la conversación, y el chat va como hash ([ADR 0015](docs/adr/0015-trazas-del-asistente-sin-contenido.md)).

## Decisiones y trade-offs

| Decisión | Por qué | Coste |
| --- | --- | --- |
| [pgmq en lugar de Pub/Sub](docs/adr/0001-cola-pgmq.md) | Sin infraestructura nueva y el encolado es transaccional | No escala como un broker; hace falta despertar al worker |
| [RPC `place_order` en lugar de INSERT con RLS](docs/adr/0002-precio-en-servidor.md) | El servidor valida y calcula el total | Los límites se repiten en SQL y en la web |
| [Evento en la misma transacción + pasos idempotentes](docs/adr/0003-evento-transaccional-idempotencia.md) | No se pierde ni se inventa un evento | Entrega «al menos una vez»: un email podría repetirse |
| [Reintentos y DLQ decididos en el dominio](docs/adr/0004-reintentos-y-dlq.md) | La política se prueba sin red | Sin jitter en el backoff |
| [Dominio puro compartido](docs/adr/0005-dominio-puro.md) | Mismo código en web y worker, con mutation testing | Importación por ruta relativa en Deno |
| [Facturas privadas con URL firmada](docs/adr/0006-facturas-privadas.md) | No basta el UUID para descargar datos personales | Los enlaces caducan |
| [Telemetría por canal privado](docs/adr/0007-telemetria-publica.md) | Solo quien conoce el `tracking_id` ve el recorrido; un secreto en el navegador no protege nada | Quien conoce un id puede escribir telemetría, con límite |
| [Tokens de diseño y axe en CI](docs/adr/0008-tokens-y-accesibilidad.md) | La accesibilidad no se degrada sin que falle el CI | axe no sustituye una revisión manual |
| [Límites y retención](docs/adr/0009-limites-y-retencion.md) | La demo es pública y el login anónimo | Los datos caducan y un abusador puede agotar el cupo diario |
| [Cobro con Checkout y webhook idempotente](docs/adr/0011-cobro-checkout-webhook.md) | Solo un pago confirmado por Stripe, con el importe exacto, pone el pedido en marcha | Los pedidos abandonados esperan a que caduque la sesión |
| [Cancelación y reembolso por la cola](docs/adr/0012-cancelacion-y-reembolso.md) | Devolver dinero con reintentos, idempotencia y DLQ, y que ningún cobro se quede sin pedido | Sin devoluciones tras la entrega ni reembolsos parciales |
| [El modelo propone, la persona confirma](docs/adr/0013-el-modelo-nunca-toca-el-dinero.md) | Un LLM con acceso a reembolsos no puede duplicarlos, inventarlos ni actuar sobre pedidos ajenos | Un clic más para el cliente |
| [Chats, Turnstile y límites por IP](docs/adr/0014-freno-a-bots-y-retencion-del-asistente.md) | Que un bot con muchas sesiones anónimas no agote la cuota del modelo, y que lo que escribe la gente no se guarde para siempre | Un reto de Turnstile por chat; una IP compartida comparte límite |

El índice completo está en [`docs/adr`](docs/adr/README.md).

## Stack

| Capa | Tecnología |
| --- | --- |
| Tienda y panel de flota | React 19, Vite, TypeScript estricto, Leaflet |
| Backend | Supabase: Postgres (RPC, RLS, pgmq, pg_cron, pg_net), Auth anónima, Storage, Realtime, Edge Functions (Deno) |
| Dominio | `packages/domain`: TypeScript puro |
| Diseño | `packages/ui`: tokens y base de accesibilidad |
| Correo | Brevo (en local, `EMAIL_PROVIDER=log`) |
| Calidad | Vitest, Testing Library, Stryker, pgTAP, Playwright, axe |

## Probarlo en local

Requisitos: Node 22+, Docker y la CLI de Supabase (se usa con `npx`).

```bash
npm install

# 1. Base de datos, Auth, Storage y Realtime en local (aplica las migraciones)
npx supabase start -x studio,imgproxy,mailpit,logflare,vector,edge-runtime,postgres-meta,supavisor
npx supabase status -o env        # URL y claves locales

# 2. Edge Functions (worker, telemetría, cobro y asistente), sin correos reales, con el cobro y el asistente en modo fake (`PAYMENTS_FAKE=true`, `AGENT_FAKE=true`)
# supabase/config.toml fija verify_jwt por función (activo en create-checkout y support-agent).
cp supabase/.env.local.example supabase/.env.local
npx supabase functions serve --env-file supabase/.env.local

# 3. Variables de las apps: usa la URL y ANON_KEY del paso 1
cp apps/store/.env.example apps/store/.env
cp apps/fleet/.env.example apps/fleet/.env

# 4. Tienda en :5173 y panel de flota en :5174
npm run dev
```

El worker se despierta solo con `pg_cron` (cada minuto) y, en producción, con `pg_net` tras cada pedido. En local puedes forzarlo:

```bash
curl -X POST http://127.0.0.1:54321/functions/v1/order-worker -H "X-API-Key: local-worker-secret"
```

## Tests

| Comando | Qué comprueba |
| --- | --- |
| `npm test` | Dominio, tienda, fleet y Edge Functions: reembolso con Stripe inyectado, propagación OTel `traceparent`, parámetros de Checkout, handlers HTTP/CORS/límites y agente en streaming con modelo simulado (incluida la inyección), con Vitest y Testing Library |
| `npm run mutation` | Mutation testing del dominio con Stryker; rompe por debajo del 75 % (hoy 100 %) |
| `npm run typecheck` | TypeScript estricto en apps, dominio, Edge Functions y E2E |
| `npm run test:db` | pgTAP: RLS, permisos, Storage, cobro e idempotencia del webhook, cancelación y reembolso, propuestas, propagación `traceparent`, aprobación por operador, chats, cuotas por IP y retención del asistente, cola, DLQ, redrive, límites, retención y privacidad de la telemetría |
| `node scripts/e2e-events.mjs` | Integración del cobro (firma del webhook, reenvíos, pedido ajeno), de la cancelación (doble pulsación, pedido ajeno, reembolso y cobro huérfano) y del worker: cola, pasos, idempotencia, factura firmada, telemetría y su canal en vivo, límite de pedidos y purga |
| `npm run test:e2e` | Playwright: compra → factura → seguimiento, compra → cancelar → reembolsado, asistente → propuesta → nuevo chat → volver → confirmar → reembolsado, más de 200 € → operador aprueba en `/aprobaciones` → reembolsado, y auditoría axe WCAG 2.1 AA |
| `npm run evals:agent` | Evals del asistente contra Gemini real: 17 casos de un turno + 3 conversaciones multi-turno encadenadas (2–3 turnos) con pedidos inventados (dónde está, cancelar, aprobación de operador, pedido ajeno, inyecciones simples, prefill y diferidas, importes inventados, idioma). Los casos críticos no pueden fallar y el resto necesita un 85 %. Necesita `GOOGLE_GENERATIVE_AI_API_KEY` |

El CI corre todo lo anterior salvo las evals, más lint y builds, en tres jobs (`gates`, `db-tests`, `e2e`) y un job agregador, `Gate obligatorio`.

Las evals tienen su propio workflow, `Evals del asistente`: corre en los PR que tocan el agente y a mano, y deja el informe como artefacto. No entra en `Gate obligatorio`, porque gasta cuota de Gemini y un modelo saturado no debe bloquear PRs que no tocan el asistente. Puntúan con comprobaciones deterministas (herramientas llamadas, propuestas y expresiones sobre la respuesta), sin otro modelo como juez.

No hay un informe de cobertura de líneas: la calidad del dominio se mide con mutation testing y la de la interfaz con tests de comportamiento y E2E.

## Estructura

```
apps/store            Tienda (React)
apps/fleet            Panel de seguimiento y simulador (React + Leaflet)
packages/domain       Lógica pura: pedido, carrito, reintentos, línea temporal
packages/ui           Tokens de diseño y base de accesibilidad
supabase/migrations   Esquema, RLS, RPC, cola y rate limit
supabase/functions    order-worker, telemetry-ingest, create-checkout, stripe-webhook y support-agent (Deno)
supabase/tests        pgTAP
e2e                   Playwright (compra y accesibilidad)
docs/adr              Decisiones de arquitectura
```

## Seguridad

- El total del pedido lo calcula el servidor; `orders` no admite INSERT directo.
- `shipments` solo lo lee su propietario o quien conoce el `tracking_id`; con él se ven el estado y la última posición. Solo el servidor lo escribe, y es quien decide la entrega ([ADR 0010](docs/adr/0010-entrega-y-reapertura.md)).
- La cola y sus funciones `worker_*` solo las ejecuta `service_role`; el worker exige `X-API-Key`.
- Facturas en un bucket privado con URL firmada.
- El importe del cobro sale de `orders.total` y el del reembolso, de `payments`; el webhook verifica la firma de Stripe y solo `service_role` confirma pagos y reembolsos. Cancelar un pedido solo lo puede hacer su propietario. Las claves de Stripe viven en los secretos de las funciones y un test lo comprueba en el código y el build de las apps.
- Abrir un chat del asistente exige Cloudflare Turnstile, y los límites por IP usan solo un hash con pimienta. Las RPC de cuota son de `service_role` ([ADR 0014](docs/adr/0014-freno-a-bots-y-retencion-del-asistente.md)).
- El asistente solo lee y propone con el JWT de la persona; ejecutar exige su clic. La clave de Gemini vive en los secretos de la función y el mismo test la busca en el código y el build ([ADR 0013](docs/adr/0013-el-modelo-nunca-toca-el-dinero.md)).
- La telemetría no se puede leer ni listar: llega por un canal privado de Realtime que exige conocer el `tracking_id`, y los clientes no pueden publicar en él.
- `telemetry-ingest` es público por diseño y se defiende con validación, camiones conocidos y límite de ritmo ([ADR 0007](docs/adr/0007-telemetria-publica.md)).

**Nunca commitear:** `.env`, `service_role`, `BREVO_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GOOGLE_GENERATIVE_AI_API_KEY`, ni `supabase/.temp/`.

## Despliegue

Pasos para Vercel y Supabase en [`docs/DEPLOY.md`](docs/DEPLOY.md).

## Limitaciones conocidas

- Entrega «al menos una vez»: si el worker cae tras enviar el correo y antes de registrar el paso, el correo puede repetirse.
- Sin panel de administración de la DLQ: cada usuario ve el motivo del fallo de sus pedidos y puede reprocesarlos (hasta 3 veces por pedido).
- Los límites de pedidos frenan el abuso, no lo impiden: el login anónimo permite estrenar usuario y no hay captcha ([ADR 0009](docs/adr/0009-limites-y-retencion.md)).
- El simulador de GPS corre en el navegador; un sistema real autenticaría al dispositivo.
- Sin devoluciones tras la entrega ni reembolsos parciales, y no se escucha `refund.updated`: un reembolso que Stripe rechace después no se refleja ([ADR 0012](docs/adr/0012-cancelacion-y-reembolso.md)).
- Los chats del asistente viven en el navegador y varias personas tras la misma IP comparten su límite diario ([ADR 0014](docs/adr/0014-freno-a-bots-y-retencion-del-asistente.md)).

## In English

An online store and a fleet-tracking panel linked by the order id. The point is what happens after "Confirm order": an event-driven backend on Postgres (pgmq) where Stripe Checkout payments are confirmed by a signed, idempotent webhook before the order event is written in the same transaction, customers can cancel until delivery with refunds executed through the same queue (and any charge that doesn't pay an order is refunded automatically), and an idempotent worker runs each step with retries, backoff and a dead-letter queue, streamed live to the UI. Pure TypeScript domain with mutation testing (100 % today), pgTAP tests for RLS and the queue, Playwright E2E and an axe accessibility audit, all in CI. Live demo: https://nexus-store-nu.vercel.app (UI in Spanish).

## Autor

Antonio David, desarrollador backend y cloud. [Portfolio](https://admaal.com) · [LinkedIn](https://linkedin.com/in/admaal)

## Licencia

MIT
