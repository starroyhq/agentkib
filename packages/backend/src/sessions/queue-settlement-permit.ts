import type { DatabaseSync } from "node:sqlite";
import {
  captureManagedWriteEffect,
  captureManagedWriteEpoch,
} from "../managed/managed-write-epoch";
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
type SettlementCheck = (
  before: ClaudeHostState,
  source: SettlementPreimage,
  afterOwnWrites: boolean,
) => boolean;
type SettlementWrite = (before: ClaudeHostState, source: SettlementPreimage) => void;

const settlementTransactions = new WeakMap<
  TransitionPermit,
  {
    database: DatabaseSync;
    live: () => boolean;
    recheck: SettlementCheck;
    writeReceipt?: SettlementWrite;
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
    recheck: SettlementCheck,
    expectedRecord: () => string | undefined,
    writeReceipt?: SettlementWrite,
  ): QueueSettlementPermit => {
    if (!database.isTransaction) throw new Error("transition-permit-mismatch");
    settlementTransactions.set(decision.permit, {
      database,
      live: captureManagedWriteEpoch(database),
      recheck,
      expectedRecord,
      writeReceipt,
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
) {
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
  const live = captureManagedWriteEffect(database);
  const source = settlementSource(database, scope, before, live);
  return {
    check: (afterOwnWrites: boolean) => {
      if (!live()) return false;
      if (!afterOwnWrites) return issued.recheck(before, source, false);
      // The original item supplies its preimage, while siblings come from the
      // current row. Subsequent writes cannot turn this permit into a snapshot
      // of the whole queue or use a different target's completed effect.
      const row = database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(scope);
      if (typeof row?.record !== "string") return false;
      const stored = JSON.parse(row.record) as ClaudeHostState;
      const targets = stored.work.filter(({ id }) => id === itemId);
      if (targets.length !== 1 || stableJson(targets[0]) !== stableJson(current)) return false;
      return issued.recheck(
        { ...before, work: stored.work.map((entry) => (entry.id === itemId ? item : entry)) },
        source,
        true,
      );
    },
    writeReceipt: () => issued.writeReceipt?.(before, source),
  };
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
