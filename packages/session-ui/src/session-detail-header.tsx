import type { ConversationSessionSummary, Live } from "@agentkib/web-client";
import type { ComposerModelLocale } from "./composer-model-copy";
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

export function SessionDetailHeader({
  session,
  locale,
  forkTitle,
  sourceTitle,
  banner,
  executionMode,
  delegation,
}: {
  session?: ConversationSessionSummary;
  locale: ComposerModelLocale;
  forkTitle: string;
  sourceTitle: (id: string) => string;
  banner?: { title: string; body: string };
  executionMode?: Live["executionMode"];
  delegation?: SessionDelegationResume;
}) {
  const orchestration = session?.orchestration;
  const paused =
    orchestration?.role === "lead" && orchestration.paused && orchestration.recovering !== true;
  const leadTitle = orchestration?.role === "worker" ? sourceTitle(orchestration.leadId) : null;
  return (
    <>
      {banner && (
        <aside className="info mx-auto mb-5 max-w-3xl" data-execution-mode={executionMode}>
          {banner.title && <strong className="mb-1 block">{banner.title}</strong>}
          {banner.body}
        </aside>
      )}
      {session?.forked_from_session_id && (
        <p className="mx-auto mb-4 w-full max-w-3xl text-xs text-muted-foreground">
          {catalogCopy[locale].fork} {forkTitle}
        </p>
      )}
      {paused && delegation && (
        <SessionStatusSlot
          slot="A"
          tone="amber"
          className="mx-auto mb-4 w-full max-w-3xl"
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
      )}
      {orchestration && !(paused && delegation) && (
        <OrchestrationNote
          orchestration={orchestration}
          leadTitle={
            orchestration.role === "worker" && leadTitle !== orchestration.leadId ? leadTitle : null
          }
          locale={locale}
        />
      )}
      {session?.worktree && <WorktreeNote worktree={session.worktree} locale={locale} />}
    </>
  );
}
