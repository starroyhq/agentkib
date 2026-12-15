import type { Access, ConversationSessionSummary, WebClient } from "@agentkib/web-client";
import {
  sessionDegradationAuthority,
  sessionDegradationEntry,
  sessionDegradationScope,
  type SessionDegradationDraft,
} from "./agents/session-degradation";
import {
  createNewSessionDraftStore,
  type NewSessionDraftStore,
} from "./new-session-composer-draft";

export type ContinueInNewSession = (
  draft: SessionDegradationDraft,
  rejectedRequestId?: string,
) => void;

type Continuation = {
  store: NewSessionDraftStore;
  mirrored: ReturnType<NewSessionDraftStore["read"]>;
  requestId?: string;
  carried?: SessionDegradationDraft;
};

type RejectedSessionInput = { requestId: string; draft: SessionDegradationDraft };

type SessionDrafts = {
  rejected?: RejectedSessionInput;
  confirmed: Map<string, SessionDegradationDraft>;
  continuations: Map<string, Continuation>;
};

const draftsByClient = new WeakMap<
  WebClient,
  { authority: string; sessions: Map<string, SessionDrafts> }
>();
const tokens = new WeakMap<NewSessionDraftStore, string>();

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

function discard(store: NewSessionDraftStore) {
  store.update(() => ({
    target: undefined,
    text: "",
    files: [],
    historyReferences: [],
    additions: undefined,
    planning: false,
  }));
}

export function clearRejectedSessionDrafts(client: WebClient) {
  const entry = draftsByClient.get(client);
  draftsByClient.delete(client);
  if (!entry) return;
  for (const { continuations } of entry.sessions.values())
    for (const { store } of continuations.values()) discard(store);
}

function readDrafts(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  const scope = sessionDegradationScope(current, access);
  return scope ? draftsByClient.get(client)?.sessions.get(scope) : undefined;
}

function latestContinuation(drafts: SessionDrafts | undefined) {
  return drafts && [...drafts.continuations.values()].at(-1);
}

export function readSessionContinuation(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  token?: string,
) {
  const drafts = readDrafts(client, current, access);
  return (token === undefined ? latestContinuation(drafts) : drafts?.continuations.get(token))
    ?.store;
}

function ensureDrafts(client: WebClient, scope: string, access: Access | undefined) {
  const authority = sessionDegradationAuthority(access);
  if (!authority) return;
  syncSessionContinuationAuthority(client, access);
  let entry = draftsByClient.get(client);
  if (!entry) {
    entry = { authority, sessions: new Map() };
    draftsByClient.set(client, entry);
  }
  let drafts = entry.sessions.get(scope);
  if (!drafts) {
    drafts = { confirmed: new Map(), continuations: new Map() };
    entry.sessions.set(scope, drafts);
  }
  return drafts;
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
  const cached = draftsByClient.get(client);
  if (cached && cached.authority !== sessionDegradationAuthority(access)) return;
  const existing = cached?.sessions.get(scope);
  const confirmed = requestId ? existing?.confirmed.get(requestId) : undefined;
  // A refusal action cannot revive a stale scope or fall back to the visible editor.
  if (requestId && !confirmed) return;
  const drafts = existing ?? ensureDrafts(client, scope, access);
  if (!drafts) return;
  const payload = confirmed ?? initial;
  const retained = drafts.rejected?.draft;
  const carried = retained && sameDraft(retained, payload) ? retained : undefined;
  const previous = [...drafts.continuations.values()].find((item) => item.requestId === requestId);
  if (previous) return previous.store;
  const store = createNewSessionDraftStore(undefined, { releaseTargetOnSuccess: true });
  store.update(() => ({
    target: { workspaceId: current.workspace_id, agent },
    ...storeFields(payload),
  }));
  drafts.continuations.set(sessionContinuationToken(store), {
    store,
    mirrored: store.read(),
    requestId,
    carried,
  });
  return store;
}

