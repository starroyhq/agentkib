import { statSync } from "node:fs";
import { resolveCommand, resolveCommands } from "../../command-resolution";
import { CommandTimeoutError, type Commands } from "../../commands";
import { versionAtLeast } from "../../native-version";
import { isTaskCancellation } from "../../task-executor";

/** The oldest Claude Code managed sessions run. */
export const CLAUDE_MANAGED_MINIMUM = "2.1.263";

/** True for `X.Y.Z (Claude Code)` at or above `minimum`; anything else, including a malformed value, is false. */
export function supportsClaudeVersion(value: string, minimum = CLAUDE_MANAGED_MINIMUM): boolean {
  const match = /^(\d+\.\d+\.\d+) \(Claude Code\)$/.exec(value);
  return match !== null && versionAtLeast(match[1]!, minimum);
}

/**
 * The highest Claude Code version managed sessions were checked against (QA recording). It is
 * only used to explain a failure and to log once; it never gates anything. The gates above stay
 * lower bounds. 2.1.299: checked with the real CLI on 2026-10-14 (qa/claude-live-acceptance-2026-10-14.md).
 */
export const CLAUDE_MANAGED_VERIFIED_THROUGH = "2.1.299";

/**
 * From this version on, managed sessions may do background work (Bash commands, Monitors and
 * sub-agents). The frames that report it and the turns the CLI starts by itself were captured
 * with 2.1.263, 2.1.299 and 2.1.322 (qa/claude-background-tasks-probe-2026-11-13.md); 2.1.263
 * does not yet say in `system/status` which message's turn starts (`user_message_uuids`).
 */
export const CLAUDE_BACKGROUND_TASKS_MINIMUM = "2.1.299";

/** True for a Claude Code version line that is newer than the version managed sessions were verified through. */
export function isNewerThanVerified(value: string | null | undefined): boolean {
  const match = /^(\d+\.\d+\.\d+) \(Claude Code\)$/.exec(value ?? "");
  return (
    match !== null &&
    match[1] !== CLAUDE_MANAGED_VERIFIED_THROUGH &&
    versionAtLeast(match[1]!, CLAUDE_MANAGED_VERIFIED_THROUGH)
  );
}

/**
 * Observe the version of the PATH installation, without applying a minimum version.
 */
export async function readClaudeVersion(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
): Promise<string | null> {
  const executable = resolveCommand("claude", environment);
  return executable ? (await claudeVersionOf(commands, executable, environment)).version : null;
}

function executableIdentity(executable: string): string | null {
  try {
    const { dev, ino, size, mtimeNs, mode } = statSync(executable, { bigint: true });
    return `${dev}:${ino}:${size}:${mtimeNs}:${mode}`;
  } catch {
    return null;
  }
}

const verifiedVersions = new WeakMap<
  Commands,
  Map<string, { identity: string; version: string }>
>();
const transientSpawn = new Set(["EAGAIN", "EMFILE", "ENFILE", "ETIMEDOUT"]);

type VersionObservation = { version: string | null; identity?: string; retryPending?: true };

async function claudeVersionOf(
  commands: Commands,
  executable: string,
  environment: NodeJS.ProcessEnv,
): Promise<VersionObservation> {
  const verified = verifiedVersions.get(commands) ?? new Map();
  verifiedVersions.set(commands, verified);
  const identity = executableIdentity(executable);
  const previous = verified.get(executable);
  const defer = (): VersionObservation => {
    const confirmed = verified.get(executable);
    return confirmed &&
      confirmed.identity === identity &&
      executableIdentity(executable) === identity
      ? { ...confirmed, retryPending: true }
      : { version: null, retryPending: true };
  };
  try {
    const output = await commands.run(executable, ["--version"], {
      env: environment,
      timeout: 5000,
      limit: 4096,
      strictOutput: true,
      allowFailure: true,
    });
    if (output.exitCode === null) return defer();
    const version = output.bytes.toString("utf8").trim();
    if (identity !== executableIdentity(executable)) return defer();
    if (identity !== null && output.success && supportsClaudeVersion(version, "0.0.0")) {
      if (!previous && verified.size >= 32) verified.delete(verified.keys().next().value!);
      verified.set(executable, { identity, version });
      return { version, identity };
    }
  } catch (error) {
    if (
      error instanceof CommandTimeoutError ||
      isTaskCancellation(error) ||
      transientSpawn.has((error as NodeJS.ErrnoException | null)?.code ?? "")
    )
      return defer();
  }
  if (verified.get(executable) === previous) verified.delete(executable);
  return { version: null };
}

