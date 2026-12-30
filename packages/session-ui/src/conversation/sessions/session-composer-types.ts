import type { ComponentProps, ComponentType, ReactNode } from "react";
import type {
  ConversationEventPage,
  Live,
  ResolvedHistoryReference,
  SessionActionBody,
} from "@agentkib/web-client";
import type { WriterLockDraft } from "../../agents/claude-code/writer-lock-draft";
import type { ComposerDegradation } from "../../agents/session-degradation-slot";
import type { InteractionLocale } from "../../interaction-model";
import type { SessionContextUsageGauge } from "../../session-context-usage-gauge";
import type { createSessionControl, PendingSend, PendingSendPreview } from "../../session-control";
import type { useRefusedSends, useSendDraftRegistration } from "../../session-send-drafts";
import type { useComposerAttachments } from "../../use-composer-attachments";
import type { ArchiveDiscardResult } from "./archive-queue-discard";
import type { SendAdmissionPhase } from "./composer-send-state";
import type { ContinuationComposerDraft, MoveForkAttachments } from "./continuation-draft";
import type { DetachedOutcomeDraft } from "./outcome-drafts";
import type { SessionComposerControlsProps } from "./session-composer-controls";
import type { SessionOutcomeControls } from "./session-outcome-action";
import type { SessionPanels } from "./session-panels";
import type { useSessionResourceDraft } from "./session-resource-draft";
import type { ControlEvidenceCheck } from "./session-send-admission";
import type { UnknownPreservationProjection } from "../../agents/antigravity/unknown-preservation-adapter";

export type ComposerSession = SessionComposerControlsProps["session"] &
  SessionOutcomeControls & {
    page?: ConversationEventPage;
    historyReferences?: ResolvedHistoryReference[];
    setHistoryReferences?: (references: ResolvedHistoryReference[]) => void;
    t: Readonly<Record<string, string>>;
    message: string;
    setMessage: (message: string) => void;
    control: ReturnType<typeof createSessionControl>;
    discardArchivedQueueItem?: (
      fields?: Partial<SessionActionBody>,
    ) => Promise<ArchiveDiscardResult>;
    canSend: boolean;
    captureControlEvidence?: () => ControlEvidenceCheck;
    sendAdmissionPhase?: SendAdmissionPhase;
    sendAdmissionWaitingForStream?: boolean;
    pendingSend?: PendingSend & { sessionId: string };
    pendingMessagePreviews?: readonly PendingSendPreview[];
    canStop: boolean;
    stopVisible?: boolean;
    detachedOutcomeDraft?: DetachedOutcomeDraft;
    consumeDetachedOutcomeDraft?: (draft: DetachedOutcomeDraft) => void;
    resourceDraft?: ReturnType<typeof useSessionResourceDraft>;
    attachmentDrafts?: Parameters<typeof useComposerAttachments>[0]["retainedDrafts"];
    recoveredInput?: string;
    registerSendDraft?: ReturnType<typeof useSendDraftRegistration>["registerSendDraft"];
    keepRefusedSend?: ReturnType<typeof useRefusedSends>["keep"];
    checkContinuation?: () => unknown;
    forkContinuation?: (
      draft?: ContinuationComposerDraft,
      moveAttachments?: MoveForkAttachments,
    ) => Promise<string | undefined>;
    takeContinuationDraft?: (id: string) => ContinuationComposerDraft | undefined;
  };

export type ComposerDisplay = {
  label: string;
  reason: string;
  tone: "warning" | "active" | "muted";
  loading?: boolean;
  offline?: boolean;
  continuation?:
    | "idle"
    | "starting"
    | "running"
    | "terminal"
    | "terminal-watch"
    | "busy"
    | "codex"
    | "dsh"
    | "dsh-observed"
    | "status-unknown"
    | "view-only";
};

export type ComposerPanels = Pick<
  SessionPanels,
  "statusOutsideComposer" | "setFilesOpen" | "setActionsOpen"
>;
export type SessionComposerProps = {
  session: ComposerSession;
  panels?: ComposerPanels | null;
  display: ComposerDisplay;
  connectionStatusInBanner?: boolean;
  connectionNoticeInToolbar?: boolean;
  writeLockLabel?: string;
  renderWriteLock?: (
    draft?: WriterLockDraft,
    fork?: () => Promise<string | undefined>,
  ) => ReactNode;
  retryRef?: { current: (() => Promise<unknown> | void) | null };
  degradation?: ComposerDegradation;
  Controls: ComponentType<SessionComposerControlsProps>;
  TurnNotice: ComponentType<{
    live?: Live;
    locale: InteractionLocale;
    surface?: "desktop" | "web";
  }>;
  ContextUsage?: ComponentType<ComponentProps<typeof SessionContextUsageGauge>>;
  unknownPreservation?: UnknownPreservationProjection;
  onUnknownNewIntent?: () => void;
  onUnknownRecheck?: () => void;
};
