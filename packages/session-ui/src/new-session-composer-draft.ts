import { useSyncExternalStore } from "react";
import type { ResolvedHistoryReference, SessionResource } from "@agentkib/web-client";
import type { NewSessionTarget } from "./conversation/sessions/new-session-draft";
import type { NewSessionDraft, NewSessionGoalDraft } from "./new-session-draft";
import type { InteractionLocale } from "./interaction-model";

type Additions = NewSessionTarget & {
  items: { resource: SessionResource; authority: string }[];
  goal?: NewSessionGoalDraft;
};

export type NewSessionComposerDraft = Pick<NewSessionDraft, "text" | "files"> & {
  target?: NewSessionTarget;
  historyReferences?: readonly ResolvedHistoryReference[];
  additions?: Additions;
  planning?: boolean;
};

const fields = ["text", "files", "target", "historyReferences", "additions", "planning"] as const;
const continuedFirstMessage = {
  "zh-CN": "首条消息仅支持文字",
  "zh-Hant": "第一則訊息僅支援文字",
  "ja-JP": "最初のメッセージはテキストのみ送信できます",
  "en-US": "The first message supports text only",
} satisfies Record<InteractionLocale, string>;

export const continuedFirstMessageCopy = (locale: InteractionLocale) =>
  continuedFirstMessage[locale];
type Field = (typeof fields)[number];
type Stamp = { clock: number; author: string };
type Snapshot = {
  draft: NewSessionComposerDraft;
  stamps: Partial<Record<Field, Stamp>>;
};
type Message = { type: "read" } | { type: "change"; snapshot: Snapshot };

export function createNewSessionDraftStore(
  channel?: BroadcastChannel,
  { releaseTargetOnSuccess = false } = {},
) {
  let current: Snapshot = { draft: { text: "", files: [] }, stamps: {} };
  const listeners = new Set<() => void>();
  const author = channel ? crypto.randomUUID() : "";
  let clock = 0;

  function publish(snapshot: Snapshot) {
    current = snapshot;
    for (const listener of listeners) listener();
  }

  function update(makePatch: (draft: NewSessionComposerDraft) => Partial<NewSessionComposerDraft>) {
    const patch = makePatch(current.draft);
    const changed = fields.filter(
      (field) => field in patch && current.draft[field] !== patch[field],
    );
    if (!changed.length) return;
    const stamp = { clock: ++clock, author };
    const stamps = { ...current.stamps };
    for (const field of changed) stamps[field] = stamp;
    const snapshot = { draft: { ...current.draft, ...patch }, stamps };
    publish(snapshot);
    channel?.postMessage({ type: "change", snapshot } satisfies Message);
  }

  if (channel) {
    // Both desktop windows use the same app origin. Files cross the channel by structured clone,
    // and the draft disappears when both windows close. Edits to different fields can overlap.
    channel.addEventListener("message", ({ data }: MessageEvent<Message>) => {
      if (data.type === "read") {
        channel.postMessage({ type: "change", snapshot: current } satisfies Message);
        return;
      }
      let incoming = current.draft;
      const stamps = { ...current.stamps };
      for (const field of fields) {
        const next = data.snapshot.stamps[field];
        if (!next) continue;
        clock = Math.max(clock, next.clock);
        const previous = stamps[field];
        if (
          previous &&
          (previous.clock > next.clock ||
            (previous.clock === next.clock && previous.author >= next.author))
        )
          continue;
        incoming = { ...incoming, [field]: data.snapshot.draft[field] };
        stamps[field] = next;
      }
      if (incoming !== current.draft) publish({ draft: incoming, stamps });
    });
    channel.postMessage({ type: "read" } satisfies Message);
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read: () => current,
    update,
    selectTarget(target: NewSessionTarget) {
      update((draft) => ({
        target,
        ...(draft.target?.agent !== target.agent ? { planning: false } : {}),
        ...(draft.additions?.agent !== target.agent ||
        draft.additions.workspaceId !== target.workspaceId
          ? { additions: undefined }
          : {}),
      }));
    },
    consume(submitted: Snapshot, payload?: NewSessionDraft) {
      if (current.stamps.target !== submitted.stamps.target) return;
      update((draft) => {
        const patch: Partial<NewSessionComposerDraft> = {};
        if (current.stamps.text === submitted.stamps.text) patch.text = "";
        if (current.stamps.files === submitted.stamps.files && draft.files.length) patch.files = [];
        if (current.stamps.planning === submitted.stamps.planning && draft.planning)
          patch.planning = false;
        if (
          current.stamps.additions === submitted.stamps.additions &&
          (payload?.goal || payload?.resources?.length)
        )
          patch.additions = undefined;
        if (releaseTargetOnSuccess) {
          const remaining = { ...draft, ...patch };
          if (
            !remaining.text &&
            !remaining.files.length &&
            !remaining.additions &&
            !remaining.planning
          )
            patch.target = undefined;
        }
        return patch;
      });
    },
  };
}

export type NewSessionDraftStore = ReturnType<typeof createNewSessionDraftStore>;

export function useNewSessionComposerDraft(store: NewSessionDraftStore) {
  const snapshot = useSyncExternalStore(store.subscribe, store.read);
  return {
    snapshot,
    setText: (text: string) => store.update(() => ({ text })),
    setPlanning: (planning: boolean) => store.update(() => ({ planning })),
    setFiles: (change: (files: File[]) => File[]) =>
      store.update(({ files }) => ({ files: change(files) })),
  };
}

// The pending request ID already has a durable record. Keep only its draft handoff in memory
// so reopening the composer can settle a receipt without claiming newer text or files.
type AcceptedDraft = (sessionId: string, active: boolean) => void | Promise<void>;
const submissions = new Map<
  string,
  { policyId?: string; accept: (sessionId: string) => Promise<void> }
>();

export function trackNewSessionDraftReceipt(
  scope: string,
  requestId: string,
  policyId: string | undefined,
  isActive: () => boolean,
  accept: AcceptedDraft,
) {
  const key = JSON.stringify([scope, requestId]);
  submissions.set(key, { policyId, accept: async (sessionId) => accept(sessionId, isActive()) });
  return () => takeNewSessionDraftReceipt(scope, requestId);
}

export function takeNewSessionDraftReceipt(scope: string, requestId: string) {
  const key = JSON.stringify([scope, requestId]);
  const submission = submissions.get(key);
  submissions.delete(key);
  return submission;
}
