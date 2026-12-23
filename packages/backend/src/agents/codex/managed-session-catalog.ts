import path from "node:path";
import { z } from "zod";
import { REMOTE_ERROR_CODES, type SessionCollection } from "@agentkib/runtime-protocol";
import { readManagedCatalogSnapshot, withManagedLedgerReader } from "../../managed-ledger";
import { canonicalize, lexicalPathIdentity, pathIdentity } from "../../paths";
import { withinIdentity } from "../../files";
import type { SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import { sessionIdentity, type NativeSession } from "../../session-store";
import type { beginReadDeliveryDirectoryRelations } from "../../sessions/read-delivery-directory-relations";
import {
  codexCatalogActivityOwners,
  projectManagedCatalogActivity,
} from "../../sessions/activity-catalog";

export const managedRecordSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  workspace: z.string(),
  cwd: z.string().optional(),
  home: z.string(),
  native_id: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  service_tier: z.string().nullable().optional(),
  policy_id: z.string().optional(),
  policy_override: z.boolean().optional(),
  default_model: z.string().nullable().optional(),
  default_effort: z.string().nullable().optional(),
  default_service_tier: z.string().nullable().optional(),
  native_settings: z.unknown().optional(),
  mode: z.string().nullable().optional(),
  source_session_id: z.string().nullable().optional(),
  title: z.string(),
  created_at: z.string(),
  released: z.boolean(),
  adopted: z.boolean(),
  archived: z.boolean().default(false),
  token_usage: z.unknown().optional(),
  goal: z.unknown().optional(),
  snapshot: z
    .object({ revision: z.number().int().nonnegative().optional() })
    .passthrough()
    .optional(),
});

export type ManagedCatalogRecord = z.infer<typeof managedRecordSchema>;
export interface ManagedCatalog {
  records: ManagedCatalogRecord[];
  complete: boolean;
}
type IndexedSession = ReturnType<BackendStore["sessions"]["list"]>[number];
type CompareDirectory = ReturnType<typeof beginReadDeliveryDirectoryRelations>["compare"];

export function readManagedCatalog(dataDir: string): ManagedCatalog {
  const snapshot = readManagedCatalogSnapshot(dataDir);
  return {
    records: snapshot.records
      .map((record) => {
        const parsed = managedRecordSchema.safeParse(record);
        if (!parsed.success) throw new Error("Invalid managed Codex session record");
        return parsed.data;
      })
      .filter((record) => !record.released || !record.adopted),
    complete: snapshot.complete,
  };
}

export function hasManagedCatalogWorkspace(
  store: Pick<BackendStore, "workspacePath">,
  record: Pick<ManagedCatalogRecord, "workspace_id" | "workspace">,
  check?: Map<string, { id: string; workspace: string; matches: boolean }>,
  compare?: CompareDirectory,
) {
  const key = check && JSON.stringify([record.workspace_id, record.workspace]);
  const existing = key && check?.get(key);
  if (existing) return existing.matches;
  let matches = false;
  try {
    const registered = store.workspacePath(record.workspace_id);
    matches =
      path.isAbsolute(record.workspace) &&
      (compare
        ? compare("alias-workspace-registration", registered, record.workspace).matches
        : lexicalPathIdentity(canonicalize(registered)) ===
          lexicalPathIdentity(canonicalize(record.workspace)));
  } catch {}
  if (key) check?.set(key, { id: record.workspace_id, workspace: record.workspace, matches });
  return matches;
}

/** Return only native aliases whose global ownership and bounded header agree. */
export async function managedCatalogAliases(
  store: BackendStore,
  readers: SessionReaders,
  catalog: ManagedCatalog,
): Promise<Map<string, Set<string>>> {
  return (await managedCatalogProjection(store, readers, catalog)).aliases;
}

export async function indexedCodexIdentity(
  dataDir: string,
  store: BackendStore,
  readers: SessionReaders,
  sessionId: string,
  purpose: "catalog" | "events",
  resolve = () => readers.resolve(sessionId),
): Promise<"distinct" | "alias" | "unverified"> {
  const catalog = readManagedCatalog(dataDir);
  // An incomplete ledger cannot attest that the indexed ID is safe to open directly.
  if (!catalog.complete || catalog.records.some((record) => record.id === sessionId))
    return "unverified";
  if (catalog.records.some((record) => record.native_id)) {
    const source = await resolve();
    const ref = source.native.native_ref.toLowerCase();
    const candidates = catalog.records.filter((record) => record.native_id?.toLowerCase() === ref);
    if (purpose === "catalog" && candidates.length > 1) return "unverified";
    if (candidates.length) {
      const aliases = await managedCatalogAliases(store, readers, {
        records: candidates,
        complete: true,
      });
      if ([...aliases.values()].some((owned) => owned.has(sessionId))) return "alias";
    }
  }
  return "distinct";
}

