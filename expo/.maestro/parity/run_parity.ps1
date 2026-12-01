<#
.SYNOPSIS
  Runs one or more parity Maestro flows against the local backend (:9000) and Metro (:9081).
  Each flow name is a file in this folder without .yaml. Exit codes go to the result file.
.EXAMPLE
  .\expo\.maestro\parity\run_parity.ps1 settings_load admission_upi
#>
param(
  [string[]]$Flows,
  [string]$OwnerIdentifier = 'owner_e2e',
  [string]$OwnerPassword = 'E2e-Owner-Pass1',
  [string]$ResultFile = (Join-Path $env:TEMP 'parity_results.txt'),
  [string]$LogDir = $env:PARITY_LOG_DIR
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $LogDir) { $LogDir = $here }
foreach ($name in $Flows) {
  $flowPath = Join-Path $here "$name.yaml"
  adb shell am force-stop host.exp.exponent | Out-Null
  Start-Sleep -Seconds 1
  adb shell am start -a android.intent.action.VIEW -d "exp://127.0.0.1:9081" host.exp.exponent | Out-Null
  $log = Join-Path $LogDir "$name.log"
  & maestro test $flowPath -e OWNER_IDENTIFIER=$OwnerIdentifier -e OWNER_PASSWORD=$OwnerPassword *> $log
  "$name=$LASTEXITCODE" | Add-Content -Path $ResultFile
}
