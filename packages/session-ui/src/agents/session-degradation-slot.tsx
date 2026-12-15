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
  confirmedDraft?: SessionDegradationDraft;
};

export function MetadataOnlySessionHistory({
  locale,
  agent,
  onNewSession,
}: {
  locale: InteractionLocale;
  agent: string;
  onNewSession?: () => void;
}) {
  const copy = sessionDegradationEntry(agent)?.copy[locale];
  if (!copy) return null;
  return (
    <div className="px-4 pt-4 md:px-8">
      <SessionDegradationSlot
        degradation={{
          copy,
          state: { kind: "replacement", label: "viewOnly" },
          openNewSession: onNewSession,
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
  const { state, copy, openNewSession, confirmedDraft } = degradation;
  if (state.kind === "outcome") return null;
  const carried = confirmedDraft ?? draft;
  const saved = !!(carried.text.length || carried.files.length || carried.references.length);
  const replacement = state.kind === "replacement";
  return (
    <SessionStatusSlot
      className="agy-degradation"
      composerLock={replacement}
      tone={replacement && state.label === "viewOnly" ? "muted" : "amber"}
      label={label ?? (state.kind === "usage" ? copy.quota : copy[state.label])}
      accessory={replacement && saved ? <span className="shrink-0">{copy.saved}</span> : undefined}
      actions={
        openNewSession && state.kind !== "usage"
          ? [
              {
                id: "new-session",
                label: saved || state.label !== "viewOnly" ? copy.continue : copy.newSession,
                variant: "primary",
                onClick: () => openNewSession(carried),
              },
            ]
          : undefined
      }
    />
  );
}
