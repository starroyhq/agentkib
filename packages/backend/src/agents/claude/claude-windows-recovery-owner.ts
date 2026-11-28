import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { safeAgentHomePath } from "../../agent-home";
import type { Commands } from "../../commands";
import { isReparseOrSymlink } from "../../native-files";
import { resolveClaudeConfig } from "./claude-config";
import { uuidPattern } from "./claude-quit-evidence";

const unavailable = () => new Error("claude-owner-check-unavailable");
const MAX_REGISTRY_ENTRIES = 1024;
const MAX_REGISTRY_BYTES = 64 * 1024;

// Windows process command lines can contain secrets. Keep them in the system probe and
// return only a verdict. An unscoped Claude process can switch sessions with /resume.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $target = $env:AGENTKIB_CLAUDE_RECOVERY_PROBE | ConvertFrom-Json
  $registered = [System.Collections.Generic.HashSet[uint32]]::new()
  $unreadable = [System.Collections.Generic.HashSet[uint32]]::new()
  foreach ($id in $target.registered) { [void]$registered.Add($id) }
  foreach ($id in $target.unreadable) { [void]$unreadable.Add($id) }
  $sawSelf = $false
  $busy = $false
  $uncertain = $false
  $count = 0
  CimCmdlets\Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,CommandLine |
    ForEach-Object {
      $count = $count + 1
      if ($count -gt 16384 -or [string]::IsNullOrWhiteSpace($_.Name)) { throw 'incomplete' }
      $processId = [uint32]$_.ProcessId
      if ($processId -eq $PID) { $sawSelf = $true; return }
      if ($registered.Contains($processId)) { $busy = $true; return }
      if ($unreadable.Contains($processId)) { $uncertain = $true }

      if ($_.Name -in @('claude.exe', 'claude-code.exe', 'claude')) { $busy = $true; return }
      $command = [string]$_.CommandLine
      if ([string]::IsNullOrWhiteSpace($command)) {
        if ($_.Name -in @('node.exe', 'nodejs.exe', 'bun.exe', 'deno.exe')) { $uncertain = $true }
        return
      }
      if ($command -match '[\\/]@anthropic-ai[\\/]claude-code[\\/]') { $busy = $true; return }
      if ($command.IndexOf([string]$target.nativeId, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
          $command -match '(^|[\s"''=])(--resume|-r|--session-id)([\s"''=]|$)') { $busy = $true }
    }
  if (!$sawSelf) { throw 'incomplete' }
  if ($busy) { [Console]::WriteLine('busy') }
  elseif ($uncertain) { [Console]::WriteLine('unknown') }
  else { [Console]::WriteLine('idle') }
} catch {
  [Console]::WriteLine('unknown')
  exit 1
}
`;

function registryEntry(file: string): Record<string, unknown> {
  const expected = lstatSync(file, { bigint: true });
  if (
    !expected.isFile() ||
    expected.size > MAX_REGISTRY_BYTES ||
    isReparseOrSymlink(file, expected)
  )
    throw unavailable();
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== expected.dev || opened.ino !== expected.ino || !opened.isFile())
      throw unavailable();
    const bytes = Buffer.alloc(MAX_REGISTRY_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_REGISTRY_BYTES) throw unavailable();
    const value: unknown = JSON.parse(bytes.toString("utf8", 0, length));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable();
    return value as Record<string, unknown>;
  } finally {
    closeSync(fd);
  }
}

function registeredWriters(environment: NodeJS.ProcessEnv, nativeId: string) {
  const config = resolveClaudeConfig(environment, environment.HOME ?? homedir());
  if (config.invalid || !/^[a-z]:[\\/]/i.test(config.dir)) throw unavailable();
  const directory = safeAgentHomePath(path.join(config.dir, "sessions"));
  const metadata = lstatSync(directory, { throwIfNoEntry: false });
  const registered: number[] = [];
  const unreadable: number[] = [];
  if (!metadata) return { registered, unreadable };
  if (!metadata.isDirectory()) throw unavailable();
  const names = readdirSync(directory);
  if (names.length > MAX_REGISTRY_ENTRIES) throw unavailable();
  for (const name of names) {
    if (!/^[1-9]\d{0,9}\.json$/.test(name)) continue;
    const pid = Number(name.slice(0, -5));
    if (pid > 0xffffffff) continue;
    try {
      const entry = registryEntry(path.join(directory, name));
      if (typeof entry.pidDomain === "string" && entry.pidDomain !== "win32") continue;
      if (entry.pid !== pid || typeof entry.sessionId !== "string") unreadable.push(pid);
      else if (entry.sessionId.toLowerCase() === nativeId.toLowerCase()) registered.push(pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable.push(pid);
    }
  }
  return { registered, unreadable };
}

/** Reconciliation-only observation. The managed writer's own exit proof comes from its Job. */
export async function ensureNoWindowsClaudeRecoveryOwner(
  commands: Pick<Commands, "run">,
  environment: NodeJS.ProcessEnv,
  nativeId: string,
): Promise<void> {
  let verdict: string;
  try {
    if (process.platform !== "win32" || !uuidPattern.test(nativeId)) throw unavailable();
    const systemRoot = Object.entries(process.env).find(
      ([name]) => name.toLowerCase() === "systemroot",
    )?.[1];
    if (
      !systemRoot ||
      !/^[a-z]:\\/i.test(systemRoot) ||
      path.win32.normalize(systemRoot) !== systemRoot ||
      systemRoot.includes("\0")
    )
      throw unavailable();
    const system32 = path.win32.join(systemRoot, "System32");
    const powershell = path.win32.join(system32, "WindowsPowerShell", "v1.0");
    const result = await commands.run(
      path.win32.join(powershell, "powershell.exe"),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(probe, "utf16le").toString("base64"),
      ],
      {
        cwd: powershell,
        // The Windows shell has no input pipe. Keep its bounded input out of the
        // command line, and give the system CIM cmdlet its own trusted bootstrap.
        env: {
          SystemRoot: systemRoot,
          windir: systemRoot,
          PATH: system32,
          PSModulePath: path.win32.join(powershell, "Modules"),
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          AGENTKIB_CLAUDE_RECOVERY_PROBE: JSON.stringify({
            nativeId,
            ...registeredWriters(environment, nativeId),
          }),
        },
        timeout: 4_000,
        limit: 32,
        strictOutput: true,
        allowFailure: true,
      },
    );
    if (!result.success || result.truncated || result.error) throw unavailable();
    verdict = result.bytes.toString("utf8").trim();
  } catch {
    throw unavailable();
  }
  if (verdict === "busy") throw new Error("claude-owner-busy");
  if (verdict !== "idle") throw unavailable();
}
