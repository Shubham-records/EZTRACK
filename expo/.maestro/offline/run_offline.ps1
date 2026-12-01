<#
.SYNOPSIS
  Runs a phased offline Maestro flow against the local backend (:9000) and Metro (:9081),
  toggling connectivity between phases via adb reverse (and optional Android airplane mode).

.EXAMPLE
  .\expo\.maestro\offline\run_offline.ps1 offline_add_member
  .\expo\.maestro\offline\run_offline.ps1 -Flow offline_expense_sync -SyncWaitSeconds 10
  .\expo\.maestro\offline\run_offline.ps1 -Flow offline_conflict_stock -AirplaneMode
#>
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$Flow,

  [ValidateRange(0, 300)]
  [int]$SyncWaitSeconds = 8,

  [switch]$AirplaneMode,

  [string]$OwnerIdentifier = $env:OWNER_IDENTIFIER,
  [string]$OwnerPassword = $env:OWNER_PASSWORD,
  [string]$MemberName = $(if ($env:MEMBER_NAME) { $env:MEMBER_NAME } else { "Offline Member $(Get-Date -Format 'HHmmss')" }),
  [string]$MemberMobile = $(if ($env:MEMBER_MOBILE) { $env:MEMBER_MOBILE } else { '9876543210' }),
  [string]$ExpenseDesc = $(if ($env:EXPENSE_DESC) { $env:EXPENSE_DESC } else { "Offline Expense $(Get-Date -Format 'HHmmss')" }),
  [string]$ExpenseAmount = $(if ($env:EXPENSE_AMOUNT) { $env:EXPENSE_AMOUNT } else { '250' }),
  [string]$ProductName = $env:PRODUCT_NAME,
  [string]$SaleQty = $(if ($env:SALE_QTY) { $env:SALE_QTY } else { '1' }),
  [string]$CustomerName = $(if ($env:CUSTOMER_NAME) { $env:CUSTOMER_NAME } else { 'Offline Buyer' })
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$baseName = [System.IO.Path]::GetFileNameWithoutExtension($Flow)
$flowPath = Join-Path $PSScriptRoot "$baseName.yaml"

if (-not (Test-Path $flowPath)) {
  Write-Error "Offline flow not found: $flowPath"
  exit 1
}

if (-not $OwnerIdentifier -or -not $OwnerPassword) {
  Write-Error "OWNER_IDENTIFIER and OWNER_PASSWORD are required (pass -OwnerIdentifier / -OwnerPassword or set env vars)."
  exit 1
}

if ($baseName -eq 'offline_conflict_stock' -and -not $ProductName) {
  Write-Error "PRODUCT_NAME is required for offline_conflict_stock (pass -ProductName or set `$env:PRODUCT_NAME)."
  exit 1
}

$requireBanner = if ($AirplaneMode) { 'true' } else { 'false' }

$sharedEnv = @{
  OWNER_IDENTIFIER = $OwnerIdentifier
  OWNER_PASSWORD   = $OwnerPassword
  MEMBER_NAME      = $MemberName
  MEMBER_MOBILE    = $MemberMobile
  EXPENSE_DESC     = $ExpenseDesc
  EXPENSE_AMOUNT   = $ExpenseAmount
  PRODUCT_NAME     = $ProductName
  SALE_QTY         = $SaleQty
  CUSTOMER_NAME    = $CustomerName
  METRO_PORT       = '9081'
  REQUIRE_BANNER   = $requireBanner
}

function Set-ConnectivityOffline {
  Write-Host '[offline] Removing adb reverse for tcp:9000...' -ForegroundColor Yellow
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & adb reverse --remove tcp:9000 2>$null | Out-Null
  $ErrorActionPreference = $prevEap

  if ($AirplaneMode) {
    Write-Host '[offline] Enabling airplane mode...' -ForegroundColor Yellow
    & adb shell cmd connectivity airplane-mode enable
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to enable airplane mode (exit $LASTEXITCODE)"
    }
    Start-Sleep -Seconds 2
  }
}

function Set-ConnectivityOnline {
  param([int]$WaitSeconds = 0)

  if ($AirplaneMode) {
    Write-Host '[online] Disabling airplane mode...' -ForegroundColor Green
    & adb shell cmd connectivity airplane-mode disable
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to disable airplane mode (exit $LASTEXITCODE)"
    }
  }

  Write-Host '[online] Restoring adb reverse tcp:9000 tcp:9000...' -ForegroundColor Green
  & adb reverse tcp:9000 tcp:9000
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to restore adb reverse tcp:9000 (exit $LASTEXITCODE)"
  }

  if ($WaitSeconds -gt 0) {
    Write-Host "[online] Waiting $WaitSeconds s for sync..." -ForegroundColor Cyan
    Start-Sleep -Seconds $WaitSeconds
  }
}

function Invoke-MaestroPhase {
  param([string]$PhaseName)

  Write-Host "`n=== Running $baseName PHASE=$PhaseName ===" -ForegroundColor Cyan
  $maestroArgs = @('test', $flowPath, '-e', "PHASE=$PhaseName")
  foreach ($key in $sharedEnv.Keys) {
    $val = $sharedEnv[$key]
    if ($null -ne $val -and "$val" -ne '') {
      $maestroArgs += @('-e', "$key=$val")
    }
  }

  & maestro @maestroArgs
  if ($LASTEXITCODE -ne 0) {
    throw "Maestro phase '$PhaseName' failed with exit code $LASTEXITCODE"
  }
}

