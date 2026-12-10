const stages = [
  "manual-check",
  "preflight",
  "preflight-owner",
  "preflight-recheck",
  "startup-owner",
  "before-write",
  "queue-restore",
] as const;

const checks = [
  "checkpoint",
  "host-shutdown",
  "usage-hold",
  "host-settings",
  "session-record",
  "session-released",
  "session-fresh",
  "native-session",
  "workspace-id",
  "session-generation",
  "terminal-bridge",
  "location",
  "workspace-path",
  "config-home",
  "external-owner",
  "background-owner",
  "runner-present",
  "pending-ownership",
  "turn-status",
  "turn-outcome",
  "turn-id",
  "runner-changed",
  "owner-lease",
  "settings-ack",
  "model",
  "permission-mode",
  "effort",
  "transcript-type",
  "transcript-identity",
  "transcript-size",
  "transcript-timestamps",
  "transcript-tail",
  "transcript-read",
  "transcript-fingerprint",
] as const;

export type ClaudeQuitValidationStage = (typeof stages)[number];
export type ClaudeQuitValidationCheck = (typeof checks)[number];
export type NoteClaudeQuitValidation = (
  check: ClaudeQuitValidationCheck,
  outcome?: ClaudeQuitValidationTrace["outcome"],
) => void;

export type ClaudeQuitValidationTrace = {
  kind: "claude-quit-validation";
  stage: ClaudeQuitValidationStage;
  check: ClaudeQuitValidationCheck;
  outcome: "refused" | "unavailable";
  requestFingerprint?: string;
};

export function projectClaudeQuitValidationTrace(
  value: Record<string, unknown>,
): ClaudeQuitValidationTrace | undefined {
  const stage = stages.find((entry) => entry === value.stage);
  const check = checks.find((entry) => entry === value.check);
  const { outcome, requestFingerprint } = value;
  if (!stage || !check || (outcome !== "refused" && outcome !== "unavailable")) return;
  return {
    kind: "claude-quit-validation",
    stage,
    check,
    outcome,
    ...(typeof requestFingerprint === "string" && /^[0-9a-f]{16}$/.test(requestFingerprint)
      ? { requestFingerprint }
      : {}),
  };
}
