import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { Commands } from "../../commands";
import { stableJson } from "../../sessions/control-admission";
import {
  quitWorkBlocked,
  quitWorkReason,
  type NoteQuitWorkReason,
} from "../../sessions/quit-work-result";
import type { ClaudeSettings } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeManagedRunnerProcess, ClaudeRunnerSnapshot } from "./claude-managed-runner";
import type { QuitEvidence, QuitIdentity } from "./claude-quit-evidence";
import { ClaudeSessionOwnerProbe } from "./claude-session-owner";
import { observeClaudeQuitStop, observeClaudeQuitTurn } from "./claude-quit-transcript";

type RunningTurn = {
  record: ClaudeRecord;
  runner: ClaudeManagedRunnerProcess;
  pid: number;
  snapshot: ClaudeRunnerSnapshot;
  automatic?: Pick<QuitEvidence, "settingsKey" | "launch">;
};

export function automaticClaudeQuitSettings(
  runner: ClaudeManagedRunnerProcess,
  snapshot: ClaudeRunnerSnapshot,
  settings: ClaudeSettings,
): RunningTurn["automatic"] {
  const { settings: effective, settingsAcknowledged } = runner.optionsSnapshot;
  const model = snapshot.model ?? effective.model;
  if (!settingsAcknowledged || !model || !effective.permissionMode || !runner.canInterruptForQuit())
    return;
  return {
    settingsKey: stableJson(settings),
    launch: {
      model,
      permissionMode: effective.permissionMode,
      ...(effective.effort ? { effort: effective.effort } : {}),
    },
  };
}

export type ClaudeQuitObservation = {
  current: () => RunningTurn | undefined;
  verifyOwner: (turn: RunningTurn, probe?: ClaudeSessionOwnerProbe) => Promise<void>;
  transcript: (record: ClaudeRecord) => string;
  mark: (record: ClaudeRecord, turnId: string) => unknown;
};

export function collectClaudeQuitTurns(
  ids: Iterable<string>,
  current: (id: string) => RunningTurn | undefined,
) {
  const turns = [];
  for (const id of ids) {
    try {
      const turn = current(id);
      if (turn)
        turns.push({
          sessionId: id,
          agent: "claude-code",
          title: turn.record.title.slice(0, 512),
          turnId: turn.snapshot.turnId,
        });
    } catch {
      // A record that cannot verify its owner does not authorize a stop.
    }
  }
  return turns;
}

type Interruption = ClaudeQuitObservation & {
  environment: NodeJS.ProcessEnv;
  quitCommands: () => Commands | undefined;
  prepareStop: () => boolean;
  recordStop: () => Promise<void>;
  clearInterruption: () => void;
};

function sameTurn(previous: RunningTurn, current: RunningTurn | undefined): current is RunningTurn {
  return (
    !!current &&
    current.runner === previous.runner &&
    current.pid === previous.pid &&
    current.snapshot.turnId === previous.snapshot.turnId &&
    current.record.nativeId === previous.record.nativeId &&
    current.record.workspaceId === previous.record.workspaceId &&
    current.record.workspace === previous.record.workspace &&
    current.record.createdAt === previous.record.createdAt
  );
}

async function quitOwnershipFailure(
  sources: ClaudeQuitObservation,
  turn: RunningTurn,
  probe?: ClaudeSessionOwnerProbe,
) {
  try {
    await sources.verifyOwner(turn, probe);
  } catch (error) {
    return quitWorkReason(error) ?? REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable;
  }
}

async function beforeStop(sources: ClaudeQuitObservation, { record, snapshot }: RunningTurn) {
  try {
    const transcript = sources.transcript(record);
    const observation = await observeClaudeQuitTurn(
      transcript,
      record.nativeId,
      snapshot.turnId,
      sources.mark(record, snapshot.turnId),
      snapshot.pendingSteeringIds,
    );
    if (observation) return { transcript, observation };
  } catch {
    // An inaccessible transcript can only lead to a manual continuation.
  }
}

