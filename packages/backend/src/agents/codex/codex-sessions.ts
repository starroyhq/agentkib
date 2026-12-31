import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { REMOTE_ERROR_CODES, type SessionCollection } from "@agentkib/runtime-protocol";
import { CodexSessionOwnership } from "./codex-session-ownership";
import { isCompressedRollout, readRolloutPrefix, resolveRollout } from "./codex-rollout-files";
import { CodexStateReader } from "./codex-state-reader";
import {
  codexHistoricalSetting,
  readCodexHistoricalFields,
  type CodexHistoricalSettings,
} from "./codex-historical-fields";
import { homedir } from "node:os";
import path from "node:path";
import type { Row, Sql } from "../../sql";
import { withinIdentity } from "../../files";
import { lexicalPathIdentity, pathIdentity } from "../../paths";
import { compareUtf8 } from "../../workspaces";
import { timestamp } from "../../timestamps";
import { sessionIdentity, type NativeSession } from "../../session-store";
import { isReparseOrSymlink } from "../../native-files";
import { beginReadDeliveryDirectoryRelations } from "../../sessions/read-delivery-directory-relations";
import {
  captureNativeHistoryPaths,
  nativeHistoryPathsCurrent,
  observeNativeHistoryPath,
  type NativeHistoryPaths,
} from "../../sessions/native-history-paths";
import {
  observedReadDeliveryRollout,
  observeReadDeliveryHistoryIndex,
  type ReadDeliveryHistory,
} from "../../sessions/read-delivery-history";
import {
  observeReadDeliveryExecutables,
  type ReadDeliveryExecutables,
} from "../../sessions/read-delivery-executable";

export type { CodexHistoricalSettings } from "./codex-historical-fields";

// The built-in section installed by the Codex state database migration.
export const CODEX_PINNED_SECTION = "01984de2-8f74-7c91-a3b2-5c5e937cf318";
const MAX_PIN_THREADS = 100_000;

type ListingSelection = {
  collection?: SessionCollection;
  nativeRef?: string;
  nativeRefs?: Iterable<string>;
  matches?: (nativeRef: string) => boolean;
  managedActivity?: (nativeRef: string) => boolean;
  onTranscript?: (recorded: string, transcript: string) => void;
  /** Filter before rollout I/O and preserve matches from distinct scopes in a batch. */
  matchesScope?: (nativeRef: string, cwd: string, collection: SessionCollection | null) => boolean;
  parents?: ReadonlySet<string>;
  limit?: number;
  busyTimeoutMs?: number;
};

type ThreadPin = { pinned: boolean; available: boolean; cwd: string | null };

function nonempty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
export function sessionTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = [
    ...value
      .replace(/\p{Cc}/gu, " ")
      .split(/\p{White_Space}+/u)
      .filter(Boolean)
      .join(" "),
  ]
    .slice(0, 200)
    .join("");
  return !text ||
    [
      "<path>",
      "<content>",
      "<recommended_plugins>",
      "<available_skills>",
      "<app-context>",
      "<skills_instructions>",
      "<environment_context>",
      "# AGENTS.md instructions",
    ].some((prefix) => text.startsWith(prefix))
    ? null
    : text;
}
function integerTime(value: unknown): string | null {
  if (typeof value !== "bigint" && typeof value !== "number") return null;
  const integer = BigInt(value);
  if (integer < -9223372036854775808n || integer > 9223372036854775807n) return null;
  const milliseconds =
    integer <= -10000000000n || integer >= 10000000000n ? integer : integer * 1000n;
  try {
    return timestamp(new Date(Number(milliseconds)).toISOString());
  } catch {
    return null;
  }
}
function metadata(
  source: unknown,
  threadSource: unknown,
  parent: unknown,
  fork: unknown,
  malformed = false,
) {
  let evidence: "interactive" | "auxiliary" | "execution" | "unknown" | "malformed" = "unknown",
    spawned: string | null = null;
  if (typeof source === "string") {
    evidence = ["cli", "vscode"].includes(source)
      ? "interactive"
      : source === "subagent"
        ? "auxiliary"
        : source === "exec"
          ? "execution"
          : ["{", "["].some((prefix) => source.trimStart().startsWith(prefix))
            ? "malformed"
            : "unknown";
  } else if (source !== undefined && source !== null) {
    if (typeof source === "object" && !Array.isArray(source) && "subagent" in source) {
      const sub = source.subagent;
      if (typeof sub === "string" && sub.trim()) evidence = "auxiliary";
      else if (sub && typeof sub === "object" && !Array.isArray(sub)) {
        if ("thread_spawn" in sub) {
          const spawn = sub.thread_spawn;
          if (spawn && typeof spawn === "object" && !Array.isArray(spawn)) {
            if (!("parent_thread_id" in spawn) || nonempty(spawn.parent_thread_id)) {
              evidence = "auxiliary";
              spawned = "parent_thread_id" in spawn ? nonempty(spawn.parent_thread_id) : null;
            } else evidence = "malformed";
          } else evidence = "malformed";
        } else evidence = Object.keys(sub).length ? "auxiliary" : "malformed";
      } else evidence = "malformed";
    } else evidence = "malformed";
  }
  const details =
    source &&
    typeof source === "object" &&
    "subagent" in source &&
    source.subagent &&
    typeof source.subagent === "object" &&
    "thread_spawn" in source.subagent
      ? source.subagent.thread_spawn
      : null;
  return {
    origin: (evidence === "interactive" || evidence === "auxiliary" || evidence === "execution"
      ? evidence
      : evidence === "unknown" && !malformed && threadSource === "user"
        ? "interactive"
        : "unknown") as NativeSession["origin"],
    authoritative:
      evidence === "interactive" || evidence === "auxiliary" || evidence === "execution",
    spawned_by_session_id: nonempty(parent) ?? spawned,
    forked_from_session_id: nonempty(fork),
    agent_path:
      details && typeof details === "object" && "agent_path" in details
        ? nonempty(details.agent_path)
        : null,
    agent_nickname:
      details && typeof details === "object" && "agent_nickname" in details
        ? nonempty(details.agent_nickname)
        : null,
  };
}
function sourceValue(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return { source: undefined, malformed: false };
  try {
    return { source: JSON.parse(value.trim()) as unknown, malformed: false };
  } catch {
    return {
      source: value.trim(),
      malformed: !["cli", "vscode", "subagent", "exec", "mcp", "unknown", "appServer"].includes(
        value.trim(),
      ),
    };
  }
}
function regularOpen(value: string): number {
  if (!lstatSync(value).isFile()) throw new Error("TRANSCRIPT_UNREADABLE");
  const fd = openSync(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error("TRANSCRIPT_UNREADABLE");
  }
  return fd;
}
/**
 * Listing results for unchanged rollouts, keyed by path and checked against the file identity
 * (`dev:ino:birthtimeNs:size:mtimeNs:ctimeNs`): a hit opens nothing. An access check also
 * detects permission changes on parent directories that do not change the file identity. Only
 * the listing's header() and readable() use it;
 * the control and identity checks (verifiedControlIds, verifiedIndexedIdentities,
 * verifiedControlDirectories, historicalSettings) keep reading the file every time.
 */
