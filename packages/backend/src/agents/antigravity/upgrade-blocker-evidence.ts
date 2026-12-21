import {
  controlRequestFingerprint,
  workerReviewRequestFingerprint,
} from "../../control-delivery-trace";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  managedBindingRowSchema,
  type ManagedBinding,
} from "../../sessions/managed-binding-record";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { isSerialQueueControl } from "../../sessions/serial-session-queue";
import { isRecord } from "./antigravity-frame-value";
import { exactBindingLease, hasNativeWriteAnchor } from "./upgrade-command-proof";
import { ANTIGRAVITY_EXECUTION_MODE as executionMode } from "./recovery-ledger";
import {
  assignedAntigravityBlockerTarget,
  readAntigravityBlockerHostObservations,
} from "./upgrade-blocker-host-observations";

const gaps = [
  "execution-identity",
  "parent-terminal",
  "descendant-write-rights",
  "startup-no-revival",
  "resume-no-revival",
] as const;
const rowLimit = 256;

export type AntigravityUpgradeBlockerGap = (typeof gaps)[number];

export type AntigravityUpgradeBlocker = {
  /** Scoped label for this snapshot, not an identifier to pass to a control operation. */
  ordinal: number;
  operation: "send" | "create" | "control";
  attribution: "binding" | "workspace-candidate" | "unverified";
  acceptance: "accepted" | "possibly-dispatched" | "unverified";
  source: "direct" | "queued-execution" | "unattributed";
  hostTerminal: "task-terminal" | "turn-terminal" | "report-key-only" | "missing" | "conflicting";
  missing: AntigravityUpgradeBlockerGap[];
  receiptRequestId?: string;
};

type BlockerDetails = {
  blockers: AntigravityUpgradeBlocker[];
  waitFor: AntigravityUpgradeBlockerGap[];
};

export type AntigravityUpgradeBlockers =
  | ({ status: "readable" | "truncated" } & BlockerDetails)
  | ({
      status: "unavailable";
      problem: "binding-unverified" | "assignment-unverified" | "ledger-unavailable";
    } & BlockerDetails);

export type AntigravityUpgradeBlockerScope = {
  summary?: true;
  assignment?: { leadId: string; laneId: string };
  /** Only pass the authenticated caller's device when it is allowed to read original receipts. */
  receiptDeviceId?: string;
};

type Host = { dataDir: string; runtimeBootId: string };
type JsonRecord = Record<string, unknown>;
type Row = {
  requestId: string;
  sessionId: string;
  deviceId: string | null;
  phase: string;
  claimVersion: number;
  evidence: string | null;
  result: string | null;
};

