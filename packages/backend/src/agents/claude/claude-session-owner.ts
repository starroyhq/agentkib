import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Commands } from "../../commands";
import { resolveCommand } from "../../command-resolution";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type { ClaudeOwnerProbeFailure } from "../../local-runtime-trace";
import { currentTask } from "../../task-executor";
import { resolveClaudeConfig } from "./claude-config";
import { measureClaudeSendWait } from "./claude-send-trace";

export type ClaudeSessionOwnership =
  | { kind: "idle" }
  | { kind: "interactive" | "background"; pid: number; source: "agents" | "registry" | "ps" };

type Process = { group: number; start: string; command: string };
type ProcessIdentities = Map<number, Set<string>>;
/** A live PID's registry file, read once per observation; failures are judged per session. */
type RegistryEntry = { pid: number; value?: unknown; failure?: OwnershipUnavailable };
/** Read-only ownership sources, collected once and evaluated per session. */
export type ClaudeOwnerObservation = {
  readonly agents: unknown[] | null;
  readonly processes: ReadonlyMap<number, Process> | null;
  readonly processFailure?: OwnershipUnavailable;
  readonly registry: {
    readonly failure?: OwnershipUnavailable;
    readonly entries: readonly RegistryEntry[];
  };
};
/** Lets one maintenance tick evaluate all of its workers against a single observation. */
export type ClaudeOwnerObservationShare = {
  current?: Promise<ClaudeOwnerObservation>;
  preClaimSend?: true;
  supplement?: { signal: AbortSignal; deadline: number };
};
/** Each send can supplement its pre-claim observation at most once. */
export type ClaudeOwnershipRead = boolean | { supplement: boolean };
export type ClaudeForegroundProcess = { pid: number; start: string };

type QueueAppendRecord = {
  workspaceId: string;
  registeredWorkspace: string | null;
  workspace: string;
  home: string;
  nativeId: string;
  createdAt: string;
  released: boolean;
};

/** Display observations can be shared. A revision-relaxed write needs its own observation. */
export class ClaudeOwnershipCache {
  #reasons = new Map<string, { at: number; reason: string | null }>();
  #queueScopes = new Map<string, { identity: string; scope: string }>();
  #observation?: { at: number; share: ClaudeOwnerObservationShare };

  constructor(private readonly changed: () => void) {}

  get(id: string) {
    return this.#reasons.get(id);
  }

  entries() {
    return this.#reasons.entries();
  }

  set(id: string, observation: { at: number; reason: string | null }) {
    this.#reasons.set(id, observation);
    if (observation.reason !== null) this.invalidateQueue(id);
  }

  forget(id: string) {
    this.#reasons.delete(id);
    this.#observation = undefined;
  }

  invalidateQueue(id: string) {
    this.#queueScopes.delete(id);
  }

  freshObservation(): ClaudeOwnerObservationShare {
    const share: ClaudeOwnerObservationShare = {};
    this.#observation = { at: Date.now(), share };
    return share;
  }

  observation(maxAge: number) {
    const cached = this.#observation;
    return cached && Date.now() - cached.at < maxAge ? cached.share : this.freshObservation();
  }

  async reason(
    probe: ClaudeSessionOwnerProbe,
    id: string,
    nativeId: string,
    ownedPid: number | null,
    interval: number,
    fresh: ClaudeOwnershipRead = false,
  ): Promise<string | null> {
    const cached = this.get(id);
    if (!fresh && cached && Date.now() - cached.at < interval) return cached.reason;
    // Keep a send's provisional failure out of shared display observations.
    const send = typeof fresh === "object" ? fresh : undefined;
    const share: ClaudeOwnerObservationShare = send
      ? { preClaimSend: true }
      : fresh
        ? this.freshObservation()
        : this.observation(interval);
    const observedAt = send ? Date.now() : this.#observation!.at;
    let reason: string | null;
    try {
      const owner = await probe.check(nativeId, ownedPid, share).catch((error: unknown) => {
        if (!send?.supplement || !(error instanceof OwnershipUnavailable) || !error.temporary)
          throw error;
        send.supplement = false;
        return supplementClaudeOwnership(probe, nativeId, ownedPid);
      });
      reason =
        owner.kind === "idle"
          ? null
          : owner.kind === "background"
            ? "claude-background-session-running"
            : "claude-owner-busy";
    } catch {
      reason = "claude-owner-check-unavailable";
    }
    this.set(id, { at: observedAt, reason });
    if (cached?.reason !== reason) this.changed();
    return reason;
  }

