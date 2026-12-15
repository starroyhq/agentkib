import { pathIdentity } from "../../paths";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { traceAntigravityAdmission } from "./admission-trace";
import { AntigravityLocalHistoryRequired, AntigravitySessions } from "./antigravity-sessions";
import {
  AntigravityLocalStore,
  isAntigravityLocalTrajectoryId,
  type AntigravityLocalRecord,
  type AntigravityTrajectoryVersion,
} from "./antigravity-local-store";
import {
  PREFIX,
  antigravityLocalRef,
  parseRef,
  preferLocalRecord,
} from "./antigravity-local-history";
import { closeAntigravitySharedProcesses } from "./shared-process-host";
import { reconcileExitedAntigravityAuthLease } from "./shared-process-ownership";
import { AntigravityHistoryWorker } from "./antigravity-history-worker";
import type { NativeSession } from "../../session-store";
import type { NativeListing } from "../../sessions/history-provider";
import type { ProviderPolicy } from "../../sessions/provider-policy";
import { AntigravityWriter } from "./antigravity-writer";
import {
  ANTIGRAVITY_ACP_DISABLED,
  antigravityAcpEnabled,
  antigravityReadPermit,
} from "./acp-enabled";

export { antigravityLocalRef };

const defaultCliHistory = "antigravity-default-cli";
const localHistory = "antigravity-app-ide";
type ResolvedHistorySource = typeof defaultCliHistory | typeof localHistory;

export type AntigravityDefaultSource = {
  nativeRef: string;
  workspace: string;
  library: string | null;
  trajectory: AntigravityTrajectoryVersion | null;
  launchRevision: number;
};

export function isAntigravityResolvedHistorySource(proof?: string): proof is ResolvedHistorySource {
  return proof === defaultCliHistory || proof === localHistory;
}

export function isAntigravityDefaultHistorySource(proof?: string): boolean {
  return proof === defaultCliHistory;
}

type DefaultCliSnapshot = ReturnType<AntigravityLocalStore["listDefaultCli"]>;
type DefaultCliFlight = {
  source: string | null;
  policy: number | undefined;
  refresh: bigint | undefined;
  promise: Promise<DefaultCliSnapshot>;
};

function defaultCliSourceUnavailable(): DefaultCliSnapshot {
  return {
    records: [],
    issues: [{ code: REMOTE_ERROR_CODES.antigravityDatabaseSource, scope: "source" }],
  };
}

