import { useSyncExternalStore } from "react";
import type { Access, ConversationSessionSummary, Live, WebClient } from "@agentkib/web-client";
import {
  sessionDegradationAuthority,
  sessionDegradationEntry,
  sessionDegradationScope,
  type SessionDegradationDraft,
} from "./agents/session-degradation";
import { scopedDegradationSession } from "./agents/session-degradation-authority";
import type { NewSessionTarget } from "./conversation/sessions/new-session-draft";
import { historyReferenceUnavailable } from "./conversation/history/history-reference-validity";
import {
  createNewSessionDraftStore,
  type NewSessionDraftStore,
} from "./new-session-composer-draft";

export type ContinueInNewSession = (
  draft: SessionDegradationDraft,
  rejectedRequestId?: string,
) => void;

type Outcome = "not-dispatched" | "unknown" | "accepted";
type AttemptOutcome = Outcome | "pending" | "conflict";
type InputAction = "send" | "steer" | "queue-add";
type SourceAttempt = {
  requestId: string;
  current: ConversationSessionSummary;
  access: Access;
  observed: Pick<Live, "runtimeBootId" | "revision">;
  action?: InputAction;
  afterAccepted?: () => void;
  draft: SessionDegradationDraft;
};

type Version = {
  input: SessionDegradationDraft;
  referenceKey: string;
  open: boolean;
  requests: Map<string, AttemptOutcome>;
};

type Lineage = {
  versions: Version[];
};

type Edit = { lineage: Lineage; version: Version };

type Continuation = {
  store: NewSessionDraftStore;
  owner: SessionDrafts;
  target: NewSessionTarget;
  edit: Edit;
  valid: boolean;
  unsubscribe?: () => void;
};

type BoundAttempt = {
  attempt: Omit<SourceAttempt, "draft">;
  edit: Edit;
};

type SessionDrafts = {
  authority: string;
  sourceId: string;
  scope: string;
  source?: Edit;
  active: boolean;
  available: boolean;
  requests: Map<string, BoundAttempt>;
  continuations: Map<string, Continuation>;
};

const draftsByClient = new WeakMap<
  WebClient,
  { authority: string; sessions: Map<string, SessionDrafts> }
>();
const tokens = new WeakMap<NewSessionDraftStore, string>();
const byStore = new WeakMap<NewSessionDraftStore, Continuation>();
const listeners = new Set<() => void>();
let updateVersion = 0;
const blank: SessionDegradationDraft = { text: "", files: [], references: [] };

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  updateVersion += 1;
  for (const listener of listeners) listener();
}

function hasInput(draft: SessionDegradationDraft) {
  return !!(draft.text || draft.files.length || draft.references.length);
}

function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && b.every((item, i) => item === a[i]);
}