  // A normal transition between managed turns keeps the same queue. An external owner,
  // a release or a change of attribution retires the binding.
  queueScope(id: string, record: QueueAppendRecord | null, live: Record<string, unknown>) {
    if (
      !record ||
      record.released ||
      live.ownershipReason ||
      live.executionLocation === "external"
    ) {
      this.invalidateQueue(id);
      return null;
    }
    if (live.status === "outcome-unknown" || !live.cliVersion) return null;
    const identity = JSON.stringify([
      record.workspaceId,
      record.registeredWorkspace,
      record.workspace,
      record.home,
      record.nativeId,
      record.createdAt,
    ]);
    const previous = this.#queueScopes.get(id);
    if (previous?.identity === identity) return previous.scope;
    const scope = randomBytes(32).toString("hex");
    this.#queueScopes.set(id, { identity, scope });
    return scope;
  }
}

export type ClaudeRegistryTurn = {
  nativeId: string;
  cwd: string;
  startedAt: string;
  pid: number;
};

class OwnershipUnavailable extends Error {
  constructor(
    readonly reason: ClaudeOwnerProbeFailure,
    readonly temporary = false,
  ) {
    super("claude-owner-check-unavailable");
  }
}

function isTemporaryOwnerIo(error: unknown): boolean {
  return ["EAGAIN", "EINTR", "EBUSY", "EMFILE", "ENFILE"].includes(
    (error as NodeJS.ErrnoException | undefined)?.code ?? "",
  );
}

function processTableUnavailable(error: unknown): OwnershipUnavailable {
  return error instanceof OwnershipUnavailable
    ? error
    : new OwnershipUnavailable("process-table-unavailable", isTemporaryOwnerIo(error));
}

function preferFailure(previous: OwnershipUnavailable | undefined, next: OwnershipUnavailable) {
  return !previous || previous.temporary ? next : previous;
}

function traceProbeFailure(error: OwnershipUnavailable, start: number, supplement: boolean) {
  recordLocalRuntimeTrace({
    kind: "claude-owner-probe",
    reason: error.reason,
    temporary: error.temporary,
    supplement,
    durationMs: performance.now() - start,
  });
}