export function captureRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  requestId: string,
  submitted: SessionDegradationDraft,
  sourceDraft?: SessionDegradationDraft,
) {
  const scope = sessionDegradationScope(current, access);
  if (!scope) return;
  const drafts = ensureDrafts(client, scope, access);
  if (!drafts) return;
  drafts.confirmed.set(requestId, submitted);
  if (sourceDraft) drafts.rejected = { requestId, draft: sourceDraft };
  const opened = latestContinuation(drafts);
  if (!opened || opened.requestId || opened.mirrored !== opened.store.read()) return;
  opened.requestId = requestId;
  opened.store.update(() => storeFields(submitted));
  opened.mirrored = opened.store.read();
  opened.carried = submitted === drafts.rejected?.draft ? submitted : undefined;
}

export function readConfirmedSessionInput(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  requestId: string,
) {
  return readDrafts(client, current, access)?.confirmed.get(requestId);
}

export function readRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  return readRejectedSessionInput(client, current, access)?.draft;
}

export function readRejectedSessionInput(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  return readDrafts(client, current, access)?.rejected;
}

function storeFields(draft: SessionDegradationDraft) {
  return { text: draft.text, files: [...draft.files], historyReferences: [...draft.references] };
}

function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && b.every((item, i) => item === a[i]);
}

function sameDraft(a: SessionDegradationDraft, b: SessionDegradationDraft) {
  return a.text === b.text && sameItems(a.files, b.files) && sameItems(a.references, b.references);
}

export function updateRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  draft: Partial<SessionDegradationDraft>,
) {
  const drafts = readDrafts(client, current, access);
  const retained = drafts?.rejected;
  if (!drafts || !retained) return;
  const previous = retained.draft;
  if (
    (draft.text === undefined || draft.text === previous.text) &&
    (!draft.files || sameItems(previous.files, draft.files)) &&
    (!draft.references || sameItems(previous.references, draft.references))
  )
    return;
  drafts.rejected = { ...retained, draft: { ...previous, ...draft } };
}

export function settleAcceptedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary,
  access: Access,
  submitted: SessionDegradationDraft,
  retained: RejectedSessionInput,
  latest: boolean,
) {
  const drafts = readDrafts(client, current, access);
  if (!drafts) return;
  const confirmed = drafts.confirmed.get(retained.requestId);
  const sameRetained = sameDraft(retained.draft, submitted);
  // Only settle the rejected request whose draft was explicitly resubmitted.
  const retried = sameRetained && !!confirmed && sameDraft(confirmed, submitted);
  if (retried) drafts.confirmed.delete(retained.requestId);
  if (latest && drafts.rejected === retained) drafts.rejected = undefined;
  if (!sameRetained) return;
  for (const [token, opened] of drafts.continuations) {
    const mirrorsRetry = retried && opened.requestId === retained.requestId;
    const mirrorsRetained = opened.requestId === undefined && opened.carried === retained.draft;
    if ((!mirrorsRetry && !mirrorsRetained) || opened.mirrored !== opened.store.read()) continue;
    drafts.continuations.delete(token);
    discard(opened.store);
  }
}

export function consumeSessionContinuation(client: WebClient, store: NewSessionDraftStore) {
  const token = tokens.get(store);
  const sessions = draftsByClient.get(client)?.sessions;
  if (!token || !sessions || store.read().draft.target) return false;
  for (const [scope, drafts] of sessions) {
    const consumed = drafts.continuations.get(token);
    if (!consumed) continue;
    drafts.continuations.delete(token);
    if (consumed.requestId) drafts.confirmed.delete(consumed.requestId);
    const ownsSource = consumed.requestId
      ? !!consumed.carried && drafts.rejected?.draft === consumed.carried
      : !drafts.rejected;
    if (ownsSource) drafts.rejected = undefined;
    if (!drafts.rejected && !drafts.continuations.size && !drafts.confirmed.size)
      sessions.delete(scope);
    return ownsSource;
  }
  return false;
}
