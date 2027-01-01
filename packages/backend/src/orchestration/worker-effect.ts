import type { DatabaseSync } from "node:sqlite";
import { parseRemoteErrorCode, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  combineEffectSources,
  deliverEffect,
  EffectDelivery,
  EffectEpoch,
  withEffectPreparation,
  type EffectSourceCheck,
} from "../managed/effect-permission";
import { stageEffectEpochChanges } from "../managed/managed-write-epoch";
import type { Lane, Lead } from "../orchestration-registry";
import { pathIdentity } from "../paths";
import { stableJson } from "../sessions/control-fingerprint";
import { managedLedgerPath } from "../sessions/read-delivery-database";
import type { CodexFollowerControlSelection } from "../sessions/follower-approval-selection";
import type { LaneHost } from "./lane-host";
import { reviewLeadPause } from "../worker-review/model";
import type { LeadCallerWait } from "./caller-wait";
import { LeadCallerAbandonedError } from "./lead-caller-abandoned";

type LeadRecord = Omit<Lead, "lanes"> & { lanes: readonly unknown[] };
const decisions = ["occupied", "answers", "command", "file-change"] as const;
type Decision = Exclude<(typeof decisions)[number], "occupied">;
type WorkerEpochs = {
  lead: EffectEpoch;
  review: EffectEpoch;
  decisions: Map<(typeof decisions)[number], EffectEpoch>;
  lanes: Map<string, EffectEpoch>;
};
const hosts = new Map<string, Map<string, WorkerEpochs>>();

function capture(
  dataDir: string,
  leadId: string,
  laneId: string,
  mode: "worker" | "review" = "worker",
) {
  const file = pathIdentity(managedLedgerPath(dataDir));
  let leads = hosts.get(file);
  if (!leads) hosts.set(file, (leads = new Map()));
  let epochs = leads.get(leadId);
  if (!epochs) {
    epochs = {
      lead: new EffectEpoch(),
      review: new EffectEpoch(),
      decisions: new Map(decisions.map((key) => [key, new EffectEpoch()])),
      lanes: new Map(),
    };
    leads.set(leadId, epochs);
  }
  let assignment = epochs.lanes.get(laneId);
  if (!assignment) epochs.lanes.set(laneId, (assignment = new EffectEpoch()));
  return {
    worker: combineEffectSources(
      dependency(
        mode === "review" ? epochs.review : epochs.lead,
        REMOTE_ERROR_CODES.delegationPaused,
      ),
      dependency(assignment, REMOTE_ERROR_CODES.workerNotAssigned),
    ),
    decisions: epochs.decisions,
  };
}

/** A retained queue input depends on its current assignment and pause, independently of the caller. */
export function captureQueuedWorkerEffect(dataDir: string, leadId: string, laneId: string) {
  return capture(dataDir, leadId, laneId).worker;
}

/** A retained review uses the same authority through a pause which still permits reviews. */
export function captureQueuedReviewEffect(dataDir: string, leadId: string, laneId: string) {
  return capture(dataDir, leadId, laneId, "review").worker;
}

function dependency(
  epoch: EffectEpoch,
  reason: ConstructorParameters<typeof LeadCallerAbandonedError>[0],
) {
  const current = epoch.capture();
  return () => {
    if (!current()) throw new LeadCallerAbandonedError(reason);
  };
}

function registration(lead: LeadRecord | null) {
  return (
    lead && [
      lead.sessionId,
      lead.createdAt,
      lead.bootId,
      lead.deviceId,
      lead.paused,
      lead.reason,
      lead.resumeOnMessage,
    ]
  );
}

function reviewRegistration(lead: LeadRecord | null) {
  return (
    lead && [lead.sessionId, lead.createdAt, lead.bootId, lead.deviceId, reviewLeadPause(lead)]
  );
}

function decisionFact(lead: LeadRecord | null, key: (typeof decisions)[number]) {
  if (!lead) return null;
  if (key === "occupied")
    return (
      lead.reportDeliveries?.some(({ failure }) => failure?.code === "session-open-elsewhere") ===
      true
    );
  return key === "answers"
    ? lead.scope.answers === true
    : lead.scope.approvals?.includes(key) === true;
}

function assignment(lead: LeadRecord | null, id: string) {
  const lane = lead?.lanes.find((item) => (item as Partial<Lane> | undefined)?.id === id) as
    | Lane
    | undefined;
  return (
    lead &&
    lane && [
      lane.id,
      lane.createdAt,
      lane.sessionId,
      lane.agent,
      lane.workspaceId,
      lane.policyId,
      lead.scope.workspaceIds.includes(lane.workspaceId),
      lane.policyId && lead.scope.policies.includes(lane.policyId),
    ]
  );
}