export function managedCatalogProjection(
  store: BackendStore,
  readers: SessionReaders,
  catalog: ManagedCatalog,
  selection?: { workspaces: ReadonlySet<string>; hiddenAliases: Set<string> },
  observation?: {
    nativeRef(ref: string): void;
    transcript(recorded: string, resolved: string): void;
    directory: CompareDirectory;
  },
) {
  const aliases = new Map<string, Set<string>>();
  const nativeByOwner = new Map<string, NativeSession>();
  const projection = { aliases, nativeByOwner, complete: catalog.complete };
  if (!catalog.complete || catalog.records.length === 0) return projection;
  const owners = new Map<string, ManagedCatalogRecord | null>();
  const checkedWorkspaces = new Map<string, { id: string; workspace: string; matches: boolean }>();
  const identities = new Map<string, string>();
  const directoryIdentity = (directory: string) => {
    const prior = identities.get(directory);
    if (prior !== undefined) return prior;
    const current = lexicalPathIdentity(canonicalize(directory));
    identities.set(directory, current);
    return current;
  };
  const salt = selection
    ? store.sessions.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")?.value
    : undefined;
  const hidden = new Set<string>();
  const rememberHiddenAlias = (nativeRef: string) => {
    if (typeof salt === "string")
      selection?.hiddenAliases.add(sessionIdentity(salt, "codex", nativeRef));
  };
  // Check the complete active ledger before ignoring inaccessible workspaces.
  // Otherwise an unregistered conflicting owner could grant an exception.
  for (const record of catalog.records) {
    if (selection && !selection.workspaces.has(record.workspace_id)) {
      selection.hiddenAliases.add(record.id);
      if (record.native_id) rememberHiddenAlias(record.native_id);
    }
    const native = uuid(record.native_id);
    if (!native) continue;
    owners.set(native, owners.has(native) ? null : record);
  }
  const candidatesToCheck: Array<[string, ManagedCatalogRecord]> = [];
  for (const [native, record] of owners) {
    if (selection && (!record || !selection.workspaces.has(record.workspace_id))) {
      hidden.add(native);
      continue;
    }
    if (
      record &&
      path.isAbsolute(record.home) &&
      hasManagedCatalogWorkspace(store, record, checkedWorkspaces, observation?.directory)
    )
      candidatesToCheck.push([native, record]);
  }
  if (candidatesToCheck.length === 0 && hidden.size === 0) return projection;

  let home: string;
  try {
    home = canonicalize(readers.codexHome());
  } catch {
    return { ...projection, complete: false };
  }
  const homeIdentity = lexicalPathIdentity(home);
  type Candidate = { native: string; record: ManagedCatalogRecord; session: NativeSession };
  type WorkspaceScope = { identity: string; candidates: Map<string, Candidate> };
  const workspaces = new Map<string, WorkspaceScope>();
  const eligible = new Map<string, { record: ManagedCatalogRecord; workspace: WorkspaceScope }>();
  for (const [native, record] of candidatesToCheck) {
    try {
      if (
        observation
          ? !observation.directory("alias-home-agreement", readers.codexHome(), record.home).matches
          : directoryIdentity(record.home) !== homeIdentity
      )
        continue;
      let workspace = workspaces.get(record.workspace_id);
      if (!workspace) {
        workspace = { identity: directoryIdentity(record.workspace), candidates: new Map() };
        workspaces.set(record.workspace_id, workspace);
      }
      eligible.set(native, { record, workspace });
    } catch {
      continue;
    }
  }
  if (eligible.size === 0 && hidden.size === 0) return projection;
  const matchesScope = (ref: string, cwd: string, collection: SessionCollection | null) => {
    const native = uuid(ref);
    const owner = native ? eligible.get(native) : undefined;
    try {
      return (
        owner !== undefined &&
        (collection !== null ||
          (observation
            ? observation.directory("alias-cwd-in-workspace", owner.record.workspace, cwd).matches
            : withinIdentity(directoryIdentity(cwd), owner.workspace.identity)))
      );
    } catch {
      return false;
    }
  };
  let listing: ReturnType<SessionReaders["managedCodexCandidates"]>;
  const managedActivity = (ref: string) =>
    eligible.get(ref.toLowerCase())?.record.released === false;
  try {
    listing = selection
      ? readers.managedCodexCandidates(
          [...eligible.keys(), ...hidden],
          matchesScope,
          (ref) => {
            const native = uuid(ref);
            if (!native || !hidden.has(native)) return true;
            // Resolve case variants from the native database without opening a hidden rollout, or
            // treating an ambiguous/hidden owner as a separate ordinary indexed session.
            rememberHiddenAlias(ref);
            return false;
          },
          managedActivity,
        )
      : readers.managedCodexCandidates(
          eligible.keys(),
          matchesScope,
          observation &&
            ((ref) => {
              observation.nativeRef(ref);
              return true;
            }),
          managedActivity,
          observation?.transcript,
        );
  } catch {
    // An unavailable native source cannot prove a directory ownership alias.
    return { ...projection, complete: false };
  }
  // A partial listing can still verify aliases, but it cannot validate a catalog version.
  projection.complete = !listing.incomplete;
  const collections: Record<SessionCollection, Map<string, Candidate>> = {
    projectless: new Map(),
    unclassified: new Map(),
  };
  // Partition the batched read into the same scopes as the directory. An exact
  // raw ID can appear in several databases, with the last row winning per scope.
  for (const source of listing.sessions) {
    const ref = source.session.native_ref;
    const native = uuid(ref);
    const owner = native ? eligible.get(native) : undefined;
    if (!native || !owner) continue;
    const { record, workspace } = owner;
    const scope = source.collection ? collections[source.collection] : workspace.candidates;
    scope.set(ref, { native, record, session: { ...source.session, cwd: source.cwd } });
  }
  const scopes = [
    ...Array.from(workspaces.values(), (workspace) => workspace.candidates),
    ...Object.values(collections),
  ];
  const candidates = scopes
    .flatMap((scope) => [...scope.values()])
    .filter(({ session }) => session.origin !== "auxiliary");
  if (candidates.length === 0) return projection;
  const refs = new Set(candidates.map(({ native }) => native));
  const verifiedIdentities = observation
    ? readers.verifiedCodexIndexedIdentities(
        refs,
        home,
        observation.transcript,
        (left, right) => observation.directory("native-alias-cwd-agreement", left, right).matches,
      )
    : readers.verifiedCodexIndexedIdentities(refs, home);
  try {
    if (pathIdentity(canonicalize(readers.codexHome())) !== homeIdentity)
      return { ...projection, complete: false };
  } catch {
    return { ...projection, complete: false };
  }
  // The alias ID helper can create a salt. A directory only projects existing
  // index identities, which always have their salt already recorded.
  if (
    typeof store.sessions.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")
      ?.value !== "string"
  )
    return projection;
  for (const { native, record, session } of candidates) {
    const verified = verifiedIdentities.get(native);
    // Legacy display ownership can be proved by its native UUID/header even
    // before the first safe resume adds a separate execution cwd to the ledger.
    const executionDirectory = record.cwd ?? verified?.cwd;
    try {
      if (
        !verified ||
        !executionDirectory ||
        !path.isAbsolute(executionDirectory) ||
        (observation
          ? !observation.directory("alias-managed-cwd-agreement", verified.cwd, executionDirectory)
              .matches ||
            !observation.directory("alias-cwd-in-workspace", record.workspace, verified.cwd).matches
          : directoryIdentity(verified.cwd) !== directoryIdentity(executionDirectory) ||
            !withinIdentity(directoryIdentity(verified.cwd), directoryIdentity(record.workspace)))
      )
        continue;
    } catch {
      continue;
    }
    let owned = aliases.get(record.id);
    if (!owned) aliases.set(record.id, (owned = new Set()));
    owned.add(store.sessions.id("codex", session.native_ref));
    const previous = nativeByOwner.get(record.id);
    if (
      !previous ||
      (session.updated_at &&
        (!previous.updated_at || Date.parse(session.updated_at) > Date.parse(previous.updated_at)))
    )
      nativeByOwner.set(record.id, session);
  }
  try {
    if (
      [...identities].some(
        ([directory, before]) => lexicalPathIdentity(canonicalize(directory)) !== before,
      ) ||
      [...checkedWorkspaces.values()].some(
        ({ id, workspace, matches }) =>
          hasManagedCatalogWorkspace(store, { workspace_id: id, workspace }) !== matches,
      )
    )
      throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
  } catch {
    throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
  }
  return projection;
}

