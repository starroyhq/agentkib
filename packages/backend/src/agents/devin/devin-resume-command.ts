import { statSync } from "node:fs";
import path from "node:path";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { bindDevinLaunch } from "../acp/native-launch";
import { devinExecutable } from "./devin-executable";
import { DEVIN_NATIVE_ID } from "./devin-session-lock";

/** Every variable is a literal shell argument, including the bundled executable path. */
export function formatDevinResumeCommand(
  workspace: string,
  executable: string,
  nativeId: string,
  sessionsDirectory?: string,
  platform: NodeJS.Platform = process.platform,
) {
  if (!DEVIN_NATIVE_ID.test(nativeId) || nativeId.startsWith("-"))
    throw new Error(codes.unverifiedSessionIdentity);
  const powershell = platform === "win32";
  const paths = powershell ? path.win32 : path.posix;
  const directories = sessionsDirectory === undefined ? [] : [sessionsDirectory];
  if (
    [workspace, executable, ...directories].some(
      (value) => value.includes("\0") || !paths.isAbsolute(value),
    )
  )
    throw new Error(codes.sessionUnavailable);
  const quote = (value: string) =>
    powershell
      ? `'${value.replace(/['\u2018-\u201b]/gu, (delimiter) => delimiter + delimiter)}'`
      : `'${value.replaceAll("'", "'\\''")}'`;
  const sessionsAssignment =
    sessionsDirectory === undefined
      ? ""
      : powershell
        ? `$env:DEVIN_SESSIONS_DIR = ${quote(sessionsDirectory)}; `
        : `DEVIN_SESSIONS_DIR=${quote(sessionsDirectory)} `;
  const resume = `${quote(executable)} --resume ${quote(nativeId)}`;
  return {
    available: true as const,
    command: powershell
      ? `try { Set-Location -LiteralPath ${quote(workspace)} -ErrorAction Stop; ${sessionsAssignment}& ${resume} } catch { Write-Error $_ }`
      : `cd -- ${quote(workspace)} && ${sessionsAssignment}${resume}`,
    shell: powershell ? ("powershell" as const) : ("posix" as const),
    runOn: "host" as const,
  };
}

export function devinResumeCommand(
  workspace: string,
  nativeId: string,
  environment: NodeJS.ProcessEnv,
) {
  const executable = devinExecutable(environment);
  if (!executable) throw new Error(codes.devinCliUnavailable);
  try {
    if (!statSync(workspace).isDirectory()) throw new Error(codes.sessionUnavailable);
  } catch {
    throw new Error(codes.sessionUnavailable);
  }
  return formatDevinResumeCommand(
    workspace,
    bindDevinLaunch(executable).assertCurrent(),
    nativeId,
    environment.DEVIN_SESSIONS_DIR || undefined,
  );
}
