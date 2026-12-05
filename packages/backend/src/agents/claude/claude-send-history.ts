import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { stableJson } from "../../sessions/control-admission";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeSendClaims } from "./claude-send-claims";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import { traceClaudeAdmissionRefusal } from "./claude-control-trace";

export const CLAUDE_SEND_HISTORY_LIMIT = 64;
export const CLAUDE_SEND_SETTLE_MS = 4_000;

type Live = Record<string, unknown>;
type Sample = {
  revision: number;
  boot: unknown;
  executionMode?: unknown;
  binding: string;
  managed: boolean;
  owner?: unknown;
  source: unknown;
  workspace: unknown;
  settings: string;
  turn: string | null;
  turnActor?: string;
  settingsActor?: string;
  takeoverActor?: string;
};

type HistorySpan = Sample & { firstRevision: number };
type Timeline = { samples: HistorySpan[]; nextTurn?: { id: string; actor: string } };

type RevisionSource = Pick<Sample, "boot" | "executionMode">;

function sameRevisionSource(left: RevisionSource, right: RevisionSource) {
  return left.boot === right.boot && left.executionMode === right.executionMode;
}

function latestObservationInSource(samples: readonly HistorySpan[], source: RevisionSource) {
  for (let index = samples.length - 1; index >= 0; index--) {
    const observation = samples[index]!;
    if (sameRevisionSource(observation, source)) return observation;
  }
}

function revisionSourceStart(samples: readonly HistorySpan[], end: number) {
  const latest = samples[end - 1]!;
  let start = end - 1;
  while (start > 0 && sameRevisionSource(samples[start - 1]!, latest)) start--;
  return start;
}

function firstObservation(samples: readonly HistorySpan[], expected: number) {
  const current = samples.at(-1);
  let first = -1;
  let earlierSource = -1;
  let requiresExact = false;
  let end = samples.length;
  while (end > 0) {
    const start = revisionSourceStart(samples, end);
    const last = samples[end - 1]!;
    const overlapsEarlierSource =
      current &&
      expected !== current.revision &&
      last.boot === current.boot &&
      !sameRevisionSource(last, current);
    if (expected <= last.revision) {
      if (expected >= samples[start]!.firstRevision) {
        let index = start;
        while (samples[index]!.revision < expected) index++;
        const match = samples[index]!.firstRevision > expected ? index - 1 : index;
        if (first < 0) first = match;
        if (overlapsEarlierSource) earlierSource = match;
      } else if (overlapsEarlierSource) {
        requiresExact = true;
      }
    }
    end = start;
  }
  // A click carries no execution mode. When an earlier source can
  // explain it, check the intervening ownership and turn changes.
  if (earlierSource >= 0) return { first: earlierSource, requiresExact: false };
  return { first, requiresExact };
}

function lowerTerminalCheckpoint(previous: Sample, sample: Sample): boolean {
  return (
    previous.managed &&
    previous.boot === sample.boot &&
    sample.executionMode === "claude-follower" &&
    sample.revision < previous.revision
  );
}

function interactionPending(live: Live): boolean {
  return [live.approvals, live.questions].some((items) => Array.isArray(items) && items.length > 0);
}

export function claudeSendFacts(live: Live, record: ClaudeRecord | null, host: ClaudeHostState) {
  return {
    revision: Number(live.revision),
    boot: live.runtimeBootId,
    executionMode: live.executionMode,
    binding: stableJson([
      record?.nativeId ?? live.sourceSessionId,
      record?.workspaceId ?? live.workspaceId,
      record?.workspace,
      record?.registeredWorkspace,
      record?.home,
      record?.createdAt,
      record?.released,
      live.executionMode,
    ]),
    managed: record !== null && !record.released,
    owner: live.ownershipReason ?? null,
    source: record?.nativeId ?? live.sourceSessionId,
    workspace: record?.workspaceId ?? live.workspaceId,
    settings: stableJson(host.settings),
    turn:
      (typeof live.turnId === "string" && live.turnId) ||
      (typeof record?.snapshot?.turnId === "string" && record.snapshot.turnId) ||
      null,
  };
}

