import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { lexicalPathIdentity } from "../../paths";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import { SESSION_LOG_BLOCK_BYTES, type SessionLogSnapshot } from "../../session-log-reader";
import { readClaudeManagedCompletionModel } from "./claude-terminal-turn-evidence";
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

async function isNativeTranscriptPath(record: ClaudeRecord, transcript: string) {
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
  const [root, file] = await Promise.all([realpath(projects), realpath(transcript)]);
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
  const lines = header.subarray(0, filled).toString("utf8").split("\n");
  if (filled < Number(version.size)) lines.pop();
  for (const line of lines) {
    let row: Record<string, unknown> | null;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row?.sessionId !== "string") continue;
    if (row.sessionId.toLowerCase() !== record.nativeId.toLowerCase() || row.isSidechain === true)
      return;
    if (typeof row.cwd === "string" && path.isAbsolute(row.cwd)) {
      const matches =
        lexicalPathIdentity(await realpath(row.cwd)) === lexicalPathIdentity(record.workspace);
      checkBudget();
      return matches;
    }
  }
}

/** Display evidence for native resume. It never becomes a launch selection. */
export class ClaudeHandoverModelObservation {
  #pending = new Map<string, Promise<boolean>>();
  #versions = new Map<string, BigIntStats>();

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

  observe(record: ClaudeRecord | null, host: ClaudeHostState): Promise<boolean> | undefined {
    const policy = host.nativeHandoverModel;
    const turnId = completedTurn(record);
    if (
      !record ||
      !turnId ||
      !policy ||
      host.settings.model ||
      turnId === policy.baselineTurnId ||
      turnId === policy.evidence?.turnId
    )
      return;
    const transcript = record.terminalHandoverTranscript;
    if (!transcript) return;
    const generation = policy.generation;
    const binding = recordBinding(record);
    const key = JSON.stringify([record.id, binding, generation, turnId]);
    const pending = this.#pending.get(key);
    if (pending) return pending;
    // Share even the metadata read across simultaneous live, settings and stream reads.
    const attempt = this.#observe(record, transcript, key, binding, generation, turnId)
      .catch(() => false)
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, attempt);
    return attempt;
  }

  async #observe(
    record: ClaudeRecord,
    transcript: string,
    key: string,
    binding: string,
    generation: number,
    turnId: string,
  ): Promise<boolean> {
    const { id, nativeId } = record;
    const version = await lstat(transcript, { bigint: true });
    if (!version.isFile()) return false;
    const previous = this.#versions.get(key);
    if (previous && sameClaudeTranscript(previous, version)) return false;

    // A negative proof is retried only when this turn's native transcript changes.
    this.#versions.delete(key);
    if (this.#versions.size >= 64) this.#versions.delete(this.#versions.keys().next().value!);
    this.#versions.set(key, version);
    if (!(await isNativeTranscriptPath(record, transcript))) return false;
    const proof = await readClaudeManagedCompletionModel(
      transcript,
      nativeId,
      turnId,
      (log, opened, checkBudget) =>
        sameClaudeTranscript(version, opened)
          ? verifiedHeader(record, log, opened, checkBudget)
          : Promise.resolve(false),
    );
    if (
      !proof ||
      !sameClaudeTranscript(version, proof.version) ||
      !(await isNativeTranscriptPath(record, transcript)) ||
      !sameClaudeTranscript(version, await lstat(transcript, { bigint: true }))
    )
      return false;
    const current = this.load(id);
    if (!current || completedTurn(current) !== turnId || recordBinding(current) !== binding)
      return false;
    if (!this.confirm(id, generation, turnId, proof.model)) return false;
    this.publish(id);
    return true;
  }
}
