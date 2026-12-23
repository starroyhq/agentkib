import { prepareAntigravityLaunch } from "../acp/native-launch";
import {
  traceAntigravityAdmission,
  traceAntigravityFrame,
  traceAntigravityListCheck,
  traceAntigravityListState,
} from "./admission-trace";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveCommand } from "../../command-resolution";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { compareUtf8 } from "../../workspaces";
import { sessionTitle } from "../codex/codex-sessions";
import { hasText } from "../../session-events";
import type { NativeListing, SessionListingIssue } from "../../sessions/history-provider";
import { acpObject, acpTimestamp, stringifyAcpJson } from "../../acp-json";
import { AntigravityAcp, type AcpId } from "./antigravity-acp";
import { AntigravityPaging } from "./antigravity-paging";
import { parseAntigravityReplay } from "./antigravity-replay";
import { finishDocument, type DocumentSource } from "../../session-document-providers";
import type { SessionDocument } from "../../session-model";

export interface AntigravitySession {
  id: string;
  workspace: string;
  title: string | null;
  created_at: string | null;
  updated_at: string | null;
}
interface AntigravityReadCommand {
  executable: string;
  args: string[];
}
function validateRef(value: string): void {
  if (!hasText(value) || Buffer.byteLength(value) > 4096 || /[\n\r\0]/.test(value))
    throw new Error("Invalid Antigravity native session reference");
}
export function parseAntigravitySession(value: unknown): AntigravitySession | null {
  const fields = acpObject(value);
  if (
    typeof fields.sessionId !== "string" ||
    typeof fields.cwd !== "string" ||
    !path.isAbsolute(fields.cwd) ||
    fields.cwd.includes("\0")
  )
    throw new Error("Invalid Antigravity ACP session metadata");
  validateRef(fields.sessionId);
  let workspace: string;
  try {
    workspace = canonicalize(fields.cwd);
  } catch {
    return null;
  }
  return {
    id: fields.sessionId,
    workspace,
    title: sessionTitle(fields.title),
    created_at: acpTimestamp(fields.createdAt),
    updated_at: acpTimestamp(
      Object.hasOwn(fields, "updatedAt") ? fields.updatedAt : fields.lastActiveAt,
    ),
  };
}

function listRecordIssue(
  value: unknown,
  filter: string | null,
  workspaceUnavailable: boolean,
): SessionListingIssue | undefined {
  const fields =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  let cwd: string | null = null;
  if (
    !workspaceUnavailable &&
    typeof fields.cwd === "string" &&
    path.isAbsolute(fields.cwd) &&
    !fields.cwd.includes("\0")
  )
    try {
      cwd = lexicalPathIdentity(canonicalize(fields.cwd));
    } catch {
      // A stale or otherwise inaccessible path does not prove workspace ownership.
    }
  if (cwd !== null && filter !== null && cwd !== filter) return;
  const id = fields.sessionId;
  return {
    code: workspaceUnavailable
      ? REMOTE_ERROR_CODES.antigravityAcpWorkspaceUnavailable
      : REMOTE_ERROR_CODES.antigravityAcpRecord,
    scope: cwd === null ? "unattributed" : "workspace",
    ...(typeof id === "string" && /^[a-z\d][a-z\d_.-]{0,255}$/i.test(id) ? { id } : {}),
  };
}
/** Native history is listed and replayed only through a verified official ACP executable. */
/** `agy` is the CLI and serves ACP as `agy acp`; the standalone server takes no arguments. */
export function antigravityAcpArgs(executable: string): string[] {
  return /^agy(?:\.exe)?$/i.test(path.basename(executable)) ? ["acp"] : [];
}

const UUID_REF = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HISTORY_TIMEOUT_MS = 15_000;

function catalogueOwnershipKey(ref: string) {
  return UUID_REF.test(ref) ? ref.toLowerCase() : ref;
}

function catalogueOwnershipCandidate(value: unknown, session: AntigravitySession | null) {
  if (session) return { id: session.id, cwd: lexicalPathIdentity(session.workspace) };
  // Older ACP can omit cwd on unrelated rows. Retain a usable identity if a path was supplied.
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const { sessionId: id, cwd } = value as Record<string, unknown>;
  if (typeof id !== "string" || !UUID_REF.test(id)) return;
  if (typeof cwd === "string" && path.isAbsolute(cwd) && !cwd.includes("\0"))
    return { id, cwd: lexicalPathIdentity(cwd) };
}

