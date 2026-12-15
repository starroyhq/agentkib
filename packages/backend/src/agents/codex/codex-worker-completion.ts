import { nativeEndClock } from "../../sessions/event-clock";
import type { LaneObserver } from "../../sessions/lane-observer";
import type { EndedTurn } from "./codex-external-turns";
import type { AppliedEvent, ManagedCodexEventBridge } from "./managed-codex-event-bridge";
import type { ManagedCodexState } from "./managed-codex-state";
import { codexObservedTurnOutcome, codexTurnMeta } from "./codex-turn-end";

const QUIET_MS = 20_000;

type QuietWorker = {
  turnId: string;
  progress: string;
  nextCheck: number;
  checking?: Promise<void>;
};
const quietWorkers = new WeakMap<ManagedCodexEventBridge, QuietWorker>();

type LaneHost = { observeLane(notify: (observer: LaneObserver) => void): void };

export function codexTerminalOwner(host: LaneHost, sessionId: string) {
  let owner: LaneObserver | string | undefined;
  host.observeLane((observer) => {
    owner = observer.terminalOwner ? observer.terminalOwner(sessionId) : observer;
  });
  return owner;
}

export function notifyCodexCompletion(
  host: LaneHost,
  state: ManagedCodexState,
  turn: Record<string, unknown>,
  result: AppliedEvent,
) {
  const sessionId = state.record.id;
  const outcome = codexObservedTurnOutcome(turn, state.limitedTurn?.turnId);
  const ended = [
    sessionId,
    String(turn.id),
    outcome === "aborted" ? "cancelled" : (outcome ?? "ended"),
    codexTurnMeta(turn)?.duration_ms ?? null,
  ] as const;
  // The persisted reply may not have reached the rollout yet.
  host.observeLane((observer) => {
    const clock = result.terminalClock;
    if (clock && clock.turnId === turn.id && clock.outcome === ended[2])
      observer.turnEnded(...ended, undefined, result.turnReply, undefined, undefined, clock);
    else if (result.turnReply === undefined) observer.turnEnded(...ended);
    else observer.turnEnded(...ended, undefined, result.turnReply);
  });
}

/** Verify a native terminal record through the bounded rollout reader. */
export async function verifyCodexWorkerCompletion(
  bridge: ManagedCodexEventBridge,
  current: () => boolean,
  endedTurns: (nativeId: string) => Promise<EndedTurn[]>,
): Promise<void> {
  const { nativeId, turnId } = bridge.state;
  if (!bridge.session.connected || !nativeId || !turnId || !current()) return;
  const owner = bridge.terminalOwner();
  const matches = (await endedTurns(nativeId)).filter((turn) => turn.turnId === turnId);
  const ended = matches[0];
  if (!ended?.endedAt || ended.superseded) return;
  const completedAt = Date.parse(ended.endedAt);
  if (!Number.isFinite(completedAt)) return;
  const startedAt = ended.startedAt === null ? Number.NaN : Date.parse(ended.startedAt);
  // The rollout's explicit task_complete / turn_aborted line, before the bridge
  // converts it to seconds and drops an inconsistent duration.
  const clock =
    owner &&
    owner === bridge.terminalOwner() &&
    matches.every(
      (turn) =>
        !turn.clockConflict &&
        !turn.superseded &&
        turn.outcome === ended.outcome &&
        turn.endedAt === ended.endedAt &&
        turn.startedAt === ended.startedAt,
    )
      ? nativeEndClock(
          turnId,
          ended.outcome,
          completedAt,
          ended.startedAt === null ? null : startedAt,
          "milliseconds",
        )
      : undefined;
  await bridge.acceptVerifiedCompletion(
    nativeId,
    {
      id: turnId,
      status: ended.outcome === "cancelled" ? "interrupted" : ended.outcome,
      completedAt: completedAt / 1000,
      ...(completedAt >= startedAt && { durationMs: completedAt - startedAt }),
    },
    current,
    {
      replyText: ended.replyText,
      clock,
      startedAtMs: ended.startedAt === null ? undefined : startedAt,
    },
  );
}

/** Unattended observation never starts, interrupts or resumes a native process. */
export async function workerCompletionSnapshot(
  bridge: ManagedCodexEventBridge,
  runtimeBootId: string,
  current: () => boolean,
  endedTurns: (nativeId: string) => Promise<EndedTurn[]>,
  now = performance.now(),
) {
  const { state } = bridge;
  const observation = state.workerObservation();
  const progress = "workerProgress" in observation ? observation.workerProgress : undefined;
  const { turnId } = state;
  if (state.status !== "running" || !turnId || typeof progress !== "string") {
    quietWorkers.delete(bridge);
  } else {
    const previous = quietWorkers.get(bridge);
    if (!previous || previous.turnId !== turnId || previous.progress !== progress) {
      quietWorkers.set(bridge, {
        turnId,
        progress,
        nextCheck: now + QUIET_MS,
      });
    } else if (previous.checking) {
      await previous.checking;
    } else if (now >= previous.nextCheck) {
      previous.nextCheck = now + QUIET_MS;
      previous.checking = verifyCodexWorkerCompletion(bridge, current, endedTurns).finally(() => {
        previous.checking = undefined;
      });
      await previous.checking;
    }
  }
  return { ...state.snapshot(runtimeBootId, false), ...state.workerObservation() };
}
