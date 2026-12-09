# Installs or updates Lead Outreach from the latest GitHub release (Windows PowerShell 5.1+).
# Usage: irm https://raw.githubusercontent.com/Franz-89/lead-outreach/main/scripts/install.ps1 | iex
#        .\install.ps1 [-Autostart]
# Data in %APPDATA%\lead-outreach is never touched.
param([switch]$Autostart, [string]$InstallDir = '', [switch]$NoShortcut)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$apiUrl = 'https://api.github.com/repos/Franz-89/lead-outreach/releases/latest'
$root = if ($InstallDir) { $InstallDir } else { Join-Path $env:LOCALAPPDATA 'LeadOutreach' }

function Fail($message) { Write-Host "ERRORE: $message" -ForegroundColor Red; throw $message }

# Node: required, 22 or later
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail "Node.js non e' installato. Installa Node.js 22 o successivo da https://nodejs.org e riprova." }
# `node --version` prints e.g. v22.11.0 (no quoted arguments: PowerShell 5.1 strips inner quotes passed to native commands).
$nodeMajor = [int](((& node --version) -replace '^v', '') -split '\.')[0]
if ($nodeMajor -lt 22) { Fail "Node.js $nodeMajor non e' supportato: serve la versione 22 o successiva. Aggiornalo da https://nodejs.org e riprova." }

Write-Host 'Cerco l''ultima versione...'
$release = Invoke-RestMethod -Uri $apiUrl -Headers @{ 'User-Agent' = 'lead-outreach-installer'; 'Accept' = 'application/vnd.github+json' }
$version = $release.tag_name.TrimStart('v')
$zipName = "lead-outreach-v$version-win-x64.zip"
$zipAsset = $release.assets | Where-Object { $_.name -eq $zipName } | Select-Object -First 1
$shaAsset = $release.assets | Where-Object { $_.name -eq "$zipName.sha256" } | Select-Object -First 1
if (-not $zipAsset -or -not $shaAsset) { Fail "La versione $version non contiene un pacchetto per Windows." }

$versionDir = Join-Path $root "versions\$version"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("lead-outreach-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $zipPath = Join-Path $tmp $zipName
  Write-Host "Scarico la versione $version..."
  Invoke-WebRequest -Uri $zipAsset.browser_download_url -OutFile $zipPath -UseBasicParsing
  # Download to a file: for application/octet-stream, .Content is a byte[] on Windows PowerShell 5.1.
  $shaPath = Join-Path $tmp "$zipName.sha256"
  Invoke-WebRequest -Uri $shaAsset.browser_download_url -OutFile $shaPath -UseBasicParsing
  $expected = ((Get-Content -Raw $shaPath).Trim() -split '\s+')[0].ToLower()
  $actual = (Get-FileHash -Algorithm SHA256 -Path $zipPath).Hash.ToLower()
  if ($expected -ne $actual) { Fail "Il file scaricato e' danneggiato (SHA-256 diverso dal previsto). Riprova piu' tardi." }

  if (Test-Path $versionDir) { Remove-Item -Recurse -Force $versionDir }
  New-Item -ItemType Directory -Path $versionDir -Force | Out-Null
  Write-Host 'Installo...'
  # System32 bsdtar reads zips; a GNU tar earlier on PATH (Git for Windows) does not.
  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (-not (Test-Path $tar)) { $tar = 'tar.exe' }
  & $tar -xf $zipPath -C $versionDir
  if ($LASTEXITCODE -ne 0) { Fail 'Estrazione del pacchetto non riuscita.' }
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

# Launcher files go to the root (the launcher updates itself from the active version's package)
Copy-Item (Join-Path $versionDir 'launcher\launcher.mjs') (Join-Path $root 'launcher.mjs') -Force
Copy-Item (Join-Path $versionDir 'launcher\start.cmd') (Join-Path $root 'start.cmd') -Force

# current.json: keep the rejected list, move the old current to previous
$currentFile = Join-Path $root 'current.json'
$previous = $null
$rejected = @()
if (Test-Path $currentFile) {
  try {
    $old = Get-Content $currentFile -Raw | ConvertFrom-Json
    if ($old.current -and $old.current -ne $version) { $previous = $old.current } elseif ($old.previous) { $previous = $old.previous }
    if ($old.rejected) { $rejected = @($old.rejected | Where-Object { $_ -ne $version }) }
  } catch { }
}
$state = [ordered]@{ current = $version; previous = $previous; rejected = $rejected }
[IO.File]::WriteAllText($currentFile, ($state | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))

# Shortcuts
$startCmd = Join-Path $root 'start.cmd'
$shell = New-Object -ComObject WScript.Shell
function New-Shortcut($path) {
  $link = $shell.CreateShortcut($path)
  $link.TargetPath = $startCmd
  $link.WorkingDirectory = $root
  $link.WindowStyle = 7
  $link.Description = 'Lead Outreach'
  $link.Save()
}
if (-not $NoShortcut) { New-Shortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Lead Outreach.lnk') }
if ($Autostart -and -not $NoShortcut) {
  New-Shortcut (Join-Path ([Environment]::GetFolderPath('Startup')) 'Lead Outreach.lnk')
  Write-Host 'Avvio automatico con Windows attivato.'
}

Write-Host "Lead Outreach $version installato in $root." -ForegroundColor Green
if ($NoShortcut) { Write-Host "Avvialo con $startCmd, poi apri http://localhost:4780." }
else { Write-Host 'Avvialo dal collegamento "Lead Outreach" sul desktop, poi apri http://localhost:4780.' }
Write-Host 'I tuoi dati in %APPDATA%\lead-outreach non sono stati toccati.'
