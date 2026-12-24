import type { Access, Live, SessionCapabilities } from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";
import { alternateFollowUpShortcut } from "../preferences/send-while-running";
import type { sendAdmissionPhase } from "./session-send-admission";
import { composerSendStateCopy } from "./composer-send-state-copy";

export type SendAdmissionPhase = ReturnType<typeof sendAdmissionPhase>;

export type ComposerSendState = "ready" | "queue" | "in-progress" | "blocked";

export type ComposerSendSubstate =
  | "ready-empty"
  | "ready-direct"
  | "ready-command"
  | "ready-handoff"
  | "queue-auto"
  | "queue-paused"
  | "queue-steer"
  | "queue-empty-running"
  | "stopping"
  | "resuming-queue"
  | "flushing-settings"
  | "sending"
  | "uploading"
  | "verifying-busy"
  | "waiting-stream"
  | "verifying"
  | "unlisted"
  | "workspace"
  | "authority"
  | "inconsistent"
  | "disconnected"
  | "write-lock"
  | "degraded"
  | "provider-disabled"
  | "external-owner"
  | "waiting-interaction"
  | "compacting-no-queue"
  | "running-no-queue"
  | "queue-draft-unsupported"
  | "queue-unavailable"
  | "access-denied"
  | "draft-attachment-failed"
  | "draft-resource-invalid"
  | "draft-capability-blocked"
  | "draft-too-long"
  | "draft-occupied"
  | "outcome-blocked"
  | "other-busy"
  | "read-only";

export type ComposerPrimarySendMode = "send" | "queue-add" | "steer";
export type ComposerSendTone = "muted" | "info" | "teal" | "amber" | "red";

export interface ComposerSendPresentation {
  state: ComposerSendState;
  substate: ComposerSendSubstate;
  primaryMode: ComposerPrimarySendMode;
  tone: ComposerSendTone;
  label: string;
  hint?: string;
  buttonTooltip?: string;
  delayed: boolean;
  showBar: boolean;
  showSpinner: boolean;
  showDot: boolean;
  pulseDot: boolean;
}

export interface ComposerSendStateInput {
  locale: InteractionLocale;
  admissionPhase?: SendAdmissionPhase;
  waitingForStream?: boolean;
  online: boolean;
  directSendReady: boolean;
  controlReady: boolean;
  canSend: boolean;
  canSubmit: boolean;
  canStop: boolean;
  busy: boolean;
  submitted: boolean;
  waitingForSettings: boolean;
  settingsOnlyBlocked?: boolean;
  resumingQueue: boolean;
  cancelling: boolean;
  lastSendAction: "send" | "steer" | "queue-add";
  followUp: boolean;
  followUpRequired: boolean;
  checkingFollowUp: boolean;
  runningReady: boolean;
  runningAction: "queue-add" | "steer";
  alternateAction: "queue-add" | "steer";
  alternateAvailable: boolean;
  queueAddGranted: boolean;
  queueAddReady: boolean;
  queueDraftAllowed: boolean;
  steerReady: boolean;
  queueHeld: boolean;
  queuePaused: boolean;
  queuePendingCount: number;
  showResumePrimary: boolean;
  compacting: boolean;
  draftEmpty: boolean;
  draftTooLong: boolean;
  draftReason?: string;
  occupiedDraft: boolean;
  hasUploadingAttachments: boolean;
  hasFailedAttachments: boolean;
  hasUnavailableResources: boolean;
  localCommandReady: boolean;
  writeLockLabel?: string;
  providerDisabled: boolean;
  degradedWriteBlocked: boolean;
  blocksSendOutcome: boolean;
  hasTerminalInteractionNotice: boolean;
  connectionReasonShown: boolean;
  workspaceResume: boolean;
  displayContinuation?: string;
  displayReason?: string;
  live?: Live;
  capabilities?: SessionCapabilities;
  access?: Access;
  selected: string;
  isMacOS?: boolean;
  explainReason?: (code: string) => string;
}

