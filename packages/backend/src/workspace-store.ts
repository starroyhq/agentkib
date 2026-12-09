import { timestamp } from "./timestamps";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { REMOTE_ERROR_CODES, type ScopeWorkspace } from "@agentkib/runtime-protocol";
import { linkedWorkspaceCheckouts } from "./git-checkouts";
import {
  canonicalize,
  isDirectory,
  isProbeWorkspace,
  lexicalPathIdentity,
  pathIdentity,
} from "./paths";
import { beginSqliteWrite } from "./sqlite-lock-timing";
import {
  explicitWorkspacePrefillKey,
  prefillExplicitWorkspaces,
  type ExplicitWorkspacePrefillOptions,
} from "./workspaces/explicit-prefill";
import {
  compareTimes,
  compareUtf8,
  storedTime,
  utcNow,
  type CatalogAsset,
  type DiscoveryCandidate,
  type DiscoveryPlan,
  type DiscoverySnapshot,
  type InspectedWorkspace,
  type NativeContext,
  type WorkspaceInspection,
  type WorkspacePlan,
} from "./workspaces";

type Row = Record<string, unknown>;
type WorkspaceFilesystem = {
  observedAt: string;
  identities: ReadonlyMap<string, string>;
  unavailable: ReadonlySet<string>;
  nonProjects: ReadonlySet<string>;
  checkouts: ReadonlyMap<string, ReturnType<typeof linkedWorkspaceCheckouts>>;
};

export { explicitWorkspacePrefillKey };
const manualSource = `EXISTS (
  SELECT 1 FROM workspace_sources WHERE workspace_id = workspaces.id AND evidence = 'manual'
)`;

function discoveryCheckout(location: string, group: string | null): DiscoveryCandidate {
  return {
    path: location,
    source_agent: null,
    evidence: "scan-marker",
    last_active_at: null,
    session_count: 0,
    repository_group_id: group,
  };
}

// Provider paths also accept manifest IDs. An exact registration must not
// certify a path that the existing provider lookup could resolve elsewhere.
const unambiguousRegistration = `NOT EXISTS (
  SELECT 1 FROM workspaces AS alias
  WHERE alias.manifest_workspace_id = registered.id AND alias.id <> registered.id
)`;

/** Own workspace/discovery writes while the remaining modules continue to share schema 15. */
export class WorkspaceStore {
  #freshPrefill?: ExplicitWorkspacePrefillOptions;
  #filesystem?: WorkspaceFilesystem;

  constructor(
    readonly database: DatabaseSync,
    private readonly onRegistryChanged?: (removed: boolean) => void,
    private readonly canExclude = (_id: string) => true,
  ) {}

