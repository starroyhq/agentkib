[CmdletBinding()]
param(
  [Parameter(Mandatory)]
  [ValidateSet("install", "verify")]
  [string] $Action,
  [Parameter(Mandatory)]
  [string] $Root,
  [string] $Installer,
  [string] $TargetInstaller,
  [string] $ExpectedVersion,
  [int] $PreviousPid
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (!$IsWindows -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne [Runtime.InteropServices.Architecture]::X64 -or
    $env:GITHUB_ACTIONS -ne "true" -or $env:RUNNER_ENVIRONMENT -ne "github-hosted") {
  throw "Native NSIS upgrade verification requires a GitHub-hosted Windows x64 runner."
}

$rootPath = [IO.Path]::GetFullPath($Root)
$installLocation = Join-Path $rootPath "installed"
$executable = Join-Path $installLocation "AgentKib.exe"
$logs = Join-Path $rootPath "results"
New-Item -ItemType Directory -Force -Path $logs | Out-Null

function Get-VerifiedSignature([string] $File) {
  $signature = Get-AuthenticodeSignature -LiteralPath $File
  if ($signature.Status -eq "Valid") { return "Valid" }

  # The published direct-download NSIS channel can be unsigned. The
  # installer is verified against the official digest and the final files
  # must match its payload. A present but invalid signature still fails.
  if ($signature.Status -eq "NotSigned") { return "NotSigned" }
  throw "Invalid Authenticode status for $([IO.Path]::GetFileName($File)): $($signature.Status)"
}

function Get-VerifiedVersion([string] $File, [string] $Version) {
  $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($File)
  $expected = @($Version, "$Version.0")
  if ($info.ProductVersion -cnotin $expected -or $info.FileVersion -cnotin $expected) {
    throw "Expected $Version at $([IO.Path]::GetFileName($File)); found product $($info.ProductVersion), file $($info.FileVersion)."
  }
  return $Version
}

function Assert-X64Executable([string] $File) {
  $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($File))
  try {
    if ($reader.ReadUInt16() -ne 0x5a4d) { throw "Missing executable DOS header." }
    $reader.BaseStream.Position = 0x3c
    $reader.BaseStream.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x00004550 -or $reader.ReadUInt16() -ne 0x8664) {
      throw "Expected an AMD64 PE executable."
    }
  } finally {
    $reader.Dispose()
  }
}

function Invoke-ArchiveExtraction([string] $SevenZip, [string[]] $Arguments, [string] $Stage) {
  $psi = [Diagnostics.ProcessStartInfo]::new($SevenZip)
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  foreach ($argument in $Arguments) { $psi.ArgumentList.Add($argument) }
  $archiveProcess = [Diagnostics.Process]::Start($psi)
  try {
    $stdout = $archiveProcess.StandardOutput.ReadToEndAsync()
    $stderr = $archiveProcess.StandardError.ReadToEndAsync()
    if (!$archiveProcess.WaitForExit(90000)) {
      $archiveProcess.Kill($true)
      throw "Archive extraction timed out at $Stage."
    }
    $stdout.GetAwaiter().GetResult() + $stderr.GetAwaiter().GetResult() |
      Set-Content -LiteralPath (Join-Path $logs "windows-$Stage.log") -Encoding utf8
    if ($archiveProcess.ExitCode -ne 0) {
      throw "7-Zip failed at $Stage with exit code $($archiveProcess.ExitCode)."
    }
  } finally {
    $archiveProcess.Dispose()
  }
}

function Wait-ForRestartedWindow([string] $Path, [int] $OriginalPid) {
  $deadline = [Diagnostics.Stopwatch]::StartNew()
  do {
    $installedProcesses = @(Get-Process -Name "AgentKib" -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -eq $Path
    })
    $oldProcess = $installedProcesses | Where-Object Id -eq $OriginalPid
    $newWindow = $installedProcesses | Where-Object {
      $_.Id -ne $OriginalPid -and $_.MainWindowHandle -ne [IntPtr]::Zero
    } | Select-Object -First 1
    if (!$oldProcess -and $newWindow) { return $newWindow }
    Start-Sleep -Milliseconds 500
  } while ($deadline.Elapsed.TotalSeconds -lt 240)
  throw "The updater did not launch a new AgentKib main window within 240 seconds."
}