const LISTING_CACHE_LIMIT = 50_000;
const listingHeaders = new Map<
  string,
  { identity: string; value: ReturnType<typeof readHeader> }
>();
const listingReadable = new Map<string, { identity: string; value: boolean }>();
function listingIdentity(value: string): string | null {
  try {
    const metadata = lstatSync(value, { bigint: true });
    return metadata.isFile() ? rolloutIdentity(metadata) : null;
  } catch {
    return null;
  }
}
function cachedListing<T>(
  cache: Map<string, { identity: string; value: T }>,
  value: string,
  missing: T,
  read: () => T,
): T {
  const identity = listingIdentity(value);
  if (identity === null) {
    cache.delete(value);
    return missing;
  }
  const hit = cache.get(value);
  // Most recently used last, so a large catalog keeps what each listing touches.
  cache.delete(value);
  if (hit?.identity === identity) {
    try {
      accessSync(value, constants.R_OK);
    } catch {
      return missing;
    }
    cache.set(value, hit);
    return hit.value;
  }
  const result = read();
  // A failed open may recover without a change to the file (e.g. parent permissions).
  if (result === missing || listingIdentity(value) !== identity) return result;
  if (cache.size >= LISTING_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(value, { identity, value: result });
  return result;
}
function readable(value: string): boolean {
  return cachedListing(listingReadable, value, false, () => {
    try {
      const fd = regularOpen(value);
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  });
}
function sessionMeta(line: Buffer): Record<string, unknown> | null {
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
  if (
    parsed?.type !== "session_meta" ||
    !parsed.payload ||
    typeof parsed.payload !== "object" ||
    Array.isArray(parsed.payload)
  )
    return null;
  return parsed.payload;
}
const MAX_HEADER_BYTES = 256 * 1024;
// The header fields callers read; the rest, such as instructions, is not kept.
const HEADER_FIELDS = [
  "id",
  "cwd",
  "source",
  "thread_source",
  "parent_thread_id",
  "forked_from_id",
  "originator",
  "history_mode",
] as const;
/**
 * Compressed rollouts no longer change, so their decoded headers are kept by
 * file identity: listing a workspace on every history request then decodes
 * each one once.
 */
const compressedHeaders = new Map<
  string,
  { newline: number; payload: Record<string, unknown> | null }
>();
function headerPayload(value: string, limit: number): Record<string, unknown> | null {
  try {
    return readHeaderPayload(value, limit);
  } catch {
    return null;
  }
}

function readHeaderPayload(value: string, limit: number) {
  const fd = regularOpen(value);
  try {
    return openedHeaderPayload(fd, value, limit);
  } finally {
    closeSync(fd);
  }
}

function rolloutIdentity(metadata: BigIntStats) {
  return `${metadata.dev}:${metadata.ino}:${metadata.birthtimeNs}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`;
}

function openedHeaderPayload(fd: number, value: string, limit: number) {
  if (!isCompressedRollout(value)) {
    const data = readRolloutPrefix(fd, value, limit),
      newline = data.indexOf(10);
    return newline < 0 ? null : sessionMeta(data.subarray(0, newline));
  }
  const key = `${value}\0${rolloutIdentity(fstatSync(fd, { bigint: true }))}`;
  let entry = compressedHeaders.get(key);
  if (!entry) {
    const data = readRolloutPrefix(fd, value, MAX_HEADER_BYTES),
      newline = data.indexOf(10);
    let payload: Record<string, unknown> | null = null;
    try {
      const full = newline < 0 ? null : sessionMeta(data.subarray(0, newline));
      if (full)
        payload = Object.fromEntries(
          HEADER_FIELDS.filter((field) => field in full).map((field) => [field, full[field]]),
        );
    } catch {
      payload = null;
    }
    entry = { newline, payload };
    if (compressedHeaders.size >= 50_000)
      compressedHeaders.delete(compressedHeaders.keys().next().value!);
    compressedHeaders.set(key, entry);
  }
  return entry.newline < 0 || entry.newline >= limit ? null : entry.payload;
}
function header(value: string) {
  return cachedListing(listingHeaders, value, null, () => readHeader(value));
}
function readHeader(value: string) {
  const p = headerPayload(value, 256 * 1024);
  if (!p) return null;
  const id = nonempty(p.id),
    cwd = nonempty(p.cwd);
  return {
    metadata: metadata(p.source, p.thread_source, p.parent_thread_id, p.forked_from_id),
    legacyImportIdentity:
      p.originator === "agentkib" &&
      p.source === "exec" &&
      p.thread_source === "exec" &&
      p.history_mode === "legacy" &&
      id &&
      cwd &&
      path.isAbsolute(cwd)
        ? { id, cwd }
        : null,
  };
}
export interface NativeSessionSource {
  collection?: SessionCollection | null;
  session: NativeSession;
  transcript: string;
  cwd: string;
}
/** Query metadata before bounded header enrichment so unrelated workspaces never trigger transcript reads. */
export function codexSessionHome(environment: NodeJS.ProcessEnv): string {
  return environment.CODEX_HOME ?? path.join(homedir(), ".codex");
}

export class CodexSessions {
  #state: CodexStateReader;
  // Opaque IDs cannot be reversed. Remember only the native key, never workspace or file.
  #indexedRefs = new Map<string, string>();
  #pinSnapshots = new WeakMap<Sql, { version: unknown; pins?: Map<string, ThreadPin> }>();
  #historicalFields = new Map<
    string,
    {
      identity: string;
      id: string;
      cwd: string;
      cwdEntry: string;
      fields: CodexHistoricalSettings;
      paths: NativeHistoryPaths;
    }
  >();

  constructor(
    readonly environment: NodeJS.ProcessEnv,
    { retainDatabase = false }: { retainDatabase?: boolean } = {},
  ) {
    this.#state = new CodexStateReader(retainDatabase);
  }
  close(): void {
    this.#state.close();
    this.#historicalFields.clear();
    this.clearIndexedRefs();
  }
  home(): string {
    return codexSessionHome(this.environment);
  }
  databases(directory: string): string[] {
    try {
      return readdirSync(directory)
        .filter((name) => name.startsWith("state_") && name.endsWith(".sqlite"))
        .sort(compareUtf8)
        .map((name) => path.join(directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  stateIndexFiles(home: string): string[] {
    const current = this.databases(home);
    return current.length ? current : this.databases(path.join(home, "sqlite"));
  }
  #stateDatabases(home: string): string[] {
    const databases = this.stateIndexFiles(home);
    this.#state.keep(databases);
    return databases;
  }

  /** Cold restart helper, run by the native-read worker. No transcript or ownership evidence. */
  indexedRefHints(salt: string): Map<string, string> {
    const result = new Map<string, string>();
    for (const file of this.#stateDatabases(this.home())) {
      this.#state.read(file, 50, ({ sql }) => {
        if (!sql.rows("PRAGMA table_info(threads)").some(({ name }) => name === "id")) return;
        for (const { id } of sql.rows("SELECT id FROM threads LIMIT 20000")) {
          if (typeof id === "string") result.set(sessionIdentity(salt, "codex", id), id);
          if (result.size >= 20_000) break;
        }
      });
      if (result.size >= 20_000) break;
    }
    return result;
  }

  knownIndexedRef(id: string): string | undefined {
    return this.#indexedRefs.get(id);
  }

  clearIndexedRefs(): void {
    this.#indexedRefs.clear();
  }

  rememberIndexedRef(id: string, nativeRef: string): void {
    this.#indexedRefs.delete(id);
    this.#indexedRefs.set(id, nativeRef);
    if (this.#indexedRefs.size > 1_024)
      this.#indexedRefs.delete(this.#indexedRefs.keys().next().value!);
  }

  findIndexedRef(
    id: string,
    claimedRefs: () => readonly string[],
    matches: (nativeRef: string) => boolean,
  ): string | undefined {
    const known = this.knownIndexedRef(id);
    if (known && matches(known)) return known;
    const claims = claimedRefs();
    for (const ref of claims) {
      // Usually the persisted UUID or its upper/lowercase spelling identifies
      // the target without touching Codex's state directory.
      const match = [ref, ref.toLowerCase(), ref.toUpperCase()].find(matches);
      if (match) {
        this.rememberIndexedRef(id, match);
        return match;
      }
    }
    const ids = [...normalizedIds(claims)];
    if (!ids.length) return;
    for (const file of this.#stateDatabases(this.home())) {
      const found = this.#state.read(file, 50, (database) =>
        database
          .rows("SELECT id FROM threads", ids, true)
          .map(({ id: nativeRef }) => nativeRef)
          .find(
            (nativeRef): nativeRef is string => typeof nativeRef === "string" && matches(nativeRef),
          ),
      );
      if (found) {
        this.rememberIndexedRef(id, found);
        return found;
      }
    }
  }

  /** Reads only section metadata. A retained reader's data_version includes WAL-only commits. */
  pinSnapshot(): Map<string, ThreadPin> | undefined {
    const files = this.#stateDatabases(this.home()).sort((left, right) =>
      right.localeCompare(left, "en", { numeric: true }),
    );
    for (const file of files) {
      const pins = this.#state.read(file, 50, (database) => {
        const sql = database.sql;
        const version = sql.one("PRAGMA data_version")?.data_version;
        const cached = this.#pinSnapshots.get(sql);
        if (cached && cached.version === version) return cached.pins;
        const columns = new Set(sql.rows("PRAGMA table_info(threads)").map((row) => row.name));
        if (!columns.has("thread_section_id")) {
          this.#pinSnapshots.set(sql, { version });
          return;
        }
        if (!sql.one("SELECT id FROM thread_sections WHERE id=?", CODEX_PINNED_SECTION))
          throw new Error("session-pin-unavailable");
        const rows = sql.rows(
          `SELECT id,thread_section_id,${columns.has("cwd") ? "cwd" : "NULL AS cwd"},
                  ${columns.has("archived") ? "archived" : "0 AS archived"}
           FROM threads LIMIT ${MAX_PIN_THREADS + 1}`,
        );
        if (rows.length > MAX_PIN_THREADS) throw new Error("session-pin-unavailable");
        const result = new Map<string, ThreadPin>();
        for (const row of rows) {
          const id = typeof row.id === "string" && uuid(row.id) ? row.id : null;
          if (id)
            result.set(id, {
              pinned: row.thread_section_id === CODEX_PINNED_SECTION,
              available: !row.archived,
              cwd: typeof row.cwd === "string" ? row.cwd : null,
            });
        }
        this.#pinSnapshots.set(sql, { version, pins: result });
        return result;
      });
      if (pins) return pins;
    }
  }
  verifiedControlIds(nativeRefs: Iterable<string>): Set<string> {
    return new Set(
      this.#verifyIndexed(nativeRefs, [], (_row, transcript, id) =>
        verifiedCodexControlId(transcript, id) ? id : null,
      ).keys(),
    );
  }
  /** Ids with a state row, verified or not. Codex writes a new thread's row with its first message. */
  writtenThreadIds(nativeRefs: Iterable<string>): Set<string> {
    return new Set(this.#verifyIndexed(nativeRefs, [], (_row, _transcript, id) => id).keys());
  }
  /** Control uses the native creation directory even when an older resume changed SQLite cwd. */
  verifiedControlDirectories(
    nativeRefs: Iterable<string>,
  ): Map<string, { id: string; cwd: string }> {
    return this.#verifyIndexed(
      nativeRefs,
      [],
      (_row, transcript, id) => {
        const payload = headerPayload(transcript, 64 * 1024);
        const cwd = nonempty(payload?.cwd);
        return typeof payload?.id === "string" &&
          uuid(payload.id) === id &&
          cwd &&
          path.isAbsolute(cwd)
          ? { id, cwd }
          : null;
      },
      { consistent: (a, b) => pathIdentity(a.cwd) === pathIdentity(b.cwd) },
    );
  }
  /** Display ownership requires the indexed UUID and absolute cwd to match the native header. */
  verifiedIndexedIdentities(
    nativeRefs: Iterable<string>,
    rolloutHome?: string,
    onTranscript?: ListingSelection["onTranscript"],
    sameDirectory = (left: string, right: string) =>
      left === right || pathIdentity(left) === pathIdentity(right),
  ): Map<string, { id: string; cwd: string }> {
    return this.#verifyIndexed(
      nativeRefs,
      ["cwd"],
      (row, transcript, id) => {
        const payload = headerPayload(transcript, 64 * 1024),
          cwd = nonempty(payload?.cwd),
          indexedCwd = nonempty(row.cwd),
          headerId = nonempty(payload?.id);
        if (
          !headerId ||
          uuid(headerId) !== id ||
          !cwd ||
          !indexedCwd ||
          !path.isAbsolute(cwd) ||
          !path.isAbsolute(indexedCwd) ||
          !sameDirectory(cwd, indexedCwd)
        )
          return null;
        return { id, cwd };
      },
      {
        consistent: (a, b) => sameDirectory(a.cwd, b.cwd),
        rolloutHome,
        beforeTranscriptResolution: onTranscript,
        onTranscript,
      },
    );
  }

  /** Recheck the already resolved row by its exact primary key without waiting for a writer. */
  indexedHistoryRollout(nativeRef: string): string | undefined {
    const home = this.home();
    const id = uuid(nativeRef);
    // Listing replaces earlier rows with later rows for the same native ID.
    for (const file of this.#stateDatabases(home).reverse()) {
      let rows = this.#listingRows(file, { nativeRef }, undefined, 0);
      if (id && rows?.length === 0) rows = this.#listingRows(file, {}, [id], 0);
      if (rows === null) throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable);
      if (rows.length > 1) throw new Error("unverified-session-identity");
      const row = rows[0];
      if (!row) continue;
      const recorded = nonempty(row.k1);
      if (!recorded) throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable);
      return resolveRollout(path.isAbsolute(recorded) ? recorded : path.join(home, recorded));
    }
  }

  /** Use the same header evidence as controls, with I/O failures visible to history callers. */
  historyDirectory(nativeRef: string, transcript: string): string {
    let payload: ReturnType<typeof readHeaderPayload>;
    try {
      payload = readHeaderPayload(transcript, 64 * 1024);
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error instanceof Error &&
          "code" in error &&
          (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA" ||
            String(error.code).startsWith("ZSTD_error_")))
      )
        throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable, { cause: error });
      throw error;
    }
    const cwd = nonempty(payload?.cwd);
    if (
      !uuid(nativeRef) ||
      typeof payload?.id !== "string" ||
      uuid(payload.id) !== uuid(nativeRef) ||
      !cwd ||
      !path.isAbsolute(cwd)
    )
      throw new Error("unverified-session-identity");
    return cwd;
  }

  /** Read retained settings after the caller has resolved the indexed session. */
  historicalSettings(
    nativeRef: string,
    workspace: string,
    observe?: (proof: ReadDeliveryHistory) => void,
  ): CodexHistoricalSettings | undefined {
    const id = uuid(nativeRef);
    if (!id || !path.isAbsolute(workspace)) return;
    const directories = beginReadDeliveryDirectoryRelations();
    const home = this.home();
    const homeIdentity = pathIdentity(home);
    const index = observe && observeReadDeliveryHistoryIndex(home);
    const sources = new Map<string, ReadDeliveryExecutables[number]>();
    let sourceConflict = false;
    const observeTranscript =
      observe &&
      ((recorded: string, transcript: string) => {
        for (const entry of observeReadDeliveryExecutables(
          recorded.endsWith(".zst") ? [recorded] : [recorded, recorded + ".zst"],
        )) {
          const previous = sources.get(entry[0]);
          if (previous && previous[1] !== entry[1]) {
            sourceConflict = true;
            throw new Error("history-source-changed");
          }
          sources.set(entry[0], entry);
        }
        if (!sources.has(path.resolve(transcript))) throw new Error("history-source-unverified");
      });
    let rollout: ReadDeliveryHistory["rollout"];
    let displayDirectoriesMatch = true;
    try {
      const result = this.#verifyIndexed(
        [id],
        ["cwd", "model", "reasoning_effort"],
        (row, transcript) => {
          const indexedCwd = nonempty(row.cwd);
          if (!indexedCwd || !path.isAbsolute(indexedCwd)) return null;
          const indexed = directories.compare(
            "indexed-history-in-workspace",
            workspace,
            indexedCwd,
          );
          const file = pathIdentity(transcript);
          if (
            !indexed.matches ||
            !withinIdentity(file, homeIdentity) ||
            isReparseOrSymlink(transcript)
          )
            return null;
          const fd = regularOpen(file);
          try {
            const before = fstatSync(fd, { bigint: true });
            const identity = rolloutIdentity(before);
            const previous = this.#historicalFields.get(file);
            const cached =
              previous?.identity === identity && nativeHistoryPathsCurrent(previous.paths)
                ? previous
                : undefined;
            if (cached && cached.id !== id) return null;
            const source =
              cached ??
              (() => {
                const { value, paths } = captureNativeHistoryPaths(() => {
                  const header = openedHeaderPayload(fd, file, 64 * 1024);
                  const headerCwd = nonempty(header?.cwd);
                  if (
                    typeof header?.id !== "string" ||
                    uuid(header.id) !== id ||
                    !headerCwd ||
                    !path.isAbsolute(headerCwd)
                  )
                    return null;
                  const created = directories.compare(
                    "native-creation-in-index",
                    indexedCwd,
                    headerCwd,
                  );
                  if (!created.matches || created.right.state !== "directory") return null;
                  observeNativeHistoryPath(headerCwd);
                  const cwd = lexicalPathIdentity(created.right.canonical);
                  return {
                    cwd,
                    cwdEntry: headerCwd,
                    fields: readCodexHistoricalFields(fd, file, Number(before.size), cwd),
                  };
                });
                return value && { ...value, paths, identity, id };
              })();
            // Older resumes can broaden SQLite cwd; policy may use a narrower creation directory.
            if (!source) return null;
            const created = directories.compare(
              "native-creation-in-index",
              indexedCwd,
              source.cwdEntry,
            );
            if (
              !created.matches ||
              created.left.state !== "directory" ||
              created.right.state !== "directory" ||
              source.cwd !== lexicalPathIdentity(created.right.canonical)
            )
              return null;
            const { cwd, fields, paths } = source;
            displayDirectoriesMatch &&= cwd === lexicalPathIdentity(created.left.canonical);
            if (rolloutIdentity(lstatSync(file, { bigint: true })) !== identity) return null;
            this.#historicalFields.delete(file);
            if (this.#historicalFields.size >= 128)
              this.#historicalFields.delete(this.#historicalFields.keys().next().value!);
            this.#historicalFields.set(file, source);
            const delivery =
              observe &&
              observedReadDeliveryRollout(transcript, file, before, {
                nativeId: id,
                cwd,
                paths,
                policy: fields.nativePolicy ?? null,
              });
            const indexedModel = codexHistoricalSetting(row.model);
            const modelId = fields.modelId ?? indexedModel;
            const effort =
              fields.effort ??
              (indexedModel === modelId ? codexHistoricalSetting(row.reasoning_effort) : undefined);
            return {
              cwd,
              file,
              delivery,
              modelId,
              effort,
              usage: fields.usage,
              nativePolicy: fields.nativePolicy,
            };
          } finally {
            closeSync(fd);
          }
        },
        {
          consistent: (a, b) => a.cwd === b.cwd && a.file === b.file,
          busyTimeoutMs: 50,
          // The caller already verified the canonical ID. Keep this optional
          // read on the native primary-key index instead of scanning threads.
          caseInsensitive: false,
          beforeTranscriptResolution: observeTranscript,
          onTranscript: observeTranscript,
        },
      ).get(id);
      // An empty projection confirms a readable legacy rollout. Undefined means the
      // indexed source could not be verified, so its execution policy is unconfirmed.
      if (result) {
        const { modelId, effort, usage, nativePolicy } = result;
        rollout = result.delivery || undefined;
        return {
          ...(displayDirectoriesMatch && modelId ? { modelId } : {}),
          ...(displayDirectoriesMatch && effort ? { effort } : {}),
          ...(displayDirectoriesMatch && usage ? { usage: { ...usage } } : {}),
          ...(nativePolicy ? { nativePolicy: { ...nativePolicy } } : {}),
        };
      }
    } catch (error) {
      // A busy native database or changed file is not evidence of a historical value.
      if (observe && sources.size === 0) throw error;
    } finally {
      if (sourceConflict) throw new Error("history-source-changed");
      if (index) {
        // A verified selected rollout compares its effective policy instead of requiring a
        // byte-identical file. The alternate spelling still participates in path selection.
        const alternateFiles = [...sources.values()].filter(([file]) => file !== rollout?.entry);
        observe?.({
          index,
          alternateFiles,
          directoryRelations: directories.proof(),
          ...(rollout && { rollout }),
        });
      }
    }
  }

  #verifyIndexed<T>(
    nativeRefs: Iterable<string>,
    extraColumns: string[],
    verify: (row: Row, transcript: string, id: string) => T | null,
    displayProof?: {
      consistent: (a: T, b: T) => boolean;
      busyTimeoutMs?: number;
      caseInsensitive?: boolean;
      rolloutHome?: string;
      beforeTranscriptResolution?: (recorded: string, transcript: string) => void;
      onTranscript?: (recorded: string, transcript: string) => void;
    },
  ): Map<string, T> {
    const expected = normalizedIds(nativeRefs);
    if (!expected.size) return new Map();

    const home = this.home();
    const rolloutHome = displayProof?.rolloutHome ?? home;
    const caseInsensitive = !!displayProof && displayProof.caseInsensitive !== false;
    const verified = new Map<string, T>();
    const rejected = new Set<string>();
    for (const file of this.#stateDatabases(home)) {
      if (!displayProof && verified.size === expected.size) break;
      // Display proof must inspect every matching raw identity in every
      // database; another spelling cannot supply a missing or conflicting header.
      const pending = [...expected].filter((id) =>
        displayProof ? !rejected.has(id) : !verified.has(id),
      );
      if (!pending.length) break;
      const rows = this.#state.read(file, displayProof?.busyTimeoutMs ?? 5000, (database) => {
        const columns = new Set(
          database.sql.rows("PRAGMA table_info(threads)").map((row) => String(row.name)),
        );
        const required = ["id", "rollout_path", ...extraColumns];
        if (
          !columns.has("id") ||
          (!displayProof && !required.every((column) => columns.has(column)))
        )
          return [];
        const selected = required.map((column) =>
          columns.has(column) ? column : `NULL AS ${column}`,
        );
        return database.rows(`SELECT ${selected.join(",")} FROM threads`, pending, caseInsensitive);
      });
      for (const row of rows) {
        const id = uuid(String(row.id));
        if (!id || !expected.has(id) || rejected.has(id)) continue;
        if (displayProof && !nonempty(row.rollout_path)) {
          rejected.add(id);
          verified.delete(id);
          continue;
        }
        const rawPath = String(row.rollout_path);
        const recorded = path.isAbsolute(rawPath) ? rawPath : path.join(rolloutHome, rawPath);
        displayProof?.beforeTranscriptResolution?.(recorded, recorded);
        const transcript = resolveRollout(recorded);
        displayProof?.onTranscript?.(recorded, transcript);
        const identity = verify(row, transcript, id);
        const previous = verified.get(id);
        if (
          displayProof &&
          (identity === null ||
            (previous !== undefined && !displayProof.consistent(previous, identity)))
        ) {
          rejected.add(id);
          verified.delete(id);
        } else if (identity !== null) verified.set(id, identity);
      }
    }
    return verified;
  }
  #listingRows(file: string, selection: ListingSelection, ids?: readonly string[], timeout = 5000) {
    return this.#state.read(file, timeout, (database) => {
      const columns = new Set(
        database.sql.rows("PRAGMA table_info(threads)").map((row) => String(row.name)),
      );
      if (["id", "cwd", "rollout_path"].some((column) => !columns.has(column))) return null;
      const first = (names: string[], fallback = "NULL") =>
          names.find((name) => columns.has(name)) ?? fallback,
        titleColumns = ["name", "title", "preview"]
          .filter((name) => columns.has(name))
          .map((name) => `NULLIF(TRIM(${name}), '')`),
        title =
          titleColumns.length > 1
            ? `COALESCE(${titleColumns.join(",")})`
            : (titleColumns[0] ?? "NULL");
      const expressions = [
        "id",
        "rollout_path",
        "cwd",
        title,
        first(["created_at_ms", "created_at"]),
        first(["recency_at_ms", "updated_at_ms", "recency_at", "updated_at"]),
        first(["git_branch"]),
        first(["archived"], "0"),
        first(["source"]),
        first(["parent_thread_id"]),
        first(["forked_from_id"]),
        first(["thread_source"]),
        first(["agent_path"]),
        first(["agent_nickname"]),
        first(["project_id"]),
        first(["git_origin_url"]),
        first(["recency_at_ms", "recency_at"]),
      ];
      const query = `SELECT ${expressions.map((expression, index) => `${expression} AS k${index}`).join(",")} FROM threads`;
      return selection.nativeRef === undefined
        ? database.rows(query, ids, true)
        : database.sql.rows(`${query} WHERE id=?`, selection.nativeRef);
    });
  }

  *#listingBatches(
    databases: readonly string[],
    selection: ListingSelection,
    ids?: readonly string[],
  ) {
    for (const file of databases)
      yield this.#listingRows(file, selection, ids, selection.busyTimeoutMs);
  }

  /** Thread rows for catalog observation only. No rollout or cwd has been opened. */
  catalogThreadRows() {
    const identity = (file: string) => {
      const stat = statSync(file, { bigint: true });
      return [file, stat.dev, stat.ino, stat.birthtimeNs].join("\0");
    };
    const rows = new Map<string, Row>();
    const databases: string[] = [];
    let incomplete = false;
    for (const file of this.#stateDatabases(this.home())) {
      const before = identity(file);
      const batch = this.#listingRows(file, {}, undefined, 50);
      if (identity(file) !== before) throw new Error("codex-state-database-changed");
      databases.push(before);
      if (!batch) incomplete = true;
      else for (const row of batch) rows.set(String(row.k0), row);
    }
    return { rows, databases, incomplete };
  }

  /** Only the observation worker passes a slice of a freshly read native snapshot. */
  catalogThreadSources(rows: Iterable<Row>, ownership: CodexSessionOwnership) {
    return this.#listing(null, {}, rows, ownership).sessions;
  }

  list(workspace: string | null, selection: ListingSelection = {}) {
    return this.#listing(workspace, selection);
  }

  #listing(
    workspace: string | null,
    selection: ListingSelection,
    observedRows?: Iterable<Row>,
    observedOwnership?: CodexSessionOwnership,
  ) {
    const home = this.home();
    const sessions = new Map<string, NativeSessionSource>();
    const ids =
      selection.nativeRef === undefined && selection.nativeRefs !== undefined
        ? [...normalizedIds(selection.nativeRefs)]
        : undefined;
    if (ids?.length === 0) return { sessions: [], incomplete: false };
    const targeted =
      selection.nativeRef !== undefined || ids !== undefined || !!selection.matchesScope;
    const acrossScopes = ids !== undefined && workspace === null && !!selection.matchesScope;
    const ownership = observedOwnership ?? new CodexSessionOwnership(home, this.environment);
    const workspaceIdentity = workspace === null ? null : pathIdentity(workspace);
    const databases = observedRows ? [] : this.#stateDatabases(home);
    // A targeted ownership read needs a native source before it can attest no match.
    let incomplete = acrossScopes && databases.length === 0;
    const batches = observedRows ? [observedRows] : this.#listingBatches(databases, selection, ids);
    for (const rows of batches) {
      if (!rows) {
        incomplete = true;
        continue;
      }
      for (const row of rows) {
        // The cheap ID filter runs first; classification resolves paths on disk.
        const nativeRef = String(row.k0);
        if (selection.matches && !selection.matches(nativeRef)) continue;
        const parsed = sourceValue(row.k8),
          p = nonempty(row.k9),
          f = nonempty(row.k10);
        let m = metadata(parsed.source, row.k11, p, f, parsed.malformed),
          agentPath = nonempty(row.k12) ?? m.agent_path,
          nickname = nonempty(row.k13) ?? m.agent_nickname;
        // Child discovery filters on database columns before any path is resolved on disk.
        if (
          selection.parents &&
          (m.spawned_by_session_id
            ? !selection.parents.has(m.spawned_by_session_id)
            : m.origin !== "auxiliary")
        )
          continue;
        const cwd = String(row.k2);
        const collection = ownership.collection(nativeRef, cwd, row.k14, targeted && !acrossScopes);
        if (
          workspaceIdentity !== null &&
          (collection !== null ||
            !withinIdentity(
              targeted ? pathIdentity(cwd) : ownership.identity(cwd),
              workspaceIdentity,
            ))
        )
          continue;
        if (selection.collection && collection !== selection.collection) continue;
        if (selection.matchesScope && !selection.matchesScope(nativeRef, cwd, collection)) continue;
        let transcript = String(row.k1);
        if (!path.isAbsolute(transcript)) transcript = path.join(home, transcript);
        // An idle thread's rollout may only exist compressed.
        const recorded = transcript;
        selection.onTranscript?.(recorded, recorded);
        transcript = resolveRollout(recorded);
        if (recorded !== transcript) selection.onTranscript?.(recorded, transcript);
        const needsOrigin = !nonempty(row.k8),
          needsImportIdentity = m.origin === "execution",
          needsSpawned = !p && !m.spawned_by_session_id,
          needsForked = !f && !m.forked_from_session_id,
          needsDetails =
            m.origin === "auxiliary" && !agentPath && (!sessionTitle(row.k3) || !nickname);
        if (needsOrigin || needsImportIdentity || needsSpawned || needsForked || needsDetails) {
          const h = header(transcript);
          if (h) {
            const headerMetadata = h.metadata;
            if (
              needsOrigin &&
              ((headerMetadata.authoritative && !m.authoritative) || m.origin === "unknown")
            )
              m = {
                ...m,
                origin: headerMetadata.origin,
                authoritative: headerMetadata.authoritative,
              };
            // Historical imports used exec; the complete marker only changes display classification.
            if (
              m.origin === "execution" &&
              h.legacyImportIdentity?.id === nativeRef &&
              path.isAbsolute(cwd) &&
              pathIdentity(h.legacyImportIdentity.cwd) === pathIdentity(cwd)
            )
              m.origin = "interactive";
            if (needsSpawned) m.spawned_by_session_id = headerMetadata.spawned_by_session_id;
            if (needsForked) m.forked_from_session_id = headerMetadata.forked_from_session_id;
            agentPath ??= headerMetadata.agent_path;
            nickname ??= headerMetadata.agent_nickname;
          }
        }
        if (
          selection.parents &&
          (!m.spawned_by_session_id || !selection.parents.has(m.spawned_by_session_id))
        )
          continue;
        if (selection.limit !== undefined && sessions.size >= selection.limit) {
          incomplete = true;
          continue;
        }
        const title =
          sessionTitle(row.k3) ??
          (m.origin === "auxiliary"
            ? ((agentPath
                ? sessionTitle(
                    agentPath.replace(/\/+$/, "").split("/").at(-1) === "root"
                      ? null
                      : agentPath.replace(/\/+$/, "").split("/").at(-1),
                  )
                : null) ?? sessionTitle(nickname))
            : null);
        // A whole-scope lookup leaves raw IDs from different workspaces or
        // collections available to the caller's scope-specific selection.
        const key = acrossScopes ? JSON.stringify([nativeRef, cwd, collection]) : nativeRef;
        if (acrossScopes) sessions.delete(key);
        sessions.set(key, {
          collection,
          cwd,
          transcript,
          session: {
            native_ref: nativeRef,
            agent: "codex",
            title,
            origin: m.origin,
            spawned_by_session_id: m.spawned_by_session_id,
            forked_from_session_id: m.forked_from_session_id,
            created_at: integerTime(row.k4),
            updated_at: integerTime(selection.managedActivity?.(nativeRef) ? row.k16 : row.k5),
            message_count: null,
            git_branch: sessionTitle(row.k6),
            archived: Boolean(row.k7),
            sidechain: false,
            availability: readable(transcript) ? "readable" : "metadata-only",
            git_origin_url: nonempty(row.k15),
          },
        });
      }
    }
    return {
      sessions: [...sessions.values()].sort((a, b) =>
        compareUtf8(a.session.native_ref, b.session.native_ref),
      ),
      incomplete,
    };
  }
}

function normalizedIds(values: Iterable<string>): Set<string> {
  const ids = new Set<string>();
  for (const value of values) {
    const id = uuid(value);
    if (id) ids.add(id);
  }
  return ids;
}

function uuid(value: string): string | null {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null;
}

function verifiedCodexControlId(transcript: string, expectedId: string): boolean {
  const id = headerPayload(transcript, 64 * 1024)?.id;
  return typeof id === "string" && uuid(id) === expectedId;
}
