import { useRef, type ReactNode } from "react";
import type { Access, Live } from "@agentkib/web-client";
import type { ComposerModelLocale } from "./composer-model-copy";
import { ComposerPrimaryAction, SessionComposerInput } from "./session-composer-input";
import { SessionComposerToolbar } from "./session-composer-toolbar";
import { DEVIN_TURN_REASONS } from "./devin-terminal";

export function BasicSessionComposer({
  sessionId,
  locale,
  labels,
  value,
  busy,
  canSend,
  canStop,
  stopVisible = canStop,
  onChange,
  onSend,
  onStop,
  references,
  contextUsage,
  actions,
  beforeComposer,
  afterToolbar,
  primaryAction,
}: {
  sessionId: string;
  locale: ComposerModelLocale;
  labels: {
    message: string;
    addContext: string;
    send: string;
    stop: string;
  };
  value: string;
  busy: boolean;
  canSend: boolean;
  canStop: boolean;
  stopVisible?: boolean;
  onChange: (value: string) => void;
  onSend: () => Promise<unknown>;
  onStop: () => void;
  references: ReactNode;
  contextUsage: ReactNode;
  actions?: ReactNode;
  beforeComposer?: ReactNode;
  afterToolbar?: ReactNode;
  primaryAction?: (action: ReactNode) => ReactNode;
}) {
  const submitting = useRef(false);
  const submit = (
    <ComposerPrimaryAction
      label={stopVisible ? labels.stop : labels.send}
      kind={stopVisible ? "stop" : "send"}
      disabled={stopVisible ? !canStop : !canSend}
      onStop={onStop}
    />
  );
  return (
    <div className="w-full max-w-3xl shrink-0 self-center">
      {beforeComposer}
      <SessionComposerInput
        editorContextKey={sessionId}
        editor={{
          id: "message",
          "aria-label": labels.message,
          value,
          onChange: (event) => onChange(event.currentTarget.value),
          placeholder: labels.message,
          disabled: busy,
        }}
        onSubmit={() => {
          if (!canSend || submitting.current) return;
          submitting.current = true;
          void onSend().finally(() => {
            submitting.current = false;
          });
        }}
        canSubmitFromKeyboard={() => canSend && !submitting.current}
        beforeEditor={references}
        toolbar={
          <>
            <SessionComposerToolbar
              locale={locale}
              add={{
                label: labels.addContext,
                disabled: true,
              }}
              actions={actions}
              usage={contextUsage}
              action={primaryAction ? primaryAction(submit) : submit}
            />
            {afterToolbar}
          </>
        }
      />
    </div>
  );
}

export function noticeHandledExternally({
  agent,
  accessMode,
  live,
  notice,
  noticeSource,
  noticeReason,
  hasSeparateBanner,
}: {
  agent?: string;
  accessMode?: NonNullable<Access["device"]>["accessMode"];
  live?: Pick<Live, "approvals" | "questions" | "status">;
  notice?: string;
  noticeSource?: string;
  noticeReason?: string;
  hasSeparateBanner: boolean;
}): boolean {
  const handledByInteraction =
    (noticeSource === "approve" || noticeSource === "answer") &&
    (notice === "interactionExpired" ||
      notice === "interactionHandledElsewhere" ||
      !!(live?.approvals.length || live?.questions?.length));
  const modelRejected =
    noticeReason === "unsupported-model" ||
    noticeReason === "account-restricted" ||
    noticeReason === "model-unverified" ||
    noticeReason === "unsupported-effort";
  const handledBySettings =
    notice === "notDispatched" &&
    ((agent === "codex" && modelRejected) ||
      (agent === "claude-code" &&
        accessMode === "full" &&
        (noticeReason === "claude-model-unsupported" ||
          noticeReason === "claude-effort-unsupported")) ||
      (agent === "devin" &&
        ((accessMode === "full" && modelRejected) ||
          DEVIN_TURN_REASONS.includes(noticeReason ?? ""))));
  const handledByBanner = hasSeparateBanner && notice === "uncertain";
  return handledByInteraction || handledBySettings || handledByBanner;
}

export function SessionDetailComposerNotices({
  agent,
  accessMode,
  banner,
  interactions,
  live,
  notice,
  noticeSource,
  noticeReason,
  noticeText,
  hasSeparateBanner,
}: {
  agent?: string;
  accessMode?: NonNullable<Access["device"]>["accessMode"];
  banner?: ReactNode;
  interactions: ReactNode;
  live?: Pick<Live, "approvals" | "questions" | "status">;
  notice?: string;
  noticeSource?: string;
  noticeReason?: string;
  noticeText?: string;
  hasSeparateBanner: boolean;
}) {
  const showNotice =
    notice &&
    (notice !== "accepted" || noticeSource === "queue-add") &&
    noticeReason !== "antigravity-acp-disabled" &&
    !noticeHandledExternally({
      agent,
      accessMode,
      live,
      notice,
      noticeSource,
      noticeReason,
      hasSeparateBanner,
    });
  const isQueueConfirmation = notice === "accepted" && noticeSource === "queue-add";
  const visibleNotice = showNotice && !isQueueConfirmation;
  const queueConfirmationNotice = showNotice && isQueueConfirmation;
  const bannerClass = "mx-auto w-full max-w-3xl px-3 text-xs leading-5 text-muted-foreground";
  return (
    <>
      {banner && (
        <p role="status" className={bannerClass}>
          {banner}
        </p>
      )}
      {interactions}
      {queueConfirmationNotice && (
        <p role="status" data-status-priority="background" className="sr-only">
          {noticeText}
        </p>
      )}
      {visibleNotice && (
        <p
          role="status"
          className="mx-auto w-full max-w-3xl px-5 py-2 text-xs leading-6 text-muted-foreground"
        >
          {noticeText}
        </p>
      )}
    </>
  );
}

export function SessionDetailReadOnlyFooter({
  contextUsage,
  message,
}: {
  contextUsage?: ReactNode;
  message: string;
}) {
  return (
    <footer className="shrink-0 border-t px-5 py-4 text-center text-xs text-muted-foreground">
      {contextUsage && <div className="flex justify-center">{contextUsage}</div>}
      {message}
    </footer>
  );
}
