import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import spawn from "cross-spawn";
import { resolveCommand } from "../command-resolution";
import type { Commands } from "../commands";
import type { AccountLoginIntent } from "./account-blocking";

export interface InteractiveCommand {
  executable: string;
  arguments: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  environment?: Record<string, string | null>;
  check?: { executable: string; arguments: string[] };
  lease?: { file: string; pending: string; completion?: string; lock?: boolean };
}
export type Terminal =
  | { kind: "macos"; executable: string }
  | { kind: "windows"; executable: string }
  | { kind: "linux-xdg" | "linux-alternative"; executable: string };
function shellQuote(value: string): string {
  if (/[\0\r\n]/.test(value))
    throw new Error("interactive command contains an unsafe control character");
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function batchQuote(value: string): string {
  if (/[\0\r\n]/.test(value))
    throw new Error("interactive command contains an unsafe control character");
  return `"${value.replaceAll("%", "%%").replaceAll('"', '""')}"`;
}

function launcherScript(command: InteractiveCommand, folder: string): string {
  const environment = Object.entries(command.environment ?? {})
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
        throw new Error("interactive environment contains an invalid key");
      if (process.platform === "win32") {
        if (value !== null && /[\0\r\n"]/.test(value))
          throw new Error("interactive environment contains an unsafe value");
        return `set "${key}=${value === null ? "" : value.replaceAll("%", "%%")}"\r\n`;
      }
      return value === null ? `unset ${key}\n` : `export ${key}=${shellQuote(value)}\n`;
    })
    .join("");
  if (process.platform === "win32") {
    const needsCall = [".cmd", ".bat"].includes(path.extname(command.executable).toLowerCase());
    const invocation = `${needsCall ? "call " : ""}${[command.executable, ...command.arguments].map(batchQuote).join(" ")}`;
    const completion = command.lease?.completion;
    const cleanup = completion
      ? `if exist ${batchQuote(completion)} del /q ${batchQuote(completion)} >nul 2>&1\r\n`
      : "";
    return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${environment}cd /d ${batchQuote(command.cwd)} || exit /b 1\r\n${invocation}\r\nset "exitCode=%errorlevel%"\r\n${cleanup}del "%~f0" >nul 2>&1\r\nrmdir ${batchQuote(folder)} >nul 2>&1\r\nexit /b %exitCode%\r\n`;
  }
  // Validate external words separately. The lockf child receives one command
  // line, with separators supplied only by this fixed sequence of steps.
  const steps = [];
  if (command.lease) steps.push(`/bin/rmdir -- ${shellQuote(command.lease.pending)} || exit 1`);
  if (command.check)
    steps.push(
      `${[command.check.executable, ...command.check.arguments].map(shellQuote).join(" ")} || exit 1`,
    );
  const invocation = [command.executable, ...command.arguments].map(shellQuote).join(" ");
  if (command.lease?.completion) {
    const cleanup = `rm -f -- ${shellQuote(command.lease.completion)}`;
    const processMarker =
      `pid=$$; group=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' '); ` +
      `group=\${group:-\$pid}; printf '%s:%s' "$pid" "$group" > ${shellQuote(command.lease.completion)}`;
    steps.unshift(`trap ${shellQuote(cleanup)} EXIT`);
    steps.splice(1, 0, processMarker);
    steps.push(`set +e; ${invocation}; exit $?`);
  } else steps.push(`exec ${invocation}`);
  const run =
    command.lease && command.lease.lock !== false
      ? `exec /usr/bin/lockf -ksn -t 5 ${shellQuote(command.lease.file)} /bin/sh -c ${shellQuote(steps.join("; "))}`
      : steps.join("\n");
  return `#!/bin/sh\nlauncher=$0\nrm -f -- "$launcher"\nrmdir -- ${shellQuote(folder)} 2>/dev/null || true\n${environment}cd -- ${shellQuote(command.cwd)} || exit 1\n${run}\n`;
}

export async function resolveTerminal(
  commands: Commands,
  env: NodeJS.ProcessEnv,
): Promise<Terminal> {
  if (process.platform === "darwin") {
    const executable = "/usr/bin/open";
    const result = await commands.run(executable, ["-Ra", "Terminal.app"], {
      env,
      limit: 65536,
      timeout: 2000,
      allowFailure: true,
    });
    if (!result.success) throw new Error("Terminal.app is unavailable");
    return { kind: "macos", executable };
  }
  if (process.platform === "win32") {
    const executable = resolveCommand("cmd.exe", env) ?? env.ComSpec;
    if (!executable || !path.isAbsolute(executable) || !lstatSync(executable).isFile())
      throw new Error("cmd.exe is unavailable");
    return { kind: "windows", executable };
  }
  if (process.platform === "linux") {
    const xdg = resolveCommand("xdg-terminal-exec", env);
    if (xdg) return { kind: "linux-xdg", executable: xdg };
    const alternative = resolveCommand("x-terminal-emulator", env);
    if (alternative) return { kind: "linux-alternative", executable: alternative };
    throw new Error("no supported terminal launcher is available");
  }
  throw new Error("interactive terminal launch is unsupported on this platform");
}

export function terminalName(terminal: Terminal) {
  return terminal.kind === "macos"
    ? "Terminal.app"
    : terminal.kind === "windows"
      ? "Windows Terminal"
      : terminal.kind === "linux-xdg"
        ? "xdg-terminal-exec"
        : "x-terminal-emulator";
}

/**
 * Opens a terminal that runs one command through a launcher script, which deletes itself and its
 * folder when it starts. Returns that folder, removed here if the terminal could not start.
 */
export async function openTerminal(
  terminal: Terminal,
  command: InteractiveCommand,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const folder = mkdtempSync(path.join(os.tmpdir(), "agentkib-handoff-"));
  const script = path.join(
    folder,
    process.platform === "win32" ? `${randomUUID()}.cmd` : `${randomUUID()}.command`,
  );
  try {
    writeFileSync(script, launcherScript(command, folder), { flag: "wx", mode: 0o700 });
    if (process.platform !== "win32") chmodSync(script, 0o700);
    let args: string[];
    if (terminal.kind === "macos") args = ["-a", "Terminal.app", script];
    else if (terminal.kind === "windows") args = ["/d", "/k", script];
    else if (terminal.kind === "linux-xdg") args = [script];
    else args = ["-e", script];
    const child = spawn(terminal.executable, args, {
      detached: process.platform !== "win32",
      stdio: "ignore",
      windowsHide: true,
      env: command.env ?? env,
      ...(terminal.kind === "macos" && { timeout: command.lease ? 3_000 : 5_000 }),
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      if (terminal.kind === "macos") {
        child.once("exit", (code) => {
          if (code === 0) resolve();
          else
            reject(
              new Error(
                command.lease?.lock !== false
                  ? "account_unavailable"
                  : "Terminal.app could not open the launcher",
              ),
            );
        });
      } else {
        child.once("spawn", resolve);
      }
    });
    child.unref();
    return folder;
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

/** Prepare after checking the terminal so provider launch evidence stays current until handoff. */
export async function launchAccountTerminal(
  commands: Commands,
  env: NodeJS.ProcessEnv,
  prepare: () => InteractiveCommand | Promise<InteractiveCommand>,
  protect?: (handoff: () => Promise<{ terminal: string }>) => Promise<{ terminal: string }>,
  loginIntent?: AccountLoginIntent,
): Promise<{ terminal: string }> {
  const terminal = await resolveTerminal(commands, env);
  const handoff = async () => {
    const prepared = await prepare();
    const intentLease = loginIntent?.lease();
    const command = intentLease
      ? {
          ...prepared,
          lease: prepared.lease
            ? { ...prepared.lease, completion: intentLease.completion }
            : intentLease,
        }
      : prepared;
    if (terminal.kind === "windows" && command.check) throw new Error("platform-unsupported");
    await openTerminal(
      terminal,
      {
        ...command,
        environment: {
          ...(env.HOME && { HOME: env.HOME }),
          ...(env.USERPROFILE && { USERPROFILE: env.USERPROFILE }),
          ...command.environment,
        },
      },
      env,
    );
    loginIntent?.adopt();
    return { terminal: terminalName(terminal) };
  };
  return protect ? protect(handoff) : handoff();
}
