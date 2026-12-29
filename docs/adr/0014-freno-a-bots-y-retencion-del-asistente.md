# 0014. Asistente: chats separados, freno a bots y borrado a los 30 días

Estado: aceptada

## Contexto

El asistente del [ADR 0013](0013-el-modelo-nunca-toca-el-dinero.md) era una sola conversación sin fin, y su cuota contaba solo por persona y en total. Cada visita recibe una sesión anónima y Supabase permite 30 por hora y por IP. Así, un bot desde una sola IP podía gastar el tope diario de 300 turnos y dejar sin asistente a la gente real.

La auditoría (`agent_turns`) guarda lo que escribe cada persona y no caducaba.

## Decisión

- **Un chat por asunto.**
  - La tienda tiene «Nuevo chat» y «Tus chats».
  - Al modelo solo llega el historial del chat activo.
  - Los mensajes siguen viviendo en el navegador y se pierden al recargar.
  - El servidor solo guarda un contador por chat (`agent_chats`).
- **Turnstile al abrir un chat.**
  - El primer mensaje de un chat lleva un token de Cloudflare Turnstile. El widget es invisible salvo que haga falta interacción.
  - `support-agent` verifica el token con `siteverify` y la IP del cliente, y solo entonces abre el chat.
  - Los mensajes siguientes llevan el `chatId`, no otro captcha: un reto por asunto, no por mensaje.
- **Límites en la BD, solo por `service_role`.**
  - `start_agent_chat` y `start_agent_turn` reciben la persona y el hash de la IP. Solo las ejecuta `service_role`, así que nadie se salta Turnstile llamando a la RPC.
  - Por persona en 24 h: 5 chats.
  - Por IP en 24 h: 10 chats y 40 turnos.
  - Por chat: 15 turnos.
  - Se mantienen los 20 turnos por persona en 24 h y los 300 al día en total.
  - El orden es tope global, IP, persona y chat (`agentQuota` en el dominio).
- **IP de confianza.**
  - Se usa `cf-connecting-ip`, que fija la plataforma (Cloudflare delante de Supabase) y sustituye a lo que mande el cliente.
  - Si falta, se usa la última entrada de `x-forwarded-for`, la que añade el proxy. Nunca la primera, que puede escribir cualquiera.
  - Sin IP, la petición se rechaza (`CLIENT_UNKNOWN`) en lugar de compartir un cupo común.
- **Un chat que no podría responder no se abre.** Con el tope global o el de la IP agotados, `start_agent_chat` lo rechaza sin gastar cupo de chats.
- **La IP no se guarda.** Se guarda `sha256(pimienta:ip)`, con la pimienta en el secreto `AGENT_IP_SALT`. Basta para contar, pero no permite leer la IP.
- **Retención de 30 días.** `purge_agent_data()` borra turnos, propuestas y chats de más de 30 días. Corre cada día a las 03:13 en el cron `agent-retention`.
- **Sin configuración, cerrado.** Sin `TURNSTILE_SECRET_KEY` o `AGENT_IP_SALT`, la función responde 503. En local y CI se usan las claves de prueba públicas de Turnstile, que siempre pasan.

## Consecuencias

- Un bot necesita resolver Turnstile por cada chat y cambiar de IP cada 40 turnos. El tope global sigue protegiendo la cuota del modelo si aun así lo consigue.
- Varias personas detrás de la misma IP (una oficina, una red móvil con CGNAT) comparten los 40 turnos diarios.
- La tienda carga un script y un iframe de `challenges.cloudflare.com`: la CSP los permite solo a ese origen.
- Se pierde:
  - el historial al recargar;
  - la auditoría a los 30 días. Las evals de la fase 4 usarán casos propios, no esa auditoría.

## Enmienda (2026-12)

- `purge_agent_data()` conserva las propuestas en estado `awaiting_approval` para no descartar reembolsos pendientes de decisión de un operador.
- En producción, `create-checkout` y `telemetry-ingest` también exigen `AGENT_IP_SALT` / `TELEMETRY_IP_SALT` (fail-closed `503`) para evitar hashes reversibles sin sal.
