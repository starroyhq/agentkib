import type { DatabaseSync } from "node:sqlite";
import { captureManagedWriteEpoch } from "../managed/managed-write-epoch";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import type { PersonalQueueScope } from "./personal-queue-attempt-facts";
import type { queueReportCustody } from "./agy-legacy-queue-hold";
import type { ScheduledSend } from "./scheduled-send-proof";
import {
  queueAuthorityImage,
  registerSettlementPreimageOwner,
  type SettlementPreimage,
} from "./queue-commit-preimage";
import { stableJson } from "./control-fingerprint";
import {
  consumeTransitionPermit,
  transitionAuthority,
  type QueueLifecycle,
  type TransitionPermit,
} from "./transition-authority";

const settlementSource = registerSettlementPreimageOwner();

export type QueueSettlementPermit = {
  permit: TransitionPermit;
  transition: import("./evidence-adjudication").DeliveryTransition;
  target: PersonalQueueScope;
  request: ScheduledSend;
  nextId: string;
};
const settlementTransactions = new WeakMap<
  TransitionPermit,
  {
    database: DatabaseSync;
    live: () => boolean;
    recheck?: (before: ClaudeHostState, source: SettlementPreimage) => boolean;
    expectedRecord?: () => string | undefined;
  }
>();

let settlementAuthorityRegistered = false;

export function registerQueueSettlementAuthority() {
  if (settlementAuthorityRegistered)
    throw new Error("queue-settlement-authority-already-registered");
  settlementAuthorityRegistered = true;
  return (
    database: DatabaseSync,
    decision: QueueSettlementPermit,
    recheck?: (before: ClaudeHostState, source: SettlementPreimage) => boolean,
    expectedRecord?: () => string | undefined,
  ): QueueSettlementPermit => {
    if (!database.isTransaction) throw new Error("transition-permit-mismatch");
    settlementTransactions.set(decision.permit, {
      database,
      live: captureManagedWriteEpoch(database),
      recheck,
      expectedRecord,
    });
    return Object.freeze(decision);
  };
}

export function queueSettlementSubject(
  state: ClaudeHostState,
  item: ClaudeHostWork,
  proof: Pick<QueueSettlementPermit, "target" | "request" | "nextId">,
) {
  return stableJson([proof.target, queueAuthorityImage(state), item, proof.request, proof.nextId]);
}

export function consumeQueueSettlementPermit(
  database: DatabaseSync,
  scope: string,
  before: ClaudeHostState,
  after: ClaudeHostState,
  itemId: string,
  proof: QueueSettlementPermit,
): () => boolean {
  const item = before.work.find(({ id }) => id === itemId);
  const current = after.work.find(({ id }) => id === itemId);
  const issued = settlementTransactions.get(proof.permit);
  const expected =
    proof.transition === "settle-delivery"
      ? "succeeded"
      : proof.transition === "preserve"
        ? "unknown"
        : "pending";
  if (
    !item ||
    current?.status !== expected ||
    proof.target.key !== scope ||
    issued?.database !== database ||
    !issued.live() ||
    (proof.transition !== "settle-delivery" && issued.expectedRecord?.() !== stableJson(after)) ||
    current.requestId !== (expected === "pending" ? proof.nextId : item.requestId)
  )
    throw new Error("transition-permit-mismatch");
  consumeTransitionPermit(
    proof.permit,
    proof.transition,
    queueSettlementSubject(before, item, proof),
    [`queue:item:${proof.transition}`],
  );
  settlementTransactions.delete(proof.permit);
  const source = settlementSource(database, scope, before, issued.live);
  return () => issued.live() && issued.recheck?.(before, source) !== false && issued.live();
}

export type QueueRefusedWithdrawal = { itemId: string; subject: string; permit: TransitionPermit };
const refusedWithdrawals = new WeakMap<
  TransitionPermit,
  {
    database: DatabaseSync;
    scope: string;
    owner: string;
    live: () => boolean;
  }
>();
const withdrawalWrites = ["queue:item:remove", "queue:item:retain-receipt"] as const;
const withdrawalOwner = (scope: string, state: ClaudeHostState, item: ClaudeHostWork) =>
  stableJson([scope, state.bootId, state.revision, item]);

let withdrawalAuthorityRegistered = false;

export function registerQueueWithdrawalAuthority() {
  if (withdrawalAuthorityRegistered)
    throw new Error("queue-withdrawal-authority-already-registered");
  withdrawalAuthorityRegistered = true;
  return function authorizeQueueRefusedWithdrawal(
    database: DatabaseSync,
    scope: string,
    state: ClaudeHostState,
    item: ClaudeHostWork,
    observed: unknown,
    lifecycle: QueueLifecycle,
    reportCustody: ReturnType<typeof queueReportCustody>,
  ): QueueRefusedWithdrawal {
    const owner = withdrawalOwner(scope, state, item);
    const subject = stableJson([owner, observed]);
    const decision = transitionAuthority({
      kind: "queue-change",
      lifecycle,
      reportCustody,
      action: "withdraw",
      subject,
      inTransaction: database.isTransaction,
      owned: state.work.includes(item),
      writes: withdrawalWrites,
    });
    if (decision.effect !== "allow-queue-change") throw new Error("control-outcome-unconfirmed");
    refusedWithdrawals.set(decision.permit, {
      database,
      scope,
      owner,
      live: captureManagedWriteEpoch(database),
    });
    return { itemId: item.id, subject, permit: decision.permit };
  };
}

export function consumeQueueRefusedWithdrawal(
  database: DatabaseSync,
  scope: string,
  state: ClaudeHostState,
  proof: QueueRefusedWithdrawal,
): void {
  const item = state.work.find(({ id }) => id === proof.itemId);
  const prior = refusedWithdrawals.get(proof.permit);
  if (
    !item ||
    !database.isTransaction ||
    prior?.database !== database ||
    !prior.live() ||
    prior.scope !== scope ||
    prior.owner !== withdrawalOwner(scope, state, item)
  )
    throw new Error("transition-permit-mismatch");
  consumeTransitionPermit(proof.permit, "withdraw", proof.subject, withdrawalWrites);
  refusedWithdrawals.delete(proof.permit);
}
