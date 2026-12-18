$ErrorActionPreference = 'Stop'
$hostName = 'com.contexa.meeting_audio'
$registryPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
$dataDirectory = Join-Path $env:LOCALAPPDATA 'Contexa'
$manifestPath = Join-Path $dataDirectory 'ContexaNativeMessagingHost.json'
$nativeHostExe = Join-Path $dataDirectory 'ContexaNativeHost.exe'

if (Test-Path -LiteralPath $registryPath) {
    Remove-Item -LiteralPath $registryPath -Recurse -Force
}
Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $nativeHostExe -Force -ErrorAction SilentlyContinue
Write-Host 'Contexa Chrome native host registration removed for the current Windows user.'