  registrations({ unambiguous = false } = {}): ScopeWorkspace[] {
    return this.#rows(
      `SELECT id, name, canonical_path AS path FROM workspaces AS registered
       ${unambiguous ? `WHERE ${unambiguousRegistration}` : ""} ORDER BY id`,
    ).map(({ id, name, path }) => ({ id: String(id), name: String(name), path: String(path) }));
  }

  explicitCatalog(): boolean {
    return (
      process.env.AGENTKIB_LEGACY_WORKSPACE_CATALOG !== "1" &&
      this.#rows("SELECT value FROM schema_meta WHERE key = ?", explicitWorkspacePrefillKey)[0]
        ?.value === "complete"
    );
  }

  #manualPaths(): string[] {
    return this.#rows(`SELECT canonical_path FROM workspaces WHERE ${manualSource}`).map(
      ({ canonical_path }) => String(canonical_path),
    );
  }

  directoryUnavailable(location: string): boolean {
    return this.#filesystem?.unavailable.has(location) ?? false;
  }

  isNonProjectDirectory(location: string): boolean {
    const filesystem = this.#filesystem;
    return (
      filesystem?.nonProjects.has(
        filesystem.identities.get(location) ?? lexicalPathIdentity(location),
      ) ?? false
    );
  }

  /** Visibility drives enumeration. Registration and permission checks keep their full view. */
  catalogWorkspaceIds(authorized?: ReadonlySet<string>): Set<string> {
    const rows = this.#rows(
      `SELECT id, canonical_path, repository_group_id, ${manualSource} AS manual,
        EXISTS (SELECT 1 FROM excluded_workspaces
          WHERE excluded_workspaces.canonical_path = workspaces.canonical_path) AS excluded
       FROM workspaces`,
    );
    if (!this.explicitCatalog())
      return new Set(
        rows.map(({ id }) => String(id)).filter((id) => !authorized || authorized.has(id)),
      );
    // A grant for a primary checkout does not grant any of its linked checkouts.
    const groups = new Set<string>();
    const linked = new Set<string>();
    for (const row of rows) {
      if (row.manual !== 1n) continue;
      const checkout = this.#filesystem?.checkouts.get(String(row.canonical_path));
      if (!checkout) continue;
      for (const group of checkout.groups) groups.add(group);
      for (const location of checkout.linked.keys()) linked.add(location);
    }
    return new Set(
      rows.flatMap((row) => {
        const id = String(row.id);
        if (authorized && !authorized.has(id)) return [];
        if (row.excluded === 1n && row.manual !== 1n) return [];
        const location = String(row.canonical_path);
        return row.manual === 1n ||
          linked.has(this.#filesystem?.identities.get(location) ?? lexicalPathIdentity(location)) ||
          (groups.has(String(row.repository_group_id)) && this.directoryUnavailable(location))
          ? [id]
          : [];
      }),
    );
  }

  prefillExplicitCatalog(options: ExplicitWorkspacePrefillOptions): boolean {
    if (options.mode === "fresh") {
      this.#freshPrefill = options;
      return false;
    }
    const changed = prefillExplicitWorkspaces(this.database, options);
    if (changed) this.onRegistryChanged?.(false);
    return changed;
  }

  removableSidebarWorkspaces(inUse: ReadonlySet<string>): Set<string> {
    if (!this.explicitCatalog()) return new Set();
    return new Set(
      this.#rows(`SELECT id FROM workspaces WHERE ${manualSource}`).flatMap(({ id }) =>
        typeof id === "string" && !inUse.has(id) ? [id] : [],
      ),
    );
  }

  removeFromSidebar(id: string, canRemove: () => boolean): void {
    this.#writeRegistry(() => {
      if (!this.explicitCatalog() || !canRemove()) throw new Error(REMOTE_ERROR_CODES.sessionBusy);
      return this.#run(
        "DELETE FROM workspace_sources WHERE workspace_id=? AND evidence='manual'",
        id,
      );
    }, Boolean);
  }

  /** A false result denotes an exact ID whose manifest alias can resolve elsewhere. */
  scopeRegistration(id: string): string | false | undefined {
    const row = this.#rows(
      `SELECT canonical_path, ${unambiguousRegistration} AS unambiguous
       FROM workspaces AS registered WHERE id = ?`,
      id,
    )[0];
    if (typeof row?.canonical_path !== "string") return undefined;
    return row.unambiguous === 1n ? row.canonical_path : false;
  }

  prepareWorkspace(
    operation: "add" | "refresh",
    value: string,
    context: NativeContext,
  ): WorkspacePlan {
    if (operation === "refresh") {
      const workspace = this.#rows(
        "SELECT canonical_path FROM workspaces WHERE id = ? OR manifest_workspace_id = ? LIMIT 1",
        value,
        value,
      )[0];
      if (!workspace) throw new Error("Workspace does not exist");
      return {
        id: value,
        path: String(workspace.canonical_path),
        stored_path: String(workspace.canonical_path),
        sources: [],
      };
    }
    let resolved: string;
    try {
      resolved = canonicalize(value);
    } catch {
      throw new Error("Workspace does not exist");
    }
    const identity = pathIdentity(resolved);
    if (
      this.explicitCatalog() &&
      (identity === pathIdentity(path.parse(resolved).root) ||
        (context.user_home && identity === pathIdentity(context.user_home)))
    )
      throw new Error("Workspace must be a project directory");
    if (context.agent_homes.some((home) => pathIdentity(home) === identity))
      throw new Error(
        "Agent Home cannot be added as a workspace; manage its files in the global asset catalog",
      );
    if (!isDirectory(resolved)) throw new Error("Workspace must be a directory");
    if (context.agentkib_home && pathIdentity(context.agentkib_home) === identity)
      throw new Error(
        "AgentKib Home cannot be added as a workspace; manage its files in the global asset catalog",
      );
    if (
      this.#rows("SELECT home FROM agent_installations WHERE home IS NOT NULL").some(
        (row) => pathIdentity(String(row.home)) === identity,
      )
    )
      throw new Error(
        "Agent Home cannot be added as a workspace; manage its files in the global asset catalog",
      );
    return this.#plan(resolved, [
      {
        path: resolved,
        source_agent: null,
        evidence: "manual",
        last_active_at: utcNow(),
        session_count: 0,
        repository_group_id: null,
      },
    ]);
  }

  addWorkspace(plan: WorkspacePlan, inspection: WorkspaceInspection): string {
    return this.#writeRegistry(() => {
      const excluded = this.#matchingPath("excluded_workspaces", plan.path);
      if (excluded) this.#run("DELETE FROM excluded_workspaces WHERE canonical_path = ?", excluded);
      const id = this.#upsert(plan);
      this.#applyInspection(id, inspection);
      return id;
    });
  }

  refreshWorkspace(plan: WorkspacePlan, inspection: WorkspaceInspection): string {
    const error = this.#writeRegistry(() => {
      // A failure records attention while preserving the last usable partial scan.
      return this.#applyInspection(plan.id, inspection);
    });
    if (error) throw new Error(error);
    return plan.id;
  }

  excludeWorkspace(id: string): void {
    this.#writeRegistry(() => {
      const workspace = this.#rows(
        "SELECT id, canonical_path FROM workspaces WHERE id = ? OR manifest_workspace_id = ? ORDER BY id <> ? LIMIT 1",
        id,
        id,
        id,
      )[0];
      if (!workspace) throw new Error("Workspace does not exist");
      const explicit = this.explicitCatalog();
      if (explicit && !this.canExclude(String(workspace.id)))
        throw new Error(REMOTE_ERROR_CODES.sessionBusy);
      this.#run(
        "INSERT OR REPLACE INTO excluded_workspaces(canonical_path, created_at) VALUES (?, ?)",
        String(workspace.canonical_path),
        storedTime(utcNow()),
      );
      if (explicit) {
        this.#run(
          "DELETE FROM workspace_sources WHERE workspace_id=? AND evidence='manual'",
          String(workspace.id),
        );
        return false;
      }
      return this.#run("DELETE FROM workspaces WHERE id = ?", id);
    }, Boolean);
  }

  restoreExcludedWorkspace(value: string): void {
    const stored = this.#matchingPath("excluded_workspaces", value);
    if (stored)
      this.#writeRegistry(() =>
        this.#run("DELETE FROM excluded_workspaces WHERE canonical_path = ?", stored),
      );
  }

  addScanRoot(value: string, maxDepth: number) {
    let resolved: string;
    try {
      resolved = canonicalize(value);
    } catch {
      throw new Error("Scan root does not exist");
    }
    if (!isDirectory(resolved)) throw new Error("Scan root must be a directory");
    const stored = this.#matchingPath("scan_roots", resolved) ?? resolved;
    this.#run(
      "INSERT INTO scan_roots(id, canonical_path, enabled, max_depth, created_at) VALUES (?, ?, 1, ?, ?) ON CONFLICT(canonical_path) DO UPDATE SET enabled = 1, max_depth = excluded.max_depth",
      randomUUID(),
      stored,
      Math.min(8, Math.max(1, maxDepth)),
      storedTime(utcNow()),
    );
    const row = this.#rows(
      "SELECT id, canonical_path, enabled, max_depth, created_at FROM scan_roots WHERE canonical_path = ?",
      stored,
    )[0]!;
    return {
      id: row.id,
      path: row.canonical_path,
      enabled: Number(row.enabled) !== 0,
      max_depth: Number(row.max_depth),
      created_at: timestamp(row.created_at),
    };
  }

  removeScanRoot(id: string): void {
    this.#run("DELETE FROM scan_roots WHERE id = ?", id);
  }

  suggestedWorkspaces(snapshot: DiscoverySnapshot, context: NativeContext) {
    const visible = this.catalogWorkspaceIds();
    const invalidRoots = new Set((snapshot.non_workspace_paths ?? []).map(pathIdentity));
    if (context.user_home) invalidRoots.add(pathIdentity(context.user_home));
    return this.prepareDiscovery(snapshot, context, true)
      .workspaces.flatMap((workspace) => {
        if (visible.has(workspace.id) || invalidRoots.has(pathIdentity(workspace.path))) return [];
        const first = workspace.sources
          .filter((source) => source.session_count > 0)
          .sort((a, b) => compareTimes(b.last_active_at ?? "", a.last_active_at ?? ""))[0];
        return first ? [first] : [];
      })
      .sort((a, b) => compareTimes(b.last_active_at ?? "", a.last_active_at ?? ""));
  }

  prepareDiscovery(
    snapshot: DiscoverySnapshot,
    context: NativeContext,
    suggestions = false,
  ): DiscoveryPlan {
    const managed = snapshot.installations.flatMap((installation) =>
      installation.home ? [pathIdentity(installation.home)] : [],
    );
    if (context.agentkib_home) managed.push(pathIdentity(context.agentkib_home));
    const homes = new Set(managed);
    const excluded = new Set(
      this.#rows("SELECT canonical_path FROM excluded_workspaces").map((row) =>
        pathIdentity(String(row.canonical_path)),
      ),
    );
    const explicit = !suggestions && this.explicitCatalog();
    const manual = explicit ? this.#manualPaths() : [];
    const { linked } = linkedWorkspaceCheckouts(manual);
    const manualPaths = new Set(manual.map(pathIdentity));
    const candidates = explicit
      ? [
          ...manual.map((location) => discoveryCheckout(location, null)),
          ...[...linked.values()].map(({ path, group }) => discoveryCheckout(path, group)),
        ]
      : snapshot.candidates;
    const grouped = new Map<string, { path: string; sources: DiscoveryCandidate[] }>();
    for (const candidate of candidates) {
      const identity = pathIdentity(candidate.path);
      if (
        !isDirectory(candidate.path) ||
        isProbeWorkspace(candidate.path) ||
        homes.has(identity) ||
        (excluded.has(identity) && !manualPaths.has(identity))
      )
        continue;
      let group = grouped.get(identity);
      if (!group) {
        group = { path: candidate.path, sources: [] };
        grouped.set(identity, group);
      }
      // Refreshing a manual root must not rewrite its user-added source or
      // use scan time as a session's activity time.
      if (!explicit || !manualPaths.has(identity)) group.sources.push(candidate);
    }
    return {
      managed_homes: [...homes],
      workspaces: [...grouped.entries()]
        .sort(([left], [right]) => compareUtf8(left, right))
        .map(([, group]) => this.#plan(group.path, group.sources)),
    };
  }

  syncDiscovery(
    plan: DiscoveryPlan,
    snapshot: DiscoverySnapshot,
    inspected: InspectedWorkspace[],
    startedAt: string,
  ) {
    const inspections = new Map(inspected.map((value) => [value.id, value.inspection]));
    // Validate before taking the write transaction: missing scans must never erase existing data.
    if (plan.workspaces.some((workspace) => !inspections.has(workspace.id)))
      throw new Error("Incomplete native workspace inspection");
    const explicitAtProbe = this.explicitCatalog();
    const manualAtProbe = explicitAtProbe ? this.#manualPaths() : [];
    const checkouts = new Map(
      manualAtProbe.map((root) => [root, linkedWorkspaceCheckouts([root])]),
    );
    const paths = new Set([
      ...this.#rows("SELECT canonical_path FROM workspaces").map((row) =>
        String(row.canonical_path),
      ),
      ...plan.workspaces.flatMap(({ path, stored_path }) => [path, stored_path]),
    ]);
    const identities = new Map([...paths].map((location) => [location, pathIdentity(location)]));
    const identity = (location: string) =>
      identities.get(location) ?? lexicalPathIdentity(location);
    const probePaths = new Set([...paths].filter(isProbeWorkspace));
    const unavailable = new Set([...paths].filter((value) => !isDirectory(value)));
    const nonWorkspaces = new Set((snapshot.non_workspace_paths ?? []).map(pathIdentity));
    const planned = new Set(plan.workspaces.map((workspace) => identity(workspace.path)));
    // Discovery owns these file facts. Reads and writes use the last complete observation.
    const nonProjects = new Set([...plan.managed_homes, ...[...probePaths].map(identity)]);
    this.#filesystem = { observedAt: utcNow(), identities, unavailable, checkouts, nonProjects };
    return this.#writeRegistry(
      () => {
        const errors = [...snapshot.errors];
        const explicit = this.explicitCatalog();
        const manual = explicit ? this.#manualPaths() : [];
        const manualPaths = new Set(manual.map(identity));
        const linked = new Map(manual.flatMap((root) => [...(checkouts.get(root)?.linked ?? [])]));
        const excluded = new Set(
          explicit
            ? this.#rows("SELECT canonical_path FROM excluded_workspaces").map(
                ({ canonical_path }) => identity(String(canonical_path)),
              )
            : [],
        );
        for (const workspace of plan.workspaces) {
          // Plans can outlive a sidebar removal. Only a currently manual or
          // independently verified linked checkout may commit an inspection.
          const location = identity(workspace.path);
          const isManual = manualPaths.has(location);
          if (explicit && !isManual) {
            const currentCheckout = linked.get(location);
            if (
              excluded.has(location) ||
              !currentCheckout ||
              !workspace.sources.some(
                ({ repository_group_id }) => repository_group_id === currentCheckout.group,
              )
            )
              continue;
          }
          const id =
            explicit && isManual ? workspace.id : this.#upsert(workspace, !explicit, identity);
          const error = this.#applyInspection(id, inspections.get(workspace.id)!);
          if (error) errors.push(`Workspace ${workspace.path} scan failed: ${error}`);
        }
        if (!explicit && this.#freshPrefill && snapshot.errors.length === 0)
          prefillExplicitWorkspaces(this.database, {
            ...this.#freshPrefill,
            now: new Date(),
            nonWorkspacePaths: [
              ...(this.#freshPrefill.nonWorkspacePaths ?? []),
              ...(snapshot.non_workspace_paths ?? []),
              ...plan.managed_homes,
            ],
          });
        const homes = new Set(plan.managed_homes);
        const registered = this.#rows(
          `SELECT id, canonical_path, EXISTS (
            SELECT 1 FROM workspace_sources
            WHERE workspace_id = workspaces.id AND evidence = 'manual'
          ) AS manual FROM workspaces`,
        );
        const stale = registered.filter((row) => {
          const value = String(row.canonical_path);
          const location = identity(value);
          if (probePaths.has(value) || homes.has(location)) return true;
          // Dormant rows need their original UUIDs and references when added again.
          if (explicit) return false;
          if (nonWorkspaces.has(location) && !planned.has(location)) {
            const sources = this.#rows(
              "SELECT agent,evidence FROM workspace_sources WHERE workspace_id=?",
              String(row.id),
            );
            if (
              sources.length > 0 &&
              sources.every(
                (source) => source.agent === "codex" && source.evidence === "session-cwd",
              )
            )
              return true;
          }
          return !row.manual && unavailable.has(value);
        });
        for (const row of stale) this.#run("DELETE FROM workspaces WHERE id = ?", String(row.id));
        this.#run("DELETE FROM catalog_assets WHERE scope IN ('agent-home', 'agentkib-home')");
        for (const asset of snapshot.home_assets) this.#insertAsset(asset);
        this.#run("DELETE FROM agent_installations");
        for (const installation of snapshot.installations)
          this.#run(
            "INSERT INTO agent_installations(agent, installed, configured, version, home, warnings) VALUES (?, ?, ?, ?, ?, ?)",
            installation.agent,
            Number(installation.installed),
            Number(installation.configured),
            installation.version,
            installation.home,
            JSON.stringify(installation.warnings),
          );
        const finishedAt = utcNow();
        this.#run(
          "INSERT INTO discovery_runs(id, started_at, finished_at, discovered_count, removed_count, errors, source_diagnostics) VALUES (?, ?, ?, ?, ?, ?, ?)",
          randomUUID(),
          storedTime(startedAt),
          storedTime(finishedAt),
          plan.workspaces.length,
          stale.length,
          JSON.stringify(errors),
          JSON.stringify(snapshot.source_diagnostics),
        );
        this.#run(
          "INSERT INTO audit_events(id, project_id, action, detail, created_at) VALUES (?, NULL, 'discovery.complete', ?, ?)",
          randomUUID(),
          `${plan.workspaces.length} workspaces, ${errors.length} errors`,
          storedTime(finishedAt),
        );
        return {
          started_at: startedAt,
          finished_at: finishedAt,
          discovered_count: plan.workspaces.length,
          removed_count: stale.length,
          errors,
          ...(snapshot.source_diagnostics.length
            ? { source_diagnostics: snapshot.source_diagnostics }
            : {}),
        };
      },
      (report) => report.removed_count > 0,
    );
  }

  discoveryReport() {
    const row = this.#rows(
      "SELECT started_at, finished_at, discovered_count, removed_count, errors, COALESCE(source_diagnostics, '[]') AS source_diagnostics FROM discovery_runs ORDER BY finished_at DESC LIMIT 1",
    )[0];
    if (!row) return null;
    const diagnostics = storedDiagnostics(JSON.parse(String(row.source_diagnostics)));
    return {
      started_at: timestamp(row.started_at),
      finished_at: timestamp(row.finished_at),
      discovered_count: storedCount(row.discovered_count),
      removed_count: storedCount(row.removed_count),
      errors: stringArray(JSON.parse(String(row.errors))),
      ...(diagnostics.length ? { source_diagnostics: diagnostics } : {}),
    };
  }

  #plan(value: string, sources: DiscoveryCandidate[]): WorkspacePlan {
    const existing = this.#matchingWorkspace(value);
    return {
      id: existing ? String(existing.id) : randomUUID(),
      path: value,
      stored_path: existing ? String(existing.canonical_path) : value,
      sources,
    };
  }

  #upsert(plan: WorkspacePlan, replaceSources = true, identify = pathIdentity): string {
    const existing = this.#matchingWorkspace(plan.path, identify);
    if (existing && String(existing.id) !== plan.id)
      throw new Error("Workspace changed during native inspection");
    const latest =
      plan.sources
        .flatMap((source) => (source.last_active_at ? [source.last_active_at] : []))
        .sort(compareTimes)
        .at(-1) ?? null;
    const group =
      plan.sources.find((source) => source.repository_group_id != null)?.repository_group_id ??
      null;
    const providedName = plan.sources.find((source) => source.display_name != null)?.display_name;
    const name = providedName?.trim() ? providedName : path.basename(plan.path) || "workspace";
    this.#run(
      "INSERT INTO workspaces(id, canonical_path, name, repository_group_id, manifest_workspace_id, status, asset_count, warning_count, last_active_at, last_discovered_at, last_scanned_at) VALUES (?, ?, ?, ?, NULL, 'healthy', 0, 0, ?, ?, NULL) ON CONFLICT(canonical_path) DO UPDATE SET name = excluded.name, repository_group_id = COALESCE(excluded.repository_group_id, workspaces.repository_group_id), last_active_at = CASE WHEN excluded.last_active_at IS NULL THEN workspaces.last_active_at WHEN workspaces.last_active_at IS NULL OR excluded.last_active_at > workspaces.last_active_at THEN excluded.last_active_at ELSE workspaces.last_active_at END, last_discovered_at = excluded.last_discovered_at",
      plan.id,
      plan.stored_path,
      name,
      group,
      storedTime(latest),
      storedTime(utcNow()),
    );
    if (replaceSources)
      this.#run(
        "DELETE FROM workspace_sources WHERE workspace_id = ? AND evidence != 'manual'",
        plan.id,
      );
    for (const source of plan.sources)
      this.#run(
        "INSERT INTO workspace_sources(workspace_id, agent, evidence, session_count, last_active_at, session_cwds) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, agent, evidence) DO UPDATE SET session_count = excluded.session_count, last_active_at = excluded.last_active_at, session_cwds = excluded.session_cwds",
        plan.id,
        source.source_agent ?? "",
        source.evidence,
        source.session_count,
        storedTime(source.last_active_at),
        JSON.stringify(source.session_cwds ?? []),
      );
    return plan.id;
  }

  #applyInspection(id: string, inspection: WorkspaceInspection): string | null {
    let error = inspection.error;
    try {
      if (inspection.summary) {
        const summary = inspection.summary;
        this.#run(
          "UPDATE workspaces SET manifest_workspace_id = ?, status = ?, asset_count = ?, warning_count = ?, last_scanned_at = ? WHERE id = ?",
          summary.manifest_workspace_id,
          summary.status,
          summary.asset_count,
          summary.warning_count,
          storedTime(summary.scanned_at),
          id,
        );
        this.#run("DELETE FROM catalog_assets WHERE workspace_id = ?", id);
        for (const asset of inspection.assets) this.#insertAsset(asset);
      }
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    if (error)
      this.#run(
        "UPDATE workspaces SET status = 'attention', warning_count = MAX(warning_count, 1), last_scanned_at = ? WHERE id = ?",
        storedTime(utcNow()),
        id,
      );
    return error;
  }

  #insertAsset(asset: CatalogAsset): void {
    this.#run(
      "INSERT OR REPLACE INTO catalog_assets(id, scope, workspace_id, agent, kind, name, path, summary, size, modified_at, summary_key, summary_params) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      asset.id || catalogId(asset),
      asset.scope,
      asset.workspace_id,
      asset.agent,
      asset.kind,
      asset.name,
      asset.path,
      asset.summary,
      asset.size,
      storedTime(asset.modified_at),
      asset.summary_key ?? null,
      JSON.stringify(asset.summary_params ?? {}),
    );
  }

  #matchingWorkspace(value: string, identify = pathIdentity): Row | undefined {
    const identity = identify(value);
    return this.#rows("SELECT id, canonical_path FROM workspaces").find(
      (row) => identify(String(row.canonical_path)) === identity,
    );
  }

  #matchingPath(table: "scan_roots" | "excluded_workspaces", value: string): string | undefined {
    const identity = pathIdentity(value);
    const row = this.#rows(`SELECT canonical_path FROM ${table}`).find(
      (row) => pathIdentity(String(row.canonical_path)) === identity,
    );
    return row ? String(row.canonical_path) : undefined;
  }

  #rows(sql: string, ...params: SQLInputValue[]): Row[] {
    const statement = this.database.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all(...params);
  }
  #run(sql: string, ...params: SQLInputValue[]): number | bigint {
    return this.database.prepare(sql).run(...params).changes;
  }
  #writeRegistry<T>(operation: () => T, removed?: (value: T) => boolean): T {
    const result = this.#transaction(operation);
    this.onRegistryChanged?.(removed?.(result) ?? false);
    return result;
  }
  #transaction<T>(operation: () => T): T {
    beginSqliteWrite(this.database, "shared-store");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