/** Project display ownership without returning ledger identity or control grants. */
export async function projectPairedManagedSessions(
  store: BackendStore,
  readers: SessionReaders,
  dataDir: string,
  sessions: IndexedSession[],
): Promise<{
  sessions: (IndexedSession & { indexedSessionIds?: string[] })[];
  complete: boolean;
}> {
  if (!sessions.some((session) => session.agent === "codex" && session.origin !== "auxiliary"))
    return {
      sessions: projectManagedCatalogActivity(dataDir, store, sessions, new Map()),
      complete: true,
    };
  const catalog = readManagedCatalog(dataDir);
  if (!catalog.complete)
    return {
      sessions: projectManagedCatalogActivity(dataDir, store, sessions, new Map()),
      complete: false,
    };
  const { aliases, complete, nativeByOwner } = managedCatalogProjection(store, readers, catalog);
  const owners = new Map<string, string>();
  for (const record of catalog.records)
    for (const alias of aliases.get(record.id) ?? [])
      owners.set(JSON.stringify([record.workspace_id, alias]), record.id);
  const ownerOf = (session: IndexedSession) =>
    session.agent === "codex" && session.origin !== "auxiliary"
      ? owners.get(JSON.stringify([session.workspace_id, session.id]))
      : undefined;
  const nativeIds = new Map<string, Set<string>>();
  for (const session of sessions) {
    const owner = ownerOf(session);
    if (!owner) continue;
    const ids = nativeIds.get(owner) ?? new Set<string>();
    ids.add(session.id);
    nativeIds.set(owner, ids);
  }
  // Keep the existing peer-visible native ID. Only suppressed native rows from
  // the same verified owner can become display aliases.
  const seen = new Set<string>();
  const projected = sessions.flatMap((session) => {
    const owner = ownerOf(session);
    if (!owner) return [session];
    if (seen.has(owner)) return [];
    seen.add(owner);
    const indexedSessionIds = [...(nativeIds.get(owner) ?? [])].filter((id) => id !== session.id);
    return [
      {
        ...session,
        ...(session.origin === "execution" && { origin: "interactive" as const }),
        ...(indexedSessionIds.length > 0 && { indexedSessionIds }),
      },
    ];
  });
  return {
    complete,
    sessions: projectManagedCatalogActivity(
      dataDir,
      store,
      projected,
      codexCatalogActivityOwners(catalog.records, nativeByOwner, aliases),
    ),
  };
}

