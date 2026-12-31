import { randomUUID } from "node:crypto";
import {
  accessSync,
  type BigIntStats,
  type Stats,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { canonicalize, lexicalPathIdentity, pathIdentity } from "../../paths";
import { restrictRemotePath } from "../../remote-tls";
import type { ManagedAttributionChange } from "../../scope-versions";
import { uuidPattern } from "./claude-quit-evidence";
import {
  validClaudeReconcileFailure,
  type ClaudeReconcileFailure,
} from "./claude-reconciliation-state";

export type ClaudeRecord = {
  version: 1;
  id: string;
  workspaceId: string;
  workspace: string;
  registeredWorkspace: string | null;
  home: string;
  nativeId: string;
  title: string;
  createdAt: string;
  adopted: boolean;
  terminalHandover?: true;
  terminalHandoverLeaseId?: string;
  terminalHandoverInstanceId?: string;
  terminalHandoverAt?: string;
  // Values from a newer writer stay readable but cannot establish current ownership.
  terminalReturn?: unknown;
  terminalHandoverTranscript?: string;
  terminalAutoAdoptedAt?: string;
  released: boolean;
  fresh: boolean;
  fingerprint: string | null;
  snapshot: Record<string, unknown>;
  reconcileFailure?: ClaudeReconcileFailure;
  writerCleanup?: unknown;
  // Compatibility: Older hosts ignore the catalog-only dismissal marker.
  catalogDismissed?: true;
  completedRequests: string[];
  forkSourceNativeId?: string;
  forkCutoff?: string;
  nativeTitle?: string;
};

export type ClaudeAdoptionTarget = Pick<
  ClaudeRecord,
  "workspaceId" | "workspace" | "nativeId" | "fingerprint" | "terminalHandoverTranscript"
>;

export function claudeAdoptedRecord(
  id: string,
  existing: ClaudeRecord | null,
  target: ClaudeAdoptionTarget,
  revision: number,
  source: {
    registeredWorkspace: () => string;
    home: () => string;
    nativeTitle: () => string | null | undefined;
  },
): ClaudeRecord {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("stale-Claude-revision");
  const namedCreate = existing && !existing.adopted && existing.title !== "Claude Code";
  // Preserve extensions while retiring metadata that described the previous execution owner.
  const preserved = { ...existing };
  delete preserved.terminalReturn;
  delete preserved.reconcileFailure;
  delete preserved.writerCleanup;
  delete preserved.nativeTitle;
  delete preserved.catalogDismissed;
  return {
    ...preserved,
    version: 1,
    id,
    workspaceId: target.workspaceId,
    workspace: target.workspace,
    nativeId: target.nativeId,
    fingerprint: target.fingerprint,
    registeredWorkspace: source.registeredWorkspace(),
    home: source.home(),
    title:
      existing && (existing.forkSourceNativeId || namedCreate)
        ? existing.title
        : (source.nativeTitle() ?? existing?.title ?? "Claude Code"),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    adopted: existing?.adopted ?? true,
    released: false,
    fresh: existing?.fresh ?? false,
    ...(existing?.terminalHandover ? { terminalHandover: true } : {}),
    terminalHandoverLeaseId: existing?.terminalHandoverLeaseId,
    terminalHandoverInstanceId: existing?.terminalHandoverInstanceId,
    terminalHandoverAt: existing?.terminalHandoverAt,
    terminalHandoverTranscript: target.terminalHandoverTranscript,
    ...(existing?.terminalAutoAdoptedAt
      ? { terminalAutoAdoptedAt: existing.terminalAutoAdoptedAt }
      : {}),
    ...(existing?.forkSourceNativeId
      ? { forkSourceNativeId: existing.forkSourceNativeId, forkCutoff: existing.forkCutoff }
      : {}),
    completedRequests: existing?.completedRequests ?? [],
    snapshot: {
      ...existing?.snapshot,
      status: "idle",
      revision,
      turnId: null,
      sendEnabled: true,
      stopEnabled: false,
      approvals: [],
      questions: [],
      streamText: "",
    },
  };
}

export function validateClaudeRecordLocation(
  record: ClaudeRecord,
  registeredWorkspace: string,
  configHome: () => string,
): void {
  const root = canonicalize(registeredWorkspace);
  const expected = record.registeredWorkspace ?? record.workspace;
  if (pathIdentity(root) !== pathIdentity(canonicalize(expected)))
    throw new Error("session-workspace-mismatch");
  const actual = pathIdentity(canonicalize(record.workspace));
  const registered = pathIdentity(root);
  const relative = path.relative(registered, actual);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error("session-workspace-mismatch");
  const home = lexicalPathIdentity(configHome());
  // Direct records capture the canonical location, even before Claude creates the directory.
  // Forks inherit the source record's home. Resolve it only while that entry still exists.
  const recordedHome =
    record.forkSourceNativeId && lstatSync(record.home, { throwIfNoEntry: false })
      ? canonicalize(record.home)
      : record.home;
  if (home !== lexicalPathIdentity(recordedHome)) throw new Error("claude-home-changed");
}

export function claudeRecordScope(record: ClaudeRecord | null) {
  return (
    record && {
      agent: "claude-code",
      workspace_id: record.workspaceId,
      nativeId: record.nativeId,
      independent: !record.released || !record.adopted,
    }
  );
}

type SavedRecord = { bytes: Buffer; file: BigIntStats; directory: string };
const savedRecords = new Map<string, SavedRecord>();
const SAVED_RECORD_BUDGET = 8 * 1024 * 1024;
let savedRecordBytes = 0;

function forgetSavedRecord(target: string): SavedRecord | undefined {
  const saved = savedRecords.get(target);
  if (saved) {
    savedRecords.delete(target);
    savedRecordBytes -= saved.bytes.length;
  }
  return saved;
}

function rememberSavedRecord(target: string, saved: SavedRecord): void {
  forgetSavedRecord(target);
  while (savedRecordBytes + saved.bytes.length > SAVED_RECORD_BUDGET || savedRecords.size >= 64)
    forgetSavedRecord(savedRecords.keys().next().value!);
  savedRecords.set(target, saved);
  savedRecordBytes += saved.bytes.length;
}

function identityAndPermissions(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.uid, info.gid].join(":");
}

