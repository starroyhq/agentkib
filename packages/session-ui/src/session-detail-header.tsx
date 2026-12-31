import type { ConversationSessionSummary, Live } from "@agentkib/web-client";
import type { ReactNode } from "react";
import type { ComposerModelLocale } from "./composer-model-copy";
import { workspaceResumeCopy } from "./agents/codex/workspace-resume";
import { catalogCopy } from "./catalog-copy";
import { projectAgentCopy } from "./project-agent-copy";
import { SessionStatusSlot } from "./session-status-slot";
import { WorktreeNote } from "./worktree-note";

/** Resuming a paused Project Agent from its session page. */
export type SessionDelegationResume = {
  /** Absent when this device may not resume it; the button stays, dimmed. */
  onResume?: () => void;
  /** Omits recovery when the current pause has no manual resume action. */
  hideResume?: boolean;
  busy: boolean;
  /** The pause reason or the host’s refusal. */
  detail?: string;
  failure?: string;
  /** The same status response that will be used for this action. */
  scopeDetails?: ReactNode;
};

/** Whether this session is a Project Agent whose delegation is paused and not recovering. */
export function isDelegationPaused(session?: ConversationSessionSummary): boolean {
  const orchestration = session?.orchestration;
  return (
    orchestration?.role === "lead" && orchestration.paused && orchestration.recovering !== true
  );
}

/** Slot A 委派已暂停 with 恢复委派; the page puts it in its fixed status bar. */
export function DelegationPausedSlot({
  locale,
  delegation,
}: {
  locale: ComposerModelLocale;
  delegation: SessionDelegationResume;
}) {
  const row = (
    <SessionStatusSlot
      slot="A"
      tone="amber"
      className="mx-auto w-full max-w-3xl"
      label={catalogCopy[locale].delegationPaused}
      scope={delegation.failure || delegation.detail}
      actions={
        delegation.hideResume
          ? undefined
          : [
              {
                id: "delegation-resume",
                label: projectAgentCopy(locale).resume,
                variant: "primary",
                busy: delegation.busy,
                disabled: !delegation.onResume || delegation.busy,
                onClick: () => delegation.onResume?.(),
              },
            ]
      }
    />
  );
  return delegation.scopeDetails ? (
    <div className="mx-auto grid w-full max-w-3xl gap-1">
      <div className="px-2 pb-1">{delegation.scopeDetails}</div>
      {row}
    </div>
  ) : (
    row
  );
}

export function SessionDetailHeader({
  session,
  locale,
  forkTitle,
  banner,
  executionMode,
  workspaceResumeRestriction,
}: {
  session?: ConversationSessionSummary;
  locale: ComposerModelLocale;
  forkTitle?: string;
  banner?: { title: string; body: string };
  executionMode?: Live["executionMode"];
  workspaceResumeRestriction?: Live["workspaceResumeRestriction"];
}) {
  return (
    <>
      {banner && (
        <aside className="info mx-auto mb-5 max-w-3xl" data-execution-mode={executionMode}>
          {banner.title && <strong className="mb-1 block">{banner.title}</strong>}
          {banner.body}
        </aside>
      )}
      {workspaceResumeRestriction === "temporary-directory" && (
        <p className="mx-auto mb-4 w-full max-w-3xl text-xs text-muted-foreground">
          {workspaceResumeCopy(locale).restricted}
        </p>
      )}
      {forkTitle && session?.forked_from_session_id && (
        <p className="mx-auto mb-4 w-full max-w-3xl text-xs text-muted-foreground">
          {catalogCopy[locale].fork} {forkTitle}
        </p>
      )}
      {session?.worktree && <WorktreeNote worktree={session.worktree} locale={locale} />}
    </>
  );
}
