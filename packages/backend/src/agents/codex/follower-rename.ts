import path from "node:path";
import type { z } from "zod";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  managedSessionHasUnknownCommands,
  readManagedRecord,
} from "../../managed-ledger";
import { canonicalize, pathIdentity } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import type { managedControlSchema } from "../../sessions/control-admission";
import type { BackendStore } from "../../store";
import type { CodexAppServerReader } from "./codex-app-server";
import { acquireCodexFollowerOperationLock } from "./codex-follower-operation-lock";
import {
  codexReleaseSupportsWriterLock,
  codexServerVersion,
  type CodexRuntimePreflight,
} from "./codex-runtime-preflight";
import type { CodexFollowerRecord } from "./desktop-follower";
import type { ManagedRecord } from "./managed-records";
import { unconfirmedCodexFollowerRename } from "./managed-receipt-recovery";
import { managedRecordSchema } from "./managed-session-catalog";
import { assertCodexSessionName, codexCommandEvidence } from "./native-control-input";

type RenameHost = {
  dataDir: string;
  runtimeBootId: string;
  sessions: SessionReaders;
  store: BackendStore;
  assertOpen(): void;
  catalogChanged?(): void;
  publishConversationEvent?(id: string, type: "invalidate", payload: Record<string, unknown>): void;
};

type RenameScope = {
  home(record: ManagedRecord): string;
  cwd(record: ManagedRecord): string;
  stillFollowing(record: ManagedRecord, follower: CodexFollowerRecord): boolean;
  userRenamed(id: string): void;
};

/** Renames a persisted native thread without loading it into the metadata connection. */
export class CodexFollowerRename {
  constructor(
    private readonly host: RenameHost,
    private readonly reader: CodexAppServerReader,
    private readonly preflight: CodexRuntimePreflight,
    private readonly scope: RenameScope,
  ) {}

  async run(
    request: z.infer<typeof managedControlSchema>,
    fingerprint: string,
    record: ManagedRecord,
    follower: CodexFollowerRecord,
  ): Promise<Record<string, unknown>> {
    const { dataDir, runtimeBootId } = this.host;
    const { id, native_id: nativeId, workspace_id: workspaceId } = record;
    const { requestId, name } = request;
    const receipt = { sessionId: id, requestId, runtimeBootId };
    const previous = claimManagedCommand(
      dataDir,
      requestId,
      id,
      fingerprint,
      request.deviceId ?? null,
      {
        ...codexCommandEvidence(request, workspaceId),
        executionMode: "codex-follower",
      },
    );
    if (previous) return previous;

    let dispatched = false;
    let writerClosed = false;
    let release: (() => void) | undefined;
    try {
      assertCodexSessionName(name);
      if (!nativeId || nativeId !== follower.nativeId || workspaceId !== follower.workspaceId)
        throw new Error("session-state-unavailable");
      const home = this.scope.home(record);
      const cwd = this.scope.cwd(record);
      const endpoint = follower.bridge.connection.endpoint;
      const storedInitially = readManagedRecord(dataDir, id) !== null;
      if (pathIdentity(endpoint) !== pathIdentity(path.join(home, "ipc", "ipc.sock")))
        throw new Error("session-state-unavailable");
      release = acquireCodexFollowerOperationLock(endpoint, nativeId);
      const state = await follower.bridge.observeLive();
      const assertCurrent = () => {
        this.host.assertOpen();
        const raw = readManagedRecord(dataDir, id);
        const current = raw ? managedRecordSchema.parse(raw) : record;
        const row = this.host.store.sessions.get(id);
        const indexed = raw ? null : this.host.sessions.verifiedCodexControlDirectory(nativeId);
        if (
          storedInitially !== Boolean(raw) ||
          (!raw &&
            (!row ||
              indexed?.id !== nativeId.toLowerCase() ||
              pathIdentity(canonicalize(indexed.cwd)) !== pathIdentity(cwd))) ||
          (row &&
            (row.agent !== "codex" ||
              row.archived ||
              row.sidechain ||
              row.workspace_id !== workspaceId)) ||
          current.archived ||
          current.released !== record.released ||
          current.workspace_id !== workspaceId ||
          current.native_id !== nativeId ||
          pathIdentity(this.scope.cwd(current)) !== pathIdentity(cwd) ||
          pathIdentity(this.scope.home(current)) !== pathIdentity(home) ||
          !this.scope.stillFollowing(current, follower) ||
          follower.bridge.selectedState !== state ||
          state.conversationId !== nativeId ||
          state.revision !== request.expectedRevision ||
          state.live(true).reason !== null
        )
          throw new Error("stale-or-disabled-control");
        if (managedSessionHasUnknownCommands(dataDir, id))
          throw new Error("control-outcome-unconfirmed");
      };
      assertCurrent();
      const { executable, reason } = await this.preflight.check();
      if (!executable || reason) throw new Error(reason ?? "codex-cli-unavailable");
      const read = { threadId: nativeId, includeTurns: false };
      await this.reader.requestMany(
        executable,
        cwd,
        home,
        [
          ["thread/read", read],
          [
            "thread/name/set",
            { threadId: nativeId, name },
            (server) => {
              const version = codexServerVersion(server.userAgent);
              if (!version) throw new Error("codex-cli-version-unavailable");
              if (!codexReleaseSupportsWriterLock(version))
                throw new Error("codex-cli-version-too-old");
              assertCurrent();
              this.scope.userRenamed(nativeId);
              dispatchManagedCommand(dataDir, requestId);
              dispatched = true;
            },
          ],
          ["thread/read", read],
        ],
        (index, value) => {
          if (index === 1) return;
          const thread = nativeThread(value);
          if (thread?.id !== nativeId) throw new Error("native-session-unconfirmed");
          if (
            typeof thread.cwd !== "string" ||
            pathIdentity(canonicalize(thread.cwd)) !== pathIdentity(cwd)
          )
            throw new Error("session-workspace-mismatch");
          // A successful name/set followed by a different observed name means it was
          // overwritten. Missing readback is still an unknown outcome.
          if (index === 2 && typeof thread.name !== "string" && thread.name !== null)
            throw new Error("native-name-unconfirmed");
        },
        () => {
          writerClosed = true;
        },
      );
      const result = { ...receipt, accepted: true, completed: true };
      finishManagedCommand(dataDir, requestId, result);
      this.host.catalogChanged?.();
      return result;
    } catch (error) {
      if (dispatched) {
        const result = unconfirmedCodexFollowerRename(receipt);
        if (writerClosed) {
          finishManagedCommand(dataDir, requestId, result);
          this.host.catalogChanged?.();
        }
        this.host.publishConversationEvent?.(id, "invalidate", { domains: ["receipts"] });
        return result;
      }
      const result = {
        ...receipt,
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        reason: error instanceof Error ? error.message : "control-preflight-rejected",
      };
      finishManagedCommand(dataDir, requestId, result);
      return result;
    } finally {
      release?.();
    }
  }
}

function nativeThread(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || !("thread" in value)) return null;
  const thread = value.thread;
  return thread && typeof thread === "object" ? (thread as Record<string, unknown>) : null;
}
