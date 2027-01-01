import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  combineEffectSources,
  deliverEffect,
  EffectDelivery,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import type { ClaudeRunnerState } from "./claude-managed-runner";
import { ClaudeWorkerSourceRefused } from "./claude-runner-errors";
import { claudeInputWrite, type ClaudeInputWrite } from "./claude-send-trace";

export type ClaudeStopHandoff = (write: () => void) => void;
type InterruptBoundary = (() => void) | ClaudeInputWrite;

export function reserveClaudeRestartHandoff(source: EffectSourceCheck) {
  const delivery = new EffectDelivery();
  let refused = false;
  const handoff: ClaudeStopHandoff = (write) => {
    try {
      deliverEffect([source], write, [delivery]);
    } catch (error) {
      // A rejected permit never reaches the first signal; a signal error may be ambiguous.
      refused = delivery.pending;
      throw error;
    }
  };
  return {
    handoff,
    get refused() {
      return refused;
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
  const termination = new EffectDelivery();
  let terminated = false;
  await options.terminate((write) => {
    try {
      prepare();
      deliverEffect(
        [source],
        () => {
          terminated = true;
          write();
        },
        [termination],
      );
    } catch (error) {
      // A refusal of the new process stop cannot negate an interrupt already handed off.
      if (handedOff && error instanceof ClaudeWorkerSourceRefused)
        throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
      throw error;
    }
  });
  return terminated ? "terminated" : false;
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
