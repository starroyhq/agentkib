import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import {
  isCatalogSourceReason,
  REMOTE_ERROR_CODES,
  SESSION_COLLECTIONS,
  sessionCollection,
  type CatalogSourceReason,
} from "@agentkib/runtime-protocol";
import { withinIdentity, withinLexical } from "./files";
import { lexicalPathIdentity, pathIdentity } from "./paths";
import type { SessionAgent } from "./session-readers";
import type { NativeSession, SessionStore } from "./session-store";
import type {
  CatalogObservationResult,
  NativeCatalogListing,
  NativeListing,
} from "./sessions/history-provider";
import { canRetrySessionSource } from "./session-source-reasons";
import { timestamp } from "./timestamps";

function catalogRow(
  store: SessionStore,
  session: NativeCatalogListing["sessions"][number],
  workspace: string,
) {
  const {
    native_ref,
    cwd: _cwd,
    git_origin_url: _origin,
    collection: _collection,
    ...metadata
  } = session;
  const parent = (ref: string | null | undefined) =>
    ref && ref !== native_ref ? store.id(session.agent, ref) : null;
  return {
    ...metadata,
    id: store.id(session.agent, native_ref),
    workspace_id: workspace,
    created_at: timestamp(session.created_at),
    updated_at: timestamp(session.updated_at),
    spawned_by_session_id: parent(session.spawned_by_session_id),
    forked_from_session_id: parent(session.forked_from_session_id),
  };
}

