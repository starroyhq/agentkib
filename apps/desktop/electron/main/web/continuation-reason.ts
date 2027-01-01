import {
  CLAUDE_COMMAND_REFUSALS,
  DSH_COMMAND_REFUSALS,
  REMOTE_ERROR_CODES,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { snapshotField } from "./catalog-stream";

const continuationReasons: readonly RemoteErrorCode[] = [
  // A slash command AgentKib did not send; clients explain each one.
  ...CLAUDE_COMMAND_REFUSALS,
  REMOTE_ERROR_CODES.sessionCompacting,
  REMOTE_ERROR_CODES.codexOwnerBusy,
  REMOTE_ERROR_CODES.codexCliVersionTooOld,
  REMOTE_ERROR_CODES.codexCliUnavailable,
  REMOTE_ERROR_CODES.codexCliVersionUnavailable,
  REMOTE_ERROR_CODES.codexOwnerCheckUnavailable,
  REMOTE_ERROR_CODES.unsupportedCodexCliVersion,
  REMOTE_ERROR_CODES.unsupportedModelDetail,
  REMOTE_ERROR_CODES.accountRestricted,
  REMOTE_ERROR_CODES.modelUnverified,
  REMOTE_ERROR_CODES.unsupportedEffortDetail,
  REMOTE_ERROR_CODES.nativeModelUnconfirmed,
  REMOTE_ERROR_CODES.nativeEffortUnconfirmed,
  REMOTE_ERROR_CODES.createPermissionUnconfirmed,
  // Verified Codex policy diagnostics. Raw native settings stay on the host.
  REMOTE_ERROR_CODES.nativePolicyUnconfirmed,
  REMOTE_ERROR_CODES.nativePolicyFullAccessRequired,
  REMOTE_ERROR_CODES.nativePolicyCwdMismatch,
  REMOTE_ERROR_CODES.nativePolicyApprovalPolicyMismatch,
  REMOTE_ERROR_CODES.nativePolicyApprovalsReviewerMismatch,
  REMOTE_ERROR_CODES.nativePolicySandboxTypeMismatch,
  REMOTE_ERROR_CODES.nativePolicySandboxNetworkMismatch,
  REMOTE_ERROR_CODES.nativePolicySandboxWritableRootsMismatch,
  REMOTE_ERROR_CODES.nativePolicySandboxTmpdirMismatch,
  REMOTE_ERROR_CODES.nativePolicySandboxSlashTmpMismatch,
  REMOTE_ERROR_CODES.nativePolicySandboxReadAccessMismatch,
  REMOTE_ERROR_CODES.claudeOwnerBusy,
  REMOTE_ERROR_CODES.claudeBackgroundSessionRunning,
  REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable,
  REMOTE_ERROR_CODES.claudeTerminalHandoverModelUnconfirmed,
  REMOTE_ERROR_CODES.claudeTerminalHandoverPermissionUnconfirmed,
  REMOTE_ERROR_CODES.claudeTerminalHandoverUnavailable,
  REMOTE_ERROR_CODES.claudeTerminalHandoverWorkspaceUnavailable,
  REMOTE_ERROR_CODES.claudeTerminalReportOwnerUnavailable,
  REMOTE_ERROR_CODES.claudeTerminalReportUnconfirmed,
  REMOTE_ERROR_CODES.ownerOpenedElsewhere,
  REMOTE_ERROR_CODES.claudeCliUnavailable,
  REMOTE_ERROR_CODES.claudeCliTooOld,
  REMOTE_ERROR_CODES.platformUnsupported,
  REMOTE_ERROR_CODES.followerOperationUnverified,
  // The executor refused an image: its model takes none, or the image is outside its limits.
  REMOTE_ERROR_CODES.modelImagesUnsupported,
  REMOTE_ERROR_CODES.attachmentInvalid,
  // The attachment file no longer held the checked bytes when the executor read it.
  REMOTE_ERROR_CODES.attachmentChangedDetail,
  REMOTE_ERROR_CODES.attachmentUnavailable,
  REMOTE_ERROR_CODES.dshAttachmentsUnavailable,
  // DeepSeek Harness: a slash command it did not take or did not finish, and goal changes it
  // refused because the goal changed meanwhile or allows no such change now.
  ...DSH_COMMAND_REFUSALS,
  REMOTE_ERROR_CODES.dshCommandUnavailable,
  REMOTE_ERROR_CODES.dshCommandFailed,
  // Starting DeepSeek Harness in the background failed, or another DSH holds the session.
  REMOTE_ERROR_CODES.dshStartFailed,
  REMOTE_ERROR_CODES.dshVersionUnsupported,
  REMOTE_ERROR_CODES.dshLauncherUnavailable,
  REMOTE_ERROR_CODES.dshExited,
  REMOTE_ERROR_CODES.dshSessionInUse,
  REMOTE_ERROR_CODES.dshNativeStatusUnknown,
  REMOTE_ERROR_CODES.goalChanged,
  REMOTE_ERROR_CODES.goalActionUnavailable,
  REMOTE_ERROR_CODES.goalRoundsExhausted,
  REMOTE_ERROR_CODES.goalTokenBudgetUnavailable,
  // Devin CLI refused before running a turn; clients explain each one, and the desktop offers
  // to open Devin's own login or workspace trust in a terminal.
  REMOTE_ERROR_CODES.devinLoginRequired,
  REMOTE_ERROR_CODES.devinWorkspaceUntrusted,
  REMOTE_ERROR_CODES.devinCliUnavailable,
  REMOTE_ERROR_CODES.devinCliUpdateRequired,
  REMOTE_ERROR_CODES.devinRunFailed,
  REMOTE_ERROR_CODES.devinRunStopped,
  REMOTE_ERROR_CODES.devinSessionNotFound,
  REMOTE_ERROR_CODES.sessionOpenElsewhere,
  REMOTE_ERROR_CODES.attachmentsUnsupported,
  // Antigravity CLI's `agy acp` could not run or finish a turn; clients explain each one.
  REMOTE_ERROR_CODES.antigravityCliUnavailable,
  REMOTE_ERROR_CODES.antigravityLoginRequired,
  REMOTE_ERROR_CODES.antigravityUsageLimited,
  REMOTE_ERROR_CODES.antigravityRunFailed,
];

/** Keep the follower diagnostic separate from the existing rejection code. */
function codexDesktopIpcRefusal(reason: unknown) {
  return reason === REMOTE_ERROR_CODES.codexDesktopIpcUnavailable ? reason : undefined;
}

/** Only these owner diagnostics may cross the host boundary as public reasons. */
export function continuationPreflightReason(
  reason: unknown,
  fallback: RemoteErrorCode = REMOTE_ERROR_CODES.controlPreflightRejected,
): RemoteErrorCode {
  return continuationReasons.find((code) => code === reason) ?? fallback;
}

export function sendAdmissionRefusal(snapshot: unknown) {
  const reason = snapshotField(snapshot, "reason");
  return [
    continuationPreflightReason(
      snapshotField(snapshot, "ownershipReason") ?? reason,
      REMOTE_ERROR_CODES.controlUnavailable,
    ),
    undefined,
    codexDesktopIpcRefusal(reason),
  ] as const;
}

export function continuationRuntimeRefusal(
  result: unknown,
): readonly [RemoteErrorCode, undefined, RemoteErrorCode | undefined] {
  const reason = snapshotField(result, "reason") ?? snapshotField(result, "error");
  if (reason === "stale-runtime-boot")
    return [REMOTE_ERROR_CODES.staleBoot, undefined, undefined] as const;
  const sendRefusal = [
    REMOTE_ERROR_CODES.sendAdmissionUnsettled,
    REMOTE_ERROR_CODES.sendAdmissionRevisionUnavailable,
    REMOTE_ERROR_CODES.turnInterleaved,
    REMOTE_ERROR_CODES.settingsChanged,
    REMOTE_ERROR_CODES.bindingChanged,
    REMOTE_ERROR_CODES.runtimeRestarted,
  ].find((code) => reason === code);
  if (sendRefusal) return [REMOTE_ERROR_CODES.staleState, undefined, sendRefusal] as const;
  if (reason === "stale-Claude-revision")
    return [REMOTE_ERROR_CODES.staleState, undefined, undefined] as const;
  return [continuationPreflightReason(reason), undefined, codexDesktopIpcRefusal(reason)] as const;
}