export class AntigravityHistory {
  readonly writer = new AntigravityWriter();
  #acp: AntigravitySessions;
  #acpEnabled: boolean;
  #readPermit: () => number | undefined;
  #history: AntigravityHistoryWorker;
  #local: AntigravityLocalStore;
  #defaultCli?: DefaultCliFlight;
  constructor(
    env: NodeJS.ProcessEnv,
    options: {
      workerFilename?: string;
      providerPolicy?: Pick<ProviderPolicy, "launchRevision">;
    } = {},
  ) {
    this.#readPermit = antigravityReadPermit(env, options.providerPolicy);
    this.#acp = new AntigravitySessions(
      env,
      this.#readPermit,
      async () => {
        const reason = await this.writer.refusal(true);
        if (reason) throw new Error(reason);
      },
      undefined,
      (ref) => this.isAppIdeReference(ref),
    );
    this.#acpEnabled = antigravityAcpEnabled(env);
    this.#local = new AntigravityLocalStore(env);
    this.#history = new AntigravityHistoryWorker(env, options.workerFilename);
  }
  close() {
    this.writer.close();
    this.#acp.close();
    return this.#history.close();
  }
  closeSharedProcesses(dataDir: string) {
    return closeAntigravitySharedProcesses(dataDir);
  }
  reconcileSharedLease(dataDir: string, environment: NodeJS.ProcessEnv) {
    try {
      reconcileExitedAntigravityAuthLease(dataDir, environment);
    } catch {
      // Startup may overlap an existing owner or a busy ledger. Keep its evidence intact.
      console.warn("Antigravity startup: shared process retirement unconfirmed");
    }
  }
  controlExecutable() {
    if (!this.#acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    return this.#acp.controlExecutable();
  }
  get canReadAcp() {
    return this.#readPermit() !== undefined;
  }
  async recoveryListComplete(workspace: string, permitted: () => boolean): Promise<boolean> {
    if (!permitted() || !this.canReadAcp) return false;
    const listing = await this.list(workspace, undefined, undefined, permitted);
    return permitted() && this.canReadAcp && !listing.incomplete && !listing.noExecutable;
  }
  readHandoff(ref: string) {
    if (!this.canReadAcp) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (ref.startsWith(PREFIX)) throw new Error("Antigravity local history is read-only");
    if (this.isAppIdeReference(ref)) throw new Error(REMOTE_ERROR_CODES.sessionOpenElsewhere);
    return this.writer.refusal(true).then((reason) => {
      if (reason) throw new Error(reason);
      if (this.isAppIdeReference(ref)) throw new Error(REMOTE_ERROR_CODES.sessionOpenElsewhere);
      return this.#acp.readHandoff(ref).catch((error: unknown) => {
        if (error instanceof AntigravityLocalHistoryRequired)
          throw new Error(REMOTE_ERROR_CODES.sessionOpenElsewhere, { cause: error });
        throw error;
      });
    });
  }
  async readDocument(
    ref: string,
    source: Parameters<AntigravitySessions["readDocument"]>[1],
    workspace?: string,
    resolved?: ResolvedHistorySource,
  ) {
    if (this.canReadAcp && ref.startsWith(PREFIX) && !workspace)
      throw new Error("Antigravity local history cannot be exported as complete history");
    if ((resolved ?? this.#historySource(ref)) === localHistory)
      return this.readLocalDocument(ref, source, workspace);
    return this.#readDefaultHistory(ref, () => this.#acp.readDocument(ref, source, workspace));
  }
  defaultSearchReplay(
    proof: string | undefined,
    source: AntigravityDefaultSource | undefined,
    ref: string,
    workspace: string,
    deadline: number,
    verifyOwnership: () => void,
  ) {
    if (!isAntigravityDefaultHistorySource(proof)) return;
    if (
      !source ||
      source.nativeRef !== ref ||
      pathIdentity(source.workspace) !== pathIdentity(workspace)
    )
      throw new Error(REMOTE_ERROR_CODES.historySourceUnavailable);
    const verify = (requireVersion = false) => {
      verifyOwnership();
      if (this.isAppIdeReference(ref)) throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable);
      this.verifyDefaultSource(source, requireVersion);
    };
    const beforeLoad = () => verify(true);
    beforeLoad();
    return {
      identity: JSON.stringify([source.library, source.trajectory?.cliDatabaseIdentity ?? null]),
      verify: () => verify(),
      read: () =>
        this.#readDefaultHistory(ref, async () => {
          beforeLoad();
          const replay = await this.#acp.readReplay(ref, deadline, workspace, false, beforeLoad);
          verify();
          return replay;
        }),
    };
  }

  verifyDefaultSource(source: AntigravityDefaultSource, requireVersion = false): void {
    if (source.launchRevision !== this.#readPermit()) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    const { trajectory } = source;
    if (this.#local.defaultCliIdentity() !== source.library)
      throw new Error(REMOTE_ERROR_CODES.historySourceChanged);
    const current = this.#local.defaultCliTrajectoryVersion(source.nativeRef);
    if (current?.appIde) throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable);
    if (
      (current?.cliDatabaseIdentity ?? null) !== (trajectory?.cliDatabaseIdentity ?? null) ||
      (requireVersion && (current?.cli ?? null) !== (trajectory?.cli ?? null))
    )
      throw new Error(REMOTE_ERROR_CODES.historySourceChanged);
  }
  async readLocalDocument(
    ref: string,
    source: Parameters<AntigravitySessions["readDocument"]>[1],
    workspace?: string,
  ) {
    const document = await this.#history.read("readDocument", [ref, source, workspace]);
    // App/IDE history exposes visible text. A source loss requires the ordinary import review.
    if (!document.losses.some(({ code }) => code === "source-content-truncated"))
      document.losses.push({ code: "source-content-truncated", count: 1 });
    return document;
  }
  async list(
    workspace: string,
    matches?: (nativeRef: string) => boolean,
    resolve?: {
      hint: string | undefined;
      acceptNativeSource(source: AntigravityDefaultSource): void;
    },
    permitted: () => boolean = () => true,
    refresh?: bigint,
    preserveAlias?: (nativeRef: string) => string | undefined,
  ): Promise<NativeListing & { retainUnlisted?: true; noExecutable?: true; localOnly?: true }> {
    const hint = resolve?.hint;
    const policy = this.#readPermit();
    const cliFlight = resolve ? undefined : this.#defaultCliRecords(policy, refresh);
    const listing = await this.#history.read("records", [workspace]);
    const unique = new Map<string, AntigravityLocalRecord>();
    for (const record of listing.records) {
      const previous = unique.get(record.id);
      if (preferLocalRecord(record, previous)) unique.set(record.id, record);
    }
    const project = (
      record: Omit<AntigravityLocalRecord, "surface">,
      native_ref: string,
    ): NativeSession => ({
      native_ref,
      agent: "antigravity",
      title: record.title,
      origin: "interactive",
      spawned_by_session_id: null,
      forked_from_session_id: null,
      created_at: record.created_at,
      updated_at: record.updated_at,
      message_count: record.message_count,
      git_branch: null,
      archived: false,
      sidechain: false,
      cwd: record.workspace,
      availability: record.availability,
    });
    const sessions = [...unique.values()].map((record) =>
      project(record, this.#localReference(record, matches)),
    );
    if (
      resolve &&
      ((hint && this.isAppIdeReference(hint)) ||
        sessions.some(({ native_ref }) => matches?.(native_ref)))
    )
      return { sessions, incomplete: listing.incomplete, localOnly: true };
    // Default CLI summaries are for directory views, never native resolution.
    const defaultCli = await cliFlight?.promise;
    const current = () => this.#readPermit() === policy && permitted();
    const obsolete = () => ({
      sessions,
      incomplete: !permitted() || this.canReadAcp || listing.incomplete,
      retainUnlisted: true as const,
      ...(listing.issues.length && { issues: listing.issues }),
    });
    if (!current()) return obsolete();
    const cwd = pathIdentity(workspace);
    const retainedAlias = (nativeId: string) =>
      preserveAlias?.(antigravityLocalRef("app", nativeId)) ??
      preserveAlias?.(antigravityLocalRef("ide", nativeId));
    const directoryProjection = () => {
      if (resolve)
        return {
          sessions,
          incomplete: listing.incomplete,
          issues: listing.issues,
          retainedSessionIds: undefined,
        };
      const cli =
        cliFlight && this.#defaultCliIdentity() === cliFlight.source && defaultCli
          ? defaultCli
          : defaultCliSourceUnavailable();
      const supplemental: NativeSession[] = [];
      const retained = new Set<string>();
      for (const record of cli.records) {
        if (pathIdentity(record.workspace) !== cwd || unique.has(record.id)) continue;
        // Keep an indexed App/IDE alias through a partial scan. The CLI summary cannot
        // make it readable or replace it with a new identity.
        const alias = retainedAlias(record.id);
        if (alias) retained.add(alias);
        else supplemental.push(project(record, record.id));
      }
      const issues = cli.issues.flatMap(({ workspaces, ...issue }) =>
        workspaces && !workspaces.some((directory) => pathIdentity(directory) === cwd)
          ? []
          : [issue],
      );
      return {
        sessions: [...sessions, ...supplemental],
        incomplete: listing.incomplete || issues.some(({ scope }) => scope !== "unattributed"),
        issues: [...listing.issues, ...issues],
        ...(retained.size && { retainedSessionIds: [...retained] }),
      };
    };
    const localListing = () => {
      if (!current()) return obsolete();
      const projection = directoryProjection();
      if (!this.canReadAcp)
        return {
          sessions: projection.sessions,
          incomplete: projection.incomplete,
          retainUnlisted: true as const,
          ...(projection.retainedSessionIds && {
            retainedSessionIds: projection.retainedSessionIds,
          }),
          ...(projection.issues.length && { issues: projection.issues }),
        };
      return {
        ...projection,
        incomplete: true,
        issues: [
          ...projection.issues,
          { code: REMOTE_ERROR_CODES.antigravityAcpList, scope: "source" as const },
        ],
      };
    };
    const started = performance.now();
    const localOnly = !this.canReadAcp
      ? "disabled"
      : (await this.writer.refusal())
        ? "writer-refused"
        : null;
    if (localOnly) {
      traceAntigravityAdmission({ stage: "native-list", result: localOnly }, started);
      return localListing();
    }
    try {
      if (!current()) return obsolete();
      // Capture the actual store before asking ACP. An unhinted catalog can match
      // a candidate file by ID, but that candidate does not satisfy the native list.
      const library = resolve && this.#local.defaultCliIdentity();
      const candidate =
        resolve &&
        matches &&
        (hint && matches(hint) ? hint : this.#local.defaultCliTrajectoryFor(matches));
      const trajectory = candidate ? this.#local.defaultCliTrajectoryVersion(candidate) : null;
      const acp = await this.#acp.list(workspace, undefined, current);
      if (!current()) return obsolete();
      if (matches)
        traceAntigravityAdmission(
          {
            stage: "native-list",
            result: acp.noExecutable
              ? "unavailable"
              : acp.sessions.some(({ native_ref }) => matches(native_ref))
                ? "matched"
                : acp.incomplete
                  ? "incomplete"
                  : "not-matched",
          },
          started,
        );
      const projection = directoryProjection();
      const issues = [...projection.issues, ...(acp.issues ?? [])];
      // Compatibility: prefer the existing catalog alias for a native ID also listed by ACP.
      const byId = new Map(
        acp.sessions.map((session) => [session.native_ref.toLowerCase(), session]),
      );
      const local = projection.sessions.filter(({ native_ref }) => {
        const id = native_ref.startsWith(PREFIX)
          ? parseRef(native_ref).id
          : native_ref.toLowerCase();
        const acpSession = byId.get(id);
        if (!acpSession) return true;
        if (!matches?.(native_ref) || matches(acpSession.native_ref)) return false;
        byId.delete(id);
        return true;
      });
      const retained = new Set(projection.retainedSessionIds);
      const eligibleNative = [...byId].flatMap(([id, row]) => {
        const alias = !unique.has(id) && !matches?.(row.native_ref) && retainedAlias(id);
        if (!alias) return [row];
        retained.add(alias);
        return [];
      });
      if (resolve) {
        const target = eligibleNative.find(({ native_ref }) => matches?.(native_ref));
        if (target && policy !== undefined) {
          const source = {
            nativeRef: target.native_ref,
            workspace,
            library: library ?? null,
            trajectory: target.native_ref === candidate ? trajectory : null,
            launchRevision: policy,
          };
          this.verifyDefaultSource(source, true);
          resolve.acceptNativeSource(source);
        }
      }
      return {
        ...(retained.size && { retainedSessionIds: [...retained] }),
        sessions: [...local, ...eligibleNative],
        ...(acp.noExecutable && { retainUnlisted: true as const, noExecutable: true as const }),
        incomplete: projection.incomplete || acp.incomplete,
        ...(issues.length ? { issues } : {}),
      };
    } catch (error) {
      if (
        resolve &&
        error instanceof Error &&
        (error.message === REMOTE_ERROR_CODES.historySourceChanged ||
          error.message === REMOTE_ERROR_CODES.transcriptUnreadable)
      )
        throw error;
      traceAntigravityAdmission({ stage: "native-list", result: "unavailable" }, started);
      return localListing();
    }
  }
  #defaultCliIdentity() {
    try {
      return this.#local.defaultCliIdentity();
    } catch {
      return undefined;
    }
  }

  #defaultCliRecords(policy: number | undefined, refresh: bigint | undefined) {
    const source = this.#defaultCliIdentity();
    if (source === undefined) return;
    const current = this.#defaultCli;
    if (current?.source === source && current.policy === policy && current.refresh === refresh)
      return current;
    const promise = this.#history
      .read("cliRecords", [source])
      .catch(defaultCliSourceUnavailable)
      .finally(() => {
        if (this.#defaultCli?.promise === promise) this.#defaultCli = undefined;
      });
    return (this.#defaultCli = { source, policy, refresh, promise });
  }

  #localReference(
    record: AntigravityLocalRecord,
    matches?: (nativeRef: string) => boolean,
  ): string {
    const current = antigravityLocalRef(record.surface, record.id);
    if (!matches) return current;
    // Legacy ACP IDs and already indexed App/IDE IDs must resolve to the same local history.
    const previousSurface = record.surface === "app" ? "ide" : "app";
    return (
      [record.id, current, antigravityLocalRef(previousSurface, record.id)].find(matches) ?? current
    );
  }
  isAppIdeReference(ref: string): boolean {
    return (
      ref.startsWith(PREFIX) ||
      (isAntigravityLocalTrajectoryId(ref) &&
        this.#local.trajectoryVersion(ref, false).appIde !== null)
    );
  }
  resolvedHistorySource(ref: string, cursor: string | null | undefined, listedLocally: boolean) {
    if (ref.startsWith(PREFIX) || (cursor ? cursor.startsWith(PREFIX) : listedLocally))
      return localHistory;
    return defaultCliHistory;
  }

  #historySource(ref: string, cursor?: string | null) {
    return this.resolvedHistorySource(ref, cursor, !cursor && this.isAppIdeReference(ref));
  }

  async readEvents(
    ref: string,
    cursor: string | null,
    limit: number,
    workspace?: string,
    resolved?: ResolvedHistorySource,
  ) {
    // Compatibility: existing App/IDE aliases resolve locally across storage surfaces.
    if ((resolved ?? this.#historySource(ref, cursor)) === localHistory)
      return this.#history.read("readEvents", [ref, cursor, limit, workspace, false]);
    return this.#readDefaultHistory(
      ref,
      () => this.#acp.readEvents(ref, cursor, limit, workspace),
      cursor === null,
    );
  }

  async #readDefaultHistory<T>(ref: string, read: () => Promise<T>, verifySource = true) {
    const refusal = await this.#defaultHistoryRefusal();
    if (refusal) throw new Error(refusal);
    const verify = () => {
      if (verifySource && this.isAppIdeReference(ref))
        throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable);
    };
    verify();
    try {
      const result = await read();
      verify();
      return result;
    } catch (error) {
      if (error instanceof AntigravityLocalHistoryRequired)
        throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable, { cause: error });
      throw error;
    }
  }

  async #defaultHistoryRefusal(): Promise<string | null> {
    if (!this.canReadAcp) return ANTIGRAVITY_ACP_DISABLED;
    const reason = await this.writer.refusal(true);
    if (!this.canReadAcp) return ANTIGRAVITY_ACP_DISABLED;
    return reason;
  }
}