export function stageWorkerAuthorityChange(
  database: DatabaseSync,
  id: string,
  previous: LeadRecord | null,
  next: LeadRecord | null,
) {
  const filename = database.location();
  if (!filename) return;
  const epochs = hosts.get(pathIdentity(filename))?.get(id);
  if (!epochs) return;
  const changed: EffectEpoch[] = [];
  if (stableJson(registration(previous)) !== stableJson(registration(next)))
    changed.push(epochs.lead);
  if (stableJson(reviewRegistration(previous)) !== stableJson(reviewRegistration(next)))
    changed.push(epochs.review);
  for (const [key, epoch] of epochs.decisions)
    if (decisionFact(previous, key) !== decisionFact(next, key)) changed.push(epoch);
  for (const [lane, epoch] of epochs.lanes)
    if (stableJson(assignment(previous, lane)) !== stableJson(assignment(next, lane)))
      changed.push(epoch);
  stageEffectEpochChanges(database, changed);
}

export function captureWorkerAuthority(dataDir: string, lead: Lead, lane: Lane, host: LaneHost) {
  const authority = capture(dataDir, lead.sessionId, lane.id);
  const indexed = host.workerAffiliation?.(lane);
  const provider = host.workerProvider?.(lane.agent);
  const worker = combineEffectSources(authority.worker, () => {
    if (indexed && !indexed())
      throw new LeadCallerAbandonedError(REMOTE_ERROR_CODES.workerAssignmentChanged);
    if (provider && !provider())
      throw new LeadCallerAbandonedError(REMOTE_ERROR_CODES.sessionUnavailable);
  });
  return { worker, decisions: authority.decisions };
}

export function workerEffectSource(
  authority: EffectSourceCheck,
  prepare: () => void,
  caller?: LeadCallerWait,
): EffectSourceCheck {
  return withEffectPreparation(
    () => {
      try {
        prepare();
      } catch (error) {
        const reason = parseRemoteErrorCode(error instanceof Error ? error.message : error);
        if (reason) throw new LeadCallerAbandonedError(reason);
        throw error;
      }
    },
    combineEffectSources(authority, caller?.assertSource, caller?.assertWaiting),
  );
}

export function prepareWorkerStop(
  dataDir: string,
  lead: Lead,
  lane: Lane,
  host: LaneHost,
  caller: LeadCallerWait | undefined,
): EffectSourceCheck {
  const { worker } = captureWorkerAuthority(dataDir, lead, lane, host);
  return combineEffectSources(worker, caller?.assertSource, caller?.assertWaiting)!;
}

export function prepareWorkerDecision(
  dataDir: string,
  lead: Lead,
  lane: Lane,
  caller: LeadCallerWait | undefined,
  host: LaneHost,
) {
  const { worker, decisions: epochs } = captureWorkerAuthority(dataDir, lead, lane, host);
  const checks = new Map(
    [...epochs].map(([key, epoch]) => [
      key,
      dependency(epoch, REMOTE_ERROR_CODES.delegationPaused),
    ]),
  );
  return (decision: Decision, allowed: () => boolean | undefined) => {
    const source = combineEffectSources(worker, checks.get("occupied"), checks.get(decision));
    const verify = () => {
      if (!allowed())
        throw new LeadCallerAbandonedError(
          decision === "answers"
            ? REMOTE_ERROR_CODES.questionNotDelegated
            : REMOTE_ERROR_CODES.approvalNotDelegated,
        );
    };
    return workerEffectSource(source, verify, caller);
  };
}

export function delegatedWorkerControlOptions(
  source?: EffectSourceCheck,
  codexFollowerSelection?: CodexFollowerControlSelection,
) {
  return {
    delegated: true,
    beforeProviderEntry: source,
    beforeWorkerDispatch: source,
    codexFollowerSelection,
  };
}

export async function enterWorkerProvider<T>(
  source: EffectSourceCheck | undefined,
  dispatch: () => T,
) {
  if (!source) return dispatch();
  const ticket = new EffectDelivery();
  try {
    return deliverEffect([source], dispatch, [ticket]);
  } catch (error) {
    if (ticket.pending && error instanceof LeadCallerAbandonedError)
      return { accepted: false, controlOutcome: "not-dispatched", reason: error.reason } as const;
    throw error;
  }
}

export function enterDelegatedWorker<T>(source: EffectSourceCheck | undefined, dispatch: () => T) {
  return enterWorkerProvider(
    source ??
      (() => {
        throw new LeadCallerAbandonedError();
      }),
    dispatch,
  );
}
