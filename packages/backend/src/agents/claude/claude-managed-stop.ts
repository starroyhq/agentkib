import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { combineEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import {
  issueProcessStop,
  processStopEntered,
  processStopRefused,
  type ProcessStopPermit,
} from "../../native-process";
import type { ClaudeRunnerState } from "./claude-managed-runner";
import { ClaudeUndispatchedError, ClaudeWorkerSourceRefused } from "./claude-runner-errors";
import { claudeInputWrite, type ClaudeInputWrite } from "./claude-send-trace";

export type ClaudeStopHandoff = ProcessStopPermit;
type InterruptBoundary = (() => void) | ClaudeInputWrite;

class ClaudeRestartNotStarted extends ClaudeUndispatchedError {
  constructor() {
    super("worker-restart-not-ready");
  }
}

export function requireClaudeRetirement(retired: boolean | null): void {
  if (retired !== true) throw new ClaudeRestartNotStarted();
}

export function reserveClaudeRestartHandoff(source: EffectSourceCheck) {
  const handoff = issueProcessStop(source);
  return {
    handoff,
    unknownAfter(dispatch: boolean, error: unknown) {
      return (
        dispatch &&
        !processStopRefused(handoff) &&
        !(!processStopEntered(handoff) && error instanceof ClaudeRestartNotStarted)
      );
    },
  };
}

export async function stopClaudeManagedTurn(
  state: ClaudeRunnerState,
  turnId: string,
  options: {
    assertTarget: () => void;
    stage?: () => void;
    source?: EffectSourceCheck;
    interrupt: (write: InterruptBoundary) => Promise<boolean>;
    terminate: (handoff?: ClaudeStopHandoff) => Promise<void>;
  },
): Promise<"interrupted" | "terminated" | false> {
  let marked = false;
  let handedOff = false;
  const target = () => {
    options.assertTarget();
    state.assertCanStop(turnId, state.revision);
  };
  const prepare = () => {
    target();
    if (marked) return;
    options.stage?.();
    marked = true;
  };
  const startedInterrupt = () => {
    handedOff = true;
    state.beginInterrupt(turnId, state.revision);
  };
  const source = options.source && combineEffectSources(options.source, target);
  // An interrupt ends just this turn while the process continues its background work.
  const interrupted =
    state.backgroundTasksEnabled &&
    (await options.interrupt(
      source
        ? claudeInputWrite(prepare, source, startedInterrupt)
        : () => {
            prepare();
            startedInterrupt();
          },
    ));
  if (state.turnId !== turnId) return false;
  if (interrupted || state.terminalResult?.turnId === turnId || state.status === "idle")
    return handedOff && state.lastOutcome === "cancelled" ? "interrupted" : false;

  if (!source) {
    prepare();
    await options.terminate();
    return "terminated";
  }
  const termination = issueProcessStop(source, prepare);
  try {
    await options.terminate(termination);
  } catch (error) {
    // A refusal of the new process stop cannot negate an interrupt already handed off.
    if (handedOff && error instanceof ClaudeWorkerSourceRefused)
      throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    throw error;
  }
  return processStopEntered(termination) ? "terminated" : false;
}

export async function interruptClaudeManagedTurn(
  timeout: number,
  send: () => Promise<Record<string, unknown>>,
  onEnded: (callback?: () => void) => void,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const turnEnded = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeout);
    onEnded(() => resolve(true));
  });
  try {
    const acknowledgement = await send();
    // A CLI that keeps a message for later would start a turn of it after this one.
    if (Array.isArray(acknowledgement.still_queued) && acknowledgement.still_queued.length)
      return false;
    return await turnEnded;
  } catch (error) {
    if (error instanceof ClaudeWorkerSourceRefused) throw error;
    return false;
  } finally {
    clearTimeout(timer);
    // An in-flight result after a slow interrupt still ends the turn as cancelled.
    onEnded(undefined);
  }
}
