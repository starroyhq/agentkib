import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { Writable } from "node:stream";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { createEffectPort, EffectNotEntered } from "../../managed/effect-port";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { ClaudeWorkerSourceRefused } from "./claude-runner-errors";
import { localRuntimeTraceActive, recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type { ClaudeSendRetireReason, ClaudeSendTimingTrace } from "../../local-runtime-trace";
import type { spawnClaudeRunner } from "./claude-runner-spawn";
import type { SupervisedClaudeChild } from "./claude-runner-supervisor";

type Stage = Exclude<
  keyof ClaudeSendTimingTrace,
  "kind" | "durationMs" | "spawned" | "retireReason"
>;
type SendTiming = {
  event: ClaudeSendTimingTrace;
  finished: boolean;
  endInitialize?: () => void;
};

const sendTiming = new AsyncLocalStorage<SendTiming>();
const finishInitialize = new WeakMap<SupervisedClaudeChild, () => void>();
const stop = () => undefined;

export function traceClaudeSend<T>(operation: unknown, send: () => Promise<T>): Promise<T> {
  if (operation !== "send" || !localRuntimeTraceActive()) return send();
  const timing: SendTiming = {
    finished: false,
    event: {
      kind: "claude-send-timing",
      durationMs: 0,
      spawned: false,
      retireReason: null,
      ownershipMs: 0,
      retireMs: 0,
      transcriptMs: 0,
      spawnMs: 0,
      initializeMs: 0,
      getSettingsMs: 0,
      stdinMs: 0,
      receiptMs: 0,
    },
  };
  const start = performance.now();
  return sendTiming.run(timing, async () => {
    try {
      return await send();
    } finally {
      timing.endInitialize?.();
      timing.finished = true;
      timing.event.durationMs = performance.now() - start;
      recordLocalRuntimeTrace(timing.event);
    }
  });
}

function startStage(stage: Stage, timing = sendTiming.getStore()): () => void {
  if (!timing || timing.finished) return stop;
  const start = performance.now();
  let ended = false;
  return () => {
    if (ended || timing.finished) return;
    ended = true;
    timing.event[stage] += performance.now() - start;
  };
}

export function measureClaudeSendStage<T>(stage: Stage, work: () => T): T {
  const end = startStage(stage);
  try {
    return work();
  } finally {
    end();
  }
}

export async function measureClaudeSendWait<T>(stage: Stage, work: () => Promise<T>): Promise<T> {
  const end = startStage(stage);
  if (end === stop) return work();
  try {
    return await work();
  } finally {
    end();
  }
}

export async function traceClaudeRetirement<T>(
  reason: ClaudeSendRetireReason,
  work: () => Promise<T>,
): Promise<T> {
  const timing = sendTiming.getStore();
  const result = await measureClaudeSendWait("retireMs", work);
  if (result !== false && result !== null && timing && !timing.finished)
    timing.event.retireReason = reason;
  return result;
}

export function traceClaudeSpawn(
  spawn: typeof spawnClaudeRunner,
  ...args: Parameters<typeof spawnClaudeRunner>
): SupervisedClaudeChild {
  const timing = sendTiming.getStore();
  if (!timing || timing.finished) return spawn(...args);
  const end = startStage("spawnMs", timing);
  let child: SupervisedClaudeChild;
  try {
    child = spawn(...args);
  } catch (error) {
    end();
    throw error;
  }
  const ready = () => {
    end();
    if (timing.finished) return;
    timing.event.spawned = Boolean(child.ready ? child.nativePid : child.pid);
    if (timing.event.spawned) {
      timing.endInitialize = startStage("initializeMs", timing);
      finishInitialize.set(child, timing.endInitialize);
    }
  };
  if (child.ready) void child.ready.then(ready, end);
  else ready();
  return child;
}

export function traceClaudeInitialized(child: SupervisedClaudeChild): void {
  finishInitialize.get(child)?.();
  finishInitialize.delete(child);
}

declare const inputIdentity: unique symbol;
export type ClaudeInputWrite = { readonly [inputIdentity]: true };
type InputAction = {
  prepare?: () => void;
  started: () => void;
  source?: EffectSourceCheck;
  entered: boolean;
};
const inputs = new WeakMap<ClaudeInputWrite, InputAction>();

export function claudeInputWrite(
  prepare: (() => void) | undefined,
  source: EffectSourceCheck | undefined,
  started: () => void,
): ClaudeInputWrite {
  const boundary = Object.freeze({}) as ClaudeInputWrite;
  inputs.set(boundary, { prepare, source, started, entered: false });
  return boundary;
}

export function prepareClaudeInput(
  beforeWrite: (() => void) | ClaudeInputWrite | undefined,
  submitsUserMessage: boolean,
): ClaudeInputWrite | undefined {
  if (typeof beforeWrite === "function" && !submitsUserMessage) {
    beforeWrite();
    return;
  }
  const boundary = typeof beforeWrite === "function" ? undefined : beforeWrite;
  const action = boundary && inputs.get(boundary);
  if ((submitsUserMessage || boundary) && (!action || action.entered))
    throw new ClaudeWorkerSourceRefused(REMOTE_ERROR_CODES.staleClaudeRevision);
  action?.prepare?.();
  return boundary;
}

declare const stdinIdentity: unique symbol;
type ClaudeStdin = { readonly [stdinIdentity]: true };
type StdinWriter = (
  data: Buffer,
  boundary: ClaudeInputWrite | undefined,
  ownsProcess: () => boolean,
) => Promise<void>;
const stdinWriters = new WeakMap<ClaudeStdin, StdinWriter>();

export function bindClaudeStdin(stdin: Writable): ClaudeStdin {
  type Frame = { data: Buffer; action?: InputAction };
  const port = createEffectPort<Frame, Promise<void>>(
    ({ data, action }) => ({ data: Buffer.from(data), action }),
    ({ data, action }) => {
      if (action) action.entered = true;
      return new Promise<void>((resolve, reject) => {
        try {
          stdin.write(data, (error) => (error ? reject(error) : resolve()));
        } finally {
          action?.started();
        }
      });
    },
  );
  const sink = Object.freeze({}) as ClaudeStdin;
  stdinWriters.set(sink, (data, boundary, ownsProcess) => {
    const action = boundary && inputs.get(boundary);
    const target = () => {
      if (!ownsProcess() || (boundary && (!action || action.entered)))
        throw new ClaudeWorkerSourceRefused(REMOTE_ERROR_CODES.staleClaudeRevision);
    };
    const ticket = port.seal({ data, action }, action?.source ? [action.source, target] : [target]);
    try {
      return port.enter(ticket);
    } catch (error) {
      throw error instanceof EffectNotEntered ? error.failure : error;
    }
  });
  return sink;
}

export function writeClaudeStdin(
  sink: ClaudeStdin,
  data: Buffer,
  submitsUserMessage: boolean,
  boundary: ClaudeInputWrite | undefined,
  ownsProcess: () => boolean,
): Promise<void> {
  const write = stdinWriters.get(sink);
  if (!write || (!boundary && submitsUserMessage))
    throw new ClaudeWorkerSourceRefused(REMOTE_ERROR_CODES.staleClaudeRevision);
  const submit = () => write(data, boundary, ownsProcess);
  return submitsUserMessage ? measureClaudeSendWait("stdinMs", submit) : submit();
}
