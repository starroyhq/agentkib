import { useState } from "react";
import type { Access, ConversationSessionSummary, WebClient } from "@agentkib/web-client";
import {
  useConfirmedSessionInputs,
  type ConfirmedSessionInput,
  type ContinueInNewSession,
} from "../session-continuation-drafts";
import type { InteractionLocale } from "../interaction-model";
import { SessionStatusSlot } from "../session-status-slot";
import {
  sessionDegradationEntry,
  type SessionDegradationCopy,
  type SessionDegradationState,
  type SessionDegradationDraft,
} from "./session-degradation";
import "./antigravity/session-degradation.css";

export type ComposerDegradation = {
  state: SessionDegradationState;
  copy: SessionDegradationCopy;
  openNewSession?: (draft: SessionDegradationDraft) => void;
  rejectedDrafts?: ConfirmedSessionInput[];
  openRejectedDraft?: ContinueInNewSession;
};

export function MetadataOnlySessionHistory({
  locale,
  agent,
  onNewSession,
  source,
}: {
  locale: InteractionLocale;
  agent: string;
  onNewSession?: () => void;
  source?: {
    client: WebClient;
    current: ConversationSessionSummary;
    access?: Access;
    continueDraft: ContinueInNewSession;
  };
}) {
  const copy = sessionDegradationEntry(agent)?.copy[locale];
  const rejectedDrafts = useConfirmedSessionInputs(source?.client, source?.current, source?.access);
  if (!copy) return null;
  return (
    <div className="px-4 pt-4 md:px-8">
      <SessionDegradationSlot
        degradation={{
          copy,
          state: { kind: "replacement", label: "viewOnly" },
          openNewSession: onNewSession,
          rejectedDrafts,
          openRejectedDraft: source?.continueDraft,
        }}
        label={copy.cold}
        draft={{ text: "", files: [], references: [] }}
      />
    </div>
  );
}

export function SessionDegradationSlot({
  degradation,
  draft,
  label,
}: {
  degradation: ComposerDegradation;
  draft: SessionDegradationDraft;
  label?: string;
}) {
  const { state, copy, openNewSession, rejectedDrafts = [], openRejectedDraft } = degradation;
  const [selectedRequestId, selectRequest] = useState<string>();
  const selected =
    rejectedDrafts.find((entry) => entry.requestId === selectedRequestId) ?? rejectedDrafts[0];
  if (state.kind === "outcome") return null;
  const carried = selected?.draft ?? draft;
  const open = selected
    ? openRejectedDraft && (() => openRejectedDraft(selected.draft, selected.requestId))
    : openNewSession && (() => openNewSession(draft));
  const saved = !!(carried.text.length || carried.files.length || carried.references.length);
  const replacement = state.kind === "replacement";
  return (
    <SessionStatusSlot
      className={
        state.kind === "usage" ? "agy-degradation agy-degradation-quota" : "agy-degradation"
      }
      composerLock={replacement}
      tone={replacement && state.label === "viewOnly" ? "muted" : "amber"}
      label={label ?? (state.kind === "usage" ? copy.quota : copy[state.label])}
      accessory={
        openRejectedDraft && rejectedDrafts.length > 1 ? (
          <select
            aria-label={copy.saved}
            value={selected?.requestId}
            onChange={(event) => selectRequest(event.currentTarget.value)}
            className="min-w-0 max-w-40 rounded border border-border bg-background px-1 text-xs text-foreground"
          >
            {rejectedDrafts.map(({ requestId, draft }, index) => {
              const text = draft.text.trim().replace(/\s+/g, " ").slice(0, 48);
              return (
                <option key={requestId} value={requestId}>
                  {index + 1} ·{" "}
                  {[text, ...draft.files.map((file) => file.name)].filter(Boolean).join(" · ")}
                </option>
              );
            })}
          </select>
        ) : replacement && saved ? (
          <span className="shrink-0">{copy.saved}</span>
        ) : undefined
      }
      actions={
        open && state.kind !== "usage"
          ? [
              {
                id: "new-session",
                label: saved || state.label !== "viewOnly" ? copy.continue : copy.newSession,
                variant: "primary",
                onClick: open,
              },
            ]
          : undefined
      }
    />
  );
}