function sameSavedFile(actual: BigIntStats, saved: BigIntStats): boolean {
  return (
    actual.isFile() &&
    actual.dev === saved.dev &&
    actual.ino === saved.ino &&
    actual.size === saved.size &&
    actual.mtimeNs === saved.mtimeNs &&
    actual.mode === saved.mode &&
    actual.uid === saved.uid &&
    actual.gid === saved.gid
  );
}

function writableDirectory(directory: string): string | undefined {
  try {
    const info = lstatSync(directory, { bigint: true });
    if (!info.isDirectory()) return;
    accessSync(directory, constants.W_OK | constants.X_OK);
    return identityAndPermissions(info);
  } catch {
    return undefined;
  }
}

function savedBytesStillMatch(target: string, current: BigIntStats, saved: SavedRecord): boolean {
  if (!sameSavedFile(current, saved.file)) return false;
  if (current.ctimeNs === saved.file.ctimeNs) return true;
  // Reading a record reapplies its mode, which can advance ctime with no content change.
  // Check the actual bytes before treating that as a repeat write.
  try {
    const fd = openSync(
      target,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!sameSavedFile(before, current) || before.ctimeNs !== current.ctimeNs) return false;
      const bytes = Buffer.allocUnsafe(saved.bytes.length + 1);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      if (count !== saved.bytes.length || !bytes.subarray(0, count).equals(saved.bytes))
        return false;
      const after = lstatSync(target, { bigint: true });
      return sameSavedFile(after, before) && after.ctimeNs === before.ctimeNs;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

const persistedCommandNames = new Set([
  "bash",
  "bun",
  "cargo",
  "cat",
  "curl",
  "docker",
  "find",
  "git",
  "go",
  "make",
  "node",
  "npm",
  "npx",
  "pnpm",
  "printf",
  "python",
  "python3",
  "rg",
  "sh",
  "sleep",
  "ssh",
  "tail",
  "uv",
  "wget",
  "yarn",
  "zsh",
]);

function sanitizeBackgroundCommandTitles(record: ClaudeRecord): ClaudeRecord {
  const tasks = record.snapshot.backgroundTasks;
  if (!Array.isArray(tasks)) return record;
  let changed = false;
  const backgroundTasks = (tasks as unknown[]).map((task) => {
    if (!task || typeof task !== "object" || !("commandTitle" in task)) return task;
    const { commandTitle, ...rest } = task as Record<string, unknown>;
    const clause = typeof commandTitle === "string" ? commandTitle.trim() : "";
    const name = /^([a-z0-9-]+)(?=$|[\s;|&<>])/u.exec(clause)?.[1];
    // Shell arguments can contain arbitrary paths or credentials, even without a flag.
    const title =
      rest.kind === "command" && name && persistedCommandNames.has(name)
        ? clause === name
          ? name
          : `${name} …`
        : undefined;
    if (title !== undefined && title === commandTitle) return task;
    changed = true;
    return title === undefined ? rest : { ...rest, commandTitle: title };
  });
  return changed ? { ...record, snapshot: { ...record.snapshot, backgroundTasks } } : record;
}

/** Write the host snapshot atomically after the caller verifies the private directory. */
export function writeClaudeRecord(
  target: string,
  record: ClaudeRecord,
  onReplaced?: (change: ManagedAttributionChange) => void,
): void {
  const saved = forgetSavedRecord(target);
  let current: BigIntStats | undefined;
  if (existsSync(target)) {
    current = lstatSync(target, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink()) throw new Error("invalid-Claude-metadata");
  }
  const directory = path.dirname(target);
  const bytes = Buffer.from(JSON.stringify(sanitizeBackgroundCommandTitles(record)));
  if (
    saved &&
    current &&
    !onReplaced &&
    saved.bytes.equals(bytes) &&
    writableDirectory(directory) === saved.directory &&
    savedBytesStillMatch(target, current, saved)
  ) {
    rememberSavedRecord(target, { ...saved, file: current });
    return;
  }
  const nativeIds = [record.nativeId];
  if (onReplaced) {
    try {
      const previous = readClaudeRecord(target, record.id)?.nativeId;
      if (previous && previous !== record.nativeId) nativeIds.push(previous);
    } catch {
      // Replacing unreadable metadata still changes the exact record's binding.
    }
  }
  const reportReplacement = () => onReplaced?.({ sessions: [record.id], nativeIds });
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  let fd: number | undefined;
  let written: BigIntStats | undefined;
  let replaced = false;
  try {
    fd = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    // Windows mode bits cannot establish that the ACL still allows replacing the record.
    if (process.platform !== "win32" && bytes.length <= SAVED_RECORD_BUDGET)
      try {
        written = fstatSync(fd, { bigint: true });
      } catch {
        // Memoizing a write is optional; the normal durability path still runs.
      }
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, target);
    replaced = true;
    // Windows does not expose POSIX directory fsync. The snapshot itself is flushed above.
    if (process.platform !== "win32") {
      const directoryFd = openSync(directory, constants.O_RDONLY);
      try {
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
    }
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch {}
    if (replaced)
      try {
        // Readers can already see the replacement even if directory durability failed.
        reportReplacement();
      } catch {
        // Preserve the original filesystem error and the caller's receipt outcome.
      }
    throw error;
  }
  reportReplacement();
  if (written) {
    const parent = writableDirectory(directory);
    if (!parent) return;
    try {
      const file = lstatSync(target, { bigint: true });
      if (sameSavedFile(file, written))
        rememberSavedRecord(target, { bytes, file, directory: parent });
    } catch {
      // The next request takes the ordinary write path if the replacement cannot be verified.
    }
  }
}

export function parseClaudeRecord(value: unknown, id: string): ClaudeRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid-Claude-metadata");
  const row = value as Record<string, unknown>;
  if (
    row.version !== 1 ||
    row.id !== id ||
    typeof row.workspaceId !== "string" ||
    typeof row.workspace !== "string" ||
    typeof row.home !== "string" ||
    typeof row.nativeId !== "string" ||
    !uuidPattern.test(row.nativeId) ||
    ((row.forkSourceNativeId !== undefined || row.forkCutoff !== undefined) &&
      (typeof row.forkSourceNativeId !== "string" ||
        !uuidPattern.test(row.forkSourceNativeId) ||
        row.forkSourceNativeId === row.nativeId ||
        typeof row.forkCutoff !== "string" ||
        !uuidPattern.test(row.forkCutoff))) ||
    typeof row.title !== "string" ||
    typeof row.createdAt !== "string" ||
    typeof row.adopted !== "boolean" ||
    (row.terminalHandover !== undefined && row.terminalHandover !== true) ||
    (row.terminalHandoverLeaseId !== undefined &&
      (typeof row.terminalHandoverLeaseId !== "string" ||
        !uuidPattern.test(row.terminalHandoverLeaseId))) ||
    (row.terminalHandoverInstanceId !== undefined &&
      (typeof row.terminalHandoverInstanceId !== "string" ||
        !uuidPattern.test(row.terminalHandoverInstanceId))) ||
    (row.terminalHandoverTranscript !== undefined &&
      (typeof row.terminalHandoverTranscript !== "string" ||
        !path.isAbsolute(row.terminalHandoverTranscript))) ||
    (row.terminalHandoverAt !== undefined &&
      (typeof row.terminalHandoverAt !== "string" ||
        !Number.isFinite(Date.parse(row.terminalHandoverAt)))) ||
    (row.terminalAutoAdoptedAt !== undefined &&
      (typeof row.terminalAutoAdoptedAt !== "string" ||
        !Number.isFinite(Date.parse(row.terminalAutoAdoptedAt)))) ||
    typeof row.released !== "boolean" ||
    typeof row.fresh !== "boolean" ||
    row.snapshot === null ||
    typeof row.snapshot !== "object" ||
    Array.isArray(row.snapshot) ||
    !Array.isArray(row.completedRequests) ||
    (row.reconcileFailure !== undefined && !validClaudeReconcileFailure(row.reconcileFailure))
  )
    throw new Error("invalid-Claude-metadata");
  return sanitizeBackgroundCommandTitles(value as ClaudeRecord);
}

const FILE_LIMIT = 2 * 1024 * 1024;
export const claudeManagedSessionIdPattern = /^[A-Za-z0-9-]{1,128}$/;

export function verifyClaudeRecordDirectory(directory: string, create: boolean): void {
  if (create) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
  }
  for (let current = directory; ; current = path.dirname(current)) {
    if (existsSync(current)) {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) throw new Error("Claude metadata path is a symlink");
    }
    if (path.dirname(current) === current) break;
  }
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Claude metadata directory unavailable");
  restrictRemotePath(directory, true);
}

