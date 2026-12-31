import type { Access, Live, SessionCapabilities } from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";
import {
  isExternalSessionOwnershipReason,
  isWaitingInteractionStatus,
} from "../../session-turn-status";
import { alternateFollowUpShortcut } from "../preferences/send-while-running";
import type { sendAdmissionPhase } from "./session-send-admission";
import { composerSendStateCopy } from "./composer-send-state-copy";
import { latestSessionSchedule } from "./inline-queue-state";
import { usageLimitContinueAt, usageLimitTime } from "../../usage-limit-copy";

export type SendAdmissionPhase = ReturnType<typeof sendAdmissionPhase>;

export type ComposerSendState = "ready" | "queue" | "in-progress" | "blocked";

export const ALL_COMPOSER_SEND_SUBSTATES = [
  "ready-empty",
  "ready-direct",
  "ready-command",
  "ready-handoff",
  "queue-auto",
  "queue-paused",
  "queue-unverified",
  "queue-steer",
  "queue-empty-running",
  "stopping",
  "resuming-queue",
  "flushing-settings",
  "sending",
  "uploading",
  "verifying-busy",
  "waiting-stream",
  "verifying",
  "unlisted",
  "workspace",
  "authority",
  "inconsistent",
  "disconnected",
  "write-lock",
  "degraded",
  "provider-disabled",
  "external-owner",
  "waiting-interaction",
  "compacting-no-queue",
  "running-no-queue",
  "queue-draft-unsupported",
  "queue-unavailable",
  "access-denied",
  "draft-attachment-failed",
  "draft-resource-invalid",
  "draft-capability-blocked",
  "draft-too-long",
  "draft-occupied",
  "outcome-blocked",
  "other-busy",
  "read-only",
] as const;

export type ComposerSendSubstate = (typeof ALL_COMPOSER_SEND_SUBSTATES)[number];

export type ComposerPrimarySendMode = "send" | "queue-add" | "steer";
export type ComposerSendTone = "muted" | "info" | "teal" | "amber" | "red";
export type QueuePauseEvidence = "active" | "paused" | "unverified";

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
  canSubmit: boolean;
  busy: boolean;
  submitted: boolean;
  /** Detached in-flight send tracked by controller pendingSend / pendingMessagePreviews (e.g. managed Claude). */
  inFlightSend?: boolean;
  /** True when the transcript message row already carries the in-flight sending receipt. */
  sendReceiptInTranscript?: boolean;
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
  queuePauseState?: QueuePauseEvidence;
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
  hasInvalidHistoryReferences?: boolean;
  localCommandReady: boolean;
  localPanelBlocked?: boolean;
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

