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
import {
  antigravityCommandCandidates,
  confirmedCreateInCurrentBoot,
  confirmedCurrentControl,
  verifiedCreateWithoutPrompt,
  readUpgradeCommandRecord,
  type UpgradeCommandRow,
} from "./upgrade-command-candidates";
import { antigravityCreateInProgress } from "./create-first-write";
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
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

type CandidateTarget = { requestId?: string };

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

function classify(
  row: UpgradeCommandRow,
  binding: ManagedBinding,
  scope: AntigravityUpgradeBlockerScope,
  contradictoryCreate: boolean,
) {
  const evidence = readUpgradeCommandRecord(row.evidence);
  const result = readUpgradeCommandRecord(row.result);
  const operation =
    evidence?.operation === "send"
      ? "send"
      : evidence?.operation === "create"
        ? "create"
        : "control";
  const isCreate =
    operation === "create" && row.session_id === `antigravity-create:${row.request_id}`;
  const directTarget = row.session_id === binding.sessionId && operation !== "create";
  const exactTarget =
    directTarget ||
    (isCreate &&
      evidence?.agyCreateSessionId === binding.sessionId &&
      (result?.sessionId === undefined || result.sessionId === binding.sessionId));
  const contradicts =
    contradictoryCreate ||
    contradictsBinding(evidence, binding) ||
    (evidence?.workspaceId !== undefined && evidence.workspaceId !== binding.workspaceId) ||
    (evidence?.executionMode !== undefined && evidence.executionMode !== executionMode);
  const scoped =
    !contradicts &&
    row.claim_version === 1 &&
    exactTarget &&
    evidence?.executionMode === executionMode &&
    evidence.workspaceId === binding.workspaceId;
  const ack =
    scoped &&
    nonempty(evidence.runtimeBootId) &&
    row.phase === "resolved" &&
    result?.requestId === row.request_id &&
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
    (controlRequestFingerprint(row.request_id) || workerReviewRequestFingerprint(row.request_id)) &&
    nonempty(scope.receiptDeviceId) &&
    row.device_id === scope.receiptDeviceId
  )
    detail.receiptRequestId = row.request_id;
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
  const candidates: Array<{
    row: UpgradeCommandRow;
    detail: NonNullable<ReturnType<typeof classify>>;
  }> = [];
  let truncated = false;
  if (!target || target.requestId) {
    let seen = 0;
    for (const candidate of antigravityCommandCandidates(database, current.binding)) {
      const { row, evidence, conflict, result, linkedCreate, workspaceCreate, missingCommand } =
        candidate;
      if (target && row.request_id !== target.requestId) continue;
      if (
        !target &&
        !conflict &&
        evidence &&
        ((workspaceCreate &&
          (verifiedCreateWithoutPrompt(row, evidence, result, false) ||
            (row.phase === "prepared" &&
              row.result === null &&
              antigravityCreateInProgress(host.dataDir, row.request_id, row.evidence)))) ||
          confirmedCreateInCurrentBoot(candidate, host.runtimeBootId, current.binding.sessionId) ||
          confirmedCurrentControl(candidate, current.binding, host.runtimeBootId) ||
          (!linkedCreate &&
            !workspaceCreate &&
            !candidate.derived &&
            row.phase === "prepared" &&
            evidence.runtimeBootId === host.runtimeBootId))
      )
        continue;
      if (++seen > rowLimit) {
        truncated = true;
        break;
      }
      const detail = classify(row, current.binding, scope, conflict);
      if (detail && missingCommand) detail.operation = "send";
      if (detail) candidates.push({ row, detail });
    }
  }
  const observations =
    scope.assignment && !target
      ? readAntigravityBlockerHostObservations(
          database,
          current.binding,
          scope.assignment,
          candidates
            .filter(({ detail }) => detail.operation === "send")
            .map(({ row }) => ({
              requestId: row.request_id,
              deviceId: row.device_id,
            })),
        )
      : new Map();
  if (!observations) return unavailable("assignment-unverified");
  const blockers: AntigravityUpgradeBlocker[] = candidates.map(({ row, detail }, index) => {
    const observation = detail.operation === "send" ? observations.get(row.request_id) : undefined;
    return {
      ordinal: index + 1,
      ...detail,
      source: observation?.source ?? "unattributed",
      hostTerminal: observation?.terminal ?? "missing",
    };
  });
  const status = truncated ? "truncated" : "readable";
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
