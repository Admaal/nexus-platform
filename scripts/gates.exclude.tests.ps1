# La mutacion incremental no pasa a --mutate los ficheros excluidos ($MutationExclude).
# Copia el motor y la config de este proyecto a un repo git temporal, con comandos que no hacen nada.
$ErrorActionPreference = "Stop"

$noop = "cmd /c exit 0"
$overrides = @"

`$LintCommand = "$noop"
`$FullCommands = @("$noop")
`$MutationCommand = "$noop"
"@

function Get-MutationCmd([string[]]$changed) {
  $repo = Join-Path ([System.IO.Path]::GetTempPath()) ("gates-exclude-" + [guid]::NewGuid().ToString("n"))
  try {
    New-Item -ItemType Directory -Path (Join-Path $repo "scripts") -Force | Out-Null
    git init -q $repo
    Copy-Item (Join-Path $PSScriptRoot "gates.ps1") (Join-Path $repo "scripts")
    $config = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot "gates.config.ps1"))
    [System.IO.File]::WriteAllText((Join-Path $repo "scripts/gates.config.ps1"), $config + $overrides, [System.Text.Encoding]::UTF8)
    foreach ($relative in $changed) {
      $file = Join-Path $repo $relative
      New-Item -ItemType Directory -Path (Split-Path $file) -Force | Out-Null
      [System.IO.File]::WriteAllText($file, "export const x = 1`n")
    }
    $output = & powershell -NoProfile -File (Join-Path $repo "scripts/gates.ps1") full | Out-String
    $match = [regex]::Match($output, '(?m)^CMD mutation: (.+?)\r?$')
    if (-not $match.Success) { throw "no escribio CMD mutation. Salida: $output" }
    return $match.Groups[1].Value
  } finally {
    if (Test-Path $repo) { cmd /c "rmdir /s /q `"$repo`"" | Out-Null }
  }
}

$failed = 0
function Assert-Case([string]$name, [bool]$ok, [string]$cmd) {
  if ($ok) { Write-Output "OK   $name" }
  else { Write-Output "FAIL $name -- $cmd"; $script:failed++ }
}

$only = Get-MutationCmd @("packages/domain/src/index.ts")
Assert-Case "solo el barrel: incremental sin --mutate" (($only -match '--incremental') -and ($only -notmatch '--mutate')) $only

$mixed = Get-MutationCmd @("packages/domain/src/index.ts", "packages/domain/src/cart.ts")
Assert-Case "barrel y otro fichero: muta solo el otro" ($mixed -match '--mutate\s+"src/cart\.ts"$') $mixed

if ($failed) { exit 1 }
exit 0
