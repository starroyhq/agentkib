import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { readPendingManagedCommands } from "../../managed-ledger";
import { constants } from "node:fs";
import { access, lstat, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { claudeConfigFiles } from "./claude-config";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";

export const CLAUDE_HISTORY_MISSING = REMOTE_ERROR_CODES.claudeTranscriptMissing;
export const CLAUDE_HISTORY_ABSENCE_MS = 15_000;
const CHECK_INTERVAL_MS = 5_000;
const MAX_PENDING = 128;
const SCAN_ENTRIES = 20_000;

type Candidate = {
  key: string;
  record: ClaudeRecord;
  next: number;
  first?: { directory: string; at: number };
  confirmed?: true;
};

function eligible(record: ClaudeRecord) {
  return record.adopted && !record.fresh && !record.released;
}

function transcriptParent(record: ClaudeRecord, projects: string) {
  if (!record.terminalHandoverTranscript)
    return path.join(projects, record.workspace.replace(/[^a-zA-Z0-9-]/g, "-"));
  const file = record.terminalHandoverTranscript;
  const relative = path.relative(projects, file);
  const components = relative.split(path.sep);
  if (
    path.isAbsolute(relative) ||
    components.includes("..") ||
    components.length < 2 ||
    components.length > 3 ||
    path.basename(file).toLowerCase() !== `${record.nativeId.toLowerCase()}.jsonl`
  )
    return;
  return path.dirname(file);
}

function candidateKey(record: ClaudeRecord) {
  return JSON.stringify([
    record.home,
    record.workspace,
    record.workspaceId,
    record.nativeId,
    record.createdAt,
    record.terminalHandoverTranscript,
    record.fingerprint,
    record.adopted,
    record.fresh,
    record.released,
  ]);
}

async function directoryIdentity(directory: string) {
  const metadata = await lstat(directory, { bigint: true });
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (await realpath(directory)) !== directory
  )
    return;
  await access(directory, constants.R_OK | constants.X_OK);
  return `${directory}:${metadata.dev}:${metadata.ino}`;
}