export function readClaudeRecord(file: string, id: string): ClaudeRecord | null {
  if (!claudeManagedSessionIdPattern.test(id)) throw new Error("invalid-session");
  if (!existsSync(file)) return null;
  verifyClaudeRecordDirectory(path.dirname(file), false);
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > FILE_LIMIT)
    throw new Error("invalid-Claude-metadata");
  restrictRemotePath(file);
  return parseClaudeRecord(JSON.parse(readFileSync(file, "utf8")), id);
}

/** Read source evidence without repairing file permissions or treating unreadable metadata as absent. */
export function readClaudeAffiliationRecord(file: string, id: string): ClaudeRecord | null {
  if (!claudeManagedSessionIdPattern.test(id)) throw new Error("invalid-session");
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error("invalid-Claude-metadata");
    if (directory === path.dirname(directory)) break;
  }
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return null;
  assertAffiliationRecordFile(entry);
  const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor);
    assertAffiliationRecordFile(opened);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino)
      throw new Error("invalid-Claude-metadata");
    const record = parseClaudeRecord(JSON.parse(readFileSync(descriptor, "utf8")), id);
    if (
      !record.workspaceId ||
      !path.isAbsolute(record.workspace) ||
      !path.isAbsolute(record.home) ||
      !path.isAbsolute(record.registeredWorkspace ?? record.workspace)
    )
      throw new Error("invalid-Claude-metadata");
    return record;
  } finally {
    closeSync(descriptor);
  }
}

