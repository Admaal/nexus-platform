#!/usr/bin/env bash
# Configura secrets en Supabase tras clonar el repo (ejecutar manualmente).
set -euo pipefail

SUPABASE_CLI="supabase@3.1.0"
PROJECT_REF="${PROJECT_REF:?Define PROJECT_REF (ref del proyecto Supabase)}"

if [ -z "${ORDER_WORKER_SECRET:-}" ]; then
  echo "Define al menos ORDER_WORKER_SECRET." >&2
  exit 1
fi

EMAIL_PROVIDER="${EMAIL_PROVIDER:-log}"
if [ "$EMAIL_PROVIDER" = "brevo" ] && { [ -z "${SENDER_EMAIL:-}" ] || [ -z "${BREVO_API_KEY:-}" ]; }; then
  echo "Con EMAIL_PROVIDER=brevo debes definir SENDER_EMAIL y BREVO_API_KEY." >&2
  exit 1
fi

LINKED_REF_FILE=".supabase/project-ref"
if [ ! -f "$LINKED_REF_FILE" ]; then
  echo "Falta $LINKED_REF_FILE. Enlaza el proyecto antes con: npx $SUPABASE_CLI link --project-ref $PROJECT_REF" >&2
  exit 1
fi
LINKED_REF="$(tr -d '[:space:]' < "$LINKED_REF_FILE")"
if [ "$LINKED_REF" != "$PROJECT_REF" ]; then
  echo "Proyecto enlazado ($LINKED_REF) no coincide con PROJECT_REF ($PROJECT_REF). Aborta para no empujar migraciones al proyecto equivocado." >&2
  exit 1
fi

# Pasamos los secretos por un fichero temporal 0600 (no por argumentos CLI visibles en ps).
umask 077
ENV_FILE="$(mktemp)"
chmod 600 "$ENV_FILE"
trap 'rm -f "$ENV_FILE"' EXIT INT TERM

write_secret() {
  local key="$1"
  local val="${2:-}"
  if [ -z "$val" ]; then
    return 0
  fi
  # Bash no puede almacenar NUL en variables; rechazamos CR y LF para evitar inyección en .env.
  case "$val" in
    *$'\n'*|*$'\r'*)
      echo "El secreto $key no puede contener saltos de línea." >&2
      exit 1
      ;;
  esac
  # Escapado seguro para godotenv entre comillas dobles (\, ", $).
  local escaped="$val"
  escaped="${escaped//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  escaped="${escaped//\$/\\\$}"
  printf '%s="%s"\n' "$key" "$escaped" >> "$ENV_FILE"
}

write_secret ORDER_WORKER_SECRET "$ORDER_WORKER_SECRET"
write_secret ORDER_MAX_ATTEMPTS "${ORDER_MAX_ATTEMPTS:-}"
write_secret EMAIL_PROVIDER "$EMAIL_PROVIDER"
write_secret SENDER_EMAIL "${SENDER_EMAIL:-}"
write_secret BREVO_API_KEY "${BREVO_API_KEY:-}"
write_secret DEMO_TRUCK_ID "${DEMO_TRUCK_ID:-}"
write_secret TELEMETRY_RATE_LIMIT "${TELEMETRY_RATE_LIMIT:-}"
write_secret TELEMETRY_IP_SALT "${TELEMETRY_IP_SALT:-}"
write_secret FLEET_TRACKING_URL "${FLEET_TRACKING_URL:-}"
write_secret STORE_URL "${STORE_URL:-}"
write_secret ALLOWED_ORIGINS "${ALLOWED_ORIGINS:-}"
write_secret STRIPE_SECRET_KEY "${STRIPE_SECRET_KEY:-}"
write_secret STRIPE_WEBHOOK_SECRET "${STRIPE_WEBHOOK_SECRET:-}"
write_secret STRIPE_DEMO_CUSTOMER_ID "${STRIPE_DEMO_CUSTOMER_ID:-}"
write_secret GOOGLE_GENERATIVE_AI_API_KEY "${GOOGLE_GENERATIVE_AI_API_KEY:-}"
write_secret AGENT_MODEL "${AGENT_MODEL:-}"
write_secret AGENT_FALLBACK_MODEL "${AGENT_FALLBACK_MODEL:-}"
write_secret TURNSTILE_SECRET_KEY "${TURNSTILE_SECRET_KEY:-}"
write_secret AGENT_IP_SALT "${AGENT_IP_SALT:-}"
write_secret LANGFUSE_PUBLIC_KEY "${LANGFUSE_PUBLIC_KEY:-}"
write_secret LANGFUSE_SECRET_KEY "${LANGFUSE_SECRET_KEY:-}"
write_secret LANGFUSE_BASE_URL "${LANGFUSE_BASE_URL:-}"

npx --yes "$SUPABASE_CLI" secrets set --project-ref "$PROJECT_REF" --env-file "$ENV_FILE"

# Las migraciones se aplican antes que las funciones para evitar llamadas a RPCs/columnas inexistentes.
npx --yes "$SUPABASE_CLI" db push --linked
npx --yes "$SUPABASE_CLI" functions deploy order-worker --project-ref "$PROJECT_REF" --no-verify-jwt
npx --yes "$SUPABASE_CLI" functions deploy telemetry-ingest --project-ref "$PROJECT_REF" --no-verify-jwt
npx --yes "$SUPABASE_CLI" functions deploy create-checkout --project-ref "$PROJECT_REF"
npx --yes "$SUPABASE_CLI" functions deploy stripe-webhook --project-ref "$PROJECT_REF" --no-verify-jwt
npx --yes "$SUPABASE_CLI" functions deploy support-agent --project-ref "$PROJECT_REF"

echo "Recuerda crear los secrets en Vault (SQL Editor):"
echo "SELECT vault.create_secret('<mismo valor que ORDER_WORKER_SECRET>', 'ORDER_WORKER_SECRET', 'API key del order-worker');"
echo "SELECT vault.create_secret('https://$PROJECT_REF.supabase.co/functions/v1/order-worker', 'ORDER_WORKER_URL', 'URL del order-worker');"
