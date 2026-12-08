param([Parameter(Mandatory = $true)][string] $DesktopDirectory)

$ErrorActionPreference = 'Stop'
if ($env:CERTUM_THUMBPRINT -notmatch '^[0-9a-fA-F]{40}$') {
  throw 'CERTUM_THUMBPRINT must be a SHA-1 certificate thumbprint.'
}
if ([string]::IsNullOrWhiteSpace($env:CERTUM_PUBLISHER_NAME)) {
  throw 'CERTUM_PUBLISHER_NAME is required.'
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