function referenceKey(references: SessionDegradationDraft["references"]) {
  return JSON.stringify(references, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
}

function matchesDraft(
  version: Version,
  input: SessionDegradationDraft,
  key = referenceKey(input.references),
) {
  return (
    version.input.text === input.text &&
    sameItems(version.input.files, input.files) &&
    version.referenceKey === key
  );
}

function editDraft(previous: Edit | undefined, input: SessionDegradationDraft): Edit {
  const key = referenceKey(input.references);
  const lineage: Lineage = previous && hasInput(input) ? previous.lineage : { versions: [] };
  const existing = lineage.versions.find((version) => matchesDraft(version, input, key));
  if (previous && existing === previous.version) return previous;
  const version = existing ?? {
    input: { ...input, files: [...input.files], references: [...input.references] },
    referenceKey: key,
    open: false,
    requests: new Map(),
  };
  if (!existing) lineage.versions.push(version);
  return { lineage, version };
}

function canClaim({ open, requests }: Version) {
  return !open && [...requests.values()].every((outcome) => outcome === "not-dispatched");
}

function consumed(version: Version) {
  return [...version.requests.values()].some(
    (outcome) => outcome === "accepted" || outcome === "conflict",
  );
}

export function sessionContinuationToken(store: NewSessionDraftStore) {
  let token = tokens.get(store);
  if (!token) {
    token = crypto.randomUUID();
    tokens.set(store, token);
  }
  return token;
}

export function syncSessionContinuationAuthority(client: WebClient, access: Access | undefined) {
  if (draftsByClient.get(client)?.authority !== sessionDegradationAuthority(access))
    clearRejectedSessionDrafts(client);
}

function discard(continuation: Continuation) {
  continuation.valid = false;
  continuation.unsubscribe?.();
  byStore.delete(continuation.store);
  continuation.store.update(() => ({
    target: undefined,
    text: "",
    files: [],
    historyReferences: [],
    additions: undefined,
    planning: false,
  }));
}

function retire(drafts: SessionDrafts) {
  drafts.active = false;
  for (const continuation of drafts.continuations.values()) discard(continuation);
  drafts.continuations.clear();
  drafts.requests.clear();
  drafts.source = undefined;
}

export function clearRejectedSessionDrafts(client: WebClient) {
  const entry = draftsByClient.get(client);
  draftsByClient.delete(client);
  if (!entry) return;
  for (const drafts of entry.sessions.values()) retire(drafts);
  notify();
}

export function reconcileSessionContinuationCatalog(
  client: WebClient,
  records: readonly ConversationSessionSummary[],
) {
  const entry = draftsByClient.get(client);
  if (!entry) return;
  const catalog = new Map(records.map((current) => [current.id, current]));
  for (const [scope, drafts] of entry.sessions) {
    const current = catalog.get(drafts.sourceId);
    if (current && scope !== scopedDegradationSession(entry.authority, current)) {
      entry.sessions.delete(scope);
      retire(drafts);
      notify();
    } else if (drafts.available !== !!current) {
      drafts.available = !!current;
      notify();
    }
  }
}

function readDrafts(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  const scope = sessionDegradationScope(current, access);
  return scope ? draftsByClient.get(client)?.sessions.get(scope) : undefined;
}

export function readSessionContinuation(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  token: string,
) {
  const continuation = readDrafts(client, current, access)?.continuations.get(token);
  return continuation?.valid ? continuation.store : undefined;
}

function ensureDrafts(
  client: WebClient,
  current: ConversationSessionSummary,
  access: Access | undefined,
) {
  const authority = sessionDegradationAuthority(access);
  const scope = scopedDegradationSession(authority, current);
  if (!authority || !scope) return;
  let entry = draftsByClient.get(client);
  if (entry && entry.authority !== authority) return;
  if (!entry) {
    entry = { authority, sessions: new Map() };
    draftsByClient.set(client, entry);
  }
  let drafts = entry.sessions.get(scope);
  if (!drafts) {
    drafts = {
      authority,
      sourceId: current.id,
      scope,
      active: true,
      available: true,
      requests: new Map(),
      continuations: new Map(),
    };
    entry.sessions.set(scope, drafts);
  }
  return drafts;
}

function pruneEdits(drafts: SessionDrafts, previous: Edit | undefined) {
  if (!previous) return;
  const { lineage } = previous;
  const mirrors = [...drafts.continuations.values()].map(({ edit }) => edit);
  const lineageInUse =
    drafts.source?.lineage === lineage || mirrors.some((edit) => edit.lineage === lineage);
  lineage.versions = lineage.versions.filter((version) => {
    if (
      version.open ||
      drafts.source?.version === version ||
      mirrors.some((edit) => edit.version === version)
    )
      return true;
    if (version.requests.size === 0) return false;
    if (
      lineageInUse ||
      !consumed(version) ||
      [...version.requests.values()].some(
        (outcome) => outcome === "pending" || outcome === "unknown",
      )
    )
      return true;
    for (const requestId of version.requests.keys()) drafts.requests.delete(requestId);
    return false;
  });
}

function sourceEdit(drafts: SessionDrafts, input: SessionDegradationDraft) {
  const previous = drafts.source;
  drafts.source = editDraft(previous, input);
  pruneEdits(drafts, previous);
  return drafts.source;
}

function confirmedEdit(drafts: SessionDrafts | undefined, requestId: string) {
  const edit = drafts?.requests.get(requestId)?.edit;
  return edit?.version.requests.get(requestId) === "not-dispatched" && canClaim(edit.version)
    ? edit
    : undefined;
}

export function openSessionContinuation(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  initial: SessionDegradationDraft,
  requestId?: string,
) {
  const scope = sessionDegradationScope(current, access);
  const agent = sessionDegradationEntry(current?.agent)?.agent;
  if (!current || !scope || !agent) return;
  const drafts = ensureDrafts(client, current, access);
  if (!drafts?.available) return;
  const selected = requestId
    ? confirmedEdit(drafts, requestId)
    : hasInput(initial)
      ? sourceEdit(drafts, initial)
      : undefined;
  if (requestId && !selected) return;
  const edit = selected && canClaim(selected.version) ? selected : editDraft(undefined, blank);
  const store = createNewSessionDraftStore(undefined, { releaseTargetOnSuccess: true });
  const target = { workspaceId: current.workspace_id, agent };
  const { text, files, references } = edit.version.input;
  store.update(() => ({ target, text, files: [...files], historyReferences: [...references] }));
  const continuation: Continuation = { store, owner: drafts, target, edit, valid: true };
  byStore.set(store, continuation);
  drafts.continuations.set(sessionContinuationToken(store), continuation);
  continuation.unsubscribe = store.subscribe(() => {
    if (!continuation.valid) return;
    const { text, files, historyReferences } = store.read().draft;
    const previous = continuation.edit;
    continuation.edit = editDraft(previous, { text, files, references: historyReferences ?? [] });
    pruneEdits(drafts, previous);
  });
  return store;
}

export function readConfirmedSessionInput(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  requestId: string,
) {
  return confirmedEdit(readDrafts(client, current, access), requestId)?.version.input;
}

export type ConfirmedSessionInput = {
  requestId: string;
  draft: SessionDegradationDraft;
};

/** Enumerate selectable drafts in original submission order, once per snapshot. */
export function useConfirmedSessionInputs(
  client: WebClient | undefined,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
): ConfirmedSessionInput[] {
  useSyncExternalStore(subscribe, () => updateVersion);
  const drafts = client && readDrafts(client, current, access);
  if (!drafts?.available) return [];
  const seen = new Set<Version>();
  const confirmed: ConfirmedSessionInput[] = [];
  for (const requestId of drafts.requests.keys()) {
    const edit = confirmedEdit(drafts, requestId);
    if (!edit || seen.has(edit.version)) continue;
    seen.add(edit.version);
    confirmed.push({ requestId, draft: edit.version.input });
  }
  return confirmed;
}

export function readRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  const version = readDrafts(client, current, access)?.source?.version;
  return version && (consumed(version) ? blank : version.input);
}

