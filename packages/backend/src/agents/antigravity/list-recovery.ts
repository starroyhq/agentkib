import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import { runOutsideTask } from "../../task-executor";

const delays = [2_000, 6_000, 18_000] as const;
type Retry = {
  revision: number;
  workspace: string;
  sessions: Set<string>;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** Recheck a temporary directory failure without keeping the originating request alive. */
export class AntigravityListRecovery {
  #pending = new Map<string, Retry>();
  #reading = new Set<string>();
  #closed = false;

  constructor(
    private readonly store: BackendStore,
    private readonly readers: SessionReaders,
    private readonly launchRevision: () => number | undefined,
    private readonly recovered: (sessionId: string) => void,
  ) {}

  observe(sessionId: string, reason: string): void {
    if (this.#closed || reason !== REMOTE_ERROR_CODES.antigravityAcpList) return;
    const revision = this.launchRevision();
    if (revision === undefined) return;
    const session = this.store.sessions.get(sessionId);
    if (session?.agent !== "antigravity") return;
    const id = session.workspace_id;
    const workspace = this.#workspace(id);
    if (workspace === undefined) return;
    const pending = this.#pending.get(id);
    if (pending?.revision === revision && pending.workspace === workspace) {
      pending.sessions.add(sessionId);
      return;
    }
    clearTimeout(pending?.timer);
    const retry = { revision, workspace, sessions: new Set([sessionId]), attempt: 0 };
    this.#pending.set(id, retry);
    // A superseded read can still be finishing. Keep only its newest replacement.
    if (!this.#reading.has(id)) this.#schedule(id, retry);
  }

  close(): void {
    this.#closed = true;
    for (const retry of this.#pending.values()) clearTimeout(retry.timer);
    this.#pending.clear();
  }

  #workspace(id: string): string | undefined {
    try {
      return canonicalize(this.store.workspacePath(id));
    } catch {
      return undefined;
    }
  }

  #schedule(id: string, retry: Retry): void {
    retry.timer = runOutsideTask(() =>
      setTimeout(() => void this.#read(id, retry), delays[retry.attempt]!).unref(),
    );
  }

  async #read(id: string, retry: Retry): Promise<void> {
    if (this.#pending.get(id) !== retry) return;
    retry.timer = undefined;
    const permitted = () =>
      this.#pending.get(id) === retry &&
      !this.#closed &&
      this.launchRevision() === retry.revision &&
      this.#workspace(id) === retry.workspace;
    let complete = false;
    if (permitted()) {
      this.#reading.add(id);
      try {
        complete = await this.readers.antigravityRecoveryListComplete(retry.workspace, permitted);
      } catch {
        // A failed list uses the same bounded retry schedule as an incomplete one.
      } finally {
        this.#reading.delete(id);
      }
    }
    const current = this.#pending.get(id);
    if (current !== retry) {
      if (current) this.#schedule(id, current);
      return;
    }
    const valid = permitted();
    if (valid && !complete && ++retry.attempt < delays.length) {
      this.#schedule(id, retry);
      return;
    }
    this.#pending.delete(id);
    if (valid && complete)
      for (const sessionId of retry.sessions)
        if (this.store.sessions.get(sessionId)?.workspace_id === id) this.recovered(sessionId);
  }
}