function accessDeniedCopy(
  access: Access | undefined,
  copy: (typeof composerSendStateCopy)[InteractionLocale],
): string | undefined {
  if (access?.status !== undefined && access.status !== "approved") {
    return copy.blockedAccessUnapproved;
  }
  if (access?.protocolVersion !== undefined && access.protocolVersion !== 2) {
    return copy.blockedAccessProtocol;
  }
  if (access?.experimentalEnabled === false) {
    return copy.blockedAccessDisabled;
  }
  if (access?.device?.send === false) {
    return copy.blockedAccessNoSend;
  }
  return undefined;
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
    inFlightSend = false,
    sendReceiptInTranscript = false,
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
    queuePauseState,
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
    hasInvalidHistoryReferences = false,
    localCommandReady,
    localPanelBlocked,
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
  const selectedSchedule = latestSessionSchedule(selected, selectedLive, selectedCapabilities);
  const pauseReason = selectedSchedule?.paused === true ? selectedSchedule.reason : undefined;
  const quotaContinueAt = usageLimitContinueAt(selectedLive?.usageLimit);
  const queuePausedDraftLabel =
    pauseReason === "usage-limit"
      ? quotaContinueAt !== null
        ? `Waiting for quota · ${usageLimitTime(input.locale, quotaContinueAt)}`
        : input.locale === "zh-CN"
          ? "等待额度恢复"
          : input.locale === "zh-Hant"
            ? "等待額度恢復"
            : input.locale === "ja-JP"
              ? "利用枠の回復待ち"
              : "Waiting for quota"
      : pauseReason === "authorization-changed"
        ? input.locale === "zh-CN"
          ? "需要重新授权"
          : input.locale === "zh-Hant"
            ? "需要重新授權"
            : input.locale === "ja-JP"
              ? "再認証が必要です"
              : "Authorization required"
        : pauseReason === "control-outcome-unconfirmed" ||
            pauseReason === "scheduled-input-unconfirmed"
          ? input.locale === "zh-CN"
            ? "需要核对未确认操作"
            : input.locale === "zh-Hant"
              ? "需要核對未確認操作"
              : input.locale === "ja-JP"
                ? "未確認の操作を確認してください"
                : "Check the unconfirmed operation"
          : copy.queuePausedDraft;
  const queuePausedEmptyLabel = queuePausedDraftLabel;
  const pauseState: QueuePauseEvidence = queuePauseState ?? (queuePaused ? "paused" : "active");
  const shortcut = alternateFollowUpShortcut(isMacOS);
  const shortQueueAction =
    pauseState === "paused"
      ? copy.shortQueuePaused
      : pauseState === "unverified"
        ? copy.shortQueueUnverified
        : copy.shortQueue;
  const alternateHint = alternateAvailable
    ? copy.shortcutAlternate(
        shortcut,
        alternateAction === "steer" ? copy.shortSteer : shortQueueAction,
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
      showBar?: boolean;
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
    showBar: options?.showBar ?? true,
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
  if (submitted || inFlightSend) {
    const action = submitted ? lastSendAction : "send";
    const label =
      action === "queue-add"
        ? copy.progressQueueing
        : action === "steer"
          ? copy.progressSteering
          : copy.progressSending;
    // Detached managed sends yield the inline text bar when the transcript row already owns
    // the sending receipt, while keeping the in-progress state and delayed button indicator.
    const yieldToTranscript = !submitted && sendReceiptInTranscript;
    return inProgress("sending", label, {
      tone: "info",
      delayed: true,
      showBar: !yieldToTranscript,
      primaryMode: action,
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
    const uploadFollowUp = followUpRequired && (followUp || queueHeld);
    const uploadSteer = uploadFollowUp && runningAction === "steer" && steerReady && !compacting;
    // Queue operation permission is independent of the host-confirmed attachment types.
    const uploadQueue = uploadFollowUp && !uploadSteer && queueAddGranted && queueDraftAllowed;
    return inProgress(
      "uploading",
      uploadSteer
        ? copy.progressUploadingSteer
        : uploadQueue
          ? copy.progressUploadingQueue
          : uploadFollowUp
            ? copy.progressUploadingPending
            : copy.progressUploading,
      {
        tone: "info",
        delayed: false,
        primaryMode: uploadSteer ? "steer" : uploadQueue ? "queue-add" : "send",
      },
    );
  }
  if (hasUnavailableResources || hasInvalidHistoryReferences) {
    return blocked("draft-resource-invalid", copy.blockedResourceInvalid, {
      tone: "amber",
      // ComposerFloatingNotices already shows resourceRemoved for workspace resources,
      // while invalid history references need the inline composer status bar.
      showBar: !hasUnavailableResources,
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

  if (localPanelBlocked) {
    return blocked("compacting-no-queue", copy.blockedCompactingPanel, { tone: "muted" });
  }

  // 5. Permitted local slash commands bypass settings-write and turn follow-up gates (F4a).
  if (localCommandReady && !draftEmpty && !compacting) {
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

  // 6. Verification / settings-write in-flight phases (U44: 300ms silent threshold).
  if (settingsOnlyBlocked) {
    return inProgress("verifying", copy.progressSettingsWait, { tone: "muted", delayed: true });
  }
  if (checkingFollowUp) {
    return inProgress("verifying", copy.progressVerifying, { tone: "muted", delayed: true });
  }

  // 7. Paused queue empty-draft resume primary action (P31).
  // State only the verified pause/resume fact; never promise that typing queues when idle
  // non-serial composers dispatch directly to `send` on Enter.
  if (showResumePrimary) {
    return queue("queue-paused", queuePausedEmptyLabel, {
      primaryMode: "send",
      tone: "amber",
    });
  }

  const alternateQueueOnly = (emptyDraft: boolean): ComposerSendPresentation => {
    const hint = copy.shortcutAlternate(shortcut, shortQueueAction);
    if (pauseState === "paused") {
      return queue(
        "queue-paused",
        compacting
          ? copy.queueCompactingAlternatePaused(shortcut)
          : copy.queueSteerUnavailableAlternatePaused(shortcut),
        {
          primaryMode: "queue-add",
          tone: "amber",
          hint,
        },
      );
    }
    if (pauseState === "unverified") {
      return queue(
        "queue-unverified",
        compacting
          ? copy.queueCompactingAlternateUnverified(shortcut)
          : copy.queueSteerUnavailableAlternateUnverified(shortcut),
        {
          primaryMode: "queue-add",
          tone: "amber",
          hint,
        },
      );
    }
    return queue(
      emptyDraft ? "queue-empty-running" : "queue-auto",
      compacting
        ? copy.queueCompactingAlternate(shortcut)
        : copy.queueSteerUnavailableAlternate(shortcut),
      {
        primaryMode: "queue-add",
        tone: "info",
        hint,
        pulseDot: emptyDraft,
      },
    );
  };

  // 8. Follow-up / queue phase (only when a real turn is active or a serial queue holds backlog).
  if (followUpRequired && (runningReady || followUp || queueHeld)) {
    if (runningReady) {
      if (runningAction === "steer") {
        return queue("queue-steer", copy.queueSteer, {
          primaryMode: "steer",
          tone: "teal",
          hint: alternateHint,
        });
      }
      if (pauseState === "paused") {
        return queue("queue-paused", queuePausedDraftLabel, {
          primaryMode: "queue-add",
          tone: "amber",
          hint: alternateHint,
        });
      }
      if (pauseState === "unverified") {
        return queue("queue-unverified", copy.queueUnverifiedDraft, {
          primaryMode: "queue-add",
          tone: "amber",
          hint: alternateHint,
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
      // Evaluate the actual primary follow-up action first so paused queues never hide steer (F1a).
      const primarySteerAvailable = runningAction === "steer" && steerReady && !compacting;
      if (primarySteerAvailable) {
        return queue(
          "queue-empty-running",
          pauseState === "paused" ? copy.queueEmptySteerPaused : copy.queueEmptySteer,
          {
            primaryMode: "steer",
            tone: "teal",
            pulseDot: true,
          },
        );
      }
      const primaryQueueAvailable = runningAction === "queue-add" && queueAddGranted;
      if (primaryQueueAvailable) {
        if (pauseState === "paused") {
          return queue("queue-paused", queuePausedDraftLabel, {
            primaryMode: "queue-add",
            tone: "amber",
          });
        }
        if (pauseState === "unverified") {
          return queue("queue-unverified", copy.queueUnverifiedEmpty, {
            primaryMode: "queue-add",
            tone: "amber",
          });
        }
        if (!followUp && queueHeld) {
          return queue("queue-empty-running", copy.queueEmptyHeld, {
            primaryMode: "queue-add",
            tone: "info",
            pulseDot: false,
          });
        }
        return queue(
          "queue-empty-running",
          compacting ? copy.queueEmptyCompacting : copy.queueEmptyQueue,
          {
            primaryMode: "queue-add",
            tone: "info",
            pulseDot: true,
          },
        );
      }
      // Primary follow-up is unavailable; surface alternate shortcut honestly when granted.
      if (runningAction === "steer" && queueAddGranted) {
        return alternateQueueOnly(true);
      }
      if (runningAction === "queue-add" && !queueAddGranted && steerReady && !compacting) {
        return queue("queue-empty-running", copy.queueQueueUnavailableAlternateSteer(shortcut), {
          primaryMode: "steer",
          tone: "teal",
          pulseDot: true,
          hint: copy.shortcutAlternate(shortcut, copy.shortSteer),
        });
      }
      const deniedByAccess = accessDeniedCopy(access, copy);
      if (deniedByAccess) {
        return blocked("access-denied", deniedByAccess, { tone: "muted" });
      }
      if (!directSendReady && admissionPhase === "unverified") {
        return inProgress("verifying", copy.progressVerifying, { tone: "muted", delayed: true });
      }
      if (queueHeld && !followUp) {
        return blocked("queue-unavailable", copy.blockedQueueUnavailable, {
          tone: "muted",
          primaryMode: "queue-add",
        });
      }
      return blocked(
        compacting ? "compacting-no-queue" : "running-no-queue",
        compacting ? copy.blockedCompacting : copy.blockedRunningNoQueue,
        { tone: "muted" },
      );
    }

    // Non-empty draft that cannot run the primary follow-up action right now.
    if (
      runningAction === "steer" &&
      queueAddReady &&
      (alternateAvailable || (compacting && !busy))
    ) {
      return alternateQueueOnly(false);
    }
    if (
      runningAction === "queue-add" &&
      !queueAddGranted &&
      alternateAvailable &&
      alternateAction === "steer" &&
      !compacting
    ) {
      return queue("queue-steer", copy.queueQueueUnavailableAlternateSteer(shortcut), {
        primaryMode: "steer",
        tone: "teal",
        hint: copy.shortcutAlternate(shortcut, copy.shortSteer),
      });
    }
    if (queueAddGranted && !queueDraftAllowed) {
      return blocked("queue-draft-unsupported", copy.blockedQueueDraftUnsupported, {
        tone: "amber",
        primaryMode: queueHeld ? "queue-add" : "send",
      });
    }
    const deniedByAccess = accessDeniedCopy(access, copy);
    if (deniedByAccess) {
      return blocked("access-denied", deniedByAccess, { tone: "muted" });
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
    isExternalSessionOwnershipReason(selectedLive?.ownershipReason) ||
    isExternalSessionOwnershipReason(selectedLive?.reason)
  ) {
    return blocked("external-owner", copy.blockedExternalOwner, { tone: "muted" });
  }

  if (
    isWaitingInteractionStatus(selectedLive?.status) ||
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

  const deniedByAccess = accessDeniedCopy(access, copy);
  if (deniedByAccess) {
    return blocked("access-denied", deniedByAccess, { tone: "muted" });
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
