#!/usr/bin/env bash
# Configura secrets en Supabase tras clonar el repo (ejecutar manualmente).
set -euo pipefail

PROJECT_REF="${PROJECT_REF:?Define PROJECT_REF (ref del proyecto Supabase)}"

if [ -z "${ORDER_WORKER_SECRET:-}" ] || [ -z "${SENDER_EMAIL:-}" ] || [ -z "${BREVO_API_KEY:-}" ]; then
  echo "Define: ORDER_WORKER_SECRET, SENDER_EMAIL, BREVO_API_KEY" >&2
  exit 1
fi

# Pasamos los secretos por un fichero temporal 0600 (no por argumentos CLI visibles en ps).
ENV_FILE="$(mktemp)"
chmod 600 "$ENV_FILE"
trap 'rm -f "$ENV_FILE"' EXIT

write_secret() {
  local key="$1"
  local val="${2:-}"
  if [ -n "$val" ]; then
    printf '%s=%s\n' "$key" "$val" >> "$ENV_FILE"
  fi
}

write_secret ORDER_WORKER_SECRET "$ORDER_WORKER_SECRET"
write_secret SENDER_EMAIL "$SENDER_EMAIL"
write_secret BREVO_API_KEY "$BREVO_API_KEY"
write_secret EMAIL_PROVIDER "${EMAIL_PROVIDER:-}"
write_secret DEMO_TRUCK_ID "${DEMO_TRUCK_ID:-}"
write_secret FLEET_TRACKING_URL "${FLEET_TRACKING_URL:-}"
write_secret STRIPE_SECRET_KEY "${STRIPE_SECRET_KEY:-}"
write_secret STRIPE_WEBHOOK_SECRET "${STRIPE_WEBHOOK_SECRET:-}"
write_secret STRIPE_DEMO_CUSTOMER_ID "${STRIPE_DEMO_CUSTOMER_ID:-}"
write_secret STORE_URL "${STORE_URL:-}"
write_secret GOOGLE_GENERATIVE_AI_API_KEY "${GOOGLE_GENERATIVE_AI_API_KEY:-}"
write_secret AGENT_MODEL "${AGENT_MODEL:-}"
write_secret AGENT_FALLBACK_MODEL "${AGENT_FALLBACK_MODEL:-}"
write_secret TURNSTILE_SECRET_KEY "${TURNSTILE_SECRET_KEY:-}"
write_secret AGENT_IP_SALT "${AGENT_IP_SALT:-}"
write_secret LANGFUSE_PUBLIC_KEY "${LANGFUSE_PUBLIC_KEY:-}"
write_secret LANGFUSE_SECRET_KEY "${LANGFUSE_SECRET_KEY:-}"
write_secret LANGFUSE_BASE_URL "${LANGFUSE_BASE_URL:-}"

npx supabase secrets set --project-ref "$PROJECT_REF" --env-file "$ENV_FILE"

# Las migraciones se aplican antes que las funciones para evitar llamadas a RPCs/columnas inexistentes.
npx supabase db push --linked
npx supabase functions deploy order-worker --project-ref "$PROJECT_REF" --no-verify-jwt
npx supabase functions deploy telemetry-ingest --project-ref "$PROJECT_REF" --no-verify-jwt
npx supabase functions deploy create-checkout --project-ref "$PROJECT_REF"
npx supabase functions deploy stripe-webhook --project-ref "$PROJECT_REF" --no-verify-jwt
npx supabase functions deploy support-agent --project-ref "$PROJECT_REF"

echo "Recuerda crear los secrets en Vault (SQL Editor):"
echo "SELECT vault.create_secret('<mismo valor que ORDER_WORKER_SECRET>', 'ORDER_WORKER_SECRET', 'API key del order-worker');"
echo "SELECT vault.create_secret('https://$PROJECT_REF.supabase.co/functions/v1/order-worker', 'ORDER_WORKER_URL', 'URL del order-worker');"
