# Despliegue

Dos proyectos en Vercel (tienda y fleet) sobre el mismo repositorio y un proyecto de Supabase.
Sustituye `<project-ref>` por el identificador de tu proyecto Supabase.

## 1. Supabase

```bash
# Enlaza el proyecto una vez (el script comprueba .supabase/project-ref antes de db push)
npx supabase@3.1.0 link --project-ref <project-ref>

# Secrets de las Edge Functions, despliegue de funciones y migraciones
# EMAIL_PROVIDER=log es el valor por defecto; BREVO_API_KEY y SENDER_EMAIL solo se exigen con EMAIL_PROVIDER=brevo.
PROJECT_REF=<project-ref> ORDER_WORKER_SECRET=... AGENT_IP_SALT=... TELEMETRY_IP_SALT=... \
  STORE_URL=https://tu-tienda.vercel.app FLEET_TRACKING_URL=https://tu-fleet.vercel.app \
  ALLOWED_ORIGINS=https://tu-tienda.vercel.app,https://tu-fleet.vercel.app DEMO_TRUCK_ID=... \
  bash scripts/setup-supabase-secrets.sh
```

(En PowerShell: `scripts/setup-supabase-secrets.ps1 -ProjectRef <project-ref> -EnvFile .env.secrets.local` o leyendo las mismas variables desde `$env:...`; nunca se pasan secretos como parámetros CLI.)

El script ejecuta `supabase secrets set`, despliega las Edge Functions (`order-worker`, `telemetry-ingest`, `stripe-webhook` con `--no-verify-jwt`; `create-checkout` y `support-agent` con JWT) y aplica las migraciones con `supabase db push --linked`.

### Vault: despertar al worker

`confirm_order_payment`, `request_order_processing` y `request_refund` avisan al worker con `pg_net`, y el barrido condicional de `pg_cron` (`order-worker-sweep` → `sweep_order_worker()`) lo recoge cada minuto si hay eventos pendientes. Ambos leen estos secretos de Vault; créalos **una vez** en el SQL Editor:

```sql
SELECT vault.create_secret('<mismo valor que ORDER_WORKER_SECRET>', 'ORDER_WORKER_SECRET', 'API key del order-worker');
SELECT vault.create_secret('https://<project-ref>.supabase.co/functions/v1/order-worker', 'ORDER_WORKER_URL', 'URL del order-worker');
```

Sin ellos el worker **no despierta automáticamente** (ni al confirmar pagos ni en el barrido de `pg_cron`); habría que invocar `order-worker` a mano con `X-API-Key`.

### Correo en la demo pública

Por defecto la demo no envía correos: el worker completa el pedido y solo deja constancia en el log. Para enviarlos hay que pedirlo con `supabase secrets set EMAIL_PROVIDER=brevo`, además de `BREVO_API_KEY` y `SENDER_EMAIL` válidos; si Brevo rechaza la clave, el error se clasifica como permanente y el pedido pasa a `FAILED` con el motivo visible. Quien puede comprar escribe la dirección de destino: los límites del [ADR 0009](adr/0009-limites-y-retencion.md) reducen el abuso, no lo impiden.

### Retención (borra datos)

La migración `20261130220000` programa `data-retention`, que cada día borra lo que supere los plazos del [ADR 0009](adr/0009-limites-y-retencion.md). **La primera ejecución borra todo lo que ya los supere**; si quieres conservar algo, expórtalo antes de aplicarla. Despliega `order-worker` junto con la migración: es quien elimina las facturas.

Para revertir el esquema: `supabase/rollbacks/20261130220000_order_limits_and_retention.down.sql` en el SQL Editor. No recupera datos borrados. Si ya está aplicada la migración del cobro (`20261213180000`), revierte antes esa: también redefine `place_order` y `request_order_processing`.

### Cobro con Stripe (modo test)

Sin `STRIPE_SECRET_KEY` de test el cobro está desactivado: `create-checkout` responde 503 y los pedidos se quedan en `AWAITING_PAYMENT`. El proveedor fake, que da los pedidos por pagados sin cobrar, solo existe con `PAYMENTS_FAKE=true` y **no debe configurarse nunca en un proyecto público**. Para cobrar con Stripe en modo test:

