# Configura secrets en Supabase (PowerShell). Ejecutar manualmente.
param(
  [Parameter(Mandatory = $true)][string]$OrderWorkerSecret,
  [Parameter(Mandatory = $true)][string]$SenderEmail,
  [Parameter(Mandatory = $true)][string]$BrevoApiKey,
  [string]$EmailProvider = "",
  [string]$FleetTrackingUrl = "",
  [string]$DemoTruckId = "",
  [string]$StripeSecretKey = "",
  [string]$StripeWebhookSecret = "",
  [string]$StripeDemoCustomerId = "",
  [string]$StoreUrl = "",
  [string]$GoogleGenerativeAiApiKey = "",
  [string]$AgentModel = "",
  [string]$AgentFallbackModel = "",
  [string]$TurnstileSecretKey = "",
  [string]$AgentIpSalt = "",
  [string]$LangfusePublicKey = "",
  [string]$LangfuseSecretKey = "",
  [string]$LangfuseBaseUrl = "",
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

$entries = [System.Collections.Generic.List[string]]::new()
function Add-SecretEntry([string]$Key, [string]$Value) {
  if (-not [string]::IsNullOrEmpty($Value)) {
    $entries.Add("$Key=$Value")
  }
}

Add-SecretEntry "ORDER_WORKER_SECRET" $OrderWorkerSecret
Add-SecretEntry "SENDER_EMAIL" $SenderEmail
Add-SecretEntry "BREVO_API_KEY" $BrevoApiKey
Add-SecretEntry "EMAIL_PROVIDER" $EmailProvider
Add-SecretEntry "FLEET_TRACKING_URL" $FleetTrackingUrl
Add-SecretEntry "DEMO_TRUCK_ID" $DemoTruckId
Add-SecretEntry "STRIPE_SECRET_KEY" $StripeSecretKey
Add-SecretEntry "STRIPE_WEBHOOK_SECRET" $StripeWebhookSecret
Add-SecretEntry "STRIPE_DEMO_CUSTOMER_ID" $StripeDemoCustomerId
Add-SecretEntry "STORE_URL" $StoreUrl
Add-SecretEntry "GOOGLE_GENERATIVE_AI_API_KEY" $GoogleGenerativeAiApiKey
Add-SecretEntry "AGENT_MODEL" $AgentModel
Add-SecretEntry "AGENT_FALLBACK_MODEL" $AgentFallbackModel
Add-SecretEntry "TURNSTILE_SECRET_KEY" $TurnstileSecretKey
Add-SecretEntry "AGENT_IP_SALT" $AgentIpSalt
Add-SecretEntry "LANGFUSE_PUBLIC_KEY" $LangfusePublicKey
Add-SecretEntry "LANGFUSE_SECRET_KEY" $LangfuseSecretKey
Add-SecretEntry "LANGFUSE_BASE_URL" $LangfuseBaseUrl

# Pasamos los secretos mediante un fichero temporal privado (no en argumentos CLI visibles en la lista de procesos).
$envFile = [System.IO.Path]::GetTempFileName()
try {
  $acl = Get-Acl $envFile
  $acl.SetAccessRuleProtection($true, $false)
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($user, "FullControl", "Allow")
  $acl.SetAccessRule($rule)
  Set-Acl -Path $envFile -AclObject $acl

  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllLines($envFile, $entries, $utf8NoBom)

  Invoke-Supabase @("secrets", "set", "--project-ref", $ProjectRef, "--env-file", $envFile)
} finally {
  Remove-Item -LiteralPath $envFile -Force -ErrorAction SilentlyContinue
}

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
