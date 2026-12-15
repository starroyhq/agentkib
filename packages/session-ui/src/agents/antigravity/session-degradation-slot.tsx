import type { InteractionLocale } from "../../interaction-model";
import { SessionStatusSlot } from "../../session-status-slot";
import {
  antigravityDegradationCopy,
  type AntigravityDegradation,
  type AntigravityDegradationDraft,
} from "./session-degradation";
import "./session-degradation.css";

export type AntigravityComposerDegradation = {
  state: AntigravityDegradation;
  openNewSession?: (draft: AntigravityDegradationDraft) => void;
};

export function AntigravityMetadataHistory({
  locale,
  onNewSession,
}: {
  locale: InteractionLocale;
  onNewSession?: () => void;
}) {
  return (
    <div className="px-4 pt-4 md:px-8">
      <AntigravityDegradationSlot
        locale={locale}
        degradation={{
          state: { kind: "replacement", label: "viewOnly" },
          openNewSession: onNewSession,
        }}
        label={antigravityDegradationCopy[locale].cold}
        draft={{ text: "", files: [], references: [] }}
      />
    </div>
  );
}

export function AntigravityDegradationSlot({
  locale,
  degradation,
  draft,
  label,
}: {
  locale: InteractionLocale;
  degradation: AntigravityComposerDegradation;
  draft: AntigravityDegradationDraft;
  label?: string;
}) {
  const { state, openNewSession } = degradation;
  if (state.kind === "outcome") return null;
  const copy = antigravityDegradationCopy[locale];
  const saved = !!(draft.text.length || draft.files.length || draft.references.length);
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
                onClick: () => openNewSession(draft),
              },
            ]
          : undefined
      }
    />
  );
}
