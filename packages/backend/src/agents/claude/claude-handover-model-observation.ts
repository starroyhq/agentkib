import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldHeaderScan } from "node:timers/promises";
import { lexicalPathIdentity } from "../../paths";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import { SESSION_LOG_BLOCK_BYTES, type SessionLogSnapshot } from "../../session-log-reader";
import {
  verifyClaudeManagedCompletionModel,
  withClaudeModelReadDeadline,
} from "./claude-terminal-turn-evidence";
import { sameClaudeTranscript } from "./claude-transcript-proof";

function completedTurn(record: ClaudeRecord | null) {
  if (!record?.terminalHandover || record.released || record.snapshot.status !== "idle") return;
  const { terminalResult, turnId } = record.snapshot;
  if (
    typeof turnId === "string" &&
    terminalResult &&
    typeof terminalResult === "object" &&
    "turnId" in terminalResult &&
    terminalResult.turnId === turnId &&
    "success" in terminalResult &&
    terminalResult.success === true
  )
    return turnId;
}

function recordBinding(record: ClaudeRecord) {
  return JSON.stringify([
    record.nativeId,
    record.home,
    record.workspaceId,
    record.workspace,
    record.registeredWorkspace,
    record.createdAt,
    record.terminalHandoverAt,
    record.terminalHandoverInstanceId,
    record.terminalHandoverLeaseId,
    record.terminalHandoverTranscript,
  ]);
}

async function isNativeTranscriptPath(
  record: ClaudeRecord,
  transcript: string,
  checkBudget: () => void,
) {
  const projects = path.join(record.home, "projects");
  const relative = path.relative(projects, transcript);
  const parts = relative.split(path.sep);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    parts[0] === ".." ||
    path.basename(transcript).toLowerCase() !== `${record.nativeId.toLowerCase()}.jsonl`
  )
    return false;
  const root = await realpath(projects);
  checkBudget();
  const file = await realpath(transcript);
  checkBudget();
  return lexicalPathIdentity(path.resolve(root, relative)) === lexicalPathIdentity(file);
}

async function verifiedHeader(
  record: ClaudeRecord,
  log: SessionLogSnapshot,
  version: BigIntStats,
  checkBudget: () => void,
) {
  // Match mutation admission's header limit without a single large read.
  const header = Buffer.allocUnsafe(Math.min(Number(version.size), 256 * 1024));
  let filled = 0;
  while (filled < header.length) {
    checkBudget();
    const length = Math.min(SESSION_LOG_BLOCK_BYTES, header.length - filled);
    const { bytesRead } = await log.readCurrent(header, filled, length, filled);
    checkBudget();
    if (!bytesRead) break;
    filled += bytesRead;
  }
  const bytes = header.subarray(0, filled);
  const sessionIdKey = Buffer.from('"sessionId"');
  const nativeId = record.nativeId.toLowerCase();
  let offset = 0;
  let batchStart = 0;
  let batchRows = 0;
  while (offset < bytes.length) {
    const start = offset;
    const newline = bytes.indexOf(0x0a, start);
    // An unterminated line is complete only at the end of the file.
    if (newline === -1 && filled < Number(version.size)) return;
    const end = newline === -1 ? bytes.length : newline;
    offset = end + 1;
    if (batchRows && (batchRows >= 512 || offset - batchStart > SESSION_LOG_BLOCK_BYTES)) {
      await yieldHeaderScan();
      checkBudget();
      batchRows = 0;
      batchStart = start;
    }
    batchRows++;
    if (start === end) continue;
    const line = bytes.subarray(start, end);
    // A JSON escape can spell the key too. Still parse those rows, regardless of type,
    // since their session or working directory may disprove this identity.
    if (!line.includes(sessionIdKey) && !line.includes(0x5c)) continue;
    let row: Record<string, unknown> | null;
    try {
      row = JSON.parse(line.toString("utf8"));
    } catch {
      continue;
    }
    if (typeof row?.sessionId !== "string") continue;
    if (row.sessionId.toLowerCase() !== nativeId || row.isSidechain === true) return;
    if (typeof row.cwd === "string" && path.isAbsolute(row.cwd)) {
      const matches =
        lexicalPathIdentity(await realpath(row.cwd)) === lexicalPathIdentity(record.workspace);
      checkBudget();
      return matches;
    }
  }
}

const RETRY_DELAYS_MS = [250, 1_000, 3_000];
const RETRY_COOLDOWN_MS = 30_000;
const MAX_OBSERVATIONS = 8;
const MAX_NEGATIVE_VERSIONS = 64;
const MAX_COOLDOWNS = 64;

type ObservationTarget = {
  key: string;
  binding: string;
  record: ClaudeRecord;
  transcript: string;
  generation: number;
  turnId: string;
};

type Observation = ObservationTarget & {
  failures: number;
  attempt?: Promise<boolean>;
  timer?: ReturnType<typeof setTimeout>;
  pending?: ObservationTarget;
};

/** Display evidence for native resume. It never becomes a launch selection. */
export class ClaudeHandoverModelObservation {
  #work = new Map<string, Observation>();
  #versions = new Map<string, BigIntStats>();
  #cooldowns = new Map<string, number>();
  #closed = false;