export async function inspectClaudeQuitCandidate(
  sources: ClaudeQuitObservation,
  note?: NoteQuitWorkReason,
): Promise<{ turnId: string; manualOnly?: true } | undefined> {
  try {
    const candidate = sources.current();
    if (!candidate) return;
    const ownerFailure = await quitOwnershipFailure(sources, candidate);
    const verified = sources.current();
    if (!sameTurn(candidate, verified)) return;
    const before = ownerFailure ? undefined : await beforeStop(sources, verified);
    const current = sources.current();
    if (!sameTurn(candidate, current)) return;
    const turnId = current.snapshot.turnId;
    return current.automatic && before?.observation.state === "open"
      ? { turnId }
      : quitWorkBlocked(
          { turnId, manualOnly: true as const },
          note,
          ownerFailure ?? REMOTE_ERROR_CODES.quitWorkCandidateUnavailable,
        );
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
    let ownerFailure;
    try {
      const probe = new ClaudeSessionOwnerProbe(commands, sources.environment);
      ownerFailure = await quitOwnershipFailure(sources, candidate, probe);
    } finally {
      commands.close();
    }
    const verified = sources.current();
    if (!sameTurn(candidate, verified)) return;
    // Retirement only touches the owned runner. An unverified external owner
    // prevents automatic continuation but does not prevent recording retirement.
    const before = ownerFailure ? undefined : await beforeStop(sources, verified);
    const current = sources.current();
    if (!sameTurn(candidate, current)) return;
    const { record, runner, snapshot } = current;
    const automatic = before?.observation.state === "open" ? current.automatic : undefined;
    let resumeQueue = false;
    const prepare = () => {
      resumeQueue = sources.prepareStop();
    };
    if (automatic) await runner.restartForDelegation(snapshot.revision, prepare);
    else await runner.stopForQuit(turnId, snapshot.revision, prepare);
    if (runner.hasWorker) return;
    const stopped = runner.snapshot();
    if (stopped.turnId !== turnId || stopped.lastOutcome !== "cancelled") return;
    const identity = {
      turnId,
      nativeId: record.nativeId,
      workspaceId: record.workspaceId,
      createdAt: record.createdAt,
    } satisfies QuitIdentity;
    // A finish observed while the runner was still active is conflicting evidence.
    // Only a finish newly observed while stopping can disqualify the interruption.
    const after =
      before && before.observation.state !== "finished"
        ? await observeClaudeQuitStop(
            before.transcript,
            record.nativeId,
            turnId,
            before.observation,
          )
        : undefined;
    const manual = {
      ...identity,
      manualOnly: true,
      reason: ownerFailure ?? REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
    };
    try {
      await sources.recordStop();
    } catch {
      return after?.state === "finished" ? undefined : manual;
    }
    if (after?.state === "finished") return;
    return automatic && after?.state === "open"
      ? ({
          ...identity,
          ...automatic,
          transcript: after.proof,
          resumeQueue,
        } satisfies QuitEvidence)
      : manual;
  } catch {
    // Ambiguous retirement, completion or identity can never authorize a new prompt.
    return undefined;
  } finally {
    sources.clearInterruption();
  }
}

export async function canResumeClaudeQuit(
  turnId: string,
  sources: {
    record: () => ClaudeRecord | undefined;
    verifyOwner: (record: ClaudeRecord) => Promise<void>;
    available: () => boolean;
    matchesTranscript: (record: ClaudeRecord) => Promise<boolean> | boolean;
  },
  note?: NoteQuitWorkReason,
): Promise<boolean> {
  try {
    const record = sources.record();
    if (record) {
      await sources.verifyOwner(record);
      const current = sources.record();
      if (
        current &&
        sources.available() &&
        current.snapshot.status === "idle" &&
        current.snapshot.lastOutcome === "cancelled" &&
        current.snapshot.turnId === turnId &&
        (await sources.matchesTranscript(current))
      )
        return true;
    }
  } catch (error) {
    return quitWorkBlocked(
      false,
      note,
      quitWorkReason(error) ?? REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
    );
  }
  return quitWorkBlocked(false, note, REMOTE_ERROR_CODES.quitWorkEvidenceChanged);
}