if ($Action -eq "install") {
  if (!$Installer -or (Test-Path -LiteralPath $installLocation)) {
    throw "Install requires the v0.35.0 NSIS installer and an empty installation path."
  }
  $installerFile = (Get-Item -LiteralPath $Installer).FullName
  $installerSignature = Get-VerifiedSignature $installerFile
  # NSIS requires /D to be the last switch, with its path left unquoted.
  $installProcess = Start-Process -FilePath $installerFile -ArgumentList @("/S", "/D=$installLocation") -PassThru
  try {
    if (!$installProcess.WaitForExit(120000)) {
      $installProcess.Kill($true)
      throw "v0.35.0 NSIS installer timed out."
    }
    if ($installProcess.ExitCode -ne 0) {
      throw "v0.35.0 NSIS installer exited with code $($installProcess.ExitCode)."
    }
  } finally {
    $installProcess.Dispose()
  }

  $initial = [ordered]@{
    version = Get-VerifiedVersion $executable "0.35.0"
    installerSignature = $installerSignature
    installedSignature = Get-VerifiedSignature $executable
  }
  Assert-X64Executable $executable
  $initial | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $logs "windows-install.json") -Encoding utf8
  Write-Output $executable
  exit
}

if (!$TargetInstaller -or $ExpectedVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$' -or $PreviousPid -lt 1) {
  throw "Verify requires the checked target installer, its stable version, and the initial process ID."
}
$targetFile = (Get-Item -LiteralPath $TargetInstaller).FullName
$targetInstallerSignature = Get-VerifiedSignature $targetFile
$pidAfter = (Wait-ForRestartedWindow $executable $PreviousPid).Id
$installedVersion = Get-VerifiedVersion $executable $ExpectedVersion
$installedSignature = Get-VerifiedSignature $executable
Assert-X64Executable $executable

$sevenZipCommand = Get-Command -Name "7z.exe" -CommandType Application -ErrorAction SilentlyContinue |
  Select-Object -First 1
$sevenZip = if ($sevenZipCommand) { $sevenZipCommand.Source } else {
  Join-Path $env:ProgramFiles "7-Zip\7z.exe"
}
if (!(Test-Path -LiteralPath $sevenZip -PathType Leaf)) {
  throw "The runner has no 7-Zip executable for verifying the official Windows payload."
}

$expectedFiles = Join-Path $rootPath "expected-windows-payload"
New-Item -ItemType Directory -Path $expectedFiles | Out-Null
Invoke-ArchiveExtraction $sevenZip @("x", $targetFile, "-o$expectedFiles", "-ir!app-64.7z", "-y") "nsis"
$payload = Join-Path $expectedFiles '$PLUGINSDIR\app-64.7z'
Invoke-ArchiveExtraction $sevenZip @("x", $payload, "-o$expectedFiles", "AgentKib.exe", "resources/app.asar", "-y") "payload"

$hashes = [ordered]@{}
foreach ($file in @("AgentKib.exe", "resources/app.asar")) {
  $expectedHash = (Get-FileHash -LiteralPath (Join-Path $expectedFiles $file) -Algorithm SHA256).Hash
  $actualHash = (Get-FileHash -LiteralPath (Join-Path $installLocation $file) -Algorithm SHA256).Hash
  if ($actualHash -cne $expectedHash) { throw "Installed $file differs from the official NSIS payload." }
  $hashes[$file] = $actualHash.ToLowerInvariant()
}

$report = [ordered]@{
  version = $installedVersion
  initialPid = $PreviousPid
  restartedPid = $pidAfter
  installerSignature = $targetInstallerSignature
  installedSignature = $installedSignature
  matchesOfficialNsis = $true
  installedSha256 = $hashes
} | ConvertTo-Json -Compress
$report | Set-Content -LiteralPath (Join-Path $logs "windows-upgrade.json") -Encoding utf8
Write-Output $report
