import { SessionContinuationReadOnly } from "../../session-continuation";
import type {
  Access,
  ConversationSessionSummary,
  ResolvedHistoryReference,
  WebClient,
} from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";
import { useCallback } from "react";
import { sessionResumeCommandLoader } from "../../agents/session-continuation";
import {
  SessionDegradationSlot,
  type ComposerDegradation,
} from "../../agents/session-degradation-slot";
import type { SessionDegradationDraft } from "../../agents/session-degradation";

export function retainedComposerDraft(
  text: string,
  uploads: readonly { file?: File }[],
  references: readonly ResolvedHistoryReference[],
): SessionDegradationDraft {
  return { text, files: uploads.flatMap(({ file }) => (file ? [file] : [])), references };
}

export function SessionReadOnly({
  session: { selected, current, client, access, locale },
  reason,
  local,
  degradation,
  draft,
}: {
  session: {
    selected: string;
    current?: ConversationSessionSummary;
    client: WebClient;
    access?: Access;
    locale: InteractionLocale;
  };
  reason?: string | null;
  local?: boolean;
  degradation?: ComposerDegradation;
  draft?: SessionDegradationDraft;
}) {
  const currentId = current?.id;
  const resume = sessionResumeCommandLoader(current?.agent, { local: local === true });
  const accessStatus = access?.status;
  const deviceId = access?.device?.id;
  const loadCommand = useCallback(
    async (signal: AbortSignal) => {
      if (
        !selected ||
        currentId !== selected ||
        !resume ||
        accessStatus !== "approved" ||
        !deviceId
      )
        throw new Error("session-unavailable");
      const result = await resume(client, selected, signal);
      if (!result.available || !result.command.trim()) throw new Error("command-unavailable");
      return result.command;
    },
    [selected, currentId, resume, client, accessStatus, deviceId],
  );
  const preservedDraft =
    degradation && draft ? (
      <SessionDegradationSlot degradation={degradation} draft={draft} />
    ) : undefined;
  if (!resume) return preservedDraft ?? null;
  if (!local)
    return reason || preservedDraft ? (
      <div className="mx-auto w-full max-w-3xl space-y-2">
        {reason && (
          <p role="status" className="text-center text-sm text-muted-foreground">
            {reason}
          </p>
        )}
        {preservedDraft}
      </div>
    ) : null;

  return (
    <div className="w-full max-w-3xl self-center">
      <SessionContinuationReadOnly
        locale={locale}
        reason={reason}
        loadCommand={loadCommand}
        local={local}
      />
      {preservedDraft}
    </div>
  );
}