export function catalogId(asset: CatalogAsset): string {
  const variant = (value: string) =>
    ({
      opencode: "OpenCode",
      "deepseek-harness": "DeepSeekHarness",
      "agentkib-home": "AgentkibHome",
    })[value] ??
    value
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("");
  return createHash("sha256")
    .update(
      `${variant(asset.scope)}|${asset.workspace_id ?? ""}|${asset.agent ? `Some(${variant(asset.agent)})` : "None"}|${variant(asset.kind)}|${asset.path}`,
    )
    .digest("hex");
}

function storedCount(value: unknown): number {
  const count = Number(value);
  if (
    !(typeof value === "number" || typeof value === "bigint") ||
    !Number.isInteger(count) ||
    count < 0
  )
    throw new Error("Invalid stored discovery count");
  return count;
}
function stringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error("Invalid stored discovery strings");
  return value;
}
function storedDiagnostics(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Invalid stored discovery diagnostics");
  return value.map((diagnostic: unknown) => {
    if (typeof diagnostic !== "object" || diagnostic === null || Array.isArray(diagnostic))
      throw new Error("Invalid stored discovery diagnostic");
    const row = diagnostic as Record<string, unknown>;
    const agents = [
      "codex",
      "claude-code",
      "cursor",
      "opencode",
      "open-claw",
      "hermes",
      "grok-build",
      "antigravity",
      "deepseek-harness",
      "devin",
    ];
    const statuses = [
      "not-configured",
      "missing",
      "empty",
      "succeeded",
      "partial",
      "permission-denied",
      "unsupported",
      "failed",
    ];
    if (
      !(row.agent == null || (typeof row.agent === "string" && agents.includes(row.agent))) ||
      typeof row.source !== "string" ||
      typeof row.status !== "string" ||
      !statuses.includes(row.status) ||
      !(row.path == null || typeof row.path === "string")
    )
      throw new Error("Invalid stored discovery diagnostic");
    const startedAt = timestamp(row.started_at);
    const finishedAt = timestamp(row.finished_at);
    if (!startedAt || !finishedAt)
      throw new Error("Missing stored discovery diagnostic timestamps");
    const result: Record<string, unknown> = {
      agent: row.agent ?? null,
      source: row.source,
      started_at: startedAt,
      finished_at: finishedAt,
      status: row.status,
    };
    if (row.path != null) result.path = row.path;
    for (const key of ["candidate_count", "included_count", "skipped_count"]) {
      if (row[key] != null) {
        if (typeof row[key] !== "number")
          throw new Error("Invalid stored discovery diagnostic count");
        result[key] = storedCount(row[key]);
      }
    }
    const reasons = stringArray(row.reasons === undefined ? [] : row.reasons);
    if (reasons.length) result.reasons = reasons;
    return result;
  });
}