const EXTERNAL_OWNERSHIP_REASONS = new Set([
  "codex-owner-busy",
  "claude-owner-busy",
  "claude-background-session-running",
  "owner-opened-elsewhere",
]);

const WAITING_LIVE_STATUSES = new Set(["awaiting-approval", "waiting-approval", "waiting-input"]);

function stripTrailingSentencePunctuation(text: string): string {
  return text.trim().replace(/[。．.]+$/, "");
}

function readableReason(
  code: string | undefined | null,
  explainReason?: (code: string) => string,
): string | undefined {
  if (!code || !explainReason) return undefined;
  const explained = explainReason(code).trim();
  if (!explained || explained === code) return undefined;
  return stripTrailingSentencePunctuation(explained);
}

/**
 * Pure presentation projection from send-admission state machine output and
 * read-only composer state into the four send UX states. Never mutates or
 * grants dispatch authority.
 */
export function resolveComposerSendState(input: ComposerSendStateInput): ComposerSendPresentation {
  const copy = composerSendStateCopy[input.locale];
  const {
    admissionPhase,
    waitingForStream,
    online,
    directSendReady,
    canSubmit,
    busy,
    submitted,
    waitingForSettings,
    settingsOnlyBlocked,
    resumingQueue,
    cancelling,
    lastSendAction,
    followUp,
    followUpRequired,
    checkingFollowUp,
    runningReady,
    runningAction,
    alternateAction,
    alternateAvailable,
    queueAddGranted,
    queueAddReady,
    queueDraftAllowed,
    steerReady,
    queueHeld,
    queuePaused,
    queuePendingCount,
    showResumePrimary,
    compacting,
    draftEmpty,
    draftTooLong,
    draftReason,
    occupiedDraft,
    hasUploadingAttachments,
    hasFailedAttachments,
    hasUnavailableResources,
    localCommandReady,
    writeLockLabel,
    providerDisabled,
    degradedWriteBlocked,
    blocksSendOutcome,
    hasTerminalInteractionNotice,
    connectionReasonShown,
    workspaceResume,
    displayContinuation,
    displayReason,
    live,
    capabilities,
    access,
    selected,
    isMacOS,
    explainReason,
  } = input;

  const selectedLive = live?.sessionId === selected ? live : undefined;
  const selectedCapabilities = capabilities?.sessionId === selected ? capabilities : undefined;
  const shortcut = alternateFollowUpShortcut(isMacOS);
  const alternateHint = alternateAvailable
    ? copy.shortcutAlternate(
        shortcut,
        alternateAction === "steer" ? copy.shortSteer : copy.shortQueue,
      )
    : undefined;

  const blocked = (
    substate: ComposerSendSubstate,
    label: string,
    options?: {
      tone?: ComposerSendTone;
      showBar?: boolean;
      delayed?: boolean;
      showSpinner?: boolean;
      primaryMode?: ComposerPrimarySendMode;
    },
  ): ComposerSendPresentation => ({
    state: "blocked",
    substate,
    primaryMode: options?.primaryMode ?? "send",
    tone: options?.tone ?? "muted",
    label,
    buttonTooltip: label || undefined,
    delayed: options?.delayed ?? false,
    showBar: options?.showBar ?? Boolean(label),
    showSpinner: options?.showSpinner ?? false,
    showDot: !(options?.showSpinner ?? false),
    pulseDot: false,
  });

  const inProgress = (
    substate: ComposerSendSubstate,
    label: string,
    options?: {
      tone?: ComposerSendTone;
      delayed?: boolean;
      primaryMode?: ComposerPrimarySendMode;
    },
  ): ComposerSendPresentation => ({
    state: "in-progress",
    substate,
    primaryMode: options?.primaryMode ?? "send",
    tone: options?.tone ?? "info",
    label,
    buttonTooltip: label,
    delayed: options?.delayed ?? false,
    showBar: true,
    showSpinner: true,
    showDot: false,
    pulseDot: false,
  });

  const queue = (
    substate: ComposerSendSubstate,
    label: string,
    options?: {
      primaryMode?: ComposerPrimarySendMode;
      tone?: ComposerSendTone;
      hint?: string;
      pulseDot?: boolean;
      showBar?: boolean;
    },
  ): ComposerSendPresentation => ({
    state: "queue",
    substate,
    primaryMode: options?.primaryMode ?? "queue-add",
    tone: options?.tone ?? "info",
    label,
    hint: options?.hint,
    buttonTooltip: label,
    delayed: false,
    showBar: options?.showBar ?? true,
    showSpinner: false,
    showDot: true,
    pulseDot: options?.pulseDot ?? false,
  });

  // 1. De-duplicated hard overlays already owning composer surfaces.
  if (writeLockLabel) {
    return blocked("write-lock", writeLockLabel, { showBar: false });
  }
  if (degradedWriteBlocked) {
    return blocked("degraded", "", { showBar: false });
  }
  if (blocksSendOutcome) {
    return blocked("outcome-blocked", "", { showBar: false });
  }

  // 2. Active user-initiated progress phases take priority over passive states.
  if (cancelling) {
    return inProgress("stopping", copy.progressStopping, { tone: "info", delayed: false });
  }
  if (resumingQueue) {
    return inProgress("resuming-queue", copy.progressResumingQueue, {
      tone: "info",
      delayed: true,
    });
  }
  if (waitingForSettings) {
    return inProgress("flushing-settings", copy.progressSettings, {
      tone: "info",
      delayed: false,
    });
  }
  if (submitted) {
    const label =
      lastSendAction === "queue-add"
        ? copy.progressQueueing
        : lastSendAction === "steer"
          ? copy.progressSteering
          : copy.progressSending;
    return inProgress("sending", label, {
      tone: "info",
      delayed: true,
      primaryMode: lastSendAction,
    });
  }

  // 3. Authoritative send-admission state machine fences & transport loss.
  if (admissionPhase === "unlisted") {
    return blocked("unlisted", copy.blockedUnlisted, { tone: "red" });
  }
  if (waitingForStream) {
    return inProgress("waiting-stream", copy.progressWaitingStream, {
      tone: "info",
      delayed: true,
    });
  }
  if (admissionPhase === "workspace") {
    return blocked("workspace", copy.blockedWorkspace, { tone: "amber" });
  }
  if (admissionPhase === "authority") {
    return blocked("authority", copy.blockedAuthority, { tone: "amber" });
  }
  if (admissionPhase === "inconsistent") {
    return blocked("inconsistent", copy.blockedInconsistent, { tone: "amber" });
  }
  if (admissionPhase === "disconnected" || !online) {
    return blocked("disconnected", copy.blockedDisconnected, {
      tone: "amber",
      showBar: !connectionReasonShown,
    });
  }
  if (admissionPhase === "busy") {
    return inProgress("verifying-busy", copy.progressVerifyingBusy, {
      tone: "amber",
      delayed: true,
    });
  }

  // 4. Provider disabled & attachment / draft-level issues.
  if (providerDisabled) {
    return blocked("provider-disabled", copy.blockedProviderDisabled, { tone: "muted" });
  }
  if (hasFailedAttachments) {
    return blocked("draft-attachment-failed", copy.blockedAttachmentFailed, { tone: "red" });
  }
  if (hasUploadingAttachments) {
    return inProgress(
      "uploading",
      followUpRequired ? copy.progressUploadingQueue : copy.progressUploading,
      {
        tone: "info",
        delayed: false,
        primaryMode: followUpRequired ? "queue-add" : "send",
      },
    );
  }
  if (hasUnavailableResources) {
    return blocked("draft-resource-invalid", copy.blockedResourceInvalid, {
      tone: "amber",
      showBar: false,
    });
  }
  if (draftReason) {
    return blocked(
      "draft-capability-blocked",
      readableReason(draftReason, explainReason) ?? copy.blockedReadOnly,
      { tone: "amber" },
    );
  }
  if (occupiedDraft) {
    return blocked("draft-occupied", copy.blockedDraftOccupied, { tone: "muted" });
  }
  if (draftTooLong) {
    return blocked("draft-too-long", copy.blockedDraftTooLong, { tone: "red" });
  }

  // 5. Verification / settings-write in-flight phases.
  if (settingsOnlyBlocked) {
    return inProgress("verifying", copy.progressSettingsWait, { tone: "muted", delayed: false });
  }
  if (checkingFollowUp) {
    return inProgress("verifying", copy.progressVerifying, { tone: "muted", delayed: true });
  }

  // 6. Local slash commands bypass turn follow-up gates.
  if (localCommandReady && !draftEmpty) {
    return {
      state: "ready",
      substate: "ready-command",
      primaryMode: "send",
      tone: "muted",
      label: "",
      delayed: false,
      showBar: false,
      showSpinner: false,
      showDot: false,
      pulseDot: false,
    };
  }

  // 7. Paused queue empty-draft resume primary action (P31).
  if (showResumePrimary) {
    return queue("queue-paused", copy.queuePausedEmpty, {
      primaryMode: "send",
      tone: "amber",
    });
  }

  // 8. Follow-up / queue phase (running turn, compacting, or serial queue backlog).
  if (followUpRequired) {
    if (runningReady) {
      if (runningAction === "steer") {
        return queue("queue-steer", copy.queueSteer, {
          primaryMode: "steer",
          tone: "teal",
          hint: alternateHint,
        });
      }
      if (queuePaused) {
        return queue("queue-paused", copy.queuePausedDraft, {
          primaryMode: "queue-add",
          tone: "amber",
        });
      }
      const label = compacting
        ? copy.queueCompacting
        : !followUp && queueHeld
          ? copy.queueHeldAuto
          : queuePendingCount > 0
            ? copy.queueAutoCount(queuePendingCount)
            : copy.queueAuto;
      return queue("queue-auto", label, {
        primaryMode: "queue-add",
        tone: "info",
        hint: alternateHint,
      });
    }

    if (draftEmpty) {
      if (queuePaused && queueAddGranted) {
        return queue("queue-paused", copy.queuePausedDraft, {
          primaryMode: "queue-add",
          tone: "amber",
        });
      }
      if (queueAddGranted || (steerReady && !compacting)) {
        const prefersSteer = runningAction === "steer" && steerReady && !compacting;
        return queue(
          "queue-empty-running",
          prefersSteer ? copy.queueEmptySteer : copy.queueEmptyQueue,
          {
            primaryMode: prefersSteer ? "steer" : "queue-add",
            tone: prefersSteer ? "teal" : "info",
            pulseDot: true,
          },
        );
      }
      if (!directSendReady && admissionPhase === "unverified") {
        return inProgress("verifying", copy.progressVerifying, { tone: "muted", delayed: true });
      }
      return blocked(
        compacting ? "compacting-no-queue" : "running-no-queue",
        compacting ? copy.blockedCompacting : copy.blockedRunningNoQueue,
        { tone: "muted" },
      );
    }

    // Non-empty draft that cannot follow up right now.
    if (compacting && runningAction === "steer" && queueAddReady) {
      return queue("queue-auto", copy.queueCompactingAlternate(shortcut), {
        primaryMode: "queue-add",
        tone: "info",
        hint: copy.shortcutAlternate(shortcut, copy.shortQueue),
      });
    }
    if (queueAddGranted && !queueDraftAllowed) {
      return blocked("queue-draft-unsupported", copy.blockedQueueDraftUnsupported, {
        tone: "amber",
        primaryMode: queueHeld ? "queue-add" : "send",
      });
    }
    if (queueHeld && !queueAddGranted) {
      return blocked("queue-unavailable", copy.blockedQueueUnavailable, {
        tone: "muted",
        primaryMode: "queue-add",
      });
    }
    if (busy) {
      return blocked("other-busy", copy.blockedOtherBusy, {
        tone: "muted",
        delayed: true,
        showSpinner: true,
      });
    }
    return blocked(
      compacting ? "compacting-no-queue" : "running-no-queue",
      compacting ? copy.blockedCompacting : copy.blockedRunningNoQueue,
      { tone: "muted" },
    );
  }

  // 9. Ready to send directly.
  if (canSubmit && admissionPhase !== "unverified") {
    if (draftEmpty) {
      return {
        state: "ready",
        substate: "ready-empty",
        primaryMode: "send",
        tone: "muted",
        label: "",
        delayed: false,
        showBar: false,
        showSpinner: false,
        showDot: false,
        pulseDot: false,
      };
    }
    if (selectedLive?.ownerHandoff === true || workspaceResume) {
      return {
        state: "ready",
        substate: "ready-handoff",
        primaryMode: "send",
        tone: "muted",
        label: "",
        buttonTooltip: copy.handoffTitle,
        delayed: false,
        showBar: false,
        showSpinner: false,
        showDot: false,
        pulseDot: false,
      };
    }
    return {
      state: "ready",
      substate: "ready-direct",
      primaryMode: "send",
      tone: "muted",
      label: "",
      delayed: false,
      showBar: false,
      showSpinner: false,
      showDot: false,
      pulseDot: false,
    };
  }

  // 10. Non-sendable reasons when idle / denied / unverified.
  if (
    displayContinuation === "busy" ||
    EXTERNAL_OWNERSHIP_REASONS.has(selectedLive?.ownershipReason ?? "") ||
    EXTERNAL_OWNERSHIP_REASONS.has(selectedLive?.reason ?? "")
  ) {
    return blocked("external-owner", copy.blockedExternalOwner, { tone: "muted" });
  }

  if (
    WAITING_LIVE_STATUSES.has(selectedLive?.status ?? "") ||
    (selectedLive?.approvals?.length ?? 0) > 0 ||
    (selectedLive?.questions?.length ?? 0) > 0
  ) {
    return blocked("waiting-interaction", copy.blockedWaitingInteraction, {
      tone: "amber",
      showBar: !hasTerminalInteractionNotice,
    });
  }

  if (compacting) {
    return blocked("compacting-no-queue", copy.blockedCompacting, { tone: "muted" });
  }

  if (busy) {
    return blocked("other-busy", copy.blockedOtherBusy, {
      tone: "muted",
      delayed: true,
      showSpinner: true,
    });
  }

  if (access?.status !== undefined && access.status !== "approved") {
    return blocked("access-denied", copy.blockedAccessUnapproved, { tone: "muted" });
  }
  if (access?.protocolVersion !== undefined && access.protocolVersion !== 2) {
    return blocked("access-denied", copy.blockedAccessProtocol, { tone: "muted" });
  }
  if (access?.experimentalEnabled === false) {
    return blocked("access-denied", copy.blockedAccessDisabled, { tone: "muted" });
  }
  if (access?.device?.send === false) {
    return blocked("access-denied", copy.blockedAccessNoSend, { tone: "muted" });
  }

  if (displayContinuation === "terminal-watch") {
    return blocked("read-only", copy.blockedTerminalWatch, { tone: "muted" });
  }

  if (
    admissionPhase === "unverified" ||
    (!directSendReady &&
      admissionPhase !== "denied" &&
      !selectedLive?.reason &&
      !selectedCapabilities?.features.send?.reason)
  ) {
    return inProgress("verifying", copy.progressVerifying, { tone: "muted", delayed: true });
  }

  const reasonCode =
    selectedLive?.reason ||
    selectedLive?.sendDisabledReason ||
    selectedCapabilities?.features.send?.reason ||
    selectedCapabilities?.reason;
  const explained = reasonCode
    ? (readableReason(reasonCode, explainReason) ??
      (displayReason && displayReason !== reasonCode
        ? stripTrailingSentencePunctuation(displayReason)
        : undefined))
    : undefined;

  return blocked("read-only", explained || copy.blockedReadOnly, { tone: "muted" });
}
