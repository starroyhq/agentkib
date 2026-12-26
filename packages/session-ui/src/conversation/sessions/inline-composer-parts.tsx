import type { ComponentProps, ElementType, KeyboardEvent, ReactNode } from "react";
import { ComposerPrimaryAction, ComposerPrimaryStatus } from "../../session-composer-input";
import {
  ComposerAttachmentStrip,
  type ComposerAttachmentCardItem,
} from "../../composer-attachments";
import { HistoryReferenceChips } from "../history/history-search-controls";
import { SessionOutcomeAction } from "./session-outcome-action";
import {
  WriterLockDraftChip,
  type WriterLockDraft,
} from "../../agents/claude-code/writer-lock-draft";

const floatingNotice =
  "pointer-events-auto rounded-lg border px-3 py-2 text-xs leading-5 shadow-sm";

export function ComposerBeforeEditor(
  props: ComponentProps<typeof ComposerUploadStrip> & {
    draftCopyVisible: boolean;
    draftCopyText: string;
    draftCopyItems: readonly string[];
    draftCopyLocale: Parameters<typeof WriterLockDraftChip>[0]["locale"];
  },
) {
  const { draftCopyVisible, draftCopyText, draftCopyItems, draftCopyLocale, ...strip } = props;
  return (
    <>
      {draftCopyVisible && (
        <WriterLockDraftChip
          draft={{ text: draftCopyText, items: draftCopyItems }}
          locale={draftCopyLocale}
        />
      )}
      <ComposerUploadStrip {...strip} />
    </>
  );
}

export function ComposerToolbarContents({
  spaced,
  children,
}: {
  spaced: boolean;
  children: ReactNode;
}) {
  return spaced ? <div className="space-y-2">{children}</div> : children;
}

type HistoryChipProps = ComponentProps<typeof HistoryReferenceChips>;

export function ComposerAfterEditor({
  slashMenu,
  access,
  locale,
  references,
  message,
  disabled,
  onRemove,
  preview,
}: {
  slashMenu: ReactNode;
  access: HistoryChipProps["access"];
  locale: HistoryChipProps["locale"];
  references: HistoryChipProps["references"];
  message: HistoryChipProps["message"];
  disabled: HistoryChipProps["disabled"];
  onRemove: HistoryChipProps["onRemove"];
  preview: ReactNode;
}) {
  return (
    <>
      {slashMenu}
      <HistoryReferenceChips
        access={access}
        locale={locale}
        references={references}
        message={message}
        disabled={disabled}
        onRemove={onRemove}
      />
      {preview}
    </>
  );
}

export function handleComposerEditorKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  composing: boolean,
  {
    onSlashKeyDown,
    followUp,
    serialQueue,
    canFollowUp,
    alternateAction,
    send,
    matchesShortcut,
  }: {
    onSlashKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>, composing: boolean) => boolean;
    followUp: boolean;
    serialQueue: boolean;
    canFollowUp: (action: "queue-add" | "steer") => boolean;
    alternateAction: "queue-add" | "steer";
    send: (action: "queue-add" | "steer") => void;
    matchesShortcut: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  },
) {
  if (onSlashKeyDown(event, composing)) return true;
  if (
    (!followUp && !serialQueue) ||
    composing ||
    event.nativeEvent.isComposing ||
    event.nativeEvent.keyCode === 229 ||
    !matchesShortcut(event)
  )
    return false;
  event.preventDefault();
  if (!event.repeat && canFollowUp(alternateAction)) send(alternateAction);
  return true;
}

export function ComposerOutcomeActions({
  session,
  standard,
}: {
  session: ComponentProps<typeof SessionOutcomeAction>["session"];
  standard: ReactNode;
}) {
  return (
    <>
      <SessionOutcomeAction session={session} actions={["settings", "open-model-picker"]} />
      <SessionOutcomeAction session={session} actions={["approve", "answer"]} />
      <SessionOutcomeAction session={session} actions={["stop"]} />
      {standard}
    </>
  );
}

export function composerOutcomeActions(
  session: ComponentProps<typeof SessionOutcomeAction>["session"],
  standard: ReactNode,
) {
  return <ComposerOutcomeActions session={session} standard={standard} />;
}

export function ComposerFloatingNotices({
  terminalInteraction,
  resourceRemoved,
  resourceNeedsMessage,
  showRemovedResources,
  showResourcePrompt,
  planWriteStatus,
  settingsBlocked,
  settingsRetryVisible,
  retryDisabled,
  onRetry,
  retryLabel,
  Button,
  error,
  commandDraft,
  draft,
  commandReason,
  commandReasonCode,
}: {
  terminalInteraction?: string;
  resourceRemoved: string;
  resourceNeedsMessage: string;
  showRemovedResources: boolean;
  showResourcePrompt: boolean;
  planWriteStatus?: string;
  settingsBlocked: boolean;
  settingsRetryVisible: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  retryLabel: string;
  Button: ElementType;
  error?: string;
  commandDraft?: string;
  draft: string;
  commandReason: (reason: string) => string;
  commandReasonCode: string;
}) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 mb-2 flex flex-col gap-2">
      {terminalInteraction && (
        <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
          {terminalInteraction}
        </p>
      )}
      {showRemovedResources && (
        <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
          {resourceRemoved}
        </p>
      )}
      {showResourcePrompt && (
        <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
          {resourceNeedsMessage}
        </p>
      )}
      {planWriteStatus && !settingsBlocked && (
        <div
          role="alert"
          className={`${floatingNotice} flex items-center justify-between gap-2 bg-background text-destructive-text`}
        >
          <span>{planWriteStatus}</span>
          {settingsRetryVisible && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={retryDisabled}
              onClick={onRetry}
            >
              {retryLabel}
            </Button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className={`${floatingNotice} bg-background text-destructive-text`}>
          {error}
        </p>
      )}
      {commandDraft === draft && (
        <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
          {commandReason(commandReasonCode)}
        </p>
      )}
    </div>
  );
}