function Get-LocalAuthHeader {
  $loginBody = @{
    identifier = $OwnerIdentifier
    password   = $OwnerPassword
  } | ConvertTo-Json

  $loginRes = Invoke-RestMethod -Method Post -Uri 'http://localhost:9000/api/auth/login' -ContentType 'application/json' -Body $loginBody
  if (-not $loginRes.access_token) {
    throw 'Failed to obtain access_token from http://localhost:9000/api/auth/login'
  }
  return @{ Authorization = "Bearer $($loginRes.access_token)" }
}

function Find-ProductByName {
  param([hashtable]$Headers, [string]$Name)

  $encoded = [Uri]::EscapeDataString($Name)
  $res = Invoke-RestMethod -Method Get -Uri "http://localhost:9000/api/proteins/?page=1&page_size=50&search=$encoded" -Headers $Headers
  $items = if ($res -is [System.Array]) { $res } elseif ($res.data) { $res.data } else { @() }
  $exact = $items | Where-Object { $_.ProductName -eq $Name } | Select-Object -First 1
  if ($exact) { return $exact }
  return ($items | Select-Object -First 1)
}

function Adjust-ProductStock {
  param([hashtable]$Headers, [string]$ProductId, [int]$Adjustment, [string]$Reason)

  $body = @{
    adjustment = $Adjustment
    reason     = $Reason
  } | ConvertTo-Json
  Invoke-RestMethod -Method Post -Uri "http://localhost:9000/api/proteins/$ProductId/adjust-stock" -Headers $Headers -ContentType 'application/json' -Body $body | Out-Null
}

$exitCode = 0

try {
  # Ensure Metro (9081) and backend (9000) tunnels are up for the initial online setup phase.
  & adb reverse tcp:9081 tcp:9081
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to set adb reverse tcp:9081 (exit $LASTEXITCODE)"
  }
  Set-ConnectivityOnline -WaitSeconds 0

  switch ($baseName) {
    'offline_add_member' {
      Invoke-MaestroPhase 'setup'
      Set-ConnectivityOffline
      Invoke-MaestroPhase 'offline'
      Set-ConnectivityOnline -WaitSeconds $SyncWaitSeconds
      Invoke-MaestroPhase 'verify'
    }
    'offline_expense_sync' {
      Invoke-MaestroPhase 'setup'
      Set-ConnectivityOffline
      Invoke-MaestroPhase 'offline'
      Invoke-MaestroPhase 'background'
      Set-ConnectivityOnline -WaitSeconds $SyncWaitSeconds
      Invoke-MaestroPhase 'verify'
    }
    'offline_conflict_stock' {
      Invoke-MaestroPhase 'setup'
      Set-ConnectivityOffline
      Invoke-MaestroPhase 'offline'

      # Concurrent sale on the server while phone is still offline
      $headers = Get-LocalAuthHeader
      $product = Find-ProductByName -Headers $headers -Name $ProductName
      if (-not $product) {
        throw "Product '$ProductName' not found on http://localhost:9000"
      }
      $currentQty = [int]$product.Quantity
      $neededQty = [int]$SaleQty
      $deductedQty = 0
      if ($currentQty -ge $neededQty) {
        $deductedQty = $currentQty
        Write-Host "[server] Depleting '$ProductName' stock ($currentQty -> 0) before reconnect..." -ForegroundColor Yellow
        Adjust-ProductStock -Headers $headers -ProductId $product.id -Adjustment (-$deductedQty) -Reason 'E2E concurrent sale'
      }

      Set-ConnectivityOnline -WaitSeconds $SyncWaitSeconds
      Invoke-MaestroPhase 'conflict'

      $restockQty = [Math]::Max($neededQty, $deductedQty)
      Write-Host "[server] Restocking '$ProductName' (+$restockQty) before retry..." -ForegroundColor Green
      Adjust-ProductStock -Headers $headers -ProductId $product.id -Adjustment $restockQty -Reason 'E2E restock'
      Invoke-MaestroPhase 'retry'
    }
    default {
      Invoke-MaestroPhase 'setup'
      Set-ConnectivityOffline
      Invoke-MaestroPhase 'offline'
      Set-ConnectivityOnline -WaitSeconds $SyncWaitSeconds
      Invoke-MaestroPhase 'verify'
    }
  }

  Write-Host "`nPASS: $baseName completed." -ForegroundColor Green
} catch {
  Write-Host "FAIL: $_" -ForegroundColor Red
  $exitCode = 1
} finally {
  Write-Host '[cleanup] Restoring online adb reverse rules (9000, 9081)...' -ForegroundColor DarkGray
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  if ($AirplaneMode) {
    & adb shell cmd connectivity airplane-mode disable 2>$null | Out-Null
  }
  & adb reverse tcp:9000 tcp:9000 2>$null | Out-Null
  & adb reverse tcp:9081 tcp:9081 2>$null | Out-Null
  $ErrorActionPreference = $prevEap
}

exit $exitCode
