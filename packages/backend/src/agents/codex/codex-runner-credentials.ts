import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { readManagedRecord, saveManagedRecord } from "../../managed-ledger";
import type { CodexAppServerSession } from "./codex-app-server";
import { codexCredentialVersion } from "./codex-send-auth";

export class CodexRunnerCredentials {
  readonly #version: string | undefined;
  #retirement?: Promise<void>;

  constructor(private readonly home: string) {
    this.#version = codexCredentialVersion(home);
  }

  changed(): boolean {
    return this.#version !== codexCredentialVersion(this.home);
  }

  assertCurrent(): void {
    if (this.changed()) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
  }

  retireWhenIdle(
    session: Pick<CodexAppServerSession, "request">,
    queuedThread: string | null,
    canRetire: () => boolean,
    retire: () => Promise<void>,
  ): Promise<void> | undefined {
    if (!this.changed() || !canRetire()) return;
    return (this.#retirement ??= (async () => {
      if (queuedThread) {
        const page = await session
          .request(
            "thread/queue/list",
            { threadId: queuedThread, cursor: null, limit: 1 },
            undefined,
            2_500,
          )
          .catch(() => null);
        if (
          !page ||
          typeof page !== "object" ||
          !("data" in page) ||
          !Array.isArray(page.data) ||
          page.data.length !== 0 ||
          ("nextCursor" in page && page.nextCursor != null)
        )
          return;
      }
      if (canRetire()) await retire();
    })().finally(() => {
      this.#retirement = undefined;
    }));
  }
}

/** The next settings/send must use a fresh observation after the old account's server exits. */
export function advanceCodexAccountRevision(dataDir: string, id: string, nativeId: string | null) {
  const record = readManagedRecord(dataDir, id);
  const snapshot = record?.snapshot;
  if (record?.native_id !== nativeId || !snapshot || typeof snapshot !== "object") return;
  const previous = "revision" in snapshot ? snapshot.revision : undefined;
  const revision = (typeof previous === "number" ? previous : 0) + 1;
  saveManagedRecord(dataDir, { ...record, snapshot: { ...snapshot, revision } });
}

export const codexControlUsesAccount = (operation: string) =>
  operation === "settings" || operation === "send";