/** Only locally witnessed operations grant actor attribution. The client supplies no evidence. */
export class ClaudeSendHistory {
  #sessions = new Map<string, Timeline>();
  #deadlines = new WeakMap<Record<string, unknown>, number>();
  constructor(
    private readonly clock = {
      now: () => performance.now(),
      sleep: (ms: number) => sleep(ms),
      read: boundedClaudeSendRead,
    },
  ) {}

  #timeline(id: string): Timeline {
    const timeline = this.#sessions.get(id) ?? { samples: [] };
    this.#sessions.delete(id);
    this.#sessions.set(id, timeline);
    // Bound the total size too. An evicted session falls back to exact revision.
    if (this.#sessions.size > 512) this.#sessions.delete(this.#sessions.keys().next().value!);
    return timeline;
  }

  capture(
    id: string,
    live: Live,
    record: ClaudeRecord | null,
    host: ClaudeHostState,
    attribution?: Pick<Sample, "settingsActor" | "takeoverActor">,
  ) {
    this.observe(id, { ...claudeSendFacts(live, record, host), ...attribution }, live.turnOrigin);
    return live;
  }

  settings(
    id: string,
    live: Live,
    record: ClaudeRecord | null,
    host: ClaudeHostState,
    oldHostRevision: number,
    actor: string | undefined,
    native?: Live,
  ) {
    if (host.revision === oldHostRevision) return;
    const revision = native
      ? Number(native.revision) + host.revision
      : Number(live.revision) + host.revision - oldHostRevision;
    this.capture(id, { ...live, ...native, revision }, record, host, { settingsActor: actor });
  }

  terminal(
    id: string,
    source: {
      revision: number;
      turnId: string | null;
      target: { nativeId: string; workspaceId: string };
    },
    host: ClaudeHostState,
    boot: string,
  ) {
    this.capture(
      id,
      {
        revision: source.revision,
        turnId: source.turnId,
        sourceSessionId: source.target.nativeId,
        workspaceId: source.target.workspaceId,
        executionMode: "claude-follower",
        runtimeBootId: boot,
      },
      null,
      host,
    );
  }

  takeover(record: ClaudeRecord, host: ClaudeHostState, boot: string, actor?: string) {
    this.capture(
      record.id,
      {
        ...record.snapshot,
        runtimeBootId: boot,
        executionMode: "claude-managed",
        revision: Number(record.snapshot.revision) + host.revision,
      },
      record,
      host,
      { takeoverActor: actor },
    );
  }

  beforeWrite(
    id: string,
    input: Record<string, unknown>,
    snapshot: Live,
    record: ClaudeRecord | null,
    host: ClaudeHostState,
    authorize: () => void,
  ) {
    authorize();
    if (!record || record.released) throw new ClaudeUndispatchedError("binding-changed");
    // A provisional runner turn and its revision can be rolled back without
    // writing stdin. Check new binding and settings facts at the last observed revision.
    const previous = this.#sessions.get(id)?.samples.at(-1);
    const source = { boot: input.runtimeBootId, executionMode: "claude-managed" };
    const lastObserved = previous && sameRevisionSource(previous, source) ? previous : undefined;
    const allocatedTurn = snapshot.turnId === input.requestId;
    const revision =
      (allocatedTurn ? lastObserved?.revision : undefined) ??
      Number(snapshot.revision) + host.revision;
    const turnId = allocatedTurn ? lastObserved?.turn : snapshot.turnId;
    this.capture(
      id,
      {
        ...snapshot,
        turnId,
        runtimeBootId: input.runtimeBootId,
        executionMode: "claude-managed",
        revision,
      },
      record,
      host,
    );
    const reason = this.reason(
      id,
      Number(input.expectedRevision),
      revision,
      String(input.deviceId),
      input,
    );
    if (reason) throw new ClaudeUndispatchedError(reason);
  }

  starting(id: string, turn: string, actor: string | undefined) {
    this.#timeline(id).nextTurn = actor ? { id: turn, actor } : undefined;
  }