export function renderComposerPrimaryAction({
  sendState,
  sendMode,
  disabledTitle,
  sendTitle,
  stopping,
  separateStop,
  writeLockLabel,
  showResumePrimary,
  stopAllowed,
  cancelling,
  stopLabel,
  resumeGeneration,
  resumeLabel,
  resumeCooling,
  resumeLoading,
  resumeDisabled,
  onStop,
  onResume,
  runningReady,
  checkingFollowUp,
  queueHeld,
  localCommandReady,
  draft,
  runningLabel,
  sendLabel,
  runningTitle,
  sending,
  directReady,
  valid,
  busy,
  submitted,
  sendOutcomePending,
}: {
  sendState?: "ready" | "queue" | "in-progress" | "blocked";
  sendMode?: "send" | "queue-add" | "steer";
  disabledTitle?: string;
  sendTitle?: string;
  stopping: boolean;
  separateStop?: boolean;
  writeLockLabel?: string;
  showResumePrimary: boolean;
  stopAllowed: boolean;
  cancelling: boolean;
  stopLabel: string;
  resumeGeneration: number;
  resumeLabel: string;
  resumeCooling: boolean;
  resumeLoading: boolean;
  resumeDisabled: boolean;
  onStop: () => void;
  onResume: () => void;
  runningReady: boolean;
  checkingFollowUp: boolean;
  queueHeld: boolean;
  localCommandReady: boolean;
  draft: string;
  runningLabel: string;
  sendLabel: string;
  runningTitle?: string;
  sending: boolean;
  directReady: boolean;
  valid: boolean;
  busy: boolean;
  submitted: boolean;
  sendOutcomePending: boolean;
}): ReactNode {
  const stop =
    stopping || (separateStop && stopAllowed) ? (
      <ComposerPrimaryAction
        kind="stop"
        sendState={sendState}
        label={stopLabel}
        disabledTitle={disabledTitle}
        disabled={!stopAllowed}
        loading={cancelling}
        onStop={onStop}
      />
    ) : null;
  if (stopping) return stop;
  if (writeLockLabel) return <ComposerPrimaryStatus label={writeLockLabel} />;
  if (showResumePrimary) {
    return (
      <ComposerPrimaryAction
        kind="resume"
        sendState={sendState}
        resumeGeneration={resumeGeneration}
        label={resumeLabel}
        disabledTitle={disabledTitle}
        cooling={resumeCooling}
        loading={resumeLoading}
        disabled={resumeDisabled}
        onResume={onResume}
      />
    );
  }
  const queueAction =
    runningReady || (!checkingFollowUp && queueHeld && !localCommandReady && !!draft.trim());
  const submit = (
    <ComposerPrimaryAction
      sendState={sendState}
      sendMode={sendMode ?? (queueAction ? "queue-add" : "send")}
      label={queueAction ? runningLabel : sendLabel}
      title={runningReady ? runningTitle : sendTitle}
      disabledTitle={disabledTitle}
      loading={sending}
      disabled={
        (!directReady && !runningReady) || !valid || busy || submitted || sendOutcomePending
      }
    />
  );
  // Keep submit at the trailing edge while the separate stop remains available.
  return stop ? (
    <div className="flex items-center gap-1">
      {stop}
      {submit}
    </div>
  ) : (
    submit
  );
}

type ComposerUpload = {
  key: string;
  name: string;
  file?: File;
  previewUrl?: string;
  failed?: boolean;
  result?: unknown;
  percent?: number;
};

export function ComposerUploadStrip({
  uploads,
  copy,
  removeDisabled,
  retryDisabled,
  onPreview,
  onPreviewError,
  onRetry,
  onRemove,
}: {
  uploads: readonly ComposerUpload[];
  copy: Parameters<typeof ComposerAttachmentStrip>[0]["copy"];
  removeDisabled: boolean;
  retryDisabled: boolean;
  onPreview: (item: ComposerAttachmentCardItem) => void;
  onPreviewError: (item: ComposerAttachmentCardItem) => void;
  onRetry: (item: ComposerAttachmentCardItem) => void;
  onRemove: (item: ComposerAttachmentCardItem) => void;
}) {
  if (!uploads.length) return undefined;
  return (
    <ComposerAttachmentStrip
      items={uploads.map((item): ComposerAttachmentCardItem => ({
        key: item.key,
        name: item.name,
        file: item.file,
        previewUrl: item.previewUrl,
        uploading: !item.failed && !item.result,
        percent: item.percent,
        failed: item.failed,
      }))}
      copy={copy}
      removeDisabled={removeDisabled}
      retryDisabled={retryDisabled}
      onPreview={onPreview}
      onPreviewError={onPreviewError}
      onRetry={onRetry}
      onRemove={onRemove}
    />
  );
}