function assertAffiliationRecordFile(entry: Stats) {
  if (
    !entry.isFile() ||
    entry.size > FILE_LIMIT ||
    (process.getuid && (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0))
  )
    throw new Error("invalid-Claude-metadata");
}

/** Include ownership fields only; routine snapshot and title writes keep the same epoch. */
export function claudeAffiliationIdentity(record: ClaudeRecord | null): string | null {
  if (!record) return null;
  const registered = record.registeredWorkspace ?? record.workspace;
  return JSON.stringify([
    record.workspaceId,
    lexicalPathIdentity(record.workspace),
    typeof registered === "string" ? lexicalPathIdentity(registered) : null,
    lexicalPathIdentity(record.home),
    record.nativeId.toLowerCase(),
    record.createdAt,
    record.released,
    record.terminalHandoverLeaseId,
    record.terminalHandoverInstanceId,
  ]);
}

export function claudeCatalogResumeSession(record: ClaudeRecord | null): string | undefined {
  return record && !record.released && !record.fresh ? record.nativeId : undefined;
}

export function listClaudeRecordIds(directory: string): string[] {
  if (!existsSync(directory)) return [];
  verifyClaudeRecordDirectory(directory, false);
  const entries = readdirSync(directory, { withFileTypes: true }) as Array<{
    name: string;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }>;
  if (entries.length > 20_000) throw new Error("Claude managed catalog exceeds limit");
  return entries.flatMap((entry) =>
    entry.name.endsWith(".json") && !entry.isSymbolicLink() && entry.isFile()
      ? [path.basename(entry.name, ".json")]
      : [],
  );
}

export function listClaudeRecords(directory: string): ClaudeRecord[] {
  return listClaudeRecordIds(directory).flatMap((id) => {
    const record = readClaudeRecord(path.join(directory, `${id}.json`), id);
    return record ? [record] : [];
  });
}

/** Keep hosted SDK runs in the catalog, including returned terminal sessions with an SDK tail. */
export function catalogManagedClaudeNativeIds(records: readonly ClaudeRecord[]): Set<string> {
  return new Set(
    records
      .filter((record) => !record.released || !record.adopted || record.terminalHandover)
      .map((record) => record.nativeId.toLowerCase()),
  );
}