  hadExternalOwner(id: string, revision: number) {
    const samples = this.#sessions.get(id)?.samples;
    if (!samples?.length) return false;
    return samples
      .slice(revisionSourceStart(samples, samples.length))
      .some(
        (sample) =>
          sample.revision >= revision &&
          [
            "claude-owner-busy",
            "claude-background-session-running",
            "owner-opened-elsewhere",
          ].includes(String(sample.owner)),
      );
  }

  observe(id: string, sample: Sample, origin?: unknown) {
    if (!Number.isSafeInteger(sample.revision)) return;
    const timeline = this.#timeline(id);
    const previous = timeline.samples.at(-1);
    const sameSource = previous && sameRevisionSource(previous, sample);
    const lastInSource = latestObservationInSource(timeline.samples, sample);
    if (lastInSource && sample.revision < lastInSource.revision) {
      // A stale projection of this writer cannot overwrite a witnessed boundary.
      return;
    }
    if (!sample.turnActor && sample.turn && origin === "host") {
      if (timeline.nextTurn?.id === sample.turn) sample.turnActor = timeline.nextTurn.actor;
      else if (sameSource && previous.turn === sample.turn) sample.turnActor = previous.turnActor;
      else if (sameSource)
        sample.turnActor = timeline.samples
          .slice(revisionSourceStart(timeline.samples, timeline.samples.length))
          .find(({ turn }) => turn === sample.turn)?.turnActor;
    }
    if (
      sameSource &&
      previous.binding === sample.binding &&
      previous.owner === sample.owner &&
      previous.settings === sample.settings &&
      previous.turn === sample.turn
    ) {
      previous.revision = sample.revision;
      return;
    }
    // A reused revision can still name the earlier observation. Keep both facts.
    timeline.samples.push({ ...sample, firstRevision: sample.revision });
    if (timeline.samples.length > CLAUDE_SEND_HISTORY_LIMIT) timeline.samples.shift();
  }

  reason(id: string, expected: number, latest: number, actor: string, request?: Live) {
    let samples = this.#sessions.get(id)?.samples ?? [];
    let current = samples.at(-1);
    if (current && current.revision !== latest) {
      const start = revisionSourceStart(samples, samples.length);
      const previous = samples[start - 1];
      // The caller just verified this managed revision. A later, lower terminal
      // checkpoint cannot replace it for a click beyond the terminal range.
      if (
        previous?.revision !== latest ||
        expected <= current.revision ||
        !lowerTerminalCheckpoint(previous, current)
      ) {
        traceClaudeAdmissionRefusal(request, "latest-observation-mismatch");
        return "send-admission-revision-unavailable";
      }
      samples = samples.slice(0, start);
      current = previous;
    }
    const { first, requiresExact } = firstObservation(samples, expected);
    if (first < 0) {
      if (expected === latest) return;
      traceClaudeAdmissionRefusal(request, "expected-revision-unobserved");
      return "send-admission-revision-unavailable";
    }
    const seenTurns = new Set(samples.slice(0, first + 1).map(({ turn }) => turn));
    let previous = samples[first]!;
    for (let index = first + 1; index < samples.length; index++) {
      const sample = samples[index]!;
      if (sample.boot !== previous.boot) return "runtime-restarted";
      // Preserve an already observed managed binding across a lower terminal
      // checkpoint, while still checking changes to the binding itself.
      if (
        current &&
        previous.binding === current.binding &&
        sameRevisionSource(previous, current) &&
        expected > sample.revision &&
        lowerTerminalCheckpoint(previous, sample)
      )
        continue;
      // An occupancy probe alone does not advance the public revision. An exact
      // match still relies on the fresh native writer check before dispatch.
      if (sample.firstRevision !== expected && sample.owner !== previous.owner && sample.managed)
        return "binding-changed";
      if (
        sample.binding !== previous.binding &&
        !(
          sample.takeoverActor === actor &&
          !previous.managed &&
          sample.managed &&
          previous.source === sample.source &&
          previous.workspace === sample.workspace
        )
      )
        return "binding-changed";
      if (
        sample.settings !== previous.settings &&
        sample.settingsActor !== actor &&
        sample.takeoverActor !== actor
      )
        return "settings-changed";
      if (sample.turn && !seenTurns.has(sample.turn) && sample.turnActor !== actor)
        return "turn-interleaved";
      seenTurns.add(sample.turn);
      previous = sample;
    }
    if (requiresExact) {
      traceClaudeAdmissionRefusal(request, "expected-revision-unobserved");
      return "send-admission-revision-unavailable";
    }
  }

