import type { ConversationSessionSummary, Live } from "@agentkib/web-client";
import type { ComposerModelLocale } from "./composer-model-copy";
import { workspaceResumeCopy } from "./agents/codex/workspace-resume";
import { catalogCopy } from "./catalog-copy";
import { OrchestrationNote } from "./orchestration-note";
import { projectAgentCopy } from "./project-agent-copy";
import { SessionStatusSlot } from "./session-status-slot";
import { WorktreeNote } from "./worktree-note";

/** Resuming a paused Project Agent from its session page. */
export type SessionDelegationResume = {
  /** Absent when this device may not resume it; the button stays, dimmed. */
  onResume?: () => void;
  busy: boolean;
  /** The host's refusal, as a short phrase. */
  failure?: string;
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
  return (
    <SessionStatusSlot
      slot="A"
      tone="amber"
      className="mx-auto w-full max-w-3xl"
      label={catalogCopy[locale].delegationPaused}
      scope={delegation.failure}
      actions={[
        {
          id: "delegation-resume",
          label: projectAgentCopy(locale).resume,
          variant: "primary",
          busy: delegation.busy,
          disabled: !delegation.onResume || delegation.busy,
          onClick: () => delegation.onResume?.(),
        },
      ]}
    />
  );
}

export function SessionDetailHeader({
  session,
  locale,
  forkTitle,
  sourceTitle,
  banner,
  executionMode,
  workspaceResumeRestriction,
  delegationInStatusBar = false,
}: {
  session?: ConversationSessionSummary;
  locale: ComposerModelLocale;
  forkTitle?: string;
  sourceTitle: (id: string) => string | undefined;
  banner?: { title: string; body: string };
  executionMode?: Live["executionMode"];
  workspaceResumeRestriction?: Live["workspaceResumeRestriction"];
  /** The paused delegation is already said in the page's status bar. */
  delegationInStatusBar?: boolean;
}) {
  const orchestration = session?.orchestration;
  const paused = isDelegationPaused(session);
  const leadId = orchestration?.role === "worker" ? orchestration.leadId : undefined;
  const leadTitle = leadId && sourceTitle(leadId);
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
      {orchestration && (!leadId || leadTitle) && !(paused && delegationInStatusBar) && (
        <OrchestrationNote
          orchestration={orchestration}
          leadTitle={leadTitle && leadTitle !== leadId ? leadTitle : null}
          locale={locale}
        />
      )}
      {session?.worktree && <WorktreeNote worktree={session.worktree} locale={locale} />}
    </>
  );
}
