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

const continuations = new WeakMap<
  WebClient,
  { authority: string; stores: Map<string, NewSessionDraftStore> }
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
  if (continuations.get(client)?.authority !== sessionDegradationAuthority(access)) {
    clearRejectedSessionDrafts(client);
  }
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
  const stores = continuations.get(client)?.stores;
  continuations.delete(client);
  if (stores) for (const store of stores.values()) discard(store);
}

export function readSessionContinuation(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  token?: string,
) {
  const scope = sessionDegradationScope(current, access);
  const store = scope ? continuations.get(client)?.stores.get(scope) : undefined;
  return store && (token === undefined || tokens.get(store) === token) ? store : undefined;
}

export function openSessionContinuation(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  initial: SessionDegradationDraft,
) {
  const authority = sessionDegradationAuthority(access);
  const scope = sessionDegradationScope(current, access);
  const agent = sessionDegradationEntry(current?.agent)?.agent;
  if (!current || !authority || !scope || !agent) return;
  syncSessionContinuationAuthority(client, access);
  let entry = continuations.get(client);
  if (!entry) {
    entry = { authority, stores: new Map() };
    continuations.set(client, entry);
  }
  let store = entry.stores.get(scope);
  if (!store) {
    store = createNewSessionDraftStore(undefined, { releaseTargetOnSuccess: true });
    store.update(() => ({
      target: { workspaceId: current.workspace_id, agent },
      text: initial.text,
      files: [...initial.files],
      historyReferences: [...initial.references],
    }));
    entry.stores.set(scope, store);
  }
  return store;
}

export function captureRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  draft: SessionDegradationDraft,
) {
  openSessionContinuation(client, current, access, draft);
  updateRejectedSessionDraft(client, current, access, draft);
}

export function readRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
): SessionDegradationDraft | undefined {
  const snapshot = readSessionContinuation(client, current, access)?.read().draft;
  if (snapshot) {
    const { text, files, historyReferences = [] } = snapshot;
    return { text, files, references: historyReferences };
  }
}

function sameItems<T>(a: readonly T[] | undefined, b: readonly T[]) {
  return (a?.length ?? 0) === b.length && b.every((item, i) => item === a?.[i]);
}

export function updateRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  draft: Partial<SessionDegradationDraft>,
) {
  readSessionContinuation(client, current, access)?.update((previous) => ({
    ...(draft.text !== undefined ? { text: draft.text } : {}),
    ...(draft.files && !sameItems(previous.files, draft.files) ? { files: [...draft.files] } : {}),
    ...(draft.references && !sameItems(previous.historyReferences, draft.references)
      ? { historyReferences: [...draft.references] }
      : {}),
  }));
}

export function clearRejectedSessionDraft(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  const scope = sessionDegradationScope(current, access);
  const stores = continuations.get(client)?.stores;
  const store = scope ? stores?.get(scope) : undefined;
  if (scope && store) {
    stores?.delete(scope);
    discard(store);
  }
}

export function consumeSessionContinuation(client: WebClient, store: NewSessionDraftStore) {
  if (store.read().draft.target) return false;
  const stores = continuations.get(client)?.stores;
  if (stores) {
    for (const [scope, registered] of stores) {
      if (registered === store) return stores.delete(scope);
    }
  }
  return false;
}
