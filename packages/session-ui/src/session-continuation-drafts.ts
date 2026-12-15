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

type Continuation = {
  store: NewSessionDraftStore;
  mirrored: ReturnType<NewSessionDraftStore["read"]>;
  carried?: SessionDegradationDraft;
};

type SessionDrafts = {
  rejected?: SessionDegradationDraft;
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
    drafts = { continuations: new Map() };
    entry.sessions.set(scope, drafts);
  }
  return drafts;
}

export function openSessionContinuation(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  initial: SessionDegradationDraft,
) {
  const scope = sessionDegradationScope(current, access);
  const agent = sessionDegradationEntry(current?.agent)?.agent;
  if (!current || !scope || !agent) return;
  const drafts = ensureDrafts(client, scope, access);
  if (!drafts) return;
  const previous = latestContinuation(drafts);
  if (previous && (!drafts.rejected || previous.carried === drafts.rejected)) return previous.store;
  // The source can open its newly rejected draft while the edited continuation stays on Back/Forward.
  const store = createNewSessionDraftStore(undefined, { releaseTargetOnSuccess: true });
  store.update(() => ({
    target: { workspaceId: current.workspace_id, agent },
    ...storeFields(drafts.rejected ?? initial),
  }));
  drafts.continuations.set(sessionContinuationToken(store), {
    store,
    mirrored: store.read(),
    carried: drafts.rejected,
  });
  return store;
}

export function captureRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  draft: SessionDegradationDraft,
) {
  const scope = sessionDegradationScope(current, access);
  if (!scope) return;
  const drafts = ensureDrafts(client, scope, access);
  if (!drafts) return;
  mirrorRejectedDraft(drafts, draft);
  if (!drafts.continuations.size) openSessionContinuation(client, current, access, draft);
}

export function readRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  return readDrafts(client, current, access)?.rejected;
}

function storeFields(draft: SessionDegradationDraft) {
  return { text: draft.text, files: [...draft.files], historyReferences: [...draft.references] };
}

function mirrorRejectedDraft(drafts: SessionDrafts, rejected: SessionDegradationDraft) {
  drafts.rejected = rejected;
  const continuation = latestContinuation(drafts);
  if (!continuation || continuation.mirrored !== continuation.store.read()) return;
  continuation.store.update(() => storeFields(rejected));
  continuation.mirrored = continuation.store.read();
  continuation.carried = rejected;
}

function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && b.every((item, i) => item === a[i]);
}

export function updateRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  draft: Partial<SessionDegradationDraft>,
) {
  const drafts = readDrafts(client, current, access);
  const previous = drafts?.rejected;
  if (!drafts || !previous) return;
  if (
    (draft.text === undefined || draft.text === previous.text) &&
    (!draft.files || sameItems(previous.files, draft.files)) &&
    (!draft.references || sameItems(previous.references, draft.references))
  )
    return;
  mirrorRejectedDraft(drafts, { ...previous, ...draft });
}

export function clearRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  submitted: SessionDegradationDraft,
) {
  const drafts = readDrafts(client, current, access);
  if (!drafts || drafts.rejected !== submitted) return;
  drafts.rejected = undefined;
  for (const [token, continuation] of drafts.continuations) {
    if (continuation.carried === submitted && continuation.store.read() === continuation.mirrored) {
      drafts.continuations.delete(token);
      discard(continuation.store);
    }
  }
}

export function consumeSessionContinuation(client: WebClient, store: NewSessionDraftStore) {
  const token = tokens.get(store);
  const sessions = draftsByClient.get(client)?.sessions;
  if (!token || !sessions || store.read().draft.target) return false;
  for (const drafts of sessions.values()) {
    const consumed = drafts.continuations.get(token);
    if (!consumed) continue;
    drafts.continuations.delete(token);
    if (drafts.rejected === consumed.carried) drafts.rejected = undefined;
    return true;
  }
  return false;
}
