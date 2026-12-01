import { constants, readFileSync, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { object } from "./claude-managed-io";

/** The CLI expires a durable job after seven days. Allow slack for its last wakeup. */
export const CLAUDE_CRON_LIFETIME_MS = 7 * 24 * 60 * 60_000 + 60 * 60_000;
const DURABLE_JOBS_CACHE_MS = 5_000;
const DURABLE_JOBS_DEADLINE_MS = 1_000;
const MAX_DURABLE_JOBS_BYTES = 1024 * 1024;

function scheduleFile(workspace: string): string {
  return path.join(workspace, ".claude", "scheduled_tasks.json");
}

function scheduledJob(raw: string, sessionId: string, now: number): boolean | undefined {
  const schedule: unknown = JSON.parse(raw);
  if (!object(schedule) || !Array.isArray(schedule.tasks)) return;
  return schedule.tasks.some(
    (task) =>
      object(task) &&
      task.createdBySessionId === sessionId &&
      (typeof task.createdAt !== "number" || now - task.createdAt < CLAUDE_CRON_LIFETIME_MS),
  );
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function readClaudeDurableJobs(
  file: string,
  sessionId: string,
  current: () => boolean,
): Promise<boolean | undefined> {
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!handle) return current() ? false : undefined;
  try {
    if (!current()) return;
    const before = await handle.stat({ bigint: true });
    if (!current() || !before.isFile() || before.size > MAX_DURABLE_JOBS_BYTES) return;
    const buffer = Buffer.alloc(Number(before.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (!current() || bytesRead !== buffer.length) return;
    const after = await lstat(file, { bigint: true });
    if (current() && sameFile(before, after))
      return scheduledJob(buffer.toString("utf8"), sessionId, Date.now());
  } finally {
    await handle.close();
  }
}

export class ClaudeDurableJobs {
  readonly #file;
  #frameCache?: { at: number; busy: boolean };
  #observed?: { at: number; busy: boolean | undefined };
  #observing = false;
  #checking = false;

  constructor(
    workspace: string,
    readonly sessionId: string,
  ) {
    this.#file = scheduleFile(workspace);
  }

  /** Immediate admission for native frames and the existing background lifecycle. */
  hasJobsForFrame(now = Date.now()): boolean {
    if (this.#frameCache && now - this.#frameCache.at < DURABLE_JOBS_CACHE_MS)
      return this.#frameCache.busy;
    let busy = false;
    try {
      const raw = readFileSync(this.#file, "utf8");
      if (raw.length <= MAX_DURABLE_JOBS_BYTES)
        busy = scheduledJob(raw, this.sessionId, now) === true;
    } catch {
      // No usable evidence of a native wakeup.
    }
    this.#frameCache = { at: now, busy };
    return busy;
  }

  observeEmpty(changed: () => void): boolean {
    if (this.#observed && Date.now() - this.#observed.at < DURABLE_JOBS_CACHE_MS)
      return this.#observed.busy === false;
    if (!this.#observing) {
      this.#observing = true;
      void this.#read(() => {
        this.#observing = false;
      })
        .then((busy) => {
          this.#observed = { at: Date.now(), busy };
          if (busy === false) changed();
        })
        .catch(() => {});
    }
    return false;
  }

  /** Retirement needs a new bounded file observation, even after a successful settings GET. */
  async verifyEmpty(): Promise<boolean> {
    if (this.#checking) return false;
    this.#checking = true;
    const busy = await this.#read(() => {
      this.#checking = false;
    });
    return busy === false;
  }

  async #read(drained: () => void): Promise<boolean | undefined> {
    const deadline = performance.now() + DURABLE_JOBS_DEADLINE_MS;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => !expired && performance.now() < deadline;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), DURABLE_JOBS_DEADLINE_MS);
      timer.unref();
    });
    const reading = readClaudeDurableJobs(this.#file, this.sessionId, current)
      .catch(() => undefined)
      .finally(drained);
    try {
      const busy = await Promise.race([timeout, reading]);
      return current() ? busy : undefined;
    } finally {
      expired = true;
      clearTimeout(timer);
    }
  }
}
