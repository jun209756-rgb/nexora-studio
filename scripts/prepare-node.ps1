param(
    [Parameter(Mandatory=$true)][string]$ProjectRoot,
    [Parameter(Mandatory=$true)][string]$ResultFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding

# Official release: https://nodejs.org/en/blog/release/v24.22.3
# These immutable release hashes are also checked against the downloaded
# official SHASUMS256.txt before extracting a portable runtime.
$MuseNodeVersion = '24.22.3'
$MuseZipHash = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
$MuseExeHash = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'

function Test-MuseNode([string]$Executable) {
    if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { return $false }
    try {
        $Details = & $Executable -p 'JSON.stringify({version:process.versions.node,arch:process.arch,platform:process.platform})' 2>$null
        if ($LASTEXITCODE -ne 0) { return $false }
        $Parsed = $Details | ConvertFrom-Json
        $NpmCli = Join-Path (Split-Path -Parent $Executable) 'node_modules\npm\bin\npm-cli.js'
        return ($Parsed.platform -eq 'win32' -and $Parsed.arch -eq 'x64' -and [Version]$Parsed.version -ge [Version]'22.12.0' -and (Test-Path -LiteralPath $NpmCli -PathType Leaf))
    } catch { return $false }
}
function Save-MuseNodeResult([string]$Directory) {
    if ($Directory -match '[&|<>^"%`r`n]') { throw 'Resolved Node.js directory contains unsupported shell characters.' }
    $Parent = Split-Path -Parent $ResultFile
    if (-not (Test-Path -LiteralPath $Parent)) { [void](New-Item -ItemType Directory -Path $Parent -Force) }
    [System.IO.File]::WriteAllText($ResultFile, $Directory, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output ('Using Node.js from: ' + $Directory)
}
function Download-MuseFile([string]$Uri, [string]$Destination, [int]$TimeoutSeconds) {
    for ($Attempt = 1; $Attempt -le 3; $Attempt++) {
        try {
            Invoke-WebRequest -Uri $Uri -UseBasicParsing -OutFile $Destination -TimeoutSec $TimeoutSeconds
            return
        } catch {
            if ($Attempt -ge 3) { throw }
            Write-Output ('Download interrupted; retry ' + ($Attempt + 1) + ' of 3.')
            Start-Sleep -Seconds 2
        }
    }
}

try {
    if (-not [Environment]::Is64BitOperatingSystem) { throw 'Muse Publish V7 requires 64-bit Windows.' }
    $Candidate = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $Candidate -and (Test-MuseNode $Candidate.Source)) {
        Save-MuseNodeResult (Split-Path -Parent $Candidate.Source)
        exit 0
    }

    $ToolsDirectory = Join-Path $ProjectRoot '.tools'
    [void](New-Item -ItemType Directory -Path $ToolsDirectory -Force)
    $BaseName = 'node-v' + $MuseNodeVersion + '-win-x64'
    $NodeDirectory = Join-Path $ToolsDirectory $BaseName
    $NodeExecutable = Join-Path $NodeDirectory 'node.exe'
    if ((Test-Path -LiteralPath $NodeExecutable -PathType Leaf) -and (Get-FileHash -LiteralPath $NodeExecutable -Algorithm SHA256).Hash.ToLowerInvariant() -eq $MuseExeHash -and (Test-MuseNode $NodeExecutable)) {
        Save-MuseNodeResult $NodeDirectory
        exit 0
    }

    $TlsProtocols = [Net.SecurityProtocolType]::Tls12
    if ([Enum]::GetNames([Net.SecurityProtocolType]) -contains 'Tls13') {
        $TlsProtocols = $TlsProtocols -bor [Net.SecurityProtocolType]::Tls13
    }
    [Net.ServicePointManager]::SecurityProtocol = $TlsProtocols
    $BaseUri = 'https://nodejs.org/dist/v' + $MuseNodeVersion + '/'
    $ZipName = $BaseName + '.zip'
    $ZipPath = Join-Path $ToolsDirectory $ZipName
    $SumsPath = Join-Path $ToolsDirectory ('SHASUMS256-v' + $MuseNodeVersion + '.txt')
    Write-Output ('Preparing official portable Node.js ' + $MuseNodeVersion + ' x64. No system installation is needed.')
    Download-MuseFile ($BaseUri + 'SHASUMS256.txt') $SumsPath 60
    $Pattern = '^(?<hash>[a-fA-F0-9]{64})\s+' + [regex]::Escape($ZipName) + '$'
    $MatchesFound = @(Get-Content -LiteralPath $SumsPath | Where-Object { $_ -match $Pattern })
    if ($MatchesFound.Count -ne 1 -or $MatchesFound[0] -notmatch $Pattern) { throw 'The official SHA256 list does not contain the expected Node archive.' }
    $OfficialHash = $Matches['hash'].ToLowerInvariant()
    if ($OfficialHash -ne $MuseZipHash) { throw 'The official Node release checksum differs from the pinned release. No runtime was executed.' }
    if (-not (Test-Path -LiteralPath $ZipPath -PathType Leaf) -or (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $OfficialHash) {
        Download-MuseFile ($BaseUri + $ZipName) $ZipPath 600
    }
    if ((Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $OfficialHash) { throw 'Node archive SHA256 verification failed. Delete the cached ZIP and run the BAT again.' }
    $Staging = Join-Path $ToolsDirectory ('extract-' + [Guid]::NewGuid().ToString('N'))
    try {
        Expand-Archive -LiteralPath $ZipPath -DestinationPath $Staging -Force
        $Extracted = Join-Path $Staging $BaseName
        $ExtractedExecutable = Join-Path $Extracted 'node.exe'
        if ((Get-FileHash -LiteralPath $ExtractedExecutable -Algorithm SHA256).Hash.ToLowerInvariant() -ne $MuseExeHash) { throw 'Extracted Node executable checksum failed.' }
        if (-not (Test-MuseNode $ExtractedExecutable)) { throw 'Portable Node failed its version, architecture, or npm check.' }
        if (Test-Path -LiteralPath $NodeDirectory) { Remove-Item -LiteralPath $NodeDirectory -Recurse -Force }
        Move-Item -LiteralPath $Extracted -Destination $NodeDirectory
    } finally {
        if (Test-Path -LiteralPath $Staging) { Remove-Item -LiteralPath $Staging -Recurse -Force }
    }
    Save-MuseNodeResult $NodeDirectory
    exit 0
} catch {
    Write-Error -Message ('NODE PREPARATION FAILED: ' + $_.Exception.Message) -ErrorAction Continue
    Write-Output 'You can alternatively install Node.js >=22.12 x64 with npm from https://nodejs.org/ and run build_windows.bat again.'
    exit 1
}
