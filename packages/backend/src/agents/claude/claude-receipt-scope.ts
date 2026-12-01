import {
  CLAUDE_COMMAND_REFUSALS,
  claudeInputUsesSlashCommand,
  parseRemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { stableJson } from "../../sessions/control-admission";
import {
  controlReceiptFingerprint,
  finishControlReceiptInTransaction,
} from "../../sessions/control-receipts";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  readPendingManagedCommands,
  type UnknownManagedCommands,
} from "../../managed-ledger";

import { sessionCommandKind } from "../../sessions/session-state";
import { claudeCommandFingerprintInput, validClaudeDeviceId } from "./claude-host-state";
import { claudeManagedSessionIdPattern } from "./claude-managed-record";
import { uuidPattern } from "./claude-quit-evidence";

export function claudeCommandKind(evidence: Record<string, unknown> | null) {
  const operation = evidence?.operation;
  if (operation === "send" && evidence?.workKind === "report") return "report";
  return sessionCommandKind(
    operation,
    evidence?.executionMode === "claude-follower" ? "terminal" : "agentkib",
  );
}

/** Only unresolved execution ownership can prevent an independent command. */
export function claudeOwnershipPending(
  commands: UnknownManagedCommands,
  transferring = false,
): boolean {
  return commands.some(({ evidence }) => {
    const kind = claudeCommandKind(evidence);
    return kind === "lease" || (transferring && kind === "unclassified");
  });
}

export function claudeHasPendingOwnership(
  dataDir: string,
  sessionId: string,
  transferring = false,
): boolean {
  return claudeOwnershipPending(readPendingManagedCommands(dataDir, sessionId), transferring);
}

export function claudeAcceptedReceipt(
  sessionId: string,
  requestId: string,
  runtimeBootId: string,
  publicInputHash?: string,
  live?: Record<string, unknown>,
  input?: unknown,
) {
  return {
    accepted: true,
    completed: false,
    requestId,
    sessionId,
    runtimeBootId,
    controlOutcome: "accepted",
    ...(claudeInputUsesSlashCommand(input) ? { nativeMessageId: null } : {}),
    ...(publicInputHash ? { publicInputHash } : {}),
    ...(live ? { live } : {}),
  };
}

export function claudeCommandRecorded(dataDir: string, requestId: string): boolean {
  const database = openManagedLedger(dataDir);
  if (!database) return false;
  try {
    return Boolean(
      database.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(requestId),
    );
  } finally {
    database.close();
  }
}

/** Preserve the original request's receipt if a valid control is refused before dispatch. */
export function recordClaudeControlPreflightRefusal(
  dataDir: string,
  bootId: string,
  id: string,
  value: Record<string, unknown>,
  reason: string,
): Record<string, unknown> | undefined {
  const { operation, requestId, deviceId, runtimeBootId, publicInputHash } = value;
  const hostMutation = [
    "settings",
    "queue-add",
    "queue-update",
    "queue-delete",
    "queue-reorder",
    "queue-steer",
    "queue-pause",
    "queue-resume",
  ].some((name) => name === operation);
  if (
    !hostMutation &&
    !["steer", "stop", "approve", "answer"].some((name) => name === operation) &&
    (operation !== "send" ||
      runtimeBootId !== bootId ||
      ![
        "claude-owner-busy",
        "claude-background-session-running",
        "claude-owner-check-unavailable",
        "session-already-bridged",
        "claude-bridge-registry-invalid",
        "claude-terminal-handover-unavailable",
        "claude-terminal-handover-workspace-unavailable",
        "claude-terminal-handover-model-unconfirmed",
        "claude-terminal-handover-permission-unconfirmed",
        "claude-session-fingerprint-changed",
        "claude-terminal-report-unconfirmed",
        "claude-terminal-report-owner-unavailable",
        ...CLAUDE_COMMAND_REFUSALS,
      ].includes(reason))
  )
    return;
  if (
    !claudeManagedSessionIdPattern.test(id) ||
    !validClaudeDeviceId(deviceId) ||
    typeof requestId !== "string" ||
    !uuidPattern.test(requestId) ||
    typeof runtimeBootId !== "string" ||
    !runtimeBootId ||
    value.experimentalEnabled !== true ||
    !Number.isSafeInteger(value.expectedRevision) ||
    Number(value.expectedRevision) < 0 ||
    (publicInputHash !== undefined &&
      (typeof publicInputHash !== "string" || !/^[a-f0-9]{64}$/.test(publicInputHash)))
  )
    return;
  const { runtimeBootId: _boot, schedulePermitId: _permit, ...logical } = value;
  const fingerprint = controlReceiptFingerprint(
    hostMutation ? claudeCommandFingerprintInput(value) : stableJson(logical),
  );
  const result = {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    requestId,
    sessionId: id,
    runtimeBootId,
    error:
      operation === "send"
        ? reason
        : runtimeBootId !== bootId
          ? "stale-runtime-boot"
          : (parseRemoteErrorCode(reason) ??
            ([
              "session-runner-unavailable",
              "session-released",
              "unsupported-Claude-version",
            ].includes(reason)
              ? reason
              : "control-preflight-rejected")),
    ...(publicInputHash ? { publicInputHash } : {}),
  };
  // Native controls claim before writing, and host-only queue changes commit with their receipt.
  // Check and record the absence atomically. An existing claim always takes precedence.
  const database = openManagedLedger(dataDir, true)!;
  try {
    beginManagedLedgerWrite(database);
    const prior = database
      .prepare(
        "SELECT session_id, device_id, fingerprint, phase, result FROM managed_commands WHERE request_id=?",
      )
      .get(requestId);
    if (prior) {
      if (
        prior.session_id === id &&
        prior.device_id === deviceId &&
        prior.fingerprint === fingerprint &&
        prior.phase === "resolved" &&
        typeof prior.result === "string"
      ) {
        const settled = JSON.parse(prior.result) as Record<string, unknown>;
        if (settled.controlOutcome === "not-dispatched") return settled;
      }
      return;
    }
    finishControlReceiptInTransaction(database, {
      requestId,
      sessionId: id,
      deviceId,
      fingerprint,
      result,
      evidence: {
        operation,
        executionMode: "claude-managed",
        runtimeBootId: bootId,
        ...(publicInputHash ? { publicInputHash } : {}),
      },
    });
    database.exec("COMMIT");
    return result;
  } finally {
    database.close();
  }
}
