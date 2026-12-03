import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { AntigravitySessions } from "./antigravity-sessions";
import type { AntigravityLocalRecord } from "./antigravity-local-store";
import {
  PREFIX,
  antigravityLocalRef,
  parseRef,
  preferLocalRecord,
} from "./antigravity-local-history";
import { AntigravityHistoryWorker } from "./antigravity-history-worker";
import type { NativeSession } from "../../session-store";
import type { NativeListing } from "../../sessions/history-provider";
import { AntigravityWriter } from "./antigravity-writer";
import { ANTIGRAVITY_ACP_DISABLED, antigravityAcpEnabled } from "./acp-enabled";

export { antigravityLocalRef };

export class AntigravityHistory {
  readonly writer = new AntigravityWriter();
  #acp: AntigravitySessions;
  #acpEnabled: boolean;
  #history: AntigravityHistoryWorker;
  constructor(env: NodeJS.ProcessEnv, options: { workerFilename?: string } = {}) {
    this.#acp = new AntigravitySessions(env, undefined, async () => {
      const reason = await this.writer.refusal(true);
      if (reason) throw new Error(reason);
    });
    this.#acpEnabled = antigravityAcpEnabled(env);
    this.#history = new AntigravityHistoryWorker(env, options.workerFilename);
  }
  close() {
    this.writer.close();
    this.#acp.close();
    return this.#history.close();
  }
  controlExecutable() {
    if (!this.#acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    return this.#acp.controlExecutable();
  }
  readHandoff(ref: string) {
    if (!this.#acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (ref.startsWith(PREFIX)) throw new Error("Antigravity local history is read-only");
    return this.writer.refusal(true).then((reason) => {
      if (reason) throw new Error(reason);
      return this.#acp.readHandoff(ref);
    });
  }
  async readDocument(
    ref: string,
    source: Parameters<AntigravitySessions["readDocument"]>[1],
    workspace?: string,
  ) {
    if (this.#acpEnabled && ref.startsWith(PREFIX) && !workspace)
      throw new Error("Antigravity local history cannot be exported as complete history");
    if (this.#acpEnabled && !ref.startsWith(PREFIX) && !(await this.writer.refusal(true))) {
      try {
        return await this.#acp.readDocument(ref, source, workspace);
      } catch (error) {
        if (!workspace) throw error;
      }
    }
    const document = await this.#history.read("readDocument", [ref, source, workspace]);
    // App/IDE history exposes visible text. A source loss requires the ordinary import review.
    if (!document.losses.some(({ code }) => code === "source-content-truncated"))
      document.losses.push({ code: "source-content-truncated", count: 1 });
    return document;
  }
  async list(workspace: string, matches?: (nativeRef: string) => boolean): Promise<NativeListing> {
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
    if (!this.#acpEnabled || (await this.writer.refusal()))
      return {
        sessions,
        incomplete: listing.incomplete || this.#acpEnabled,
        ...(listing.issues.length ? { issues: listing.issues } : {}),
      };
    try {
      const acp = await this.#acp.list(workspace);
      const issues = [...listing.issues, ...(acp.issues ?? [])];
      // The CLI's `agy acp` shares the Antigravity App's sessions: one it lists is the same
      // conversation, controlled through ACP, so its read-only App copy is not listed twice.
      const served = new Set(acp.sessions.map((session) => session.native_ref.toLowerCase()));
      const requestedByAcp = !!matches && acp.sessions.some((row) => matches(row.native_ref));
      return {
        sessions: [
          ...sessions.filter((session) => {
            const nativeRef = session.native_ref.startsWith(PREFIX)
              ? parseRef(session.native_ref).id
              : session.native_ref.toLowerCase();
            return !served.has(nativeRef) || (!!matches?.(session.native_ref) && !requestedByAcp);
          }),
          ...acp.sessions,
        ],
        incomplete: listing.incomplete || acp.incomplete,
        ...(issues.length ? { issues } : {}),
      };
    } catch {
      return {
        sessions,
        incomplete: true,
        issues: [
          ...listing.issues,
          { code: REMOTE_ERROR_CODES.antigravityAcpList, scope: "source" },
        ],
      };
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
  async readEvents(ref: string, cursor: string | null, limit: number, workspace?: string) {
    if (
      !ref.startsWith(PREFIX) &&
      this.#acpEnabled &&
      !cursor?.startsWith("antigravity-local-v1-")
    ) {
      const reason = await this.writer.refusal(true);
      if (!reason) {
        try {
          return await this.#acp.readEvents(ref, cursor, limit, workspace);
        } catch (error) {
          if (cursor || !workspace) throw error;
        }
      } else if (cursor) {
        throw new Error(reason);
      }
    }
    // A fallback starts a local snapshot. Keep its cursor bound to that source.
    return this.#history.read("readEvents", [
      ref,
      cursor,
      limit,
      workspace,
      this.#acpEnabled && ref.startsWith(PREFIX),
    ]);
  }
}
