import {
  closeSync,
  fstatSync,
  lstatSync,
  readdirSync,
  readSync,
  statSync,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { fileTime } from "../../asset-scanner";
import {
  chargeClaudeTranscriptRead,
  claudeTranscriptReadCost,
  CLAUDE_FIRST_PAGE_BODY_BYTES,
  CLAUDE_OWNER_HEADER_BYTES,
} from "../../sessions/claude-read-scope";
import { claudeConfigFiles, resolveClaudeConfig } from "./claude-config";
import { isFile, readText, safeAncestors, within, withinLexical } from "../../files";
import { isProbeWorkspace, pathIdentity } from "../../paths";
import { jsonLines } from "../../jsonl";
import { SESSION_LOG_BLOCK_BYTES } from "../../session-log-reader";
import {
  isObservedClaudeTranscriptFile,
  observeClaudeTranscriptDescriptor,
  observeClaudeTranscriptOpening,
  openObservedClaudeTranscript,
  sampleClaudeTranscriptPath,
} from "../../sessions/claude-source-observation";
import { sessionTitle, type NativeSessionSource } from "../codex/codex-sessions";
import { isClaudeEcho } from "../../session-document-providers";
import type { NativeCatalogListing, NativeListing } from "../../sessions/history-provider";
import { timestamp } from "../../timestamps";
import { compareTimes, compareUtf8 } from "../../workspaces";
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function parseTime(value: unknown): string | null {
  if (typeof value === "string") return timestamp(value);
  if (typeof value === "number" && Number.isInteger(value)) {
    try {
      return timestamp(new Date(Math.abs(value) >= 1e10 ? value : value * 1000).toISOString());
    } catch {}
  }
  return null;
}
function earliest(a: string | null, b: string | null): string | null {
  return a && b ? (compareTimes(a, b) <= 0 ? a : b) : (a ?? b);
}
function latest(a: string | null, b: string | null): string | null {
  return a && b ? (compareTimes(a, b) >= 0 ? a : b) : (a ?? b);
}
function readable(file: string): boolean {
  let fd: number | undefined;
  try {
    const stat = sampleClaudeTranscriptPath(file, () => lstatSync(file, { bigint: true }));
    if (!stat.isFile()) return false;
    fd = openObservedClaudeTranscript(file);
    const opened = fstatSync(fd, { bigint: true });
    observeClaudeTranscriptDescriptor(file, opened);
    return opened.isFile();
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function scan(
  root: string,
  errors: string[],
  observeEntry?: (entry: Dirent, file: string) => void,
): string[] {
  const files: string[] = [];
  const visit = (directory: string, level: number) => {
    if (level > 3) return;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      errors.push(String(error));
      return;
    }
    for (const entry of entries) {
      const value = path.join(directory, entry.name);
      observeEntry?.(entry, value);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(value, level + 1);
      else if (entry.isFile()) files.push(value);
    }
  };
  visit(root, 1);
  return files;
}
function userTitle(row: Record<string, unknown>): string | null {
  if (row.type !== "user") return null;
  const message = record(row.message);
  if (!message || (message.role !== undefined && message.role !== "user")) return null;
  const titleText = (value: unknown) =>
    typeof value === "string" && !isClaudeEcho(value) ? sessionTitle(value) : null;
  if (typeof message.content === "string") return titleText(message.content);
  if (!Array.isArray(message.content)) return null;
  return sessionTitle(
    message.content
      .map((value) => {
        const block = record(value);
        return block?.type === "text" ? titleText(block.text) : null;
      })
      .filter((value) => value !== null)
      .join("\n"),
  );
}
const HEADER_BYTES = 2 * 1024 * 1024;
const HEADER_LINES = 256;
/** Claude appends renames and generated titles late, so the newest values live near the end. */
const TAIL_BYTES = 256 * 1024;
const RESERVE_OWNER_AND_BODY = CLAUDE_OWNER_HEADER_BYTES + SESSION_LOG_BLOCK_BYTES;
const EARLY_DIRECTORY_READ_BYTES =
  CLAUDE_FIRST_PAGE_BODY_BYTES - HEADER_BYTES - TAIL_BYTES - RESERVE_OWNER_AND_BODY;
const SCAN_CACHE_LIMIT = 4096;
/** Claude Code leaves these out of `/resume` and `--continue`: SDK and `-p` runs, and daemons. */
const PROGRAMMATIC_ENTRYPOINTS = new Set(["sdk-cli", "sdk-ts", "sdk-py"]);
const DAEMON_SESSION_KINDS = new Set(["daemon", "daemon-worker"]);
const LOOP_COMMAND = "<command-name>/loop</command-name>";
interface TranscriptScan {
  nativeRef: string;
  cwd: string | null;
  created: string | null;
  updated: string | null;
  branch: string | null;
  sidechain: boolean | null;
  /** The first record's launch surface decides, as in Claude Code; later resumes do not. */
  entrypoint: string | null;
  sessionKind: string | null;
  /** Whether the first prompt is `/loop`; null until the header reaches a prompt. */
  loop: boolean | null;
  customTitles: Map<string, string>;
  aiTitles: Map<string, string>;
  firstPrompts: Map<string, string>;
}
/** Mirrors Claude Code's session picker, which hides these from `/resume`. */
function programmatic(scan: TranscriptScan): boolean {
  return (
    (scan.entrypoint !== null && PROGRAMMATIC_ENTRYPOINTS.has(scan.entrypoint)) ||
    (scan.sessionKind !== null && DAEMON_SESSION_KINDS.has(scan.sessionKind)) ||
    scan.loop === true
  );
}
/** Claude Code reads the first prompt that is not metadata, a compaction or a tool result. */
function loopPrompt(row: Record<string, unknown>): boolean | null {
  if (row.type !== "user" || row.isMeta === true || row.isCompactSummary === true) return null;
  const message = record(row.message);
  if (!message) return null;
  const texts: string[] = [];
  if (typeof message.content === "string") texts.push(message.content);
  else if (Array.isArray(message.content))
    for (const value of message.content) {
      const block = record(value);
      if (block?.type === "tool_result") return null;
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
    }
  return texts.some((value) => value.includes(LOOP_COMMAND));
}
// These caches contain display metadata, never control or ownership evidence.
// File replacement and in-place writes must invalidate even if size/mtime match.
const fileVersion = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const scans = new Map<string, { version: string; scan: TranscriptScan }>();
type HistoryTimes = Map<string, { created: string | null; updated: string | null }>;
const histories = new Map<
  string,
  { version: string; nativeRefs: Set<string>; times: HistoryTimes }
>();
function historyTimes(file: string, nativeRefs: Iterable<string>): HistoryTimes {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("History must be a regular file");
  const version = fileVersion(stat),
    refs = new Set(nativeRefs),
    cached = histories.get(file);
  if (
    cached?.version === version &&
    cached.nativeRefs.size === refs.size &&
    [...refs].every((ref) => cached.nativeRefs.has(ref))
  )
    return cached.times;
  const times: HistoryTimes = new Map();
  for (const { value } of jsonLines(file, { bytes: 256 * 1024 * 1024, rejectOversized: true })) {
    const row = record(value);
    if (!row || typeof row.sessionId !== "string" || !refs.has(row.sessionId)) continue;
    const previous = times.get(row.sessionId),
      at = parseTime(row.timestamp);
    times.set(row.sessionId, {
      created: earliest(previous?.created ?? null, at),
      updated: latest(previous?.updated ?? null, at),
    });
  }
  histories.delete(file);
  if (refs.size <= SCAN_CACHE_LIMIT && fileVersion(lstatSync(file, { bigint: true })) === version) {
    histories.set(file, { version, nativeRefs: refs, times });
    if (histories.size > 16) histories.delete(histories.keys().next().value as string);
  }
  return times;
}
/** A title names a session; it is not evidence for changing the transcript's identity. */
function noteTitle(
  row: Record<string, unknown>,
  customTitles: Map<string, string>,
  aiTitles: Map<string, string>,
) {
  const internal = row.isMeta === true || row.isCompactSummary === true || row.isSidechain === true;
  const custom = row.type === "custom-title";
  const id = text(row.sessionId),
    title = sessionTitle(custom ? row.customTitle : row.aiTitle);
  if (!internal && id && title) (custom ? customTitles : aiTitles).set(id, title);
}
/** Reads at most TAIL_BYTES from the end; the first (possibly partial) line is dropped. */
function tailLines(
  file: string,
  onRead: ((bytes: number) => void) | undefined,
  onOpen: (stat: BigIntStats) => void,
  onShortRead: () => void,
): string[] {
  const fd = openObservedClaudeTranscript(file);
  try {
    const metadata = fstatSync(fd, { bigint: true });
    observeClaudeTranscriptDescriptor(file, metadata);
    onOpen(metadata);
    const size = Number(metadata.size);
    if (!metadata.isFile() || size === 0) return [];
    const start = Math.max(0, size - TAIL_BYTES),
      buffer = Buffer.allocUnsafe(size - start);
    const observe = start === 0 ? observeClaudeTranscriptOpening(file, metadata) : undefined;
    let filled = 0;
    while (filled < buffer.length) {
      const count = readSync(fd, buffer, filled, buffer.length - filled, start + filled);
      observe?.(start + filled, buffer.subarray(filled, filled + count));
      onRead?.(count);
      if (!count) {
        onShortRead();
        break;
      }
      filled += count;
    }
    let from = 0;
    if (start > 0) {
      const newline = buffer.subarray(0, filled).indexOf(10);
      if (newline < 0) return [];
      from = newline + 1;
    }
    return buffer.subarray(from, filled).toString("utf8").split("\n");
  } finally {
    closeSync(fd);
  }
}
function tailTitles(
  lines: string[],
  customTitles: Map<string, string>,
  aiTitles: Map<string, string>,
) {
  for (const line of lines) {
    if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
    try {
      const row = record(JSON.parse(line));
      if (row && (row.type === "custom-title" || row.type === "ai-title"))
        noteTitle(row, customTitles, aiTitles);
    } catch {}
  }
}
/** Claude Code falls back to the newest entrypoint when the header has none. */
function tailEntrypoint(lines: string[]): string | null {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (!line.includes('"entrypoint"')) continue;
    try {
      const value = text(record(JSON.parse(line))?.entrypoint);
      if (value !== null) return value;
    } catch {}
  }
  return null;
}
function scanTranscript(file: string): TranscriptScan;
function scanTranscript(file: string, workspace: string): TranscriptScan | undefined;
function scanTranscript(file: string, workspace?: string): TranscriptScan | undefined {
  const samplePath = () =>
    sampleClaudeTranscriptPath(file, () => lstatSync(file, { bigint: true }));
  const cost = claudeTranscriptReadCost(file);
  const unstable = () => {
    if (cost) cost.directory = { state: "unstable" };
    return new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
  };
  const stat = samplePath();
  if (!stat.isFile()) throw new Error("Transcript must be a regular file");
  const version = fileVersion(stat);
  if (
    cost?.directory?.state === "unstable" ||
    (cost?.directory?.state === "complete" && cost.directory.version !== version)
  )
    throw unstable();
  // An early refusal carries no parsed data into the complete listing.
  const cached = scans.get(file);
  if (cached?.version === version) return cached.scan;
  const onRead = chargeClaudeTranscriptRead(file);
  const headerBytes = onRead
    ? Math.min(
        HEADER_BYTES,
        CLAUDE_FIRST_PAGE_BODY_BYTES - (cost?.bytes ?? 0) - TAIL_BYTES - RESERVE_OWNER_AND_BODY,
      )
    : HEADER_BYTES;
  if (headerBytes <= 0) throw unstable();
  const target = onRead ? workspace : undefined;
  const candidateLimit = EARLY_DIRECTORY_READ_BYTES - (cost?.bytes ?? 0);
  const stopCandidate = () => {
    if (cost) cost.directory = { state: "early", version };
    return undefined;
  };
  let complete = true;
  const opened = (metadata: BigIntStats) => {
    complete &&= fileVersion(metadata) === version;
  };
  const shortRead = () => {
    complete = false;
  };
  let scannedHeader = 0;
  let candidateExhausted = false;
  const scan: TranscriptScan = {
    nativeRef: path.basename(file, ".jsonl"),
    cwd: null,
    created: null,
    updated: fileTime(file, stat.mtimeNs),
    branch: null,
    sidechain: null,
    entrypoint: null,
    sessionKind: null,
    loop: null,
    customTitles: new Map(),
    aiTitles: new Map(),
    firstPrompts: new Map(),
  };
  // Claude Code reads the session kind from the first message record, else from any record.
  let messageKind = false;
  for (const { value } of jsonLines(file, {
    bytes: headerBytes,
    lines: HEADER_LINES,
    observeTranscript: true,
    onOpen: opened,
    // A candidate without workspace evidence can leave enough room for a fresh complete scan.
    readLimit:
      target === undefined
        ? undefined
        : () => {
            if (scan.cwd !== null) return Infinity;
            const remaining = candidateLimit - scannedHeader;
            if (remaining <= 0) candidateExhausted = true;
            return remaining;
          },
    onRead: (bytes) => {
      scannedHeader += bytes;
      onRead?.(bytes);
      if (!bytes) shortRead();
    },
  })) {
    const row = record(value);
    if (!row) continue;
    scan.entrypoint ??= text(row.entrypoint);
    if (!messageKind && "parentUuid" in row) {
      messageKind = true;
      scan.sessionKind = text(row.sessionKind);
    } else if (!messageKind) scan.sessionKind ??= text(row.sessionKind);
    if (scan.loop === null) scan.loop = loopPrompt(row);
    const internal =
      row.isMeta === true || row.isCompactSummary === true || row.isSidechain === true;
    if (row.type === "custom-title" || row.type === "ai-title") {
      noteTitle(row, scan.customTitles, scan.aiTitles);
      continue;
    }
    scan.nativeRef = text(row.sessionId) ?? scan.nativeRef;
    if (scan.cwd === null) {
      scan.cwd = text("cwd" in row ? row.cwd : row.projectPath);
      // Subsequent rows cannot change this directory witness. A possible
      // match still needs the entire opening and tail windows.
      if (target !== undefined && scan.cwd !== null && !within(scan.cwd, target)) {
        return stopCandidate();
      }
    }
    scan.branch ??= text(row.gitBranch);
    if (scan.sidechain === null && ["user", "assistant"].includes(String(row.type)))
      scan.sidechain = typeof row.isSidechain === "boolean" ? row.isSidechain : false;
    const at = parseTime(row.timestamp);
    scan.created = earliest(scan.created, at);
    scan.updated = latest(scan.updated, at);
    if (!internal && !scan.firstPrompts.has(scan.nativeRef)) {
      const title = userTitle(row);
      if (title) scan.firstPrompts.set(scan.nativeRef, title);
    }
  }
  if (candidateExhausted) return stopCandidate();
  if (
    headerBytes < HEADER_BYTES &&
    scannedHeader === headerBytes &&
    BigInt(headerBytes) < stat.size
  )
    throw unstable();
  // Tail records are newer than anything in the header, so they overwrite it.
  try {
    const tail = tailLines(file, onRead, opened, shortRead);
    tailTitles(tail, scan.customTitles, scan.aiTitles);
    scan.entrypoint ??= tailEntrypoint(tail);
    const finalVersion = fileVersion(samplePath());
    if (!complete || finalVersion !== version) {
      if (cost) throw unstable();
      return scan;
    }
  } catch (error) {
    if (cost) cost.directory = { state: "unstable" };
    throw error;
  }
  if (cost) cost.directory = { state: "complete", version };
  scans.delete(file);
  scans.set(file, { version, scan });
  if (scans.size > SCAN_CACHE_LIMIT) scans.delete(scans.keys().next().value as string);
  return scan;
}
/** Explicit titles first (user set, then generated); the caller chooses the fallbacks. */
function explicitTitle(scan: TranscriptScan): string | null {
  return scan.customTitles.get(scan.nativeRef) ?? scan.aiTitles.get(scan.nativeRef) ?? null;
}
function transcriptHeader(
  file: string,
  probeWorkspace = isProbeWorkspace,
  scan = scanTranscript(file),
): NativeSessionSource | null {
  const { nativeRef, cwd, sidechain } = scan;
  if (cwd === null || probeWorkspace(cwd)) return null;
  return {
    cwd,
    transcript: file,
    session: {
      native_ref: nativeRef,
      agent: "claude-code",
      title: sidechain ? null : (explicitTitle(scan) ?? scan.firstPrompts.get(nativeRef) ?? null),
      origin: sidechain
        ? "auxiliary"
        : programmatic(scan)
          ? "execution"
          : sidechain === null
            ? "unknown"
            : "interactive",
      created_at: scan.created,
      updated_at: scan.updated,
      message_count: null,
      git_branch: sessionTitle(scan.branch),
      archived: false,
      sidechain: sidechain ?? false,
      availability: readable(file) ? "readable" : "metadata-only",
      spawned_by_session_id: null,
      forked_from_session_id: null,
    },
  };
}
const indexes = new Map<string, { version: string; entries: unknown[] }>();

function indexEntries(file: string): unknown[] {
  const stat = lstatSync(file, { bigint: true });
  const version = fileVersion(stat);
  const cached = indexes.get(file);
  if (cached?.version === version) return cached.entries;
  const document = record(JSON.parse(readText(file, 16 * 1024 * 1024)));
  if (document?.version !== 1)
    throw new Error(`Unsupported Claude session index version in ${file}`);
  const entries = Array.isArray(document.entries) ? document.entries : [];
  indexes.delete(file);
  // Retain the common small indexes used repeatedly by exact-file reads.
  if (stat.size <= 512n * 1024n && fileVersion(lstatSync(file, { bigint: true })) === version)
    indexes.set(file, { version, entries });
  if (indexes.size > 8) indexes.delete(indexes.keys().next().value!);
  return entries;
}

function indexedSession(
  value: unknown,
  index: string,
  probeWorkspace: (cwd: string) => boolean,
  verifiedTranscript?: string,
): NativeSessionSource | null {
  const row = record(value);
  if (!row) return null;
  const cwd = text(row.projectPath),
    nativeRef = text(row.sessionId);
  if (cwd === null || nativeRef === null || probeWorkspace(cwd)) return null;
  const transcript =
      verifiedTranscript ??
      text(row.fullPath) ??
      path.join(path.dirname(index), `${nativeRef}.jsonl`),
    sidechain = typeof row.isSidechain === "boolean" ? row.isSidechain : false;
  const summary = text(row.summary),
    message_count =
      typeof row.messageCount === "number" &&
      Number.isInteger(row.messageCount) &&
      row.messageCount >= 0
        ? row.messageCount
        : null;
  return {
    cwd,
    transcript,
    session: {
      native_ref: nativeRef,
      agent: "claude-code",
      title: sessionTitle(summary?.trim() ? summary : row.firstPrompt),
      origin: sidechain ? "auxiliary" : "interactive",
      created_at: parseTime(row.created),
      updated_at: parseTime("modified" in row ? row.modified : row.fileMtime),
      message_count,
      git_branch: sessionTitle(row.gitBranch),
      archived: false,
      sidechain,
      availability: readable(transcript) ? "readable" : "metadata-only",
      spawned_by_session_id: null,
      forked_from_session_id: null,
    },
  };
}

/** A notification names a candidate file, never proof of its workspace or session identity. */
function catalogTranscript(
  file: string,
  projects: string,
  index: string,
  readProjectIndex: () => Map<string, unknown> | null,
): NativeListing {
  if (
    !path.isAbsolute(file) ||
    path.extname(file) !== ".jsonl" ||
    !withinLexical(file, projects) ||
    !safeAncestors(file, projects)
  )
    return { sessions: [], incomplete: true };
  try {
    const metadata = lstatSync(file, { throwIfNoEntry: false });
    if (!metadata) return { sessions: [], incomplete: false };
    if (!metadata.isFile() || metadata.size === 0) return { sessions: [], incomplete: true };
    const scan = scanTranscript(file);
    if (scan.nativeRef !== path.basename(file, ".jsonl") || !safeAncestors(file, projects))
      return { sessions: [], incomplete: true };
    const source = transcriptHeader(file, isProbeWorkspace, scan);
    if (!source?.cwd || !path.isAbsolute(source.cwd)) return { sessions: [], incomplete: true };
    if (safeAncestors(index, projects)) {
      const entries = readProjectIndex();
      if (!entries) {
        return {
          sessions: [],
          incomplete: true,
          issues: [{ scope: "workspace", cwd: source.cwd, code: REMOTE_ERROR_CODES.sourcePartial }],
        };
      }
      const cached = indexedSession(entries.get(scan.nativeRef), index, isProbeWorkspace, file);
      if (cached?.cwd && pathIdentity(cached.cwd) === pathIdentity(source.cwd)) {
        const session = cached.session;
        session.updated_at = latest(session.updated_at, source.session.updated_at);
        if (!session.sidechain) {
          session.title = explicitTitle(scan) ?? session.title ?? source.session.title;
          if (programmatic(scan)) session.origin = "execution";
        }
        return { sessions: [{ ...session, cwd: source.cwd }], incomplete: false };
      }
    }
    return { sessions: [{ ...source.session, cwd: source.cwd }], incomplete: false };
  } catch {
    // A replaced or incompletely written file cannot prove removal.
    return { sessions: [], incomplete: true };
  }
}

function projectIndexEntries(
  file: string,
  wanted: ReadonlySet<string>,
): Map<string, unknown> | null {
  const matched = new Map<string, unknown>();
  try {
    for (const entry of indexEntries(file)) {
      const ref = text(record(entry)?.sessionId);
      if (ref !== null && wanted.has(ref)) matched.set(ref, entry);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  return matched;
}

export function catalogClaudeTranscripts(
  projects: string,
  files: readonly string[],
): NativeCatalogListing {
  const groups = new Map<string, number[]>();
  files.forEach((file, position) => {
    const index = path.join(path.dirname(file), "sessions-index.json");
    const group = groups.get(index);
    if (group) group.push(position);
    else groups.set(index, [position]);
  });
  const listings: NativeListing[] = [];
  for (const [index, group] of groups) {
    // Keep a snapshot for this index only until its transcripts have been reconciled.
    const wanted = new Set(group.map((position) => path.basename(files[position]!, ".jsonl")));
    let entries: Map<string, unknown> | null | undefined;
    const readProjectIndex = () =>
      entries === undefined ? (entries = projectIndexEntries(index, wanted)) : entries;
    for (const position of group)
      listings[position] = catalogTranscript(files[position]!, projects, index, readProjectIndex);
  }
  return {
    sessions: listings.flatMap(({ sessions }) => sessions),
    incomplete: listings.some(({ incomplete }) => incomplete),
    retainUnobservedTitles: true,
    nativeRefs: files.flatMap((file, position) =>
      listings[position]!.incomplete ? [] : [path.basename(file, ".jsonl")],
    ),
    issues: listings.flatMap(({ issues }) => issues ?? []),
  };
}

export class ClaudeSessions {
  constructor(readonly environment: NodeJS.ProcessEnv) {}
  #config() {
    return resolveClaudeConfig(this.environment, homedir());
  }
  home() {
    return this.#config().dir;
  }
  projects() {
    return claudeConfigFiles(this.#config()).projects;
  }
  /** Find a single filename without reading other transcripts or display times. */
  targetedSource(
    id: string | ((nativeRef: string) => boolean),
    workspace: string | null,
  ): NativeSessionSource | undefined {
    const matches = typeof id === "string" ? (nativeRef: string) => nativeRef === id : id;
    const errors: string[] = [];
    const paths = scan(this.projects(), errors).filter((file) => {
      if (path.extname(file).toLowerCase() !== ".jsonl") return false;
      const name = path.basename(file).slice(0, -6);
      if (!/^[0-9a-f-]{36}$/i.test(name)) return false;
      return typeof id === "string" ? name.toLowerCase() === id.toLowerCase() : matches(name);
    });
    if (errors.length || paths.length !== 1) return;
    try {
      const file = paths[0]!;
      const scan = workspace === null ? scanTranscript(file) : scanTranscript(file, workspace);
      if (!scan) return;
      const source = transcriptHeader(file, isProbeWorkspace, scan);
      if (
        source &&
        matches(source.session.native_ref) &&
        (workspace === null || within(source.cwd, workspace))
      )
        return source;
    } catch {
      // An incomplete or surprising match uses the existing complete listing.
    }
  }

  list(workspace: string | null, pendingNativeId?: string) {
    // Many sessions share a cwd. Retain probe checks only within this scan so
    // adding or removing the marker is visible on the next request.
    const probes = new Map<string, boolean>();
    const membership = new Map<string, boolean>();
    const probeWorkspace = (cwd: string) => {
      let result = probes.get(cwd);
      if (result === undefined) {
        result = isProbeWorkspace(cwd);
        probes.set(cwd, result);
      }
      return result;
    };
    const belongs = (cwd: string) => {
      let result = membership.get(cwd);
      if (result === undefined) {
        result = workspace === null || within(cwd, workspace);
        membership.set(cwd, result);
      }
      return result;
    };
    const files = claudeConfigFiles(this.#config()),
      projects = files.projects,
      errors: string[] = [],
      sessions = new Map<string, NativeSessionSource>();
    let paths: string[] = [];
    let hasTranscriptCandidate = false;
    const expectedFile = pendingNativeId && `${pendingNativeId.toLowerCase()}.jsonl`;
    try {
      if (!statSync(projects).isDirectory())
        throw new Error("Claude projects path is not a directory");
      paths = scan(
        projects,
        errors,
        expectedFile
          ? (entry, file) => {
              if (entry.name.toLowerCase() !== expectedFile) return;
              const metadata = sampleClaudeTranscriptPath(file, () =>
                lstatSync(file, { bigint: true, throwIfNoEntry: false }),
              );
              // Seen during the CLI's first append: a zero-byte regular file still has no history.
              if (metadata && (!metadata.isFile() || metadata.size !== 0n))
                hasTranscriptCandidate = true;
            }
          : undefined,
      );
    } catch (error) {
      // An absent installation is a complete empty source. Unreadable or
      // malformed source roots cannot prove that previously indexed rows vanished.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(String(error));
    }
    for (const index of paths.filter((file) => path.basename(file) === "sessions-index.json")) {
      try {
        for (const entry of indexEntries(index)) {
          const source = indexedSession(entry, index, probeWorkspace);
          if (source) sessions.set(source.session.native_ref, source);
        }
      } catch (error) {
        errors.push(String(error));
      }
    }
    const update = (session: NativeSessionSource, file: string) => {
      session.transcript = file;
      try {
        const stat = sampleClaudeTranscriptPath(file, () => statSync(file, { bigint: true }));
        session.session.updated_at = latest(
          session.session.updated_at,
          fileTime(file, stat.mtimeNs),
        );
      } catch {
        // Keep the indexed display time when the current timestamp is unavailable.
      }
      session.session.availability = readable(file) ? "readable" : "metadata-only";
      if (!session.session.sidechain) {
        try {
          // custom-title and ai-title outrank the indexed title; the index and first prompt fill in.
          const scan = scanTranscript(file);
          if (scan.nativeRef === session.session.native_ref) {
            session.session.title =
              explicitTitle(scan) ??
              session.session.title ??
              scan.firstPrompts.get(scan.nativeRef) ??
              null;
            // The index carries no launch surface; the transcript's first record does.
            if (programmatic(scan)) session.session.origin = "execution";
          }
        } catch (error) {
          errors.push(String(error));
        }
      }
    };
    for (const file of paths.filter((file) => path.extname(file) === ".jsonl")) {
      const indexed = sessions.get(path.basename(file, ".jsonl"));
      if (indexed) {
        update(indexed, file);
        continue;
      }
      try {
        const session = transcriptHeader(file, probeWorkspace);
        if (!session) continue;
        const previous = sessions.get(session.session.native_ref);
        if (previous) update(previous, file);
        else sessions.set(session.session.native_ref, session);
      } catch (error) {
        errors.push(String(error));
      }
    }
    const history = files.history;
    if (isFile(history)) {
      try {
        for (const [nativeRef, times] of historyTimes(history, sessions.keys())) {
          const session = sessions.get(nativeRef);
          if (session) {
            session.session.created_at = earliest(session.session.created_at, times.created);
            session.session.updated_at = latest(session.session.updated_at, times.updated);
          }
        }
      } catch (error) {
        errors.push(String(error));
      }
    }
    if (!sessions.size && errors.length) throw new Error(errors.join("; "));
    return {
      sessions: [...sessions.entries()]
        .sort(([a], [b]) => compareUtf8(a, b))
        .map(([, value]) => value)
        .filter(
          (value) =>
            isObservedClaudeTranscriptFile(value.transcript) &&
            !probeWorkspace(value.cwd) &&
            belongs(value.cwd),
        ),
      incomplete: errors.length > 0,
      ...(expectedFile ? { hasTranscriptCandidate } : {}),
    };
  }
}
