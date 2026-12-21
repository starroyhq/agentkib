import { REMOTE_FEATURE_VERSIONS, type SessionQuestionOption } from "./generated/remote-contract";

/** An ACP request the host confirmed has no usable decision. A device's lack of access is separate. */
export function isUnavailableAcpApproval(approval: unknown): boolean {
  if (!approval || typeof approval !== "object") return false;
  const { method, supported, unsupportedReason } = approval as Record<string, unknown>;
  return (
    method === "session/request_permission" &&
    supported === false &&
    typeof unsupportedReason === "string" &&
    unsupportedReason.length > 0
  );
}

/** A known rule was withdrawn. The remaining decisions require the complete approval card. */
export function approvalRequiresFullCard(approval: unknown): boolean {
  if (!approval || typeof approval !== "object") return false;
  const { method, supported, unsupportedMetadata } = approval as Record<string, unknown>;
  return (
    method === "item/commandExecution/requestApproval" &&
    supported === true &&
    Array.isArray(unsupportedMetadata) &&
    unsupportedMetadata.some(
      (entry) => entry?.field === "proposedExecpolicyAmendment" && entry.type === "array",
    )
  );
}

export type SessionInteractionRiskReason =
  | "deletion"
  | "network"
  | "dependency-install"
  | "outside-workspace"
  | "git-push"
  | "unknown-operation"
  | "unknown-workspace"
  | "workspace-write"
  | "read-only"
  | "test"
  | "static-check"
  | "question";

export interface SessionInteractionRisk {
  level: "high" | "file-modification" | "low";
  reason: SessionInteractionRiskReason;
}

export interface SessionInteractionDecision {
  /** Only valid for this interaction binding. */
  id: string;
  kind: "allow" | "deny" | "cancel" | "answer" | "native";
  scope: "once" | "session" | "persistent" | "unknown";
  /** Native label for choices without a standardized action. */
  label?: string;
  lockScreen: boolean;
  available: boolean;
}

export interface SessionInteractionQuestion {
  id: string;
  header?: string;
  question: string;
  options: SessionQuestionOption[];
  isSecret?: boolean;
  secret?: boolean;
  multiSelect: boolean;
  allowCustom: boolean;
}

export interface SessionPendingInteraction {
  version: typeof REMOTE_FEATURE_VERSIONS.pendingInteractions;
  kind: "approval" | "question";
  binding: {
    sessionId: string;
    runtimeBootId: string;
    turnId: string;
    /** Native request identity, separate from the UUID of the submission receipt. */
    requestId: string | number;
    revision: number;
  };
  /** Verbatim, untrusted agent text. Absent if the agent gave no explanation. */
  summary?: string;
  toolName?: string;
  command?: string | readonly string[];
  cwd?: string;
  parameters?: unknown;
  risk: SessionInteractionRisk;
  decisions: SessionInteractionDecision[];
  questions?: SessionInteractionQuestion[];
}