export function readUnconfirmedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  const version = readDrafts(client, current, access)?.source?.version;
  return version &&
    !consumed(version) &&
    [...version.requests.values()].some((outcome) => outcome === "unknown")
    ? version.input
    : undefined;
}

export function readAntigravityUnconfirmedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  return sessionDegradationEntry(current?.agent)
    ? readUnconfirmedSessionDraft(client, current, access)
    : undefined;
}

export function updateRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  draft: Partial<SessionDegradationDraft>,
) {
  if (!current || !sessionDegradationEntry(current.agent)) return;
  const drafts = ensureDrafts(client, current, access);
  if (drafts) sourceEdit(drafts, { ...(drafts.source?.version.input ?? blank), ...draft });
}

function keepUnconfirmedSessionInput(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  requestId: string,
  text: string,
) {
  if (!current || !sessionDegradationEntry(current.agent)) return;
  const drafts = ensureDrafts(client, current, access);
  if (!drafts || (drafts.source && hasInput(drafts.source.version.input))) return;
  const known = drafts.requests.get(requestId)?.edit;
  const edit = known ?? editDraft(undefined, { ...blank, text });
  if (consumed(edit.version)) return;
  if (!known) edit.version.requests.set(requestId, "unknown");
  drafts.source = edit;
  return edit.version.input.text;
}

