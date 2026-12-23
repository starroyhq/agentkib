import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import {
  CODEX_FOLLOWER_READ_MODEL_SETTINGS,
  CodexFollowerConnection,
} from "../../../../packages/backend/src/agents/codex/codex-follower-connection";
import { saveManagedRecord } from "../../../../packages/backend/src/managed-ledger";
import { acquirePortableFileLease } from "../../../../packages/backend/src/managed-session-lock";
import { cleanups, fixture, nativeId } from "./codex-auto-continue";
import * as codexFollowerLocks from "../../../../packages/backend/src/agents/codex/codex-follower-operation-lock";

export const supportedModel = { model: "model-a", isDefault: true };

export function settingsFixture(snapshotDirectory?: (f: ReturnType<typeof fixture>) => string) {
  const realTime = Date.now;
  let elapsed = 0;
  const now = vi.spyOn(Date, "now").mockImplementation(() => realTime() + elapsed);
  const f = fixture(true);
  if (process.platform !== "darwin")
    vi.spyOn(codexFollowerLocks, "acquireCodexFollowerOperationLock").mockReturnValue(() => {});
  const executable = join(f.root, "tools", "Codex.app", "Contents", "Resources", "codex");
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, "catalog-program fixture");
  chmodSync(executable, 0o700);
  saveManagedRecord(f.root, {
    id: f.summary.id,
    title: f.summary.title,
    cwd: f.workspace,
    workspace: f.workspace,
    workspace_id: f.summary.workspace_id,
    home: f.home,
    native_id: nativeId,
    created_at: "2026-12-23T00:00:00.000Z",
    adopted: true,
    released: false,
    archived: false,
  });
  const locks = join(f.home, "thread-writer-locks");
  mkdirSync(locks);
  cleanups.push(acquirePortableFileLease(join(locks, nativeId + ".lock")));
  let effort = "low";
  let provider = "openai";
  let models: unknown = { data: [supportedModel] };
  f.intercept((method) => {
    if (method === "config/read") return { config: { model_provider: provider } };
    if (method === "model/list") return models;
  });
  const snapshot = {
    type: "broadcast",
    sourceClientId: "fixture-owner",
    method: "thread-stream-state-changed",
    version: 11,
    params: {
      conversationId: nativeId,
      hostId: "local",
      change: {
        type: "snapshot",
        revision: 1,
        conversationState: {
          id: nativeId,
          hostId: "local",
          cwd: snapshotDirectory?.(f) ?? f.workspace,
          requests: [],
          threadRuntimeStatus: { type: "idle" },
          latestModel: "model-a",
          latestReasoningEffort: "low",
          modelProvider: "openai",
          turns: [],
        },
      },
    },
  };
  let connected = true;
  const frames: unknown[] = [];
  f.follower.mockRestore();
  vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
  vi.spyOn(CodexFollowerConnection, "connectInstalled").mockResolvedValue({
    get connected() {
      return connected;
    },
    endpoint: join(f.home, "ipc", "ipc.sock"),
    clientId: "fixture-follower",
    desktopVersion: "26.1121.1",
    supportsThreadSettings: true,
    settingsCatalogExecutable: executable,
    get hasPendingMessages() {
      return frames.length > 0;
    },
    async broadcast(_method: string, params: { following?: boolean }) {
      if (params.following) frames.push(snapshot);
    },
    async request(method: string) {
      return {
        method,
        handledByClientId: "fixture-owner",
        result:
          method === CODEX_FOLLOWER_READ_MODEL_SETTINGS
            ? { settings: { model: "model-a", reasoningEffort: effort, modelProvider: "openai" } }
            : {},
      };
    },
    async receive() {
      return frames.shift() ?? null;
    },
    onReadable() {
      return () => {};
    },
    disconnect() {
      connected = false;
    },
  } as unknown as CodexFollowerConnection);

  return {
    ...f,
    executable,
    setEffort(value: string) {
      effort = value;
    },
    setCatalog(value: unknown, selectedProvider = "openai") {
      provider = selectedProvider;
      models = value;
    },
    advanceCatalogAge() {
      elapsed += 301_000;
    },
    restoreClock() {
      now.mockRestore();
    },
    current: () =>
      f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
  };
}
