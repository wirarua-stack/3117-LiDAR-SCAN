$ErrorActionPreference = 'Stop'
$taskRepo = Split-Path -Parent $PSScriptRoot
$taskTools = Join-Path $taskRepo '.tools'
$taskDownloads = Join-Path $taskTools 'downloads'
$taskArchive = Join-Path $taskDownloads 'RTABMap-0.24.2-win64.zip'
$taskInstall = Join-Path $taskTools 'rtabmap-0.24.2'
$taskExpectedHash = 'CEED91AEFF65BC0AAB3F475063B9F52ECB9E29C892ECB2316626A3C5887C1608'
New-Item -ItemType Directory -Path $taskDownloads -Force | Out-Null
if (-not (Test-Path -LiteralPath $taskArchive)) {
    Invoke-WebRequest -Uri 'https://github.com/introlab/rtabmap/releases/download/0.24.2/RTABMap-0.24.2-win64.zip' -OutFile $taskArchive
}
if ((Get-FileHash -LiteralPath $taskArchive -Algorithm SHA256).Hash -ne $taskExpectedHash) {
    throw 'RTAB-Map archive checksum mismatch. Retained for inspection; nothing installed or overwritten.'
}
if (-not (Test-Path -LiteralPath $taskInstall)) {
    Expand-Archive -LiteralPath $taskArchive -DestinationPath $taskInstall
}
$taskExecutable = Join-Path $taskInstall 'bin\rtabmap-export.exe'
if (-not (Test-Path -LiteralPath $taskExecutable -PathType Leaf)) {
    throw 'Portable installation is incomplete. Inspect the existing directory; this script will not overwrite it.'
}
Write-Host 'Verified archive and portable RTAB-Map files are ready. No global installer or firewall changes were made.'
