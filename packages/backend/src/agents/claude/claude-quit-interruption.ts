import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { Commands } from "../../commands";
import {
  quitWorkBlocked,
  quitWorkReason,
  type NoteQuitWorkReason,
} from "../../sessions/quit-work-result";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeManagedRunnerProcess, ClaudeRunnerSnapshot } from "./claude-managed-runner";
import type { QuitEvidence } from "./claude-quit-evidence";
import { ClaudeSessionOwnerProbe } from "./claude-session-owner";
import { claudeWorkerHistoryHasOpenTurn } from "./claude-worker-turns";

type RunningTurn = {
  record: ClaudeRecord;
  runner: ClaudeManagedRunnerProcess;
  pid: number;
  snapshot: ClaudeRunnerSnapshot;
  settingsKey: string;
  launch: QuitEvidence["launch"];
};

export type ClaudeQuitObservation = {
  current: () => RunningTurn | undefined;
  verifyOwner: (turn: RunningTurn, probe?: ClaudeSessionOwnerProbe) => Promise<void>;
  transcript: (record: ClaudeRecord) => string;
};

type Interruption = ClaudeQuitObservation & {
  environment: NodeJS.ProcessEnv;
  quitCommands: () => Commands | undefined;
  prepareStop: () => boolean;
  recordStop: () => Promise<void>;
  fingerprint: (record: ClaudeRecord) => string;
  clearInterruption: () => void;
};

function historyOpen(sources: ClaudeQuitObservation, record: ClaudeRecord, turnId: string) {
  return claudeWorkerHistoryHasOpenTurn(sources.transcript(record), record.nativeId, turnId);
}

export async function inspectClaudeQuitCandidate(
  sources: ClaudeQuitObservation,
  note?: NoteQuitWorkReason,
): Promise<{ turnId: string } | undefined> {
  try {
    const candidate = sources.current();
    if (!candidate) return;
    await sources.verifyOwner(candidate);
    const current = sources.current();
    if (
      !current ||
      current.runner !== candidate.runner ||
      current.pid !== candidate.pid ||
      current.snapshot.turnId !== candidate.snapshot.turnId ||
      !historyOpen(sources, current.record, current.snapshot.turnId)
    )
      return;
    return { turnId: current.snapshot.turnId };
  } catch (error) {
    return quitWorkBlocked(
      undefined,
      note,
      quitWorkReason(error) ?? REMOTE_ERROR_CODES.quitWorkCandidateUnavailable,
    );
  }
}

export async function interruptClaudeForQuit(
  sources: Interruption,
  turnId: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const candidate = sources.current();
    if (!candidate || candidate.snapshot.turnId !== turnId) return;
    // Shutdown already closed the shared command supervisor as it drained pending RPCs.
    const commands = sources.quitCommands() ?? new Commands();
    try {
      const probe = new ClaudeSessionOwnerProbe(commands, sources.environment);
      await sources.verifyOwner(candidate, probe);
    } finally {
      commands.close();
    }
    const current = sources.current();
    if (
      !current ||
      current.runner !== candidate.runner ||
      current.pid !== candidate.pid ||
      current.snapshot.turnId !== turnId
    )
      return;
    const { record, runner, snapshot, launch, settingsKey } = current;
    if (!historyOpen(sources, record, turnId)) return;
    // Reuse the owned-process retirement, including its guards against native-only work.
    // The quit journal will report this interruption once, with the continuation outcome.
    let resumeQueue = false;
    await runner.restartForDelegation(snapshot.revision, () => {
      resumeQueue = sources.prepareStop();
    });
    if (runner.hasWorker) return;
    const stopped = runner.snapshot();
    if (stopped.turnId !== turnId || stopped.lastOutcome !== "cancelled") return;
    await sources.recordStop();
    // Claude can flush progress while stopping. The post-stop transcript must still prove
    // the same open turn, and its final fingerprint anchors the next boot's revalidation.
    const fingerprint = sources.fingerprint(record);
    if (!historyOpen(sources, record, turnId)) return;
    return {
      turnId,
      nativeId: record.nativeId,
      workspaceId: record.workspaceId,
      createdAt: record.createdAt,
      fingerprint,
      settingsKey,
      resumeQueue,
      launch,
    } satisfies QuitEvidence;
  } catch {
    // Ambiguous retirement, completion or identity can never authorize a new prompt.
    return undefined;
  } finally {
    sources.clearInterruption();
  }
}
