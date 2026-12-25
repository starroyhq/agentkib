import type { DatabaseSync } from "node:sqlite";
import { captureManagedWriteEpoch } from "../managed/managed-write-epoch";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import { queueAuthorityImage } from "./queue-commit-preimage";
import { stableJson } from "./control-fingerprint";
import type { SerialQueuePreparation } from "./serial-queue-requests";
import type { ScheduledSend } from "./scheduled-send-proof";
import { consumeTransitionPermit, type TransitionPermit } from "./transition-authority";

export type QueueScheduleIntent =
  | { action: "claim"; itemId: string; request: SerialQueuePreparation; permit: TransitionPermit }
  | { action: "handoff"; itemId: string; request: ScheduledSend; permit: TransitionPermit };

/** A schedule permit is consumed at the physical queue-row write, not at staging. */
export type QueueScheduleCommit = {
  verify: () => boolean;
  consume: () => void;
  release: () => void;
};

const writeSets = {
  prepare: ["queue:item:claim"],
  handoff: ["queue:item:dispatch"],
} as const;

const issuedFor = new WeakMap<
  TransitionPermit,
  { database: DatabaseSync; live: () => boolean; recheck?: (before: ClaudeHostState) => boolean }
>();
const stagedFor = new WeakMap<TransitionPermit, DatabaseSync>();
const consumptionCounts = new Map<string, number>();
let authorityRegistered = false;

/** The scheduler owns attestation of permits derived from live queue evidence. */
export function registerQueueScheduleAuthority() {
  if (authorityRegistered) throw new Error("queue-schedule-authority-already-registered");
  authorityRegistered = true;
  return (
    database: DatabaseSync,
    permit: TransitionPermit,
    recheck?: (before: ClaudeHostState) => boolean,
  ) => {
    if (!database.isTransaction) throw new Error("transition-permit-mismatch");
    issuedFor.set(permit, { database, live: captureManagedWriteEpoch(database), recheck });
    return permit;
  };
}

export function queueScheduleSubject(
  scope: string,
  state: Readonly<ClaudeHostState>,
  item: Readonly<ClaudeHostWork>,
  request: SerialQueuePreparation | ScheduledSend,
): string {
  return stableJson([scope, queueAuthorityImage(state), item, request]);
}

/** Test/diagnostic observation of the in-memory one-shot permit consumption. */
export function readQueueSchedulePermitConsumption(requestId: string): number {
  return consumptionCounts.get(requestId) ?? 0;
}

export function consumeQueueSchedulePermit(
  database: DatabaseSync,
  scope: string,
  state: ClaudeHostState,
  intent: QueueScheduleIntent,
): QueueScheduleCommit {
  const item = state.work.find(({ id }) => id === intent.itemId);
  const issued = issuedFor.get(intent.permit);
  if (!item || issued?.database !== database || !issued.live())
    throw new Error("transition-permit-mismatch");
  const action = intent.action === "claim" ? "prepare" : "handoff";
  const subject = queueScheduleSubject(scope, state, item, intent.request);
  const verify = () => issued.live() && issued.recheck?.(state) !== false && issued.live();
  if (stagedFor.has(intent.permit)) throw new Error("transition-permit-mismatch");
  stagedFor.set(intent.permit, database);
  return {
    verify,
    consume: () => {
      consumeTransitionPermit(
        intent.permit,
        action === "prepare" ? "queue-store-claim" : "queue-store-handoff",
        subject,
        writeSets[action],
      );
      consumptionCounts.set(
        intent.request.requestId,
        (consumptionCounts.get(intent.request.requestId) ?? 0) + 1,
      );
      issuedFor.delete(intent.permit);
      stagedFor.delete(intent.permit);
      return true;
    },
    release: () => stagedFor.delete(intent.permit),
  };
}
