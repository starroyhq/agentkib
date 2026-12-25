import {
  controlRequestFingerprint,
  workerReviewRequestFingerprint,
} from "../../control-delivery-trace";
import {
  managedBindingRowSchema,
  type ManagedBinding,
} from "../../sessions/managed-binding-record";
import { withAntigravityUpgradeFacts, type AntigravityUpgradeSnapshot } from "./upgrade-facts";
import type { UpgradeCommandRow } from "./upgrade-command-candidates";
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
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

type CandidateTarget = { requestId?: string };

function unavailable(
  problem: Extract<AntigravityUpgradeBlockers, { status: "unavailable" }>["problem"],
): AntigravityUpgradeBlockers {
  return { status: "unavailable", problem, blockers: [], waitFor: [] };
}

export function projectAntigravityUpgradeBlockers(
  { database, facts }: AntigravityUpgradeSnapshot,
  binding: ManagedBinding,
  scope: AntigravityUpgradeBlockerScope,
  target?: CandidateTarget,
): AntigravityUpgradeBlockers {
  if (
    target &&
    scope.assignment &&
    !assignedAntigravityBlockerTarget(database, binding, scope.assignment)
  )
    return unavailable("assignment-unverified");
  const candidates: Array<{
    row: UpgradeCommandRow;
    detail: Omit<AntigravityUpgradeBlocker, "ordinal" | "source" | "hostTerminal">;
  }> = [];
  let truncated = false;
  for (const fact of facts) {
    if (target && fact.candidate.row.request_id !== target.requestId) continue;
    if (
      fact.state !== "unresolved" &&
      !(target && fact.state === "resident" && fact.operation === "send")
    )
      continue;
    if (candidates.length === rowLimit) {
      truncated = true;
      break;
    }
    const { row } = fact.candidate;
    const detail: (typeof candidates)[number]["detail"] = {
      operation: fact.operation,
      attribution: fact.attribution,
      acceptance: fact.acceptance,
      missing: gaps.filter((gap) =>
        gap === "execution-identity"
          ? !fact.nativeExecution
          : gap === "parent-terminal"
            ? !fact.parentTerminal
            : true,
      ),
    };
    if (
      fact.exactReceipt &&
      typeof scope.receiptDeviceId === "string" &&
      scope.receiptDeviceId &&
      row.device_id === scope.receiptDeviceId &&
      (controlRequestFingerprint(row.request_id) || workerReviewRequestFingerprint(row.request_id))
    )
      detail.receiptRequestId = row.request_id;
    candidates.push({ row, detail });
  }
  const observations =
    scope.assignment && !target
      ? readAntigravityBlockerHostObservations(
          database,
          binding,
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
  const result = withAntigravityUpgradeFacts(host, parsed.data, (snapshot) =>
    projectAntigravityUpgradeBlockers(snapshot, parsed.data, scope, target),
  );
  return "reason" in result
    ? unavailable(
        result.reason === "old-binding-unverified" ? "binding-unverified" : "ledger-unavailable",
      )
    : result;
}