function parseRecord(value: string | null) {
  if (value === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

type CandidateTarget = { requestId?: string };

function rowsForBinding(
  database: DatabaseSync,
  host: Host,
  binding: ManagedBinding,
  target?: CandidateTarget,
) {
  // Direct rows with damaged attribution remain visible. Synthetic create rows
  // need a positive link to the binding or an unlocated create in its workspace.
  return database
    .prepare(
      `WITH candidates AS (
         SELECT request_id, session_id, device_id, phase, claim_version, evidence, result, rowid,
                CASE WHEN json_valid(evidence) THEN evidence END AS e,
                CASE WHEN json_valid(result) THEN result END AS r
           FROM managed_commands
          WHERE (session_id=?1 OR session_id LIKE 'antigravity-create:%')
            AND (?6 IS NULL OR request_id=?6)
       )
       SELECT request_id AS requestId, session_id AS sessionId, device_id AS deviceId,
              phase, claim_version AS claimVersion, evidence, result
         FROM candidates
        WHERE (?6 IS NOT NULL OR json_extract(e,'$.runtimeBootId') IS NOT ?2)
          AND (
            (session_id LIKE 'antigravity-create:%' AND (
               json_extract(e,'$.agyCreateSessionId')=?1 OR json_extract(r,'$.sessionId')=?1 OR
               (json_extract(e,'$.nativeId')=?7 AND json_extract(e,'$.agyLease.slotId')=?8
                 AND json_extract(e,'$.agyLease.bindingHostId')=?9
                 AND json_extract(e,'$.agyLease.bindingCreatedAt')=?10
                 AND json_type(e,'$.agyLease.leaseEpoch')='integer'
                 AND json_extract(e,'$.agyLease.leaseEpoch') BETWEEN 1 AND 9007199254740991
                 AND json_type(e,'$.agyLease.hostInstanceId')='text'
                 AND length(json_extract(e,'$.agyLease.hostInstanceId'))>0)
            ))
            OR ((json_extract(e,'$.executionMode') IS NULL OR json_extract(e,'$.executionMode')=?3)
              AND (json_extract(e,'$.workspaceId') IS NULL OR json_extract(e,'$.workspaceId')=?4)
              AND (session_id=?1 OR (json_extract(e,'$.operation')='create'
                AND json_extract(e,'$.workspaceId')=?4
                AND json_extract(e,'$.agyCreateSessionId') IS NULL
                AND json_extract(r,'$.sessionId') IS NULL)))
          )
        ORDER BY rowid LIMIT ?5`,
    )
    .all(
      binding.sessionId,
      host.runtimeBootId,
      executionMode,
      binding.workspaceId,
      rowLimit + 1,
      target?.requestId ?? null,
      binding.nativeId,
      binding.slotId,
      binding.hostId,
      binding.createdAt,
    ) as Row[];
}

function contradictsBinding(evidence: JsonRecord | undefined, binding: ManagedBinding) {
  const lease = evidence?.agyLease;
  return (
    (evidence?.nativeId !== undefined && evidence.nativeId !== binding.nativeId) ||
    (lease !== undefined &&
      (!isRecord(lease) ||
        lease.bindingHostId !== binding.hostId ||
        lease.slotId !== binding.slotId ||
        (lease.bindingCreatedAt !== undefined && lease.bindingCreatedAt !== binding.createdAt)))
  );
}

function classify(row: Row, binding: ManagedBinding, scope: AntigravityUpgradeBlockerScope) {
  const evidence = parseRecord(row.evidence);
  const result = parseRecord(row.result);
  const operation =
    evidence?.operation === "send"
      ? "send"
      : evidence?.operation === "create"
        ? "create"
        : "control";
  const isCreate =
    operation === "create" && row.sessionId === `antigravity-create:${row.requestId}`;
  const directTarget = row.sessionId === binding.sessionId && operation !== "create";
  const exactTarget =
    directTarget ||
    (isCreate &&
      evidence?.agyCreateSessionId === binding.sessionId &&
      (result?.sessionId === undefined || result.sessionId === binding.sessionId));
  const contradicts = contradictsBinding(evidence, binding);
  const scoped =
    !contradicts &&
    row.claimVersion === 1 &&
    exactTarget &&
    evidence?.executionMode === executionMode &&
    evidence.workspaceId === binding.workspaceId;
  const ack =
    scoped &&
    nonempty(evidence.runtimeBootId) &&
    row.phase === "resolved" &&
    result?.requestId === row.requestId &&
    result.runtimeBootId === evidence.runtimeBootId &&
    (directTarget ? result.sessionId === binding.sessionId : true);

  const anchored = hasNativeWriteAnchor(evidence);
  const leaseMatches = exactBindingLease(evidence, binding);
  const noLeaseClaim = evidence?.nativeId === undefined && evidence?.agyLease === undefined;
  const noWrite =
    result?.controlOutcome === "not-dispatched" &&
    result.accepted === false &&
    result.completed === false;
  // Create receipts have their own prepared-connection check before recovery.
  if (
    ack &&
    noWrite &&
    directTarget &&
    !anchored &&
    (noLeaseClaim || leaseMatches) &&
    (evidence.operation === "send" ||
      evidence.operation === "settings" ||
      isSerialQueueControl(evidence.operation))
  )
    return;
  if (
    ack &&
    directTarget &&
    isSerialQueueControl(evidence.operation) &&
    !anchored &&
    (noLeaseClaim || leaseMatches) &&
    result.accepted === true &&
    result.controlOutcome !== "unknown" &&
    result.controlOutcome !== "not-dispatched"
  )
    return;

  const accepted =
    ack &&
    result.accepted === true &&
    typeof result.completed === "boolean" &&
    result.controlOutcome !== "unknown" &&
    result.controlOutcome !== "not-dispatched";
  const terminal = evidence?.agyPromptTerminal;
  const nativeExecution =
    accepted &&
    leaseMatches &&
    isRecord(terminal) &&
    nonempty(terminal.rpcId) &&
    typeof terminal.at === "number" &&
    Number.isSafeInteger(terminal.at) &&
    terminal.at >= binding.createdAt;
  const parentTerminal =
    nativeExecution &&
    ["completed", "cancelled", "max_tokens", "max_turn_requests", "refusal"].includes(
      String(terminal.outcome),
    );
  const possiblyDispatched =
    row.phase === "dispatched" || anchored || result?.controlOutcome === "unknown";
  const acceptance = accepted
    ? "accepted"
    : possiblyDispatched
      ? "possibly-dispatched"
      : "unverified";
  const detail: Omit<AntigravityUpgradeBlocker, "ordinal" | "source" | "hostTerminal"> = {
    operation,
    attribution:
      exactTarget && !contradicts
        ? "binding"
        : isCreate && evidence?.agyCreateSessionId === undefined && result?.sessionId === undefined
          ? "workspace-candidate"
          : "unverified",
    acceptance,
    missing: gaps.filter((gap) => {
      if (gap === "execution-identity") return !nativeExecution;
      if (gap === "parent-terminal") return !parentTerminal;
      return true;
    }),
  };
  if (
    ack &&
    (controlRequestFingerprint(row.requestId) || workerReviewRequestFingerprint(row.requestId)) &&
    nonempty(scope.receiptDeviceId) &&
    row.deviceId === scope.receiptDeviceId
  )
    detail.receiptRequestId = row.requestId;
  return detail;
}

function unavailable(
  problem: Extract<AntigravityUpgradeBlockers, { status: "unavailable" }>["problem"],
): AntigravityUpgradeBlockers {
  return { status: "unavailable", problem, blockers: [], waitFor: [] };
}

function inspect(
  database: DatabaseSync,
  host: Host,
  binding: ManagedBinding,
  scope: AntigravityUpgradeBlockerScope,
  target?: CandidateTarget,
): AntigravityUpgradeBlockers {
  const current = readManagedBindingFrom(database, binding);
  if (current.status !== "active" || !isDeepStrictEqual(current.binding, binding))
    return unavailable("binding-unverified");
  if (
    target &&
    scope.assignment &&
    !assignedAntigravityBlockerTarget(database, current.binding, scope.assignment)
  )
    return unavailable("assignment-unverified");
  const rows =
    target && !target.requestId ? [] : rowsForBinding(database, host, current.binding, target);
  const candidates = rows.slice(0, rowLimit).flatMap((row) => {
    const detail = classify(row, current.binding, scope);
    return detail ? [{ row, detail }] : [];
  });
  const observations =
    scope.assignment && !target
      ? readAntigravityBlockerHostObservations(
          database,
          current.binding,
          scope.assignment,
          candidates.filter(({ detail }) => detail.operation === "send").map(({ row }) => row),
        )
      : new Map();
  if (!observations) return unavailable("assignment-unverified");
  const blockers: AntigravityUpgradeBlocker[] = candidates.map(({ row, detail }, index) => {
    const observation = detail.operation === "send" ? observations.get(row.requestId) : undefined;
    return {
      ordinal: index + 1,
      ...detail,
      source: observation?.source ?? "unattributed",
      hostTerminal: observation?.terminal ?? "missing",
    };
  });
  const status = rows.length > rowLimit ? "truncated" : "readable";
  const seen = new Set(blockers.flatMap(({ missing }) => missing));
  return {
    status,
    blockers,
    waitFor: status === "truncated" ? [...gaps] : gaps.filter((gap) => seen.has(gap)),
  };
}

/** Reads evidence for a refusal. Neither a partial result nor an empty result grants access to ACP. */
export function readAntigravityUpgradeBlockers(
  host: Host,
  binding: ManagedBinding,
  scope: AntigravityUpgradeBlockerScope = {},
  target?: CandidateTarget,
): AntigravityUpgradeBlockers {
  const parsed = managedBindingRowSchema.safeParse(binding);
  if (
    !parsed.success ||
    binding.provider !== "antigravity" ||
    binding.storageScope !== "shared-slot" ||
    binding.retiredAt !== null ||
    !nonempty(host.runtimeBootId)
  )
    return unavailable("binding-unverified");
  try {
    return (
      withManagedLedgerReader(
        host.dataDir,
        (database) => {
          database.exec("BEGIN");
          try {
            return inspect(database, host, parsed.data, scope, target);
          } finally {
            database.exec("ROLLBACK");
          }
        },
        "no-wait",
      ) ?? unavailable("ledger-unavailable")
    );
  } catch {
    return unavailable("ledger-unavailable");
  }
}