export type ClaudeInstallation = {
  /** The CLI to run; with a reason, the first one found too old, or null. */
  executable: string | null;
  /** Its `X.Y.Z (Claude Code)` line. */
  version: string | null;
  reason: "claude-cli-unavailable" | "claude-cli-too-old" | null;
  retryPending?: true;
};

/**
 * The Claude Code managed sessions run: of the installs PATH and the usual places hold, PATH's
 * own first, the first at least `minimum`. An old one on PATH no longer hides a current one,
 * and a computer whose only Claude Code is too old says so instead of "not found".
 */
export async function readClaudeInstallation(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
  minimum = CLAUDE_MANAGED_MINIMUM,
): Promise<ClaudeInstallation> {
  return (await observeClaudeInstallation(commands, environment, minimum)).installation;
}

type InstallationObservation = { installation: ClaudeInstallation; identity?: string };

async function observeClaudeInstallation(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
  minimum: string,
): Promise<InstallationObservation> {
  let old: InstallationObservation | undefined;
  let pending = false;
  for (const executable of resolveCommands("claude", environment)) {
    const { version, identity, retryPending } = await claudeVersionOf(
      commands,
      executable,
      environment,
    );
    pending ||= retryPending === true;
    if (version === null) continue;
    const state = { executable, version, ...(retryPending && { retryPending }) };
    if (supportsClaudeVersion(version, minimum))
      return { installation: { ...state, reason: null }, identity };
    old ??= { installation: { ...state, reason: "claude-cli-too-old" }, identity };
  }
  return (
    old ?? {
      installation: {
        executable: null,
        version: null,
        reason: "claude-cli-unavailable",
        ...(pending && { retryPending: true }),
      },
    }
  );
}

export class ClaudeInstallationObserver {
  #flight?: Promise<string | null>;
  #identity?: string;
  current?: { at: number; value: string | null; installation: ClaudeInstallation };

  get unavailableSample(): number | undefined {
    const installation = this.current?.installation;
    if (installation?.reason === "claude-cli-unavailable" && !installation.retryPending)
      return this.current?.at;
  }

  /** Idle supervision only probes when a known installation changes or needs verification. */
  recheck(commands: Commands, environment: NodeJS.ProcessEnv): Promise<string | null> | undefined {
    const installation = this.current?.installation;
    if (
      installation &&
      (installation.reason === "claude-cli-unavailable" ||
        installation.retryPending ||
        this.#identityChanged(installation))
    )
      return this.read(commands, environment);
  }

  #identityChanged(installation: ClaudeInstallation): boolean {
    return (
      installation.executable !== null &&
      this.#identity !== executableIdentity(installation.executable)
    );
  }

  read(commands: Commands, environment: NodeJS.ProcessEnv): Promise<string | null> {
    const previous = this.current;
    const ttl = previous?.installation.retryPending ? 5_000 : 30_000;
    if (previous && Date.now() - previous.at < ttl && !this.#identityChanged(previous.installation))
      return Promise.resolve(previous.value);
    this.#flight ??= observeClaudeInstallation(commands, environment, CLAUDE_MANAGED_MINIMUM)
      .then(({ installation, identity }) => {
        const value = installation.reason === null ? installation.version : null;
        this.#identity = identity;
        this.current = { at: Date.now(), value, installation };
        return value;
      })
      .finally(() => {
        this.#flight = undefined;
      });
    return this.#flight;
  }
}
