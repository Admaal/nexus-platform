# Configura secrets en Supabase (PowerShell). Ejecutar manualmente.
# Lee los secretos desde variables de entorno ($env:...) o desde un fichero privado -EnvFile,
# nunca desde parámetros CLI en texto claro (evita exponer credenciales en PSReadLine/Event 4104).
param(
  [Parameter(Mandatory = $true)][string]$ProjectRef,
  [string]$EnvFile = ""
)

$ErrorActionPreference = "Stop"
$SupabaseCli = "supabase@3.1.0"

function Invoke-Supabase {
  param([string[]]$Arguments)
  & npx --yes $SupabaseCli @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Falló: npx $SupabaseCli $($Arguments -join ' ') (exit $LASTEXITCODE)"
  }
}

function Format-DotEnvLine {
  param(
    [Parameter(Mandatory = $true)][string]$Key,
    [Parameter(Mandatory = $true)][string]$Value
  )
  if ($Value -match "[\r\n\0]") {
    throw "El secreto $Key no puede contener CR, LF ni caracteres nulos."
  }
  $escaped = $Value.Replace('\', '\\').Replace('"', '\"').Replace('$', '\$')
  return "$Key=`"$escaped`""
}

$secretKeys = @(
  "ORDER_WORKER_SECRET",
  "ORDER_MAX_ATTEMPTS",
  "EMAIL_PROVIDER",
  "SENDER_EMAIL",
  "BREVO_API_KEY",
  "DEMO_TRUCK_ID",
  "TELEMETRY_RATE_LIMIT",
  "TELEMETRY_IP_SALT",
  "FLEET_TRACKING_URL",
  "STORE_URL",
  "ALLOWED_ORIGINS",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_DEMO_CUSTOMER_ID",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "AGENT_MODEL",
  "AGENT_FALLBACK_MODEL",
  "TURNSTILE_SECRET_KEY",
  "AGENT_IP_SALT",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL"
)

$values = @{}
if (-not [string]::IsNullOrWhiteSpace($EnvFile)) {
  if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    throw "No existe el fichero de secretos: $EnvFile"
  }
  foreach ($rawLine in [System.IO.File]::ReadAllLines($EnvFile)) {
    $trimmed = $rawLine.Trim()
    if ([string]::IsNullOrEmpty($trimmed) -or $trimmed.StartsWith("#")) { continue }
    $eq = $trimmed.IndexOf("=")
    if ($eq -lt 1) { continue }
    $k = $trimmed.Substring(0, $eq).Trim()
    $v = $trimmed.Substring($eq + 1).Trim()
    if (($v.StartsWith('"') -and $v.EndsWith('"') -and $v.Length -ge 2) -or
        ($v.StartsWith("'") -and $v.EndsWith("'") -and $v.Length -ge 2)) {
      $v = $v.Substring(1, $v.Length - 2)
    }
    $values[$k] = $v
  }
}

foreach ($key in $secretKeys) {
  $envVal = [Environment]::GetEnvironmentVariable($key)
  if (-not [string]::IsNullOrEmpty($envVal)) {
    $values[$key] = $envVal
  }
}

if ([string]::IsNullOrEmpty($values["ORDER_WORKER_SECRET"])) {
  throw "Define ORDER_WORKER_SECRET en el entorno o en -EnvFile."
}

$emailProvider = if ([string]::IsNullOrEmpty($values["EMAIL_PROVIDER"])) { "log" } else { $values["EMAIL_PROVIDER"] }
$values["EMAIL_PROVIDER"] = $emailProvider
if ($emailProvider -eq "brevo" -and ([string]::IsNullOrEmpty($values["SENDER_EMAIL"]) -or [string]::IsNullOrEmpty($values["BREVO_API_KEY"]))) {
  throw "Con EMAIL_PROVIDER=brevo debes definir SENDER_EMAIL y BREVO_API_KEY."
}

$linkedRefFile = Join-Path ".supabase" "project-ref"
if (-not (Test-Path -LiteralPath $linkedRefFile -PathType Leaf)) {
  throw "Falta $linkedRefFile. Enlaza el proyecto antes con: npx $SupabaseCli link --project-ref $ProjectRef"
}
$linkedRef = (Get-Content -LiteralPath $linkedRefFile -Raw).Trim()
if ($linkedRef -ne $ProjectRef) {
  throw "Proyecto enlazado ($linkedRef) no coincide con ProjectRef ($ProjectRef). Aborta para no empujar migraciones al proyecto equivocado."
}

$entries = [System.Collections.Generic.List[string]]::new()
foreach ($key in $secretKeys) {
  $val = $values[$key]
  if (-not [string]::IsNullOrEmpty($val)) {
    $entries.Add((Format-DotEnvLine -Key $key -Value $val))
  }
}

# Pasamos los secretos mediante un fichero temporal privado con FileSecurity limpio (sin heredar ni preservar ACEs).
$tempEnvFile = [System.IO.Path]::GetTempFileName()
try {
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($user, "FullControl", "Allow")
  $acl.SetAccessRule($rule)
  Set-Acl -LiteralPath $tempEnvFile -AclObject $acl

  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $content = ($entries -join "`n") + "`n"
  [System.IO.File]::WriteAllText($tempEnvFile, $content, $utf8NoBom)

  Invoke-Supabase @("secrets", "set", "--project-ref", $ProjectRef, "--env-file", $tempEnvFile)
} finally {
  Remove-Item -LiteralPath $tempEnvFile -Force -ErrorAction SilentlyContinue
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