  async waitForClaims(id: string, input: Live, claims: ClaudeSendClaims): Promise<void> {
    while (claims.pending(id, input)) await this.#wait(input);
  }

  #wait(input: Live) {
    const deadline = this.#deadlines.get(input) ?? this.clock.now() + CLAUDE_SEND_SETTLE_MS;
    this.#deadlines.set(input, deadline);
    const remaining = deadline - this.clock.now();
    if (remaining <= 0) throw new ClaudeUndispatchedError("send-admission-unsettled");
    return this.clock.sleep(Math.min(100, remaining));
  }

  async waitForReconciliation(input: Live, queue: Promise<void> | undefined): Promise<boolean> {
    if (!queue) return true;
    const deadline = this.#deadlines.get(input) ?? this.clock.now() + CLAUDE_SEND_SETTLE_MS;
    this.#deadlines.set(input, deadline);
    try {
      await this.clock.read(() => queue.then(() => ({})), deadline - this.clock.now());
      return this.clock.now() < deadline;
    } catch (error) {
      if (error instanceof ClaudeUndispatchedError && error.message === "send-admission-unsettled")
        return false;
      throw error;
    }
  }

  settling(id: string, live: Live, actor: string) {
    const latest = this.#sessions.get(id)?.samples.at(-1);
    const reconciliation = live.reconciliation as { phase?: unknown } | null | undefined;
    return (
      !live.ownershipReason &&
      live.activity !== "compacting" &&
      (reconciliation?.phase === "reconciling" ||
        (live.status === "running" && live.turnId === latest?.turn && latest?.turnActor === actor))
    );
  }

  /** Wait only on resident observations, outside the session's control queue. */
  async waitForTurn(id: string, input: Live, observe: () => Live | undefined) {
    const actor = String(input.deviceId);
    while (true) {
      const live = observe();
      if (!live || interactionPending(live) || !this.settling(id, live, actor)) return;
      const latest = this.#sessions.get(id)?.samples.at(-1);
      if (latest && this.reason(id, Number(input.expectedRevision), latest.revision, actor)) return;
      await this.#wait(input);
    }
  }

  /** Final admission under serialization. In-flight work never holds this slot open. */
  assertReady(id: string, input: Live, live: Live, claims?: ClaudeSendClaims) {
    const actor = String(input.deviceId);
    const reason = this.reason(
      id,
      Number(input.expectedRevision),
      Number(live.revision),
      actor,
      input,
    );
    if (reason) throw new ClaudeUndispatchedError(reason);
    if (interactionPending(live)) throw new ClaudeUndispatchedError("session-busy");
    if (claims?.pending(id, input)) throw new ClaudeUndispatchedError("send-admission-unsettled");
    if (this.settling(id, live, actor))
      throw new ClaudeUndispatchedError("send-admission-unsettled");
    if (live.status !== "idle" || live.sendEnabled !== true)
      throw new ClaudeUndispatchedError(
        String(live.ownershipReason ?? live.reason ?? "session-busy"),
      );
  }
}

async function boundedClaudeSendRead(read: () => Promise<Live>, remaining: number): Promise<Live> {
  if (remaining <= 0) throw new ClaudeUndispatchedError("send-admission-unsettled");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ClaudeUndispatchedError("send-admission-unsettled")),
          remaining,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function compactingClaudeSend(id: string, requestId: string, boot: string) {
  return {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    requestId,
    sessionId: id,
    runtimeBootId: boot,
    error: "session-compacting",
    reason: "session-compacting",
  };
}