async function supplementClaudeOwnership(
  probe: ClaudeSessionOwnerProbe,
  nativeId: string,
  ownedPid: number | null,
): Promise<ClaudeSessionOwnership> {
  // A healthy observation is usually a few hundred milliseconds. This allows one fresh
  // sample without spending another full command timeout on the send path.
  const task = currentTask();
  const budget = task?.remainingMs(350) ?? 350;
  const start = performance.now();
  const deadline = start + budget;
  const controller = new AbortController();
  const signal = task ? AbortSignal.any([controller.signal, task.signal]) : controller.signal;
  const timeout = new OwnershipUnavailable("supplement-timeout");
  const timer = setTimeout(() => controller.abort(timeout), budget);
  let stop = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try {
    return await Promise.race([
      cancelled,
      probe.check(nativeId, ownedPid, { supplement: { signal, deadline } }),
    ]);
  } catch (error) {
    if (error === timeout) traceProbeFailure(timeout, start, true);
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

function checkSupplementBudget(supplement?: ClaudeOwnerObservationShare["supplement"]) {
  supplement?.signal.throwIfAborted();
  if (supplement && performance.now() >= supplement.deadline)
    throw new OwnershipUnavailable("supplement-timeout");
}

const processTableTimedOut = (error: unknown) =>
  error instanceof Error && error.message === "/bin/ps command timed out";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const pidOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
const normalizedStart = (value: string) => value.trim().replace(/\s+/g, " ");
// Claude Code registers interactive | bg | daemon | daemon-worker; older fixtures say background.
const ownershipKind = (kind: unknown): "interactive" | "background" =>
  kind === "background" || kind === "bg" ? "background" : "interactive";

function hasPrintOption(words: readonly string[]): boolean {
  return words.some((word) => word === "--print" || word === "-p");
}

function namesSession(words: readonly string[], nativeId: string): boolean {
  return words.some(
    (word, index) =>
      word === `--resume=${nativeId}` ||
      word === `--session-id=${nativeId}` ||
      (["--resume", "-r", "--session-id"].includes(word) && words[index + 1] === nativeId),
  );
}

function identifiesPrintArgv(
  row: Process | undefined,
  nativeId: string,
  executable: string | null,
): boolean {
  if (!row) return false;
  const words = row.command.trim().split(/\s+/);
  return (
    namesSession(words, nativeId) &&
    hasPrintOption(words) &&
    claudeProcess(words, executable) === "claude"
  );
}

function identifiesSdkProcess(
  value: Record<string, unknown>,
  pid: number,
  row: Process | undefined,
): boolean {
  if (
    !row ||
    value.entrypoint !== "sdk-cli" ||
    value.pid !== pid ||
    value.pidDomain !== process.platform
  )
    return false;
  if (typeof value.procStart === "string") return normalizedStart(value.procStart) === row.start;
  // Compatibility: Current headless CLI rows omit the kernel birth time.
  // This fallback can block a write, but cannot grant terminal ownership or identify a fork.
  const birth = Date.parse(`${row.start} UTC`);
  return (
    value.procStart === undefined &&
    typeof value.startedAt === "number" &&
    value.startedAt >= birth &&
    value.startedAt < birth + 5_000
  );
}

function rememberIdentity(identities: ProcessIdentities, pid: number, sessionId: unknown): void {
  if (typeof sessionId !== "string" || !sessionId) return;
  const known = identities.get(pid) ?? new Set<string>();
  known.add(sessionId);
  identities.set(pid, known);
}

function readsForkSource(words: string[], nativeId: string, identities?: Set<string>): boolean {
  const forks = words.filter(
    (word) => word === "--fork-session" || word.startsWith("--fork-session="),
  );
  if (forks.length !== 1 || forks[0] !== "--fork-session" || identities?.size !== 1) return false;
  const values = (flags: string[]) =>
    words.flatMap((word, index) => {
      if (flags.includes(word)) return [words[index + 1] ?? ""];
      const flag = flags.find((flag) => word.startsWith(`${flag}=`));
      return flag ? [word.slice(flag.length + 1)] : [];
    });
  const resumes = values(["--resume", "-r"]);
  const targets = values(["--session-id"]);
  return (
    resumes.length === 1 &&
    resumes[0] === nativeId &&
    uuidPattern.test(nativeId) &&
    targets.length === 1 &&
    uuidPattern.test(targets[0]!) &&
    targets[0] !== nativeId &&
    identities.has(targets[0]!)
  );
}

/** ps flattens argv; only an executable/official Node entry can establish a CLI owner. */
function claudeProcess(
  words: string[],
  resolvedExecutable: string | null,
): "claude" | "other" | OwnershipUnavailable {
  const executable = words[0] ?? "";
  const name = path.posix.basename(executable);
  if (name === "claude") return "claude";
  if (["echo", "printf"].includes(name)) return "other";
  if (["sh", "bash", "zsh", "dash", "fish"].includes(name)) {
    // -c/-lc executes command text, while a script named Claude remains unverified.
    if (/^-[a-z]*c[a-z]*$/.test(words[1] ?? "")) return "other";
    return new OwnershipUnavailable("identity-unverified");
  }
  let temporary = false;
  if (path.isAbsolute(executable) && resolvedExecutable) {
    try {
      if (realpathSync(executable) === realpathSync(resolvedExecutable)) return "claude";
    } catch (error) {
      temporary = isTemporaryOwnerIo(error);
    }
  }
  if (name === "node" || name === "nodejs") {
    let index = 1;
    while (words[index]?.startsWith("-")) {
      const option = words[index]!;
      if (
        ["-e", "--eval", "-p", "--print"].some(
          (flag) => option === flag || option.startsWith(`${flag}=`),
        )
      )
        return "other";
      // Only self-contained runtime options keep the following word an unambiguous script.
      if (!/^--(?:max-old-space-size=\d+|no-warnings|enable-source-maps)$/.test(option))
        return new OwnershipUnavailable("identity-unverified");
      index++;
    }
    const entry = words[index] ?? "";
    if (entry.endsWith("/node_modules/@anthropic-ai/claude-code/cli.js")) return "claude";
    return new OwnershipUnavailable("identity-unverified");
  }
  // This is only called after exact session flags match. An older native executable or
  // unfamiliar launcher cannot prove the session is free merely by lacking the word Claude.
  return new OwnershipUnavailable("identity-unverified", temporary);
}

/**
 * Read-only observations. Startup checks never reuse one: every worker start must see current
 * external ownership. Only a maintenance tick shares one observation across its live workers.
 */
export class ClaudeSessionOwnerProbe {
  constructor(
    readonly commands: Commands,
    readonly environment: NodeJS.ProcessEnv,
  ) {}

  async check(
    nativeId: string,
    ownedPid: number | null = null,
    share?: ClaudeOwnerObservationShare,
  ): Promise<ClaudeSessionOwnership> {
    const start = performance.now();
    const supplement = share?.supplement;
    return measureClaudeSendWait("ownershipMs", async () => {
      try {
        const observation = await (share
          ? (share.current ??= this.observe(share))
          : this.observe());
        checkSupplementBudget(supplement);
        const result = this.#evaluate(observation, nativeId, ownedPid, undefined, supplement);
        checkSupplementBudget(supplement);
        return result;
      } catch (error) {
        if (error instanceof OwnershipUnavailable && error !== supplement?.signal.reason)
          traceProbeFailure(error, start, Boolean(supplement));
        throw error;
      }
    });
  }

  /** Positive native foreground identity, stricter than the owner-busy check. */
  async foregroundProcess(
    nativeId: string,
    share?: ClaudeOwnerObservationShare,
    managedPid: number | null = null,
    workspace?: string,
    refuseOtherOwners = false,
  ): Promise<ClaudeForegroundProcess | undefined> {
    const report = await (share ? (share.current ??= this.observe()) : this.observe());
    const owner = this.#evaluate(report, nativeId, managedPid);
    if (owner.kind !== "interactive") {
      if (refuseOtherOwners && owner.kind !== "idle") throw new Error("claude-owner-busy");
      return;
    }
    const processRow = report.processes?.get(owner.pid);
    if (!processRow) return;
    const foreground = report.registry.entries.some(
      ({ pid, value }) =>
        pid === owner.pid &&
        object(value) &&
        value.pid === pid &&
        value.pidDomain === process.platform &&
        value.sessionId === nativeId &&
        value.kind === "interactive" &&
        value.entrypoint !== "sdk-cli" &&
        (workspace === undefined || value.cwd === workspace) &&
        typeof value.procStart === "string" &&
        normalizedStart(value.procStart) === processRow.start,
    );
    if (!foreground) return;
    const other = this.#evaluate(
      report,
      nativeId,
      workspace === undefined ? owner.pid : managedPid,
      owner.pid,
    );
    if (other.kind !== "idle") {
      if (refuseOtherOwners) throw new Error("claude-owner-busy");
      return;
    }
    return { pid: owner.pid, start: processRow.start };
  }

  /** PID reuse ends the old ownership, but a new owner still needs a fresh session check. */
  async foregroundProcessExited(owner: ClaudeForegroundProcess): Promise<boolean> {
    let processes: Map<number, Process>;
    try {
      processes = await this.#processes();
    } catch (error) {
      throw processTableUnavailable(error);
    }
    return processes.get(owner.pid)?.start !== owner.start;
  }

  async observe(share?: ClaudeOwnerObservationShare): Promise<ClaudeOwnerObservation> {
    if (process.platform !== "darwin" && process.platform !== "linux")
      throw new Error("platform-unsupported");
    // Liveness must be newer than the agents observation: an earlier process snapshot can
    // omit a newly opened session and incorrectly discard positive ownership as a dead PID.
    const { supplement, preClaimSend } = share ?? {};
    const agents = await this.#agents(supplement?.signal).catch(() => null);
    checkSupplementBudget(supplement);
    let processes: ReadonlyMap<number, Process> | null = null;
    let processFailure: OwnershipUnavailable | undefined;
    try {
      processes = await this.#processes(supplement?.signal, !preClaimSend && !supplement);
    } catch (error) {
      processFailure =
        error instanceof OwnershipUnavailable
          ? error
          : processTableTimedOut(error)
            ? new OwnershipUnavailable("process-table-timeout", Boolean(preClaimSend))
            : new OwnershipUnavailable("process-table-unavailable", isTemporaryOwnerIo(error));
    }
    checkSupplementBudget(supplement);
    return {
      agents,
      processes,
      processFailure,
      registry: processes ? this.#registry(processes, supplement) : { entries: [] },
    };
  }

  /** Display only. A matching live process can report activity before its bridge is online. */
  async activeRegistryTurns(): Promise<ClaudeRegistryTurn[]> {
    if (process.platform !== "darwin" && process.platform !== "linux") return [];
    let processes: Map<number, Process>;
    try {
      processes = await this.#processes();
    } catch (error) {
      throw processTableUnavailable(error);
    }
    const registry = this.#registry(processes);
    if (registry.failure) return [];
    const turns: ClaudeRegistryTurn[] = [];
    for (const { pid, value } of registry.entries) {
      if (!object(value) || value.status !== "working") continue;
      const processRow = processes.get(pid);
      if (
        !processRow ||
        value.pid !== pid ||
        value.pidDomain !== process.platform ||
        typeof value.procStart !== "string" ||
        normalizedStart(value.procStart) !== processRow.start ||
        typeof value.sessionId !== "string" ||
        !uuidPattern.test(value.sessionId) ||
        typeof value.cwd !== "string" ||
        !path.isAbsolute(value.cwd) ||
        typeof value.statusUpdatedAt !== "number" ||
        !Number.isSafeInteger(value.statusUpdatedAt) ||
        value.statusUpdatedAt <= 0 ||
        value.statusUpdatedAt > Date.now() + 2_000
      )
        continue;
      turns.push({
        nativeId: value.sessionId.toLowerCase(),
        cwd: value.cwd,
        startedAt: new Date(value.statusUpdatedAt).toISOString(),
        pid,
      });
    }
    return turns;
  }

  #evaluate(
    observation: ClaudeOwnerObservation,
    nativeId: string,
    ownedPid: number | null,
    foregroundPid?: number,
    supplement?: ClaudeOwnerObservationShare["supplement"],
  ): ClaudeSessionOwnership {
    const { agents, processes } = observation;
    // The worker leads its own process group (detached spawn). A launcher shim can run the real
    // CLI as its child, which then registers a PID other than the one AgentKib spawned.
    const owned = (pid: number) =>
      pid === foregroundPid ||
      (ownedPid !== null && (pid === ownedPid || processes?.get(pid)?.group === ownedPid));
    let failure = observation.processFailure;
    const identities: ProcessIdentities = new Map();
    const resolvedExecutable = resolveCommand("claude", this.environment);

    for (const agent of agents ?? []) {
      checkSupplementBudget(supplement);
      if (!object(agent)) continue;
      const pid = pidOf(agent.pid);
      if (pid === null) {
        if (agent.sessionId === nativeId)
          failure = preferFailure(failure, new OwnershipUnavailable("identity-unverified"));
        continue;
      }
      if (owned(pid) || (processes && !processes.has(pid))) continue;
      rememberIdentity(identities, pid, agent.sessionId);
      if (agent.sessionId === nativeId) {
        const row = processes?.get(pid);
        const sdk =
          agent.entrypoint === "sdk-cli" ||
          identifiesPrintArgv(row, nativeId, resolvedExecutable) ||
          observation.registry.entries.some(
            (entry) =>
              entry.pid === pid &&
              object(entry.value) &&
              entry.value.sessionId === nativeId &&
              identifiesSdkProcess(entry.value, pid, row),
          );
        return {
          kind: sdk ? "background" : ownershipKind(agent.kind),
          pid,
          source: "agents",
        };
      }
    }

    if (processes) {
      const registry = this.#registryOwner(
        observation,
        nativeId,
        owned,
        identities,
        resolvedExecutable,
        supplement,
      );
      if (registry.owner) return registry.owner;
      if (registry.failure) failure = preferFailure(failure, registry.failure);
      for (const [pid, row] of processes) {
        checkSupplementBudget(supplement);
        if (owned(pid)) continue;
        const words = row.command.trim().split(/\s+/);
        if (!namesSession(words, nativeId)) continue;
        const executable = claudeProcess(words, resolvedExecutable);
        if (executable === "other") continue;
        if (executable instanceof OwnershipUnavailable) {
          failure = preferFailure(failure, executable);
          continue;
        }
        // ps flattens argv: fork-looking words may be user prompt text. Only a positive,
        // consistent agents/verified registry identity can prove this PID writes the child.
        if (!readsForkSource(words, nativeId, identities.get(pid)))
          return {
            kind: hasPrintOption(words) ? "background" : "interactive",
            pid,
            source: "ps",
          };
      }
    }
    // A successful but empty agents response cannot replace the retained process scan. Older
    // CLIs and sessions that have not registered yet may only be visible through `ps`.
    if (failure || !processes)
      throw failure ?? new OwnershipUnavailable("process-table-unavailable");
    return { kind: "idle" };
  }

  async #agents(signal?: AbortSignal): Promise<unknown[] | null> {
    const executable = resolveCommand("claude", this.environment);
    if (!executable) return null;
    const result = await this.commands.run(executable, ["agents", "--json"], {
      env: this.environment,
      timeout: 3000,
      limit: 2 * 1024 * 1024,
      strictOutput: true,
      allowFailure: true,
      signal,
    });
    if (!result.success || result.truncated) return null;
    try {
      const value: unknown = JSON.parse(result.bytes.toString("utf8"));
      return Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  async #processes(signal?: AbortSignal, retryTimeout = true): Promise<Map<number, Process>> {
    const read = () =>
      this.commands.run("/bin/ps", ["-axo", "pid=,pgid=,lstart=,command="], {
        env: { ...this.environment, TZ: "UTC", LC_ALL: "C", LANG: "C" },
        timeout: 3000,
        limit: 4 * 1024 * 1024,
        strictOutput: true,
        signal,
      });
    const result = await read().catch((error: unknown) => {
      // Display and existing last-writer checks keep their ps timeout retry. The pre-claim
      // send observation uses the single, shorter supplement to re-read all sources.
      if (!retryTimeout || !processTableTimedOut(error)) throw error;
      return read();
    });
    if (!result.success || result.truncated)
      throw new OwnershipUnavailable("process-table-invalid");
    const processes = new Map<number, Process>();
    for (const line of result.bytes.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const match =
        /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(
          line,
        );
      if (!match) throw new OwnershipUnavailable("process-table-invalid");
      const pid = pidOf(Number(match[1]));
      const group = Number(match[2]);
      if (pid === null || !Number.isSafeInteger(group))
        throw new OwnershipUnavailable("process-table-invalid");
      processes.set(pid, { group, start: normalizedStart(match[3]!), command: match[4]! });
    }
    return processes;
  }

  #registry(
    processes: ReadonlyMap<number, Process>,
    supplement?: ClaudeOwnerObservationShare["supplement"],
  ): ClaudeOwnerObservation["registry"] {
    const home = this.environment.HOME ?? homedir();
    const config = resolveClaudeConfig(this.environment, home);
    const unreadable = (error?: unknown) =>
      new OwnershipUnavailable("registry-unreadable", isTemporaryOwnerIo(error));
    if (config.invalid) return { failure: unreadable(), entries: [] };
    const directory = path.join(config.dir, "sessions");
    let names: string[];
    try {
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        return { failure: unreadable(), entries: [] };
      names = readdirSync(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        failure: code === "ENOENT" || code === "ENOTDIR" ? undefined : unreadable(error),
        entries: [],
      };
    }
    if (names.length > 4096) return { failure: unreadable(), entries: [] };
    const entries: RegistryEntry[] = [];
    for (const name of names) {
      checkSupplementBudget(supplement);
      if (!/^[1-9]\d*\.json$/.test(name)) continue;
      const pid = Number(name.slice(0, -5));
      if (!processes.has(pid)) continue;
      let fd: number | undefined;
      let closeFailure: OwnershipUnavailable | undefined;
      try {
        const file = path.join(directory, name);
        const stat = lstatSync(file);
        if (stat.isSymbolicLink()) continue;
        if (!stat.isFile() || stat.size > 64 * 1024) {
          entries.push({ pid, failure: unreadable() });
          continue;
        }
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.size > 64 * 1024) throw unreadable();
        if (opened.ino !== stat.ino || opened.dev !== stat.dev)
          throw new OwnershipUnavailable("registry-replaced", true);
        const bytes = Buffer.alloc(64 * 1024 + 1);
        let length = 0;
        while (length < bytes.length) {
          const size = readSync(fd, bytes, length, bytes.length - length, null);
          if (size === 0) break;
          length += size;
        }
        if (length > 64 * 1024) throw unreadable();
        entries.push({ pid, value: JSON.parse(bytes.subarray(0, length).toString("utf8")) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          entries.push({
            pid,
            failure: error instanceof OwnershipUnavailable ? error : unreadable(error),
          });
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch (error) {
            closeFailure = unreadable(error);
          }
        }
      }
      if (closeFailure) throw closeFailure;
    }
    return { entries };
  }

  #registryOwner(
    observation: ClaudeOwnerObservation,
    nativeId: string,
    owned: (pid: number) => boolean,
    identities: ProcessIdentities,
    executable: string | null,
    supplement?: ClaudeOwnerObservationShare["supplement"],
  ): { owner: ClaudeSessionOwnership | null; failure?: OwnershipUnavailable } {
    const { processes, registry } = observation;
    if (registry.failure || !processes) return { owner: null, failure: registry.failure };
    let failure: OwnershipUnavailable | undefined;
    for (const entry of registry.entries) {
      checkSupplementBudget(supplement);
      // Our own worker's record is skipped before its readability can matter, as it always was.
      if (owned(entry.pid)) continue;
      if (!object(entry.value)) {
        failure = preferFailure(
          failure,
          entry.failure ?? new OwnershipUnavailable("registry-unreadable"),
        );
        continue;
      }
      const value = entry.value;
      const relevant = value.sessionId === nativeId;
      if (typeof value.pidDomain === "string" && value.pidDomain !== process.platform) continue;
      const pid = pidOf(value.pid);
      if (relevant && identifiesSdkProcess(value, entry.pid, processes.get(entry.pid)))
        return { owner: { kind: "background", pid: entry.pid, source: "registry" }, failure };
      if (pid !== entry.pid || typeof value.procStart !== "string" || !value.procStart.trim()) {
        if (relevant)
          failure = preferFailure(failure, new OwnershipUnavailable("identity-unverified"));
        continue;
      }
      // CLI registry records use UTC lstart. Matching the birth time prevents a dead PID's
      // stale record from claiming an unrelated process after the OS reuses that PID.
      if (normalizedStart(value.procStart) !== processes.get(pid)!.start) continue;
      rememberIdentity(identities, pid, value.sessionId);
      if (!relevant) continue;
      return {
        owner: {
          kind: identifiesPrintArgv(processes.get(pid), nativeId, executable)
            ? "background"
            : ownershipKind(value.kind),
          pid,
          source: "registry",
        },
        failure,
      };
    }
    return { owner: null, failure };
  }
}
