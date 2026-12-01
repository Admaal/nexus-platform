# Ejecuta todos los tests de la valla (scripts/gates*.tests.ps1) en Windows
# PowerShell, el shell de los hooks. Algunos solo funcionan en Windows.
$ErrorActionPreference = "Stop"

$tests = @(Get-ChildItem -Path $PSScriptRoot -Filter "gates*.tests.ps1" | Sort-Object Name)
if ($tests.Count -eq 0) {
  Write-Output "FALLO no hay scripts/gates*.tests.ps1"
  exit 1
}

$failed = New-Object System.Collections.Generic.List[string]
foreach ($test in $tests) {
  Write-Output "== $($test.Name)"
  & powershell -NoProfile -File $test.FullName
  if ($LASTEXITCODE -ne 0) { $failed.Add($test.Name) }
}

if ($failed.Count -gt 0) {
  Write-Output "FALLO $($failed -join ', ')"
  exit 1
}
exit 0