1. En el panel de Stripe (modo test), crea un endpoint de webhook hacia `https://<project-ref>.supabase.co/functions/v1/stripe-webhook` con los eventos `checkout.session.completed` y `checkout.session.expired`.
2. Guarda los secretos y despliega las funciones con el script de arriba, añadiendo `STRIPE_SECRET_KEY=sk_test_...`, `STRIPE_WEBHOOK_SECRET=whsec_...` y `STORE_URL=https://tu-tienda.vercel.app`.
3. Haz una compra con la tarjeta `4242 4242 4242 4242`, cualquier fecha futura y cualquier CVC.

**Pago en un clic para quien prueba la demo (opcional).** Crea en Stripe (modo test) un cliente con la tarjeta de prueba guardada y pasa su id como secreto `STRIPE_DEMO_CUSTOMER_ID`. Checkout la muestra ya elegida y basta con pulsar «Pagar». Sin el secreto, Checkout pide escribir la 4242 y lo explica encima del botón.

```bash
curl https://api.stripe.com/v1/customers -u "$STRIPE_SECRET_KEY:" -d name="Demo Nexus" -d email=demo@nexus.example
curl https://api.stripe.com/v1/payment_methods/pm_card_visa/attach -u "$STRIPE_SECRET_KEY:" -d customer=cus_...
# Checkout solo rellena una tarjeta con allow_redisplay=always y nombre, email y país de facturación:
curl https://api.stripe.com/v1/payment_methods/pm_... -u "$STRIPE_SECRET_KEY:" -d allow_redisplay=always \
  -d "billing_details[name]=Demo Nexus" -d "billing_details[email]=demo@nexus.example" -d "billing_details[address][country]=ES"
supabase secrets set STRIPE_DEMO_CUSTOMER_ID=cus_... && supabase functions deploy create-checkout
```

Todos los visitantes comparten ese cliente. La sesión no deja guardar ni borrar tarjetas en él (`payment_method_save` y `payment_method_remove` en `disabled`), y Checkout no muestra pagos anteriores: el historial solo se ve en el panel de Stripe.

Una clave `sk_live_` desactiva el cobro a propósito: la demo nunca cobra de verdad ([ADR 0011](adr/0011-cobro-checkout-webhook.md)).

En local, con la CLI de Stripe:

```bash
stripe listen --forward-to http://127.0.0.1:54321/functions/v1/stripe-webhook   # imprime el whsec_ local
# pon STRIPE_SECRET_KEY y ese whsec_ en supabase/.env.local y reinicia functions serve
stripe events resend <evt_...>   # un reenvío no duplica el cobro ni el pedido
```

La migración `20261213180000` va **antes** que la tienda nueva: la tienda anterior no sabe pagar y sus pedidos se quedarían en `AWAITING_PAYMENT`. La vuelta atrás está en `supabase/rollbacks/20261213180000_stripe_payments.down.sql`: marca como `FAILED` los pedidos sin pagar o cancelados y borra el registro de cobros (en Stripe siguen).

### Cancelación y reembolso

El reembolso lo ejecuta `order-worker` con la misma `STRIPE_SECRET_KEY`: tras aplicar la migración `20261213210000` hay que volver a desplegar `order-worker`. Con un worker sin clave, un reembolso de un cobro de Stripe va a la DLQ y queda `pending` (nunca se finge). La migración puede ir antes que la tienda: la anterior no ofrece cancelar y no se rompe nada. La vuelta atrás está en `supabase/rollbacks/20261213210000_refunds.down.sql`: deja `CANCELLED` los pedidos reembolsados y borra los reembolsos pendientes (revísalos antes en Stripe) ([ADR 0012](adr/0012-cancelacion-y-reembolso.md)).

### Asistente de postventa

1. Crea una clave en Google AI Studio (nivel gratuito). La creas tú: no la pegues en el chat ni en el repo.
2. Guárdala como secreto y aplica la migración del agente antes de desplegar la función:

```bash
supabase secrets set GOOGLE_GENERATIVE_AI_API_KEY=<tu clave>
# Opcional: otro modelo de Gemini (por defecto gemini-3.5-flash-lite, el disponible para cuentas nuevas)
# supabase secrets set AGENT_MODEL=gemini-3.5-flash
# Respaldo si el principal está saturado (por defecto gemini-3.5-flash; igual al principal = sin respaldo)
# supabase secrets set AGENT_FALLBACK_MODEL=gemini-3.5-flash
supabase db push --linked            # 20261214100000_support_agent
supabase functions deploy support-agent
```

#### Turnstile y límites por IP

