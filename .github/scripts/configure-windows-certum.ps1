param([Parameter(Mandatory = $true)][string] $DesktopDirectory)

$ErrorActionPreference = 'Stop'
if ($env:CERTUM_THUMBPRINT -notmatch '^[0-9a-fA-F]{40}$') {
  throw 'CERTUM_THUMBPRINT must be a SHA-1 certificate thumbprint.'
}
if ([string]::IsNullOrWhiteSpace($env:CERTUM_PUBLISHER_NAME)) {
  throw 'CERTUM_PUBLISHER_NAME is required.'
}

# SimplySign Desktop provides a 64-bit x86 signing provider. Run SignTool
# under Windows x64 emulation when packaging on the native ARM64 runner.
if ($env:RUNNER_ARCH -eq 'ARM64') {
  $sdkBins = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  $signTool = Get-ChildItem -Path "$sdkBins\*\x64\signtool.exe" -File |
    Sort-Object FullName -Descending | Select-Object -First 1
  if (-not $signTool) { throw 'Windows SDK x64 SignTool was not found.' }
  "SIGNTOOL_PATH=$($signTool.FullName)" >> $env:GITHUB_ENV
}

@{
  extends = './electron-builder.yml'
  win = @{
    forceCodeSigning = $true
    signExts = @('.dll', '.node')
    signtoolOptions = @{
      certificateSha1 = $env:CERTUM_THUMBPRINT
      publisherName = @($env:CERTUM_PUBLISHER_NAME)
      signingHashAlgorithms = @('sha256')
      rfc3161TimeStampServer = 'http://time.certum.pl'
    }
  }
} | ConvertTo-Json -Depth 5 |
  Set-Content -Encoding utf8 (Join-Path $DesktopDirectory 'electron-builder.certum.json')
