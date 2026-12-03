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
  [string]$LogDir = $env:PARITY_LOG_DIR,
  # Local throwaway DB only. <flow>.pre.sql runs before a flow; <flow>.check.sql must print 't' after it.
  [string]$DbUrl = 'postgresql://ez:ez@localhost:5432/eztrack_e2e'
)
if ($DbUrl -notmatch 'localhost|127\.0\.0\.1') { throw 'DbUrl must point at a local DB' }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $LogDir) { $LogDir = $here }
foreach ($name in $Flows) {
  $flowPath = Join-Path $here "$name.yaml"
  adb shell am force-stop host.exp.exponent | Out-Null
  Start-Sleep -Seconds 1
  adb shell am start -a android.intent.action.VIEW -d "exp://127.0.0.1:9081" host.exp.exponent | Out-Null
  $pre = Join-Path $here "$name.pre.sql"
  if (Test-Path $pre) { & psql $DbUrl -q -f $pre | Out-Null }
  $log = Join-Path $LogDir "$name.log"
  & maestro test $flowPath -e OWNER_IDENTIFIER=$OwnerIdentifier -e OWNER_PASSWORD=$OwnerPassword *> $log
  $code = $LASTEXITCODE
  $check = Join-Path $here "$name.check.sql"
  if ($code -eq 0 -and (Test-Path $check)) {
    $out = (& psql $DbUrl -At -f $check | Select-Object -Last 1)
    if ("$out".Trim() -ne 't') { $code = 99; "DB check failed: $check returned '$out'" | Add-Content -Path $log }
  }
  "$name=$code" | Add-Content -Path $ResultFile
}
