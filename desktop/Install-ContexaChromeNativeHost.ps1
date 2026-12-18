param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-p]{32}$')]
    [string]$ExtensionId
)

$ErrorActionPreference = 'Stop'
$hostName = 'com.contexa.meeting_audio'
$nativeHostSource = Join-Path $PSScriptRoot 'native-host\ContexaNativeHost.cs'
$dataDirectory = Join-Path $env:LOCALAPPDATA 'Contexa'
$nativeHostExe = Join-Path $dataDirectory 'ContexaNativeHost.exe'
$manifestPath = Join-Path $dataDirectory 'ContexaNativeMessagingHost.json'
$registryPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"

if (-not (Test-Path -LiteralPath $nativeHostSource)) {
    throw "Native host source was not found: $nativeHostSource"
}
New-Item -ItemType Directory -Force -Path $dataDirectory | Out-Null

$candidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) {
    throw 'The .NET Framework C# compiler (csc.exe) was not found. Install the .NET Framework 4.x developer/compiler tools, then rerun this script.'
}
$extensionsAssembly = Join-Path (Split-Path -Parent $csc) 'System.Web.Extensions.dll'
if (-not (Test-Path -LiteralPath $extensionsAssembly)) {
    throw "Required .NET JSON assembly was not found: $extensionsAssembly"
}

Write-Host 'Building the Contexa Chrome native-messaging host...'
& $csc /nologo /target:exe "/out:$nativeHostExe" "/reference:$extensionsAssembly" $nativeHostSource
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $nativeHostExe)) {
    throw 'Native host compilation failed.'
}

$manifest = [ordered]@{
    name = $hostName
    description = 'Contexa isolated meeting-tab audio bridge'
    path = $nativeHostExe
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifestJson = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))

New-Item -Path $registryPath -Force | Out-Null
Set-Item -Path $registryPath -Value $manifestPath

Write-Host ''
Write-Host 'Contexa Chrome native host installed for the current Windows user.' -ForegroundColor Green
Write-Host "Native host: $nativeHostExe"
Write-Host "Manifest:    $manifestPath"
Write-Host "Extension:   $ExtensionId"
Write-Host ''
Write-Host 'Restart Chrome and Contexa Desktop before testing.'
