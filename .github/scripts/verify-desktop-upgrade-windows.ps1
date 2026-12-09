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
  [int] $PreviousPid,
  [ValidateSet("x64", "arm64")]
  [string] $Architecture = "x64"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (!$IsWindows -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -ne $Architecture -or
    $env:GITHUB_ACTIONS -ne "true" -or $env:RUNNER_ENVIRONMENT -ne "github-hosted") {
  throw "Native NSIS upgrade verification requires a GitHub-hosted Windows $Architecture runner."
}

if ($ExpectedVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
  throw "-ExpectedVersion requires a stable version without the v prefix."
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

function Assert-NativeExecutable([string] $File) {
  $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($File))
  $machine = if ($Architecture -eq "arm64") { 0xaa64 } else { 0x8664 }
  try {
    if ($reader.ReadUInt16() -ne 0x5a4d) { throw "Missing executable DOS header." }
    $reader.BaseStream.Position = 0x3c
    $reader.BaseStream.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x00004550 -or $reader.ReadUInt16() -ne $machine) {
      throw "Expected a Windows $Architecture PE executable."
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

function Enable-NsisWizardAutomation {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AgentKibUpgradeWizard
{
    private delegate bool EnumProc(IntPtr window, IntPtr unused);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumProc callback, IntPtr unused);
    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr window, EnumProc callback, IntPtr unused);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    private static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder buffer, int length);
    [DllImport("user32.dll")]
    private static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(
        IntPtr window, uint message, IntPtr wParam, StringBuilder lParam,
        uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
    private static extern IntPtr SendControlMessage(
        IntPtr window, uint message, IntPtr wParam, IntPtr lParam,
        uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    private static string Caption(IntPtr window)
    {
        var text = new StringBuilder(256);
        SendMessageTimeout(window, 0x000D, (IntPtr)text.Capacity, text, 2, 100, out _);
        return text.ToString().Replace("&", "").Trim();
    }

    private static bool HasCheckedButton(IntPtr dialog, Func<string, bool> matches)
    {
        bool found = false;
        EnumChildWindows(dialog, (child, unused) =>
        {
            if (!IsWindowVisible(child) || !matches(Caption(child))) return true;
            if (SendControlMessage(child, 0x00F0, IntPtr.Zero, IntPtr.Zero, 2, 100, out UIntPtr value) != IntPtr.Zero &&
                value.ToUInt64() == 1)
            {
                found = true;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static string Advance(int installerPid, bool canInstall, bool canFinish)
    {
        string state = "no-visible-installer-dialog";
        EnumWindows((window, unused) =>
        {
            GetWindowThreadProcessId(window, out int owner);
            if (owner != installerPid || !IsWindowVisible(window)) return true;
            var windowClass = new StringBuilder(32);
            GetClassName(window, windowClass, windowClass.Capacity);
            if (windowClass.ToString() != "#32770") return true;
            IntPtr button = GetDlgItem(window, 1);
            if (button == IntPtr.Zero || !IsWindowVisible(button) || !IsWindowEnabled(button) ||
                !IsWindowEnabled(window))
            {
                state = "installer-progress-or-modal-dialog";
                return true;
            }

            switch (Caption(button))
            {
                case "Install":
                case "Next":
                case "Next >":
                    state = "awaiting-install";
                    if (canInstall && HasCheckedButton(window, s => s.StartsWith("Only for me (", StringComparison.OrdinalIgnoreCase)) &&
                        PostMessage(window, 0x0111, (IntPtr)1, button))
                        state = "confirmed-current-user-install";
                    break;
                case "Finish":
                    state = "awaiting-finish";
                    if (canFinish && HasCheckedButton(window, s => s.Equals("Run AgentKib", StringComparison.OrdinalIgnoreCase)) &&
                        PostMessage(window, 0x0111, (IntPtr)1, button))
                        state = "confirmed-finish-with-relaunch";
                    break;
                default:
                    state = "unrecognized-installer-page";
                    break;
            }
            return false;
        }, IntPtr.Zero);
        return state;
    }
}
'@
}

function Wait-ForRestartedWindow([string] $Path, [int] $OriginalPid, [string] $TargetFile) {
  $installerIdentity = [IO.Path]::GetFileNameWithoutExtension($TargetFile)
  $expectedPending = Join-Path $env:LOCALAPPDATA ("@agentkibdesktop-updater\pending\" + [IO.Path]::GetFileName($TargetFile))
  $officialHash = (Get-FileHash -LiteralPath $TargetFile -Algorithm SHA256).Hash
  $deadline = [Diagnostics.Stopwatch]::StartNew()
  $observations = [Collections.Generic.List[string]]::new()
  $identityVerified = $false
  $installConfirmed = $false
  $finishConfirmed = $false
  $newWindow = $null
  $installedProcesses = @()
  Enable-NsisWizardAutomation
  try {
    do {
      $installedProcesses = @(Get-Process -Name "AgentKib" -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -eq $Path
      })
      $oldProcess = $installedProcesses | Where-Object Id -eq $OriginalPid
      $newWindow = $installedProcesses | Where-Object {
        $_.Id -ne $OriginalPid -and $_.MainWindowHandle -ne [IntPtr]::Zero
      } | Select-Object -First 1
      if (!$oldProcess -and $newWindow) {
        return [pscustomobject]@{ restartedPid = $newWindow.Id; installerObservations = $observations.ToArray() }
      }

      $installerProcess = Get-Process -Name $installerIdentity -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $expectedPending } | Select-Object -First 1
      if ($installerProcess) {
        if (!$identityVerified) {
          if ((Get-FileHash -LiteralPath $expectedPending -Algorithm SHA256).Hash -cne $officialHash) {
            throw "Updater-launched Windows installer differs from the verified release asset."
          }
          $identityVerified = $true
        }
        # The official assisted NSIS update needs its normal confirmations.
        # Keep the current-user and Run AgentKib defaults. NSIS relaunches the app.
        $stage = [AgentKibUpgradeWizard]::Advance($installerProcess.Id, !$installConfirmed, !$finishConfirmed)
        if (!$observations.Contains($stage)) {
          $observations.Add($stage)
          [ordered]@{ installerVerified = $identityVerified; installerObservations = $observations.ToArray() } |
            ConvertTo-Json | Set-Content -LiteralPath (Join-Path $logs "windows-restart.json") -Encoding utf8
        }
        if ($stage -eq "confirmed-current-user-install") { $installConfirmed = $true }
        if ($stage -eq "confirmed-finish-with-relaunch") { $finishConfirmed = $true }
      }
      Start-Sleep -Milliseconds 500
    } while ($deadline.Elapsed.TotalSeconds -lt 240)
    throw "The updater did not launch a new AgentKib main window within 240 seconds."
  } finally {
    $version = if (Test-Path -LiteralPath $Path -PathType Leaf) {
      [Diagnostics.FileVersionInfo]::GetVersionInfo($Path).FileVersion
    }
    [ordered]@{
      installerVerified = $identityVerified
      installerObservations = $observations.ToArray()
      installedFileVersion = $version
      installedProcessIds = @($installedProcesses | Select-Object -ExpandProperty Id)
      mainWindowPid = if ($newWindow) { $newWindow.Id }
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $logs "windows-restart.json") -Encoding utf8
  }
}

if ($Action -eq "install") {
  if (!$Installer -or (Test-Path -LiteralPath $installLocation)) {
    throw "Install requires the v$ExpectedVersion NSIS installer and an empty installation path."
  }
  $installerFile = (Get-Item -LiteralPath $Installer).FullName
  $installerSignature = Get-VerifiedSignature $installerFile
  # NSIS requires /D to be the last switch, with its path left unquoted.
  $installProcess = Start-Process -FilePath $installerFile -ArgumentList @("/S", "/D=$installLocation") -PassThru
  try {
    if (!$installProcess.WaitForExit(120000)) {
      $installProcess.Kill($true)
      throw "v$ExpectedVersion NSIS installer timed out."
    }
    if ($installProcess.ExitCode -ne 0) {
      throw "v$ExpectedVersion NSIS installer exited with code $($installProcess.ExitCode)."
    }
  } finally {
    $installProcess.Dispose()
  }

  $initial = [ordered]@{
    version = Get-VerifiedVersion $executable $ExpectedVersion
    installerSignature = $installerSignature
    installedSignature = Get-VerifiedSignature $executable
  }
  Assert-NativeExecutable $executable
  $initial | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $logs "windows-install.json") -Encoding utf8
  Write-Output $executable
  exit
}

if (!$TargetInstaller -or $PreviousPid -lt 1) {
  throw "Verify requires the checked target installer and the initial process ID."
}
$targetFile = (Get-Item -LiteralPath $TargetInstaller).FullName
$targetInstallerSignature = Get-VerifiedSignature $targetFile
$restart = Wait-ForRestartedWindow $executable $PreviousPid $targetFile
$installedVersion = Get-VerifiedVersion $executable $ExpectedVersion
$installedSignature = Get-VerifiedSignature $executable
Assert-NativeExecutable $executable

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
$payloadName = if ($Architecture -eq "arm64") { "app-arm64.7z" } else { "app-64.7z" }
Invoke-ArchiveExtraction $sevenZip @("x", $targetFile, "-o$expectedFiles", "-ir!$payloadName", "-y") "nsis"
$payload = Join-Path (Join-Path $expectedFiles '$PLUGINSDIR') $payloadName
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
  restartedPid = $restart.restartedPid
  installerObservations = $restart.installerObservations
  installerSignature = $targetInstallerSignature
  installedSignature = $installedSignature
  matchesOfficialNsis = $true
  installedSha256 = $hashes
} | ConvertTo-Json -Compress
$report | Set-Content -LiteralPath (Join-Path $logs "windows-upgrade.json") -Encoding utf8
Write-Output $report
