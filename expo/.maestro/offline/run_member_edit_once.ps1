<#
.SYNOPSIS
  Offline member edit must reach the server exactly once after reconnecting.
  Opens "Overpay Member" online, cuts Wi-Fi + data, edits the address, reconnects,
  then checks the DB address and that exactly one audit row was added.
  Local throwaway DB only. Exit 0 = pass.
#>
param([string]$DbUrl = 'postgresql://ez:ez@localhost:5432/eztrack_e2e')
if ($DbUrl -notmatch '@(localhost|127\.0\.0\.1)[:/]') { throw 'DbUrl must point at a local DB' }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
function Q($sql) { (& psql $DbUrl -At -c $sql | Select-Object -Last 1).Trim() }
$id = Q "select id from ""Member"" where ""Name""='Overpay Member'"
Q "update ""Member"" set ""Address""='P5 Old Addr' where id='$id'" | Out-Null
$audit0 = [int](Q "select count(*) from ""AuditLog"" where ""entityId""='$id'")
adb shell am force-stop host.exp.exponent | Out-Null
adb shell am start -a android.intent.action.VIEW -d "exp://127.0.0.1:9081" host.exp.exponent | Out-Null
& maestro test (Join-Path $here 'member_edit_once_open.yaml') -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=E2e-Owner-Pass1
if ($LASTEXITCODE -ne 0) { exit 1 }
try {
  adb shell svc wifi disable; adb shell svc data disable; Start-Sleep 4
  & maestro test (Join-Path $here 'member_edit_once_save.yaml')
  if ($LASTEXITCODE -ne 0) { exit 1 }
  if ((Q "select ""Address"" from ""Member"" where id='$id'") -ne 'P5 Old Addr') { Write-Host 'saved while offline?'; exit 1 }
} finally { adb shell svc wifi enable; adb shell svc data enable }
for ($i = 0; $i -lt 24; $i++) {
  if ((Q "select ""Address"" from ""Member"" where id='$id'") -eq 'Offline Once Addr') { break }
  Start-Sleep 5
}
Start-Sleep 20  # give a duplicate replay time to show up
$addr = Q "select ""Address"" from ""Member"" where id='$id'"
$added = [int](Q "select count(*) from ""AuditLog"" where ""entityId""='$id'") - $audit0
Write-Host "address=$addr new audit rows=$added"
if ($addr -eq 'Offline Once Addr' -and $added -eq 1) { exit 0 } else { exit 1 }
