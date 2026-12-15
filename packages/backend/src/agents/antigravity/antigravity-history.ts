import { pathIdentity } from "../../paths";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { traceAntigravityAdmission } from "./admission-trace";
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
  #defaultCli?: Promise<ReturnType<AntigravityLocalStore["listDefaultCli"]>>;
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
    resolve?: { hint: string | undefined },
    permitted: () => boolean = () => true,
  ): Promise<NativeListing & { retainUnlisted?: true; noExecutable?: true; localOnly?: true }> {
    const hint = resolve?.hint;
    const policy = this.#readPermit();
    const cliFlight = resolve ? undefined : this.#defaultCliRecords();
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
        sessions.some(
          ({ native_ref }) => matches?.(native_ref) && this.isAppIdeReference(native_ref),
        ))
    )
      return { sessions, incomplete: listing.incomplete, localOnly: true };
    const defaultCli = await (cliFlight ?? this.#defaultCliRecords());
    if (this.#readPermit() !== policy || !permitted())
      return { sessions, incomplete: true, retainUnlisted: true };
    const cwd = pathIdentity(workspace);
    for (const record of defaultCli.records) {
      if (pathIdentity(record.workspace) === cwd && !unique.has(record.id))
        sessions.push(project(record, record.id));
    }
    const localIssues = [...listing.issues, ...defaultCli.issues];
    const localListing = () => {
      // Recheck policy after the writer probe or list. Only enabled ACP owes coverage.
      if (!this.canReadAcp)
        return {
          sessions,
          incomplete: listing.incomplete || defaultCli.issues.length > 0,
          retainUnlisted: true as const,
          ...(localIssues.length ? { issues: localIssues } : {}),
        };
      return {
        sessions,
        incomplete: true,
        issues: [
          ...localIssues,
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
      const acp = await this.#acp.list(workspace, undefined, permitted);
      if (!permitted() || this.#readPermit() !== policy) return localListing();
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
      const issues = [...localIssues, ...(acp.issues ?? [])];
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
        ...(acp.noExecutable && { retainUnlisted: true as const, noExecutable: true as const }),
        incomplete: listing.incomplete || defaultCli.issues.length > 0 || acp.incomplete,
        ...(issues.length ? { issues } : {}),
      };
    } catch {
      traceAntigravityAdmission({ stage: "native-list", result: "unavailable" }, started);
      return localListing();
    }
  }
  #defaultCliRecords() {
    return (this.#defaultCli ??= this.#history
      .read("cliRecords", [])
      .catch(() => ({
        records: [],
        issues: [{ code: REMOTE_ERROR_CODES.antigravityDatabaseSource, scope: "source" as const }],
      }))
      .finally(() => {
        this.#defaultCli = undefined;
      }));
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