  constructor(
    private readonly load: (id: string) => ClaudeRecord | null,
    private readonly confirm: (
      id: string,
      generation: number,
      turnId: string,
      model: string,
    ) => boolean,
    private readonly publish: (id: string) => void,
  ) {}

  close() {
    this.#closed = true;
    for (const work of this.#work.values()) clearTimeout(work.timer);
    this.#work.clear();
    this.#versions.clear();
    this.#cooldowns.clear();
  }

  observe(record: ClaudeRecord | null, host: ClaudeHostState): Promise<boolean> | undefined {
    const policy = host.nativeHandoverModel;
    const turnId = completedTurn(record);
    if (
      this.#closed ||
      !record?.terminalHandoverTranscript ||
      !turnId ||
      !policy ||
      host.settings.model ||
      turnId === policy.baselineTurnId ||
      turnId === policy.evidence?.turnId
    )
      return;
    const binding = recordBinding(record);
    const key = JSON.stringify([record.id, binding, policy.generation, turnId]);
    const previous = this.#work.get(record.id);
    if (previous?.key === key) return previous.attempt;
    if (Date.now() < (this.#cooldowns.get(key) ?? 0)) return;
    this.#cooldowns.delete(key);
    const target: ObservationTarget = {
      key,
      binding,
      record,
      transcript: record.terminalHandoverTranscript,
      generation: policy.generation,
      turnId,
    };
    // Keep one physical read per session, even if an expired filesystem call is still draining.
    // Another turn only replaces the queued target, so a burst cannot grow the waiting set.
    if (previous?.attempt) {
      previous.pending = target;
      return;
    }
    if (previous) clearTimeout(previous.timer);
    else if (this.#work.size >= MAX_OBSERVATIONS) return;
    return this.#begin(target);
  }

  #begin(target: ObservationTarget): Promise<boolean> {
    const work: Observation = { ...target, failures: 0 };
    this.#work.set(target.record.id, work);
    return this.#start(work);
  }

  #current({ record, turnId, binding }: ObservationTarget): boolean {
    try {
      const current = this.load(record.id);
      return !!current && completedTurn(current) === turnId && recordBinding(current) === binding;
    } catch {
      return false;
    }
  }

  #start(work: Observation): Promise<boolean> {
    const { record, key, generation, turnId } = work;
    let drained: Promise<void> | undefined;
    let reading = true;
    let conclusive = false;
    const finish = () => {
      if (this.#work.get(record.id) !== work) return;
      delete work.attempt;
      if (work.pending) {
        this.#work.delete(record.id);
        if (this.#current(work.pending)) void this.#begin(work.pending);
        return;
      }
      if (conclusive || !this.#current(work)) {
        this.#work.delete(record.id);
        return;
      }
      const delay = RETRY_DELAYS_MS[work.failures++];
      if (delay === undefined) {
        // Continue only on demand after the burst, without occupying a physical read slot.
        this.#work.delete(record.id);
        if (this.#cooldowns.size >= MAX_COOLDOWNS)
          this.#cooldowns.delete(this.#cooldowns.keys().next().value!);
        this.#cooldowns.set(key, Date.now() + RETRY_COOLDOWN_MS);
        return;
      }
      work.timer = setTimeout(() => {
        delete work.timer;
        if (this.#current(work)) void this.#start(work);
        else this.#work.delete(record.id);
      }, delay);
      work.timer.unref();
    };
    const attempt = withClaudeModelReadDeadline((checkBudget) => {
      const io = this.#read(work, checkBudget);
      drained = io.then(
        () => {
          reading = false;
        },
        () => {
          reading = false;
        },
      );
      return io;
    })
      .catch(() => undefined)
      .then((proof) => {
        if (!proof || work.pending || this.#work.get(record.id) !== work) return false;
        conclusive = true;
        if (!this.#current(work)) return false;
        if (!proof.model) {
          this.#versions.delete(key);
          if (this.#versions.size >= MAX_NEGATIVE_VERSIONS)
            this.#versions.delete(this.#versions.keys().next().value!);
          this.#versions.set(key, proof.version);
          return false;
        }
        if (!this.confirm(record.id, generation, turnId, proof.model)) return false;
        this.publish(record.id);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (reading) void drained?.then(finish);
        else finish();
      });
    work.attempt = attempt;
    return attempt;
  }

  async #read({ record, transcript, key, turnId }: ObservationTarget, checkBudget: () => void) {
    const version = await lstat(transcript, { bigint: true });
    checkBudget();
    if (!version.isFile()) return;
    const previous = this.#versions.get(key);
    if (previous && sameClaudeTranscript(previous, version)) return { version, model: undefined };

    const source = await isNativeTranscriptPath(record, transcript, checkBudget);
    checkBudget();
    if (!source) return;
    const proof = await verifyClaudeManagedCompletionModel(
      transcript,
      record.nativeId,
      turnId,
      checkBudget,
      (log, opened, checkBudget) =>
        sameClaudeTranscript(version, opened)
          ? verifiedHeader(record, log, opened, checkBudget)
          : Promise.resolve(false),
    );
    checkBudget();
    if (!proof || !sameClaudeTranscript(version, proof.version)) return;
    const stillSource = await isNativeTranscriptPath(record, transcript, checkBudget);
    checkBudget();
    if (!stillSource) return;
    const current = await lstat(transcript, { bigint: true });
    checkBudget();
    if (sameClaudeTranscript(version, current)) return proof;
  }
}