1. En Cloudflare, crea un widget de Turnstile para el dominio de la tienda (modo *Managed*). Lo creas tú.
2. La **sitekey** es pública: va en Vercel como `VITE_TURNSTILE_SITE_KEY` (proyecto de la tienda) y obliga a redesplegar.
3. El **secreto** y la pimienta de la IP van como secretos de la función, y la migración se aplica antes de desplegar:

```bash
supabase secrets set TURNSTILE_SECRET_KEY=<secreto del widget>
supabase secrets set AGENT_IP_SALT=<valor largo y aleatorio>
supabase db push --linked            # 20261214140000_agent_chats
supabase functions deploy support-agent
```

La migración retira la cuota anterior (`start_agent_turn()`). Despliega la función justo después: entre los dos pasos, el asistente desplegado responde con error.

Sin la clave del modelo, sin `TURNSTILE_SECRET_KEY` o sin `AGENT_IP_SALT`, `support-agent` responde 503 y la tienda muestra «El asistente no está disponible». Los límites de chats y turnos por IP están en `start_agent_chat` y `start_agent_turn`. El cron `agent-retention` borra lo del asistente a los 30 días. La vuelta atrás está en `supabase/rollbacks/20261214140000_agent_chats.down.sql` ([ADR 0014](adr/0014-freno-a-bots-y-retencion-del-asistente.md)).

Además, `AGENT_FAKE=true` es solo para local y CI. La vuelta atrás, en `supabase/rollbacks/20261214100000_support_agent.down.sql`, borra las propuestas abiertas y la auditoría ([ADR 0013](adr/0013-el-modelo-nunca-toca-el-dinero.md)).

#### Operador para los reembolsos de más de 200 €

Los reembolsos del asistente de más de 200 € esperan a que un operador los apruebe en `https://<panel-de-flota>/aprobaciones` ([ADR 0016](adr/0016-operador-aprueba-reembolsos-grandes.md)).

1. En el panel de Supabase, entra en **Authentication → Users**, pulsa **Add user** y crea la cuenta con correo y contraseña, con **Auto Confirm User**. Lo haces tú.
2. Dale el rol en el **SQL Editor** (solo `service_role` o el panel pueden escribir `app_metadata`):

```sql
UPDATE auth.users SET raw_app_meta_data = raw_app_meta_data || '{"role":"operator"}' WHERE email = '<correo-del-operador>';
```

Para retirar el rol, quita la clave `role` con `raw_app_meta_data - 'role'`. Las RPC lo leen de la cuenta en cada llamada.

#### Trazas en Langfuse (opcional)

1. Crea una cuenta y un proyecto en Langfuse, en la región UE. En el proyecto, crea un par de claves de API. Lo haces tú.
2. Guárdalas como secretos de la función y redespliega:

```bash
supabase secrets set LANGFUSE_PUBLIC_KEY=<pk-lf-...> LANGFUSE_SECRET_KEY=<sk-lf-...>
# Otra región o instancia propia (por defecto https://cloud.langfuse.com, UE):
# supabase secrets set LANGFUSE_BASE_URL=https://us.cloud.langfuse.com
supabase db push --linked            # 20261218120000_traceparent_propagation
supabase functions deploy support-agent
supabase functions deploy order-worker --no-verify-jwt
```

Sin esas dos claves no hay trazas y el asistente funciona igual. Para apagarlas, borra los secretos con `supabase secrets unset`. Las trazas no llevan el texto de las conversaciones ([ADR 0015](adr/0015-trazas-del-asistente-sin-contenido.md)).

#### Protección de sesiones anónimas en producción (`[auth.captcha]`)

La tienda crea sesiones anónimas de Supabase Auth para asociar pedidos al visitante. `place_order` limita los pedidos concurrentes en `AWAITING_PAYMENT` por usuario (tope de 3) y el cron `expire-unpaid-orders` cancela automáticamente los abandonados tras 2 horas; para frenar la creación masiva de usuarios anónimos desde scripts, activa Cloudflare Turnstile en **Authentication → Attack Protection → Captcha** (equivalente a `[auth.captcha]` en `supabase/config.toml`) reutilizando el secreto del widget.

### Comprobaciones tras desplegar

- `supabase test db` contra una copia local de las mismas migraciones.
- Hacer un pedido, pagarlo y comprobar que la línea temporal llega a «Envío en marcha».
- `select * from cron.job` debe listar `order-worker-sweep`, `telemetry-rate-cleanup`, `data-retention`, `agent-retention` y `expire-unpaid-orders`.
- Políticas de Storage del proyecto remoto: la consulta siguiente debe devolver solo `Leer facturas propias` (`SELECT`). Los tests locales no ven lo que exista solo en remoto.