export async function boundAntigravityHistoryRecovery<T>(read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Antigravity history recovery timed out")),
          HISTORY_TIMEOUT_MS,
        );
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class AntigravityLocalHistoryRequired extends Error {
  constructor() {
    super("Antigravity session must be read from local history");
  }
}

export class AntigravitySessions {
  #clients = new Set<AntigravityAcp>();
  #closed = false;
  #paging = new AntigravityPaging({
    executable: () => JSON.stringify(this.#command()),
    resolve: (ref, deadline, workspace) => this.resolve(ref, deadline, workspace),
    replay: (ref, deadline, workspace, preserveCursorSource) =>
      this.readReplay(ref, deadline, workspace, preserveCursorSource),
  });
  constructor(
    readonly env: NodeJS.ProcessEnv,
    private readonly launchRevision: () => number | undefined,
    private readonly beforeReplay?: () => Promise<void>,
    readonly executable?: string,
    private readonly isLocalHistory?: (ref: string) => boolean,
  ) {}
  close(): void {
    this.#closed = true;
    for (const client of this.#clients) client.shutdown();
    this.#clients.clear();
  }
  readEvents(nativeRef: string, cursor: string | null, limit: number, workspace?: string) {
    return this.#paging.readEvents(nativeRef, cursor, limit, workspace);
  }
  async readHandoff(nativeRef: string) {
    const deadline = performance.now() + HISTORY_TIMEOUT_MS,
      { updates } = await this.readReplay(nativeRef, deadline),
      parsed = parseAntigravityReplay(updates, deadline);
    return {
      compact_summary: null,
      messages: parsed.events,
      omitted_tool_count: 0,
      warnings: parsed.warnings,
    };
  }
  async readDocument(
    nativeRef: string,
    source: DocumentSource,
    workspace?: string,
  ): Promise<SessionDocument> {
    const deadline = performance.now() + 15_000,
      { session, updates } = await this.readReplay(nativeRef, deadline, workspace),
      parsed = parseAntigravityReplay(updates, deadline);
    return finishDocument(
      {
        ...source,
        title: parsed.title !== undefined ? parsed.title : (source.title ?? session.title),
        created_at: source.created_at ?? session.created_at,
        updated_at:
          parsed.updated_at !== undefined
            ? parsed.updated_at
            : (source.updated_at ?? session.updated_at),
      },
      parsed.turns,
      parsed.losses,
    );
  }
  optionalExecutable(): string | null {
    return this.optionalReadCommand()?.executable ?? null;
  }
  optionalReadCommand(): AntigravityReadCommand | null {
    if (this.#closed) throw new Error("Antigravity session provider is closed");
    const explicit = this.executable ?? this.env.AGENTKIB_ANTIGRAVITY_ACP_BIN;
    if (explicit !== undefined)
      return {
        executable: this.#verifiedExecutable(explicit),
        args: /^agy(?:\.exe)?$/i.test(path.basename(explicit)) ? ["acp"] : [],
      };
    const cli = resolveCommand("agy", this.env);
    if (cli !== null) return { executable: this.#verifiedExecutable(cli), args: ["acp"] };
    for (const name of ["agy_acp_server.par", "agy_acp_server.exe"]) {
      const resolved = resolveCommand(name, this.env);
      if (resolved !== null) return { executable: this.#verifiedExecutable(resolved), args: [] };
    }
    return null;
  }
  /** Control uses the CLI. The standalone server supports historical reads. */
  controlExecutable(): string {
    const command = this.#command();
    if (!command.args.length) throw new Error("antigravity-cli-unavailable");
    return command.executable;
  }
  #verifiedExecutable(value: string): string {
    if (!path.isAbsolute(value))
      throw new Error("Antigravity ACP executable path must be absolute");
    if (resolveCommand(value, this.env) === null)
      throw new Error("Antigravity ACP executable is not a runnable regular file");
    return canonicalize(value);
  }
  #command(): AntigravityReadCommand {
    const command = this.optionalReadCommand();
    if (command === null)
      // The CLI's `agy acp` serves it; the Antigravity App does not include the CLI. Clients guide
      // the person to install it (AGENTKIB_ANTIGRAVITY_ACP_BIN still names a custom path).
      throw new Error("antigravity-cli-unavailable");
    return command;
  }
  async list(
    workspace: string,
    deadline = performance.now() + 30_000,
    canStart: () => boolean = () => true,
    verifyTarget?: (ref: string) => boolean,
  ): Promise<NativeListing & { noExecutable?: true }> {
    const started = performance.now();
    let command: AntigravityReadCommand | null;
    try {
      command = this.optionalReadCommand();
    } catch (error) {
      traceAntigravityAdmission({ stage: "list-command", result: "failed" }, started);
      throw error;
    }
    traceAntigravityAdmission(
      {
        stage: "list-command",
        result: command === null ? "unavailable" : "ready",
      },
      started,
    );
    // ACP is optional; its absence is not a failed history scan. Locally stored
    // App/IDE sessions are indexed independently of this provider.
    if (command === null) return { sessions: [], incomplete: false, noExecutable: true };
    const permit = traceAntigravityListCheck("list-permit", () => this.#readPermit(), true);
    const collected = await this.#collect(
      command,
      workspace,
      deadline,
      () => (canStart() ? permit() : undefined),
      true,
      verifyTarget,
    );
    return {
      incomplete: collected.issues.some((issue) => issue.scope === "workspace"),
      ...(collected.issues.length ? { issues: collected.issues } : {}),
      sessions: collected.sessions.map((session) => ({
        native_ref: session.id,
        agent: "antigravity",
        title: session.title,
        origin: "interactive",
        spawned_by_session_id: null,
        forked_from_session_id: null,
        created_at: session.created_at,
        updated_at: session.updated_at,
        message_count: null,
        git_branch: null,
        archived: false,
        sidechain: false,
        availability: collected.loadSession ? "readable" : "metadata-only",
      })),
    };
  }
  async resolve(
    nativeRef: string,
    deadline = performance.now() + 30_000,
    workspace?: string,
  ): Promise<AntigravitySession> {
    return this.#resolve(nativeRef, deadline, workspace, this.#readPermit());
  }
  async #resolve(
    nativeRef: string,
    deadline: number,
    workspace: string | undefined,
    permit: () => number | undefined,
  ): Promise<AntigravitySession> {
    validateRef(nativeRef);
    const collected = await this.#collect(this.#command(), workspace ?? null, deadline, permit),
      sessions = collected.sessions.filter((session) => session.id === nativeRef);
    if (sessions.length !== 1) throw new Error("Antigravity session is unavailable or ambiguous");
    return sessions[0]!;
  }
  async readReplay(
    nativeRef: string,
    deadline = performance.now() + 15_000,
    workspace?: string,
    preserveCursorSource = false,
  ): Promise<{ session: AntigravitySession; updates: Record<string, unknown>[] }> {
    const permit = this.#readPermit();
    const session = await this.#resolve(nativeRef, deadline, workspace, permit),
      client = await this.#connect(this.#command(), session.workspace, deadline, permit);
    try {
      if (!client.compatibility!.loadSession)
        throw new Error("Antigravity ACP does not support session/load");
      await this.beforeReplay?.();
      const request = await client.loadSession(session.id, session.workspace, [], () => {
          if (permit() === undefined) throw new Error(ANTIGRAVITY_ACP_DISABLED);
          // A cursor pins its original ACP source. New reads recheck local identity at the write.
          if (!preserveCursorSource && this.isLocalHistory?.(nativeRef))
            throw new AntigravityLocalHistoryRequired();
        }),
        replayDeadline = Math.min(deadline, performance.now() + 10_000),
        updates: Record<string, unknown>[] = [];
      let bytes = 0;
      for (let count = 0; count <= 100_000; count++) {
        const event = await this.#event(client, replayDeadline);
        if (event.type === "session-update") {
          if (event.sessionId !== nativeRef)
            throw new Error("Antigravity ACP replay session mismatch");
          bytes += Buffer.byteLength(stringifyAcpJson(event.update));
          if (bytes > 256 * 1024 * 1024) throw new Error("Antigravity ACP replay exceeds 256 MiB");
          updates.push(event.update);
        } else if (event.type === "response" && event.id === request) {
          if (event.method !== "session/load")
            throw new Error("Antigravity ACP load response method mismatch");
          if (event.error)
            throw new Error(`Antigravity ACP session/load failed: ${event.error.message}`);
          return { session, updates };
        } else if (
          ["permission", "permission-cancelled", "unsupported-request"].includes(event.type)
        ) {
          if (event.type === "permission")
            await client.respondPermission(event.id, null).catch(() => {});
          throw new Error("Antigravity ACP emitted an invalid event while loading history");
        }
      }
      throw new Error("Antigravity ACP replay exceeds the update limit");
    } finally {
      this.#release(client);
    }
  }
  async #collect(
    command: AntigravityReadCommand,
    workspace: string | null,
    deadline: number,
    permit: () => number | undefined,
    traceList = false,
    verifyTarget?: (ref: string) => boolean,
  ) {
    const filter = workspace === null ? null : canonicalize(workspace),
      filterIdentity = filter === null ? null : lexicalPathIdentity(filter),
      cwd = filter ?? canonicalize(process.cwd());
    const sourceGeneration = traceList ? permit() : undefined;
    if (traceList) traceAntigravityListState("started", sourceGeneration);
    let client: AntigravityAcp;
    try {
      client = await this.#connect(command, cwd, deadline, permit, traceList);
    } catch (error) {
      if (traceList) traceAntigravityListState("list-failed", sourceGeneration);
      throw error;
    }
    const started = performance.now();
    let result: "ready" | "incomplete" | "failed" = "failed";
    try {
      if (!client.compatibility!.listSessions)
        throw new Error("Antigravity ACP does not support session/list");
      const sessions: AntigravitySession[] = [],
        issues: SessionListingIssue[] = [],
        seen = new Set<string>(),
        listDeadline = Math.min(deadline, performance.now() + 10_000);
      // A workspace filter scopes the returned rows, not the evidence about their native IDs.
      const ownership =
        verifyTarget && new Map<string, ReturnType<typeof catalogueOwnershipCandidate> | null>();
      if (traceList) traceAntigravityListState("handshake", sourceGeneration);
      let cursor: string | null = null;
      for (let page = 0; page < 100; page++) {
        if (traceList) traceAntigravityListState("requested", sourceGeneration);
        const request = await client.listSessions(filter, cursor),
          response = acpObject(await this.#wait(client, request, "session/list", listDeadline));
        if (!Array.isArray(response.sessions))
          throw new Error("Antigravity ACP session/list response is missing sessions");
        for (const value of response.sessions) {
          let session: AntigravitySession | null;
          let workspaceUnavailable = false;
          try {
            session = parseAntigravitySession(value);
            workspaceUnavailable = session === null;
          } catch {
            // Keep malformed list metadata separate from failures of the ACP transport.
            session = null;
          }
          if (ownership) {
            const candidate = catalogueOwnershipCandidate(value, session);
            if (candidate) {
              const key = catalogueOwnershipKey(candidate.id);
              const previous = ownership.get(key);
              if (previous === undefined) ownership.set(key, candidate);
              else if (
                previous !== null &&
                (previous.id !== candidate.id || previous.cwd !== candidate.cwd)
              )
                ownership.set(key, null);
            }
          }
          if (session === null) {
            const issue = listRecordIssue(value, filterIdentity, workspaceUnavailable);
            if (issue) issues.push(issue);
          } else if (
            filterIdentity === null ||
            lexicalPathIdentity(session.workspace) === filterIdentity
          ) {
            sessions.push(session);
          }
          if (Math.max(ownership?.size ?? 0, sessions.length + issues.length) > 10_000)
            throw new Error("Antigravity ACP session/list exceeds the session limit");
        }
        const next = response.nextCursor;
        if (next === null || next === undefined || next === "") {
          const unique = new Map<string, AntigravitySession>();
          for (const session of sessions) {
            if (
              verifyTarget?.(session.id) &&
              ownership?.get(catalogueOwnershipKey(session.id)) === null
            )
              throw new Error(REMOTE_ERROR_CODES.antigravityAcpList);
            const previous = unique.get(session.id);
            if (
              previous &&
              lexicalPathIdentity(previous.workspace) !== lexicalPathIdentity(session.workspace)
            )
              throw new Error("Antigravity ACP returned one session ID for multiple workspaces");
            unique.set(session.id, session);
          }
          result = issues.some((issue) => issue.scope === "workspace") ? "incomplete" : "ready";
          if (traceList)
            traceAntigravityListState(
              result === "ready" ? "complete" : "partial",
              sourceGeneration,
              result === "ready" ? undefined : "source-partial",
            );
          return {
            sessions: [...unique.values()].sort((a, b) => compareUtf8(a.id, b.id)),
            issues,
            loadSession: client.compatibility!.loadSession,
          };
        }
        if (typeof next !== "string")
          throw new Error("Antigravity ACP session/list returned an invalid nextCursor");
        if (seen.has(next)) throw new Error("Antigravity ACP pagination cursor repeated");
        seen.add(next);
        cursor = next;
      }
      throw new Error("Antigravity ACP session/list exceeds the page limit");
    } finally {
      if (traceList && result === "failed")
        traceAntigravityListState("list-failed", sourceGeneration, "antigravity-acp-list");
      if (traceList) traceAntigravityAdmission({ stage: "list-rpc", result }, started);
      this.#release(client);
    }
  }
  #readPermit() {
    if (this.#closed) throw new Error("Antigravity session provider is closed");
    const revision = this.launchRevision();
    if (revision === undefined) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    return () => (!this.#closed && this.launchRevision() === revision ? revision : undefined);
  }
  async #connect(
    command: AntigravityReadCommand,
    cwd: string,
    deadline: number,
    permit: () => number | undefined,
    traceList = false,
  ): Promise<AntigravityAcp> {
    const timeout = Math.min(10_000, deadline - performance.now());
    if (timeout <= 0) throw new Error("Antigravity ACP operation timed out before connection");
    const ticket = await prepareAntigravityLaunch(command.executable, permit, traceList, this.env);
    const spawnStarted = performance.now();
    let client: AntigravityAcp | undefined;
    try {
      if (this.#closed) throw new Error("Antigravity session provider is closed");
      client = AntigravityAcp.spawn(ticket, command.args, canonicalize(cwd), this.env, {
        timeout,
        deadline,
        traceRequest: traceAntigravityFrame,
      });
    } finally {
      if (traceList)
        traceAntigravityAdmission(
          {
            stage: "list-spawn",
            result: client?.childPid === undefined ? "failed" : "ready",
          },
          spawnStarted,
        );
    }
    this.#clients.add(client);
    const started = performance.now();
    let result: "ready" | "failed" = "failed";
    try {
      const request = await client.initialize();
      const initialized = await this.#wait(
        client,
        request,
        "initialize",
        Math.min(deadline, performance.now() + 10_000),
      );
      if (
        command.args.length &&
        acpObject(acpObject(initialized).agentInfo).name !== "Antigravity ACP Server"
      )
        throw new Error("Unverified Antigravity CLI ACP server identity");
      result = "ready";
      return client;
    } catch (error) {
      this.#release(client);
      throw error;
    } finally {
      if (traceList) traceAntigravityAdmission({ stage: "list-initialize", result }, started);
    }
  }
  #release(client: AntigravityAcp): void {
    client.shutdown();
    this.#clients.delete(client);
  }
  async #event(client: AntigravityAcp, deadline: number) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Antigravity ACP operation timed out before its response");
    const event = await client.nextEvent(remaining);
    if (event === null) throw new Error("Antigravity ACP operation timed out before its response");
    return event;
  }
  async #wait(
    client: AntigravityAcp,
    request: AcpId,
    method: string,
    deadline: number,
  ): Promise<unknown> {
    for (let count = 0; count < 1024; count++) {
      const event = await this.#event(client, deadline);
      if (event.type === "response" && event.id === request) {
        if (event.method !== method) throw new Error("Antigravity ACP response method mismatch");
        if (event.error)
          throw new Error(`Antigravity ACP ${method} failed: ${event.error.message}`);
        return event.result;
      }
      if (["permission", "permission-cancelled", "unsupported-request"].includes(event.type)) {
        if (event.type === "permission")
          await client.respondPermission(event.id, null).catch(() => {});
        throw new Error("Antigravity ACP emitted an invalid event during a read-only operation");
      }
    }
    throw new Error("Antigravity ACP emitted too many events before its response");
  }
}
