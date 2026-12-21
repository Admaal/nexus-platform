# Configura secrets en Supabase (PowerShell). Ejecutar manualmente.
param(
  [Parameter(Mandatory = $true)][string]$OrderWorkerSecret,
  [Parameter(Mandatory = $true)][string]$SenderEmail,
  [Parameter(Mandatory = $true)][string]$BrevoApiKey,
  [string]$FleetTrackingUrl = "",
  [string]$DemoTruckId = "",
  [string]$StripeSecretKey = "",
  [string]$StripeWebhookSecret = "",
  [string]$StoreUrl = "",
  [string]$GoogleGenerativeAiApiKey = "",
  [string]$TurnstileSecretKey = "",
  [string]$AgentIpSalt = "",
  [Parameter(Mandatory = $true)][string]$ProjectRef
)

$ErrorActionPreference = "Stop"

function Invoke-Supabase {
  param([string[]]$Arguments)
  & npx supabase @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Falló: npx supabase $($Arguments -join ' ') (exit $LASTEXITCODE)"
  }
}

$secrets = @(
  "ORDER_WORKER_SECRET=$OrderWorkerSecret",
  "SENDER_EMAIL=$SenderEmail",
  "BREVO_API_KEY=$BrevoApiKey"
)
if ($FleetTrackingUrl) { $secrets += "FLEET_TRACKING_URL=$FleetTrackingUrl" }
if ($DemoTruckId) { $secrets += "DEMO_TRUCK_ID=$DemoTruckId" }
if ($StripeSecretKey) { $secrets += "STRIPE_SECRET_KEY=$StripeSecretKey" }
if ($StripeWebhookSecret) { $secrets += "STRIPE_WEBHOOK_SECRET=$StripeWebhookSecret" }
if ($StoreUrl) { $secrets += "STORE_URL=$StoreUrl" }
if ($GoogleGenerativeAiApiKey) { $secrets += "GOOGLE_GENERATIVE_AI_API_KEY=$GoogleGenerativeAiApiKey" }
if ($TurnstileSecretKey) { $secrets += "TURNSTILE_SECRET_KEY=$TurnstileSecretKey" }
if ($AgentIpSalt) { $secrets += "AGENT_IP_SALT=$AgentIpSalt" }

Invoke-Supabase (@("secrets", "set", "--project-ref", $ProjectRef) + $secrets)
# Las migraciones se aplican antes que las funciones para evitar llamadas a RPCs/columnas inexistentes.
Invoke-Supabase @("db", "push", "--linked")
Invoke-Supabase @("functions", "deploy", "order-worker", "--project-ref", $ProjectRef, "--no-verify-jwt")
Invoke-Supabase @("functions", "deploy", "telemetry-ingest", "--project-ref", $ProjectRef, "--no-verify-jwt")
Invoke-Supabase @("functions", "deploy", "create-checkout", "--project-ref", $ProjectRef)
Invoke-Supabase @("functions", "deploy", "stripe-webhook", "--project-ref", $ProjectRef, "--no-verify-jwt")
Invoke-Supabase @("functions", "deploy", "support-agent", "--project-ref", $ProjectRef)

Write-Host "Ejecuta en SQL Editor de Supabase:"
Write-Host "SELECT vault.create_secret('<mismo valor que ORDER_WORKER_SECRET>', 'ORDER_WORKER_SECRET', 'API key del order-worker');"
Write-Host "SELECT vault.create_secret('https://$ProjectRef.supabase.co/functions/v1/order-worker', 'ORDER_WORKER_URL', 'URL del order-worker');"
