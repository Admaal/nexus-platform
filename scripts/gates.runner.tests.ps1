# run-gate-tests.ps1 no puede tragarse un fallo ni dar por buena una carpeta sin tests.
# Cada caso corre una copia del ejecutor en una carpeta temporal con tests falsos.
$ErrorActionPreference = "Stop"
$runner = Join-Path $PSScriptRoot "run-gate-tests.ps1"
$script:failed = 0

# $tests: nombre del test falso -> codigo con el que sale.
function Invoke-Runner([hashtable]$tests) {
  $dir = Join-Path ([System.IO.Path]::GetTempPath()) ("gates-runner-" + [guid]::NewGuid().ToString("n"))
  New-Item -ItemType Directory -Path $dir | Out-Null
  try {
    Copy-Item $runner $dir
    foreach ($name in $tests.Keys) {
      [System.IO.File]::WriteAllText((Join-Path $dir $name), "Write-Output 'corrio $name'`nexit $($tests[$name])`n")
    }
    $output = & powershell -NoProfile -File (Join-Path $dir "run-gate-tests.ps1") | Out-String
    return @{ Code = $LASTEXITCODE; Output = $output }
  } finally {
    Remove-Item -LiteralPath $dir -Recurse -Force
  }
}

function Assert-Case([string]$name, [bool]$ok, [string]$detail) {
  if ($ok) { Write-Output "OK   $name" }
  else { Write-Output "FAIL $name -- $detail"; $script:failed++ }
}

$green = Invoke-Runner @{ "gates.a.tests.ps1" = 0; "gates.b.tests.ps1" = 0 }
Assert-Case "todo en verde: corre todos y sale 0" `
  (($green.Code -eq 0) -and ($green.Output -match 'corrio gates\.a') -and ($green.Output -match 'corrio gates\.b')) `
  "exit=$($green.Code) $($green.Output)"

$red = Invoke-Runner @{ "gates.a.tests.ps1" = 1; "gates.b.tests.ps1" = 0 }
Assert-Case "un fallo: sigue con el resto y sale distinto de 0" `
  (($red.Code -ne 0) -and ($red.Output -match 'corrio gates\.b')) `
  "exit=$($red.Code) $($red.Output)"

$none = Invoke-Runner @{}
Assert-Case "sin tests: sale distinto de 0" ($none.Code -ne 0) "exit=$($none.Code) $($none.Output)"

if ($script:failed -gt 0) { exit 1 }
exit 0