/** Peer admission verifies only the requested index identity and any owners of that identity. */
export function pairedManagedCatalogContains(
  store: BackendStore,
  readers: SessionReaders,
  dataDir: string,
  id: string,
  workspace: string,
) {
  const active = `(json_extract(record, '$.released') IS NOT 1
    OR json_extract(record, '$.adopted') IS NOT 1)`;
  const nativeIdentity = "json_extract(record, '$.native_id')";
  const owners = withManagedLedgerReader(dataDir, (database) => {
    // Opaque IDs preserve UUID spelling. If the lookup is cold, read only the
    // native keys of active claims, without opening any unrelated transcripts.
    const native = readers.indexedCodexNativeRef(id, () =>
      database
        .prepare(`SELECT DISTINCT ${nativeIdentity} AS id FROM managed_sessions
          WHERE ${active} AND length(${nativeIdentity})=36`)
        .all()
        .flatMap(({ id }) => (typeof id === "string" && uuid(id) ? [id] : [])),
    );
    return database
      .prepare(`SELECT id, record FROM managed_sessions WHERE ${active}
        AND (id=? OR lower(${nativeIdentity})=?) LIMIT 2`)
      .all(id, uuid(native))
      .map(({ id: rowId, record }) => {
        const owner = managedRecordSchema.parse(JSON.parse(String(record)));
        if (owner.id !== rowId) throw new Error("invalid-managed-record");
        return owner;
      });
  });
  if (!owners?.length) return true;
  if (owners.length !== 1 || owners[0].workspace_id !== workspace) return false;
  const owner = owners[0];
  const aliases = managedCatalogProjection(store, readers, {
    records: [owner],
    complete: true,
  }).aliases.get(owner.id);
  if (!aliases?.has(id)) return false;
  return store.sessions.preferredCatalogAlias(workspace, aliases) === id;
}

function uuid(value: unknown): string | null {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null;
}