/** Reconcile one native metadata source. The index owns serialization and invalidation. */
export function applyNativeCatalogListing(
  store: SessionStore,
  agent: SessionAgent,
  listing: NativeCatalogListing,
  normalize: (sessions: NativeListing["sessions"]) => NativeListing["sessions"],
  placement?: CatalogObservationResult["placement"],
): { changed: boolean; rowsChanged: boolean } {
  const observationRoots = placement?.roots;
  if (observationRoots && listing.nativeRefs?.length === 0)
    return { changed: false, rowsChanged: false };
  const visible = new Set(store.attributableWorkspaces().map(({ id }) => id));
  const workspaces = store.explicitCatalog()
    ? store.registeredWorkspaces().map(({ id, path }) => ({ id, root: lexicalPathIdentity(path) }))
    : (observationRoots ??
      store.attributableWorkspaces().map(({ id, path }) => ({ id, root: pathIdentity(path) })));
  const refsById =
    listing.nativeRefs && new Map(listing.nativeRefs.map((ref) => [store.id(agent, ref), ref]));
  const ids = refsById && [...refsById.keys()];
  const scopes = new Map<string, NativeListing["sessions"]>(
    (observationRoots && ids ? store.catalogScopes(agent, ids) : [...visible])
      .filter((id) => visible.has(id) || sessionCollection(id))
      .map((id) => [id, []]),
  );
  const lookup = new Map(listing.sessions.map((row) => [row.native_ref, row.collection]));
  // Virtual Codex collections are separate from registered workspace ownership.
  if (!observationRoots)
    for (const collection of store.catalogCollections(agent))
      scopes.set(SESSION_COLLECTIONS[collection], []);
  const owners = new Map<string, string | undefined>();
  const workspaceOwner = (cwd: string | null | undefined) => {
    if (!cwd || !path.isAbsolute(cwd)) return undefined;
    if (!owners.has(cwd)) {
      const directory = placement?.directories.get(cwd) ?? pathIdentity(cwd);
      owners.set(cwd, workspaces.find(({ root }) => withinIdentity(directory, root))?.id);
    }
    return owners.get(cwd);
  };
  for (const session of normalize(listing.sessions)) {
    const collection = lookup.get(session.native_ref);
    const owner = collection ? SESSION_COLLECTIONS[collection] : workspaceOwner(session.cwd);
    if (owner && (collection || visible.has(owner))) {
      const rows = scopes.get(owner);
      if (rows) rows.push(session);
      else scopes.set(owner, [session]);
    }
  }
  const complete = !!ids || !listing.incomplete;
  const selected = ids && new Set(ids);
  const sourceReasons = new Set<CatalogSourceReason>();
  const workspaceReasons = new Map<string, Set<CatalogSourceReason>>();
  for (const { code, cwd, scope } of listing.issues ?? []) {
    if (scope === "unattributed" || !isCatalogSourceReason(code)) continue;
    if (cwd === undefined) {
      sourceReasons.add(code);
    } else {
      const workspace = workspaceOwner(cwd);
      if (!workspace) continue;
      const reasons = workspaceReasons.get(workspace) ?? new Set<CatalogSourceReason>();
      reasons.add(code);
      workspaceReasons.set(workspace, reasons);
    }
  }
  const scopedRows = (workspace: string) =>
    store
      .list(workspace, observationRoots ? ids : undefined)
      .filter((row) => row.agent === agent && (!selected || selected.has(row.id)));
  // A move can delete or upsert a row before we visit its other workspace.
  // Compare both scopes with the state from before the first write in the batch.
  const before = observationRoots
    ? new Map([...scopes.keys()].map((workspace) => [workspace, scopedRows(workspace)]))
    : undefined;
  const previous =
    before &&
    new Map([...before.values()].flatMap((rows) => rows.map((row) => [row.id, row] as const)));

  let changed = false;
  let rowsChanged = false;
  for (const [workspace, sessions] of scopes) {
    const current = before?.get(workspace) ?? scopedRows(workspace);
    const status = store.status(workspace).find((value) => value.agent === agent);
    const map = new Map(current.map((row) => [row.id, row]));
    const rows = listing.retainUnobservedTitles
      ? sessions.map((session) => {
          const previousTitle = map.get(store.id(agent, session.native_ref))?.title;
          return !session.sidechain && session.title === null && previousTitle != null
            ? { ...session, title: previousTitle }
            : session;
        })
      : sessions;
    const previousDirectories = store.directories(map.keys());
    const changedRow = (session: NativeSession) => {
      const row = catalogRow(store, session, workspace);
      const directory = previousDirectories.get(row.id);
      return (
        !isDeepStrictEqual(row, map.get(row.id)) ||
        (session.cwd ?? null) !== (directory?.cwd ?? null) ||
        (session.git_origin_url ?? null) !== (directory?.git_origin_url ?? null)
      );
    };
    const updates = observationRoots ? rows.filter(changedRow) : rows;
    const differs =
      (observationRoots ? updates.length > 0 : rows.some(changedRow)) ||
      (complete && current.length !== rows.length);
    if (
      !listing.sourceFailed &&
      (differs || (!ids && !listing.incomplete && status?.error_detail))
    ) {
      const root = observationRoots?.find(({ id }) => id === workspace)?.root;
      const nested = observationRoots
        ?.filter(
          ({ id, root: child }) =>
            id !== workspace && root && child !== root && withinLexical(child, root),
        )
        .map(({ id }) => id);
      let refs = listing.nativeRefs;
      if (observationRoots && refsById) {
        const kept = new Set(rows.map(({ native_ref }) => store.id(agent, native_ref)));
        refs = [
          ...updates.map(({ native_ref }) => native_ref),
          ...current.filter(({ id }) => !kept.has(id)).map(({ id }) => refsById.get(id)!),
        ];
      }
      store.sync(
        workspace,
        agent,
        updates,
        complete,
        undefined,
        [],
        refs,
        previous && { nestedWorkspaces: nested, previous },
      );
      changed = true;
      rowsChanged ||= differs;
    }
    // A transcript that failed verification cannot prove removal or attribute
    // a warning to another workspace that happened to be in the same batch.
    const scopedReasons = workspaceReasons.get(workspace);
    const hasSourceIssue = sourceReasons.size > 0 && (rows.length > 0 || current.length > 0);
    if (listing.incomplete && (!ids || scopedReasons || hasSourceIssue)) {
      const reasons = [...new Set([...sourceReasons, ...(scopedReasons ?? [])])].sort();
      if (!reasons.length) reasons.push(REMOTE_ERROR_CODES.sourceUnavailable);
      const detail = JSON.stringify(reasons);
      if (differs || status?.error_detail !== detail) {
        store.failure(workspace, agent, detail, reasons.some(canRetrySessionSource));
        changed = true;
      }
    }
  }
  return { changed, rowsChanged };
}
