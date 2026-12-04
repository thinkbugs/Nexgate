param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Files)

$ErrorActionPreference = "Stop"
if (-not $env:TINGXIN_SIGN_PFX) {
  throw "TINGXIN_SIGN_PFX is not set; refusing to build an unsigned release."
}
if (-not $env:TINGXIN_SIGN_PASSWORD) {
  throw "TINGXIN_SIGN_PASSWORD is not set."
}
$signtool = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe"
if (-not (Test-Path $signtool)) {
  $signtool = (Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Recurse -Filter signtool.exe |
    Where-Object { $_.FullName -match "\\x64\\" } | Sort-Object FullName -Descending | Select-Object -First 1).FullName
}
if (-not $signtool -or -not (Test-Path $signtool)) {
  throw "signtool.exe not found. Install the Windows SDK."
}
foreach ($file in $Files) {
  if (-not (Test-Path $file)) { throw "sign target not found: $file" }
  & $signtool sign /fd SHA256 /f $env:TINGXIN_SIGN_PFX /p $env:TINGXIN_SIGN_PASSWORD `
    /tr http://timestamp.digicert.com /td SHA256 $file
  if ($LASTEXITCODE -ne 0) { throw "signtool failed for $file" }
  & $signtool verify /pa /v $file | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "signature verification failed for $file" }
}
