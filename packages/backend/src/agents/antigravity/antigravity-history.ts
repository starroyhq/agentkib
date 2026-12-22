import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { traceAntigravityAdmission, traceAntigravityListState } from "./admission-trace";
import { AntigravityLocalHistoryRequired, AntigravitySessions } from "./antigravity-sessions";
import { AntigravityLocalStore, type AntigravityLocalRecord } from "./antigravity-local-store";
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

export class AntigravityHistory {
  readonly writer = new AntigravityWriter();
  #acp: AntigravitySessions;
  #acpEnabled: boolean;
  #readPermit: () => number | undefined;
  #history: AntigravityHistoryWorker;
  #local: AntigravityLocalStore;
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
    const local = await this.#history.read("records", [workspace]);
    if (local.incomplete || !permitted() || !this.canReadAcp || (await this.writer.refusal()))
      return false;
    if (!permitted() || !this.canReadAcp) return false;
    const listing = await this.#acp.list(workspace, undefined, permitted);
    return !listing.incomplete && !listing.noExecutable;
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
  ) {
    if (this.canReadAcp && ref.startsWith(PREFIX) && !workspace)
      throw new Error("Antigravity local history cannot be exported as complete history");
    if (
      this.canReadAcp &&
      !this.isAppIdeReference(ref) &&
      !(await this.writer.refusal(true)) &&
      !this.isAppIdeReference(ref)
    ) {
      try {
        return await this.#acp.readDocument(ref, source, workspace);
      } catch (error) {
        if (!workspace) throw error;
      }
    }
    return this.readLocalDocument(ref, source, workspace);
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
    resolve?: { hint: string | undefined; trajectoryRef?: string },
  ): Promise<NativeListing & { retainUnlisted?: true; noExecutable?: true; localOnly?: true }> {
    const hint = resolve?.hint;
    const listing = await this.#history.read("records", [workspace]);
    const unique = new Map<string, AntigravityLocalRecord>();
    for (const record of listing.records) {
      const previous = unique.get(record.id);
      if (preferLocalRecord(record, previous)) unique.set(record.id, record);
    }
    const sessions: NativeSession[] = [...unique.values()].map((record) => ({
      native_ref: this.#localReference(record, matches),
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
    }));
    if (
      resolve &&
      ((hint && this.isAppIdeReference(hint)) ||
        sessions.some(
          ({ native_ref }) => matches?.(native_ref) && this.isAppIdeReference(native_ref),
        ))
    )
      return { sessions, incomplete: listing.incomplete, localOnly: true };
    const localListing = (
      sourceState: "writer-refused" | "writer-deferred" | "list-failed",
      failure?: string,
    ) => {
      // Recheck policy after the writer probe or list. Only enabled ACP owes coverage.
      if (!this.canReadAcp)
        return {
          sessions,
          incomplete: listing.incomplete,
          sourceState: "not-scanned" as const,
          retainUnlisted: true as const,
          ...(listing.issues.length ? { issues: listing.issues } : {}),
        };
      const issues = failure
        ? [...listing.issues, { code: failure, scope: "source" as const }]
        : listing.issues;
      return {
        sessions,
        incomplete: true,
        sourceState,
        ...(issues.length ? { issues } : {}),
      };
    };
    const started = performance.now();
    const refusal = this.canReadAcp ? await this.writer.refusal() : null;
    const localOnly = !this.canReadAcp ? "disabled" : refusal ? "writer-refused" : null;
    if (localOnly) {
      traceAntigravityListState(
        localOnly === "writer-refused" ? "writer-refused" : "not-scanned",
        undefined,
        localOnly === "writer-refused" ? "writer-refused" : "not-scanned",
      );
      traceAntigravityAdmission({ stage: "native-list", result: localOnly }, started);
      const writerPresent = refusal === REMOTE_ERROR_CODES.sessionOpenElsewhere;
      return localListing(
        writerPresent && !listing.incomplete ? "writer-deferred" : "writer-refused",
        writerPresent ? undefined : REMOTE_ERROR_CODES.sourceUnavailable,
      );
    }
    try {
      const acp = await this.#acp.list(workspace);
      const trajectory = resolve?.trajectoryRef?.toLowerCase();
      if (
        trajectory &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(trajectory) &&
        acp.sessions.some(
          ({ native_ref }) =>
            native_ref !== resolve?.trajectoryRef && native_ref.toLowerCase() === trajectory,
        )
      )
        throw new Error(REMOTE_ERROR_CODES.antigravityAcpList);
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
      const issues = [...listing.issues, ...(acp.issues ?? [])];
      // Compatibility: prefer the existing catalog alias for a native ID also listed by ACP.
      const byId = new Map(
        acp.sessions.map((session) => [session.native_ref.toLowerCase(), session]),
      );
      const local = sessions.filter(({ native_ref }) => {
        const id = native_ref.startsWith(PREFIX)
          ? parseRef(native_ref).id
          : native_ref.toLowerCase();
        const acpSession = byId.get(id);
        if (!acpSession) return true;
        if (!matches?.(native_ref) || matches(acpSession.native_ref)) return false;
        byId.delete(id);
        return true;
      });
      return {
        sessions: [...local, ...byId.values()],
        sourceState: acp.noExecutable
          ? ("not-scanned" as const)
          : acp.incomplete
            ? ("list-partial" as const)
            : ("complete" as const),
        ...(acp.noExecutable && { retainUnlisted: true as const, noExecutable: true as const }),
        incomplete: listing.incomplete || acp.incomplete,
        ...(issues.length ? { issues } : {}),
      };
    } catch {
      traceAntigravityAdmission({ stage: "native-list", result: "unavailable" }, started);
      return localListing("list-failed", REMOTE_ERROR_CODES.antigravityAcpList);
    }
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
  cliTrajectoryRef(matches: (nativeRef: string) => boolean) {
    return this.#local.cliTrajectoryRef(matches);
  }

  isAppIdeReference(ref: string): boolean {
    return (
      ref.startsWith(PREFIX) ||
      (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ref) &&
        this.#local.trajectoryVersion(ref, false).appIde !== null)
    );
  }
  async readEvents(ref: string, cursor: string | null, limit: number, workspace?: string) {
    if (
      !ref.startsWith(PREFIX) &&
      this.canReadAcp &&
      (cursor ? !cursor.startsWith(PREFIX) : !this.isAppIdeReference(ref))
    ) {
      const reason = await this.writer.refusal(true);
      if (!reason && (cursor || !this.isAppIdeReference(ref))) {
        try {
          return await this.#acp.readEvents(ref, cursor, limit, workspace);
        } catch (error) {
          if (cursor || !workspace) throw error;
        }
      } else if (reason && cursor) {
        throw new Error(reason);
      }
    }
    // Compatibility: existing App/IDE aliases resolve locally across storage surfaces.
    return this.#history.read("readEvents", [ref, cursor, limit, workspace, false]);
  }
}
