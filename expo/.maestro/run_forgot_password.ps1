param(
    [string]$Identifier = "mobile_staff_e2e",
    [string]$Email = "mobile_staff_e2e@example.com",
    [string]$NewPassword = "MobileStaff2_pass",
    [string]$BackendLog = "C:\Users\KUSHAG~1\AppData\Local\Temp\claude\f5efeeb01c73b652\97eb20dc-e2c0-4933-97e8-220200a8924d\scratchpad\e2e\backend.log",
    [string]$DebugOutput = "docs/ui-screenshots/mobile/maestro",
    [string]$MaestroBin = "C:\Users\KushagneeMohanta\.maestro\bin\maestro.bat"
)

$ErrorActionPreference = "Stop"

if (-not $env:JAVA_HOME -or -not (Test-Path $env:JAVA_HOME)) {
    $jdk = Get-ChildItem "C:\Program Files\Eclipse Adoptium" -Directory -Filter "jdk-17*" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($jdk) {
        $env:JAVA_HOME = $jdk.FullName
    }
}
if ($env:JAVA_HOME) {
    $env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
}

if (-not (Test-Path $BackendLog)) {
    throw "Backend log not found at: $BackendLog"
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$requestFlow = Join-Path $scriptDir "otp\forgot_password_request.yaml"
$completeFlow = Join-Path $scriptDir "otp\forgot_password_complete.yaml"

Write-Host "Running forgot password request flow for '$Identifier'..."
& $MaestroBin test $requestFlow --debug-output $DebugOutput -e "FORGOT_IDENTIFIER=$Identifier"
if ($LASTEXITCODE -ne 0) {
    throw "forgot_password_request.yaml failed with exit code $LASTEXITCODE"
}

Start-Sleep -Seconds 1
$pattern = "DEV_LOG_OTP: OTP for $([regex]::Escape($Email)) is (\d{6})"
$lastMatch = Select-String -Path $BackendLog -Pattern $pattern | Select-Object -Last 1
if (-not $lastMatch) {
    throw "Could not find DEV_LOG_OTP entry for '$Email' in $BackendLog"
}
$otp = $lastMatch.Matches[0].Groups[1].Value

Write-Host "Running forgot password complete flow..."
& $MaestroBin test $completeFlow --debug-output $DebugOutput -e "OTP=$otp" -e "NEW_PASSWORD=$NewPassword"
$exitCode = $LASTEXITCODE
$otp = $null
if ($exitCode -ne 0) {
    throw "forgot_password_complete.yaml failed with exit code $exitCode"
}
Write-Host "Forgot password flow completed successfully."
