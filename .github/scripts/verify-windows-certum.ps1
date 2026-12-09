param(
  [Parameter(Mandatory = $true)][string] $ArtifactDirectory,
  [Parameter(Mandatory = $true)][string] $Version,
  [Parameter(Mandatory = $true)][ValidateSet('x64', 'arm64')][string] $Architecture
)

$ErrorActionPreference = 'Stop'
$installer = "AgentKib_${Version}_windows-${Architecture}.exe"
$unpacked = if ($Architecture -eq 'arm64') { 'win-arm64-unpacked' } else { 'win-unpacked' }
$appPath = Join-Path $ArtifactDirectory "$unpacked/AgentKib.exe"
$reader = [IO.BinaryReader]::new([IO.File]::OpenRead($appPath))
try {
  $reader.BaseStream.Position = 0x3c
  $reader.BaseStream.Position = $reader.ReadInt32()
  $machine = if ($Architecture -eq 'arm64') { 0xaa64 } else { 0x8664 }
  if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne $machine) {
    throw "AgentKib.exe is not a PE executable for $Architecture."
  }
} finally {
  $reader.Dispose()
}

foreach ($file in @($installer, "$unpacked/AgentKib.exe")) {
  $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $ArtifactDirectory $file)
  if ($signature.Status -ne 'Valid' -or
      $signature.SignerCertificate.Thumbprint -ne $env:CERTUM_THUMBPRINT -or
      -not $signature.TimeStamperCertificate) {
    throw "Expected a valid timestamped Certum signature for $file (status: $($signature.Status))."
  }
  Write-Host "Verified signature and timestamp for $file"
}

$blockMap = Get-Item -LiteralPath (Join-Path $ArtifactDirectory "$installer.blockmap")
if ($blockMap.Length -eq 0) { throw "Empty blockmap for $installer." }

@'
const { readFileSync, statSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { createRequire } = require("node:module");
const path = require("node:path");
const [dir, installer, version, unpacked] = process.argv.slice(2);
const { parse } = createRequire(path.resolve(dir, "../package.json"))("yaml");
const manifest = parse(readFileSync(path.join(dir, "latest.yml"), "utf8"));
const payload = path.join(dir, installer);
const sha512 = createHash("sha512").update(readFileSync(payload)).digest("base64");
const update = manifest.files?.find(file => file.url === installer);
if (manifest.version !== version || manifest.path !== installer ||
    manifest.sha512 !== sha512 || update?.sha512 !== sha512 || update.size !== statSync(payload).size) {
  throw new Error(`The update manifest does not match the signed ${installer}.`);
}
const config = parse(readFileSync(path.join(dir, unpacked, "resources/app-update.yml"), "utf8"));
if (!process.env.CERTUM_PUBLISHER_NAME ||
    ![config.publisherName].flat().includes(process.env.CERTUM_PUBLISHER_NAME)) {
  throw new Error("The packaged updater is missing the Certum publisher identity.");
}
'@ | node - $ArtifactDirectory $installer $Version $unpacked
if ($LASTEXITCODE -ne 0) { throw "Update asset validation failed for $installer." }
Write-Host "Verified update metadata and blockmap for $installer"
