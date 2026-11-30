import { lstatSync, type BigIntStats } from "node:fs";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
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

/** Display evidence for native resume. It never becomes a launch selection. */
export class ClaudeHandoverModelObservation {
  #reads = new Map<string, { turnId: string; version: BigIntStats; pending?: Promise<void> }>();

  constructor(
    private readonly transcriptFor: (record: ClaudeRecord) => string,
    private readonly load: (id: string) => ClaudeRecord | null,
    private readonly confirm: (id: string, model: string) => boolean,
    private readonly publish: (id: string) => void,
  ) {}

  observe(record: ClaudeRecord | null, host: ClaudeHostState): Promise<void> | undefined {
    if (!record || host.nativeHandoverModel !== null || host.settings.model) return;
    const turnId = completedTurn(record);
    if (!turnId) return;
    const { id, nativeId } = record;
    let transcript: string;
    let version: BigIntStats;
    try {
      transcript = this.transcriptFor(record);
      version = lstatSync(transcript, { bigint: true });
      if (!version.isFile()) return;
    } catch {
      return;
    }
    const previous = this.#reads.get(id);
    if (previous?.turnId === turnId && sameClaudeTranscript(previous.version, version))
      return previous.pending;

    const attempt: { turnId: string; version: BigIntStats; pending?: Promise<void> } = {
      turnId,
      version,
    };
    attempt.pending = readClaudeManagedCompletionModel(transcript, nativeId, turnId)
      .then((proof) => {
        if (!proof || !sameClaudeTranscript(version, proof.version)) return;
        const current = this.load(id);
        if (
          completedTurn(current) !== turnId ||
          current?.nativeId !== nativeId ||
          current.workspaceId !== record.workspaceId ||
          current.workspace !== record.workspace ||
          current.terminalHandoverAt !== record.terminalHandoverAt ||
          current.terminalHandoverInstanceId !== record.terminalHandoverInstanceId ||
          this.transcriptFor(current) !== transcript ||
          !sameClaudeTranscript(proof.version, lstatSync(transcript, { bigint: true }))
        )
          return;
        if (this.confirm(id, proof.model)) this.publish(id);
      })
      .catch(() => undefined)
      .finally(() => delete attempt.pending);
    this.#reads.delete(id);
    if (this.#reads.size >= 64) this.#reads.delete(this.#reads.keys().next().value!);
    // A failed proof is retried only when this turn's native transcript changes.
    this.#reads.set(id, attempt);
    return attempt.pending;
  }
}
