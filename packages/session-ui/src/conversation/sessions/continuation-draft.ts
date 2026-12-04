import type {
  Access,
  ConversationSessionSummary,
  Live,
  SessionResource,
  ResolvedHistoryReference,
} from "@agentkib/web-client";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import { capabilityAccessBinding } from "../../use-session-capabilities";
import type { ForkNavigation } from "./session-catalog-observation";

/** Draft files stay in memory; uploaded identities remain scoped to their original session. */
export type ContinuationComposerDraft = {
  files: File[];
  resources: SessionResource[];
};
export type ContinuationDraft = ContinuationComposerDraft & {
  historyReferences: ResolvedHistoryReference[];
};
export type MoveForkAttachments = (sessionId: string, workspaceId: string) => boolean;

export function useForkNavigation({
  selection,
  generation,
  accessRef,
  liveValue,
  runtimeBootId,
  catalogSessions,
  excludedIds,
}: {
  selection: RefObject<string>;
  generation: RefObject<number>;
  accessRef: RefObject<Access | undefined>;
  liveValue: RefObject<Live | undefined>;
  runtimeBootId: string | undefined;
  catalogSessions: RefObject<ConversationSessionSummary[]>;
  excludedIds: RefObject<ReadonlySet<string>>;
}) {
  const forkNavigation = useRef<ForkNavigation>(undefined);
  const cancelForkNavigation = useCallback(() => {
    forkNavigation.current?.resolve(undefined);
    forkNavigation.current = undefined;
  }, []);
  const observeForkNavigation = useCallback(() => {
    const intent = forkNavigation.current;
    if (!intent) return;
    if (
      intent.sourceId !== selection.current ||
      intent.generation !== generation.current ||
      intent.accessBinding !== capabilityAccessBinding(accessRef.current) ||
      (intent.runtimeBootId !== undefined &&
        intent.runtimeBootId !== liveValue.current?.runtimeBootId)
    ) {
      cancelForkNavigation();
      return;
    }
    if (intent.childId && excludedIds.current.has(intent.childId)) intent.resolve(undefined);
    else if (
      intent.childId &&
      catalogSessions.current.some(
        (session) => session.id === intent.childId && session.availability === "readable",
      )
    )
      intent.resolve(intent.childId);
  }, [
    accessRef,
    cancelForkNavigation,
    catalogSessions,
    excludedIds,
    generation,
    liveValue,
    selection,
  ]);
  useEffect(observeForkNavigation, [runtimeBootId, observeForkNavigation]);
  useEffect(() => cancelForkNavigation, [cancelForkNavigation]);
  return { forkNavigation, cancelForkNavigation, observeForkNavigation };
}

export function useContinuationDraft(selection: RefObject<string>, generation: RefObject<number>) {
  const continuationDraft = useRef<{
    sessionId: string;
    generation: number;
    draft: ContinuationDraft;
  }>(undefined);
  const takeContinuationDraft = useCallback(
    (sessionId: string) => {
      const pending = continuationDraft.current;
      if (
        !pending ||
        pending.sessionId !== sessionId ||
        selection.current !== sessionId ||
        pending.generation !== generation.current
      )
        return;
      continuationDraft.current = undefined;
      return pending.draft;
    },
    [generation, selection],
  );
  return { continuationDraft, takeContinuationDraft };
}

export function continuationResources(resources: SessionResource[]): SessionResource[] {
  // IDs and directory cursors are scoped to the source session and its revision.
  // A name alone cannot prove identity, so keep a removable reference for explicit reselection.
  return resources.map((item) => ({
    id: `continuation:${crypto.randomUUID()}`,
    kind: item.kind,
    name: item.name,
    description: item.description,
    available: false,
    reason: "continuation-reference-reselect",
  }));
}