export function restoreAbandonedSessionInput(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  requestId: string,
  restored: string | undefined,
  editor: {
    active: boolean;
    text: string;
    setMessage(text: string, edit?: boolean): void;
    defer(text: string): void;
  },
) {
  if (!restored) return;
  if (sessionDegradationEntry(current?.agent)) {
    const retained = keepUnconfirmedSessionInput(client, current, access, requestId, restored);
    if (retained && editor.active) editor.setMessage(retained, false);
    return;
  }
  if (!editor.active) editor.defer(restored);
  else if (editor.text !== restored)
    editor.setMessage(editor.text ? `${editor.text}\n\n${restored}` : restored);
}

export function consumeSessionContinuation(client: WebClient, store: NewSessionDraftStore) {
  const item = byStore.get(store);
  if (!item || store.read().draft.target) return false;
  const { owner } = item;
  if (draftsByClient.get(client)?.sessions.get(owner.scope) !== owner) return false;
  owner.continuations.delete(sessionContinuationToken(store));
  discard(item);
  pruneEdits(owner, item.edit);
  notify();
  return true;
}

function settle(drafts: SessionDrafts, edit: Edit, requestId: string, result: Outcome) {
  if (!drafts.active) return;
  const version = edit.version;
  const prior = version.requests.get(requestId);
  if (!prior || prior === result || prior === "conflict") return;
  if (result === "unknown" && prior !== "pending") return;
  const next = prior === "pending" || prior === "unknown" ? result : "conflict";
  version.requests.set(requestId, next);
  if (consumed(version)) {
    for (const [token, item] of drafts.continuations) {
      if (item.edit.version !== version) continue;
      drafts.continuations.delete(token);
      discard(item);
    }
  }
  notify();
}

function claim(drafts: SessionDrafts, edit: Edit, current: () => boolean) {
  const { version } = edit;
  if (!drafts.active || !drafts.available || !canClaim(version)) return;
  version.open = true;
  notify();
  let live = true;
  let started = false;
  return {
    start(requestId: string, access: Access) {
      if (
        !live ||
        !drafts.active ||
        !drafts.available ||
        !current() ||
        consumed(version) ||
        drafts.authority !== sessionDegradationAuthority(access) ||
        !access.device?.send ||
        version.requests.has(requestId)
      )
        return false;
      started = true;
      version.requests.set(requestId, "pending");
      return true;
    },
    settle(requestId: string, result: Outcome) {
      settle(drafts, edit, requestId, result);
    },
    finish() {
      if (!live) return;
      live = false;
      version.open = false;
      pruneEdits(drafts, edit);
      notify();
    },
    cancelUnsent() {
      if (!started) this.finish();
    },
  };
}

export type SessionContinuationClaim = {
  start(requestId: string, access: Access): boolean;
  settle(requestId: string, result: Outcome): void;
  cancelUnsent(): void;
};

export function claimSessionContinuation(
  store: NewSessionDraftStore,
  snapshot: ReturnType<NewSessionDraftStore["read"]>,
  target: NewSessionTarget,
): SessionContinuationClaim | undefined {
  const item = byStore.get(store);
  if (
    !item?.valid ||
    !sameTarget(item.target, target) ||
    !sameTarget(target, snapshot.draft.target) ||
    snapshot !== store.read() ||
    item.edit.version.input.references.some(historyReferenceUnavailable)
  )
    return;
  const claimed = claim(
    item.owner,
    item.edit,
    () =>
      item.valid &&
      snapshot === store.read() &&
      !item.edit.version.input.references.some(historyReferenceUnavailable),
  );
  if (!claimed) return;
  return {
    start: claimed.start,
    settle(requestId, result) {
      claimed.settle(requestId, result);
      claimed.finish();
    },
    cancelUnsent: () => claimed.cancelUnsent(),
  };
}

function sameTarget(a: NewSessionTarget, b: NewSessionTarget | undefined) {
  return a.workspaceId === b?.workspaceId && a.agent === b.agent;
}

export function useSourceSessionInputBlocked(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  input: SessionDegradationDraft,
) {
  return useSyncExternalStore(subscribe, () => {
    const source = readDrafts(client, current, access)?.source;
    if (!source) return false;
    const version = source.lineage.versions.find((item) => matchesDraft(item, input));
    return !!version && !canClaim(version);
  });
}