/** Filename evidence only. Any candidate, replaced directory or incomplete scan defeats absence. */
async function probe(record: ClaudeRecord): Promise<string | undefined> {
  try {
    const projects = claudeConfigFiles({ dir: record.home, overridden: false }).projects;
    const parent = transcriptParent(record, projects);
    if (!parent) return;
    const [root, original] = await Promise.all([
      directoryIdentity(projects),
      directoryIdentity(parent),
    ]);
    if (!root || !original) return;
    const filename = `${record.nativeId.toLowerCase()}.jsonl`;
    let entries = 0;
    async function absent(directory: string, level: number): Promise<boolean> {
      for await (const entry of await opendir(directory)) {
        if (++entries > SCAN_ENTRIES || entry.name.toLowerCase() === filename) return false;
        if (
          entry.isDirectory() &&
          level < 3 &&
          !(await absent(path.join(directory, entry.name), level + 1))
        )
          return false;
      }
      return true;
    }
    if (!(await absent(projects, 1))) return;
    // Check the expected path again after the walk, and reject a replaced parent.
    try {
      await lstat(path.join(parent, filename));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    if (
      (await directoryIdentity(projects)) === root &&
      (await directoryIdentity(parent)) === original
    )
      return original;
  } catch {
    // A missing, unreadable or changing parent is not evidence against its transcript.
  }
}

export class ClaudeMissingHistory {
  #candidates = new Map<string, Candidate>();
  #checking = false;
  #revealing = new Set<string>();

  constructor(readonly changed: (id: string) => void = () => undefined) {}

  observe(record: ClaudeRecord, present: boolean) {
    const current = this.#candidates.get(record.id);
    if (present || !eligible(record) || record.catalogDismissed === true) {
      this.forget(record.id);
      if (current?.confirmed) this.changed(record.id);
      return;
    }
    const key = candidateKey(record);
    if (current?.key === key) return;
    if (current || this.#candidates.size < MAX_PENDING)
      this.#candidates.set(record.id, { record, key, next: 0 });
    if (current?.confirmed) this.changed(record.id);
  }

  confirmed(record: ClaudeRecord | null) {
    if (!record) return false;
    const candidate = this.#candidates.get(record.id);
    return (
      record.catalogDismissed !== true &&
      candidate?.confirmed === true &&
      candidate.key === candidateKey(record)
    );
  }

  async recheck(record: ClaudeRecord) {
    const candidate = this.#candidates.get(record.id);
    const first = candidate?.first;
    if (!candidate || !first || !this.confirmed(record)) return false;
    const directory = await probe(record);
    if (this.#candidates.get(record.id) !== candidate || candidate.first !== first) return false;
    if (directory === first.directory) return true;
    delete candidate.confirmed;
    delete candidate.first;
    candidate.next = Date.now();
    this.changed(record.id);
    return false;
  }

  forget(id: string) {
    this.#candidates.delete(id);
  }

  async retire(options: {
    lock: () => (() => void) | null | undefined;
    read: () => ClaudeRecord | null;
    blocked: (record: ClaudeRecord) => boolean;
    verifyNoOwner: (nativeId: string) => Promise<void>;
    forget: (record: ClaudeRecord) => void;
  }) {
    const release = options.lock();
    if (release === null) return;
    try {
      const record = options.read();
      if (!record || record.catalogDismissed || options.blocked(record)) return;
      await options.verifyNoOwner(record.nativeId);
      if (!(await this.recheck(record))) return;
      const current = options.read();
      if (!current || !this.confirmed(current) || options.blocked(current)) return;
      options.forget(current);
      this.forget(current.id);
    } finally {
      release?.();
    }
  }

  reveal(
    id: string,
    serialize: (run: () => Promise<void>) => Promise<void>,
    options: {
      lock: () => (() => void) | null | undefined;
      read: () => ClaudeRecord | null;
      present: (record: ClaudeRecord) => boolean;
      save: (record: ClaudeRecord) => void;
    },
  ) {
    if (this.#revealing.has(id)) return;
    this.#revealing.add(id);
    void serialize(async () => {
      const release = options.lock();
      if (release === null) return;
      try {
        const record = options.read();
        if (!record?.catalogDismissed || !options.present(record)) return;
        delete record.catalogDismissed;
        options.save(record);
        this.forget(id);
        this.changed(id);
      } finally {
        release?.();
      }
    })
      .catch(() => undefined)
      .finally(() => this.#revealing.delete(id));
  }

  async archive(
    record: ClaudeRecord | null,
    options: {
      revision: unknown;
      live: () => Promise<Record<string, unknown>>;
      read: () => ClaudeRecord | null;
      reject: (reason: string) => Record<string, unknown>;
      commit: (current: ClaudeRecord) => Record<string, unknown>;
    },
  ) {
    if (!record || !this.confirmed(record)) return options.reject("operation-unavailable");
    const live = await options.live();
    if (live.reason !== CLAUDE_HISTORY_MISSING) return options.reject("operation-unavailable");
    if (live.revision !== options.revision) return options.reject("stale-Claude-revision");
    if (!(await this.recheck(record))) return options.reject("operation-unavailable");
    const current = options.read();
    if (!current || !this.confirmed(current)) return options.reject("operation-unavailable");
    return options.commit(current);
  }

  async sweep(retire: (record: ClaudeRecord) => Promise<void>) {
    if (this.#checking) return;
    const due = [...this.#candidates.values()]
      .filter(({ next }) => next <= Date.now())
      .sort((a, b) => a.next - b.next)
      .slice(0, 4);
    if (!due.length) return;
    this.#checking = true;
    try {
      for (const candidate of due) {
        const { record } = candidate;
        const directory = await probe(record);
        if (this.#candidates.get(record.id) !== candidate) continue;
        const wasConfirmed = candidate.confirmed === true;
        const now = Date.now();
        candidate.next = now + CHECK_INTERVAL_MS;
        if (!directory || directory !== candidate.first?.directory) {
          candidate.first = directory ? { directory, at: now } : undefined;
          delete candidate.confirmed;
        } else if (now - candidate.first.at >= CLAUDE_HISTORY_ABSENCE_MS) {
          candidate.confirmed = true;
        }
        if (wasConfirmed !== (candidate.confirmed === true)) this.changed(record.id);
        if (candidate.confirmed) await retire(record).catch(() => undefined);
      }
    } finally {
      this.#checking = false;
    }
  }
}

export function hasClaudeMissingHistoryWork(
  record: ClaudeRecord,
  host: ClaudeHostState | null | undefined,
  dataDir: string,
  indexed: string,
) {
  return (
    readPendingManagedCommands(dataDir, record.id).length > 0 ||
    (indexed !== record.id && readPendingManagedCommands(dataDir, indexed).length > 0) ||
    (Array.isArray(record.snapshot.pendingSteeringIds) &&
      record.snapshot.pendingSteeringIds.length > 0) ||
    host?.goal?.status === "active" ||
    host?.work.some(({ status }) =>
      ["pending", "claimed", "dispatched", "unknown"].includes(status),
    ) === true
  );
}