```sql
SELECT policyname, cmd, roles FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects';
```

- Telemetría privada: la primera consulta no debe devolver filas, y la segunda solo `Recibir posiciones por canal` (`SELECT`).

```sql
SELECT policyname, cmd, roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'telemetry';
SELECT policyname, cmd, roles FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages';
```

### Pasar a telemetría privada un proyecto ya desplegado

La migración `20261130210000` y el panel de flota tienen que llegar juntos: el panel anterior escucha la tabla y el nuevo escucha el canal. Aplica la migración y despliega fleet a continuación (con Vercel conectado, al fusionar). Entre ambos pasos el seguimiento no recibe posiciones. La vuelta atrás está en `supabase/rollbacks/` y vuelve a hacer pública la lectura: solo para emergencias.

### Entrega y reapertura del seguimiento

La migración `20261130230000` va **antes** que el panel de flota nuevo: sin `get_last_position` el panel no arranca ningún viaje (reintenta cada 5 s). El panel anterior sigue funcionando con la migración aplicada. Con Vercel conectado, aplica la migración antes de fusionar. La vuelta atrás está en `supabase/rollbacks/` y pide desplegar también el panel anterior. Detalles en el [ADR 0010](adr/0010-entrega-y-reapertura.md).

## 2. Tienda (Vercel)

| Campo | Valor |
| --- | --- |
| Root Directory | `apps/store` |
| Framework | Vite |
| Build Command | `npm run build` |
| Output Directory | `dist` |
| Install Command | `cd ../.. && npm install` |

| Variable | Valor |
| --- | --- |
| `VITE_SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | Clave anónima del proyecto |
| `VITE_FLEET_URL` | URL de producción de fleet |
| `VITE_TURNSTILE_SITE_KEY` | Sitekey pública de Cloudflare Turnstile para el asistente (opcional en local) |

## 3. Fleet (Vercel)

| Campo | Valor |
| --- | --- |
| Root Directory | `apps/fleet` |
| Framework | Vite |
| Build Command | `npm run build` |
| Output Directory | `dist` |
| Install Command | `cd ../.. && npm install` |

| Variable | Valor |
| --- | --- |
| `VITE_SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | Clave anónima del proyecto |
| `VITE_TELEMETRY_INGEST_URL` | `https://<project-ref>.supabase.co/functions/v1/telemetry-ingest` |
| `VITE_STORE_URL` | URL de producción de la tienda |
| `VITE_CARTO_API_KEY` | Clave pública de CARTO restringida por dominio |
| `VITE_TRUCK_ID` | Mismo valor que `DEMO_TRUCK_ID` en Supabase |

Solicita la clave en [CARTO Basemaps](https://carto.com/basemaps/apikey/) y restríngela al dominio de producción de fleet y a `localhost:5174`. La clave se expone en el navegador por diseño.

### Cabeceras de seguridad

`apps/store/vercel.json` y `apps/fleet/vercel.json` envían una CSP sin `unsafe-inline` ni `unsafe-eval` con `upgrade-insecure-requests` (y `frame-src 'none'` en fleet), prohíben incrustar las apps en marcos y fijan `Strict-Transport-Security`, `nosniff`, `Referrer-Policy`, `Permissions-Policy` y `Cross-Origin-Opener-Policy: same-origin-allow-popups` (store).

- Cada origen externo nuevo (teselas, iconos, fuentes, API) hay que añadirlo a la CSP de esa app; si no, el navegador lo bloquea.
- Supabase se admite como `*.supabase.co` (HTTPS y WSS). Con un dominio propio de Supabase, cámbialo en `connect-src`.
- `Referrer-Policy` no puede ser `no-referrer`: CARTO restringe la clave por dominio y OpenStreetMap exige el `Referer`.
- En los despliegues preview, la barra de Vercel queda bloqueada.
- `vite dev` y `vite preview` no aplican `vercel.json`: comprueba las cabeceras en un despliegue preview.

## 4. GitHub Actions

Para el cron de keep-alive, en **Settings → Secrets and variables → Actions**: `SUPABASE_URL` y `SUPABASE_ANON_KEY`.

El flujo `Evals del asistente` necesita `GOOGLE_GENERATIVE_AI_API_KEY`, la misma clave de Gemini que usa `support-agent`. Sin ella, el job falla y lo dice.

El flujo `CI` no necesita secretos: levanta su propio Supabase local. Para proteger `main`, exige el check `Gate obligatorio`.