export function useSessionContinuationBlocked(store: NewSessionDraftStore | undefined) {
  return useSyncExternalStore(subscribe, () => {
    if (!store) return false;
    const item = byStore.get(store);
    return !item?.valid || !item.owner.available || !canClaim(item.edit.version);
  });
}

export function claimSourceSessionInput(
  client: WebClient,
  current: ConversationSessionSummary,
  access: Access,
  input: SessionDegradationDraft,
) {
  if (!sessionDegradationEntry(current.agent)) return;
  const scope = sessionDegradationScope(current, access);
  const drafts = scope && ensureDrafts(client, current, access);
  if (!drafts) return;
  const edit = sourceEdit(drafts, input);
  const claimed = claim(drafts, edit, () => drafts.source === edit);
  if (!claimed) return;
  return {
    bind(attempt: SourceAttempt) {
      if (
        sessionDegradationScope(attempt.current, attempt.access) !== scope ||
        !matchesDraft(edit.version, attempt.draft)
      )
        return false;
      if (
        drafts.requests.has(attempt.requestId) ||
        !claimed.start(attempt.requestId, attempt.access)
      )
        return false;
      const { draft: _frozenInput, ...binding } = attempt;
      drafts.requests.set(attempt.requestId, { attempt: binding, edit });
      return true;
    },
    ownsEditor: () => drafts.active && drafts.source === edit,
    finish: claimed.finish,
  };
}

export type SourceSessionInputClaim = ReturnType<typeof claimSourceSessionInput>;

export function findSourceSessionInput(client: WebClient, requestId: string) {
  const owner = draftsByClient.get(client);
  for (const drafts of owner?.sessions.values() ?? []) {
    const bound = drafts.requests.get(requestId);
    if (bound) return { drafts, bound };
  }
}

export function matchesSourceSessionInputReceipt(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  requestId: string,
  evidence: { action?: string; runtime?: string; revision?: number },
) {
  const tracked = findSourceSessionInput(client, requestId);
  return (
    !tracked ||
    (tracked.drafts.active &&
      tracked.drafts.scope === sessionDegradationScope(current, access) &&
      matchesAttempt(tracked.bound.attempt, evidence))
  );
}

function matchesAttempt(
  attempt: Pick<SourceAttempt, "action" | "observed">,
  evidence?: { action?: string; runtime?: string; revision?: number },
) {
  return (
    (!evidence?.action || !attempt.action || evidence.action === attempt.action) &&
    (!evidence?.runtime ||
      !attempt.observed.runtimeBootId ||
      evidence.runtime === attempt.observed.runtimeBootId) &&
    (evidence?.revision === undefined || evidence.revision === attempt.observed.revision)
  );
}

export function settleSourceSessionInput(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  requestId: string,
  result: Outcome,
  evidence?: { action?: string; runtime?: string; revision?: number },
) {
  const drafts = readDrafts(client, current, access);
  const bound = drafts?.requests.get(requestId);
  if (!drafts || !bound) return;
  const { attempt, edit } = bound;
  if (!matchesAttempt(attempt, evidence)) return;
  const before = edit.version.requests.get(requestId);
  settle(drafts, edit, requestId, result);
  const after = edit.version.requests.get(requestId);
  const clearedRefusalRequestIds =
    after === "accepted"
      ? [...edit.version.requests.entries()]
          .filter(([id, outcome]) => id !== requestId && outcome === "not-dispatched")
          .map(([id]) => id)
      : [];
  if (after === "accepted" && before !== after && drafts.source === edit) attempt.afterAccepted?.();
  if (after === "accepted" || after === "not-dispatched" || after === "conflict")
    attempt.afterAccepted = undefined;
  pruneEdits(drafts, edit);
  return {
    attempt,
    latest: drafts.source?.lineage === edit.lineage && !consumed(drafts.source.version),
    refused: edit.version.requests.get(requestId) === "not-dispatched",
    clearedRefusalRequestIds,
  };
}
