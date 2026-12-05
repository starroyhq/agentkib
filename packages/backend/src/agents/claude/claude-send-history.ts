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

function interactionPending(live: Live): boolean {
  return [live.approvals, live.questions].some((items) => Array.isArray(items) && items.length > 0);
}

export function claudeSendFacts(live: Live, record: ClaudeRecord | null, host: ClaudeHostState) {
  return {
    revision: Number(live.revision),
    boot: live.runtimeBootId,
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
    const lastObserved = this.#sessions.get(id)?.samples.at(-1);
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
    return (
      this.#sessions
        .get(id)
        ?.samples.some(
          (sample) =>
            sample.revision >= revision &&
            [
              "claude-owner-busy",
              "claude-background-session-running",
              "owner-opened-elsewhere",
            ].includes(String(sample.owner)),
        ) ?? false
    );
  }

  observe(id: string, sample: Sample, origin?: unknown) {
    if (!Number.isSafeInteger(sample.revision)) return;
    const timeline = this.#timeline(id);
    const previous = timeline.samples.at(-1);
    if (!sample.turnActor && sample.turn && origin === "host") {
      if (timeline.nextTurn?.id === sample.turn) sample.turnActor = timeline.nextTurn.actor;
      else if (previous?.turn === sample.turn) sample.turnActor = previous.turnActor;
      else sample.turnActor = timeline.samples.find(({ turn }) => turn === sample.turn)?.turnActor;
    }
    if (previous && sample.revision < previous.revision) {
      // A stale projection cannot overwrite an already witnessed boundary.
      return;
    }
    if (
      previous &&
      previous.boot === sample.boot &&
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
    const samples = this.#sessions.get(id)?.samples ?? [];
    if (samples.length && samples.at(-1)?.revision !== latest) {
      traceClaudeAdmissionRefusal(request, "latest-observation-mismatch");
      return "send-admission-revision-unavailable";
    }
    const boundary = samples.findIndex((sample) => sample.revision >= expected);
    const first =
      boundary >= 0 && samples[boundary]!.firstRevision > expected ? boundary - 1 : boundary;
    if (first < 0) {
      if (expected === latest) return;
      traceClaudeAdmissionRefusal(request, "expected-revision-unobserved");
      return "send-admission-revision-unavailable";
    }
    const seenTurns = new Set(samples.slice(0, first + 1).map(({ turn }) => turn));
    for (let index = first + 1; index < samples.length; index++) {
      const previous = samples[index - 1]!;
      const sample = samples[index]!;
      if (sample.boot !== previous.boot) return "runtime-restarted";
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
