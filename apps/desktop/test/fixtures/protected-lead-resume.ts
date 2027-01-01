import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROTOCOL_VERSION,
  RUNTIME_METHODS,
  type RuntimeHandshakeResult,
} from "@agentkib/runtime-protocol";
import type { Live } from "@agentkib/web-client";
import { expect, onTestFinished, vi } from "vitest";
import { writeClaudeRecord } from "../../../../packages/backend/src/agents/claude/claude-managed-record";
import { HistorySearch } from "../../../../packages/backend/src/history-search";
import { TypeScriptBackend } from "../../../../packages/backend/src/index";
import { McpHub } from "../../../../packages/backend/src/mcp-hub";
import { RemoteAgent } from "../../../../packages/backend/src/remote-agent";
import { openReadDeliveryAuthority } from "../../../../packages/backend/src/sessions/read-delivery-coordination";
import { installReadDeliveryWriteAuthority } from "../../../../packages/backend/src/sessions/read-delivery-write";
import { BackendStore } from "../../../../packages/backend/src/store";
import { RuntimeRequestError } from "../../electron/main/runtime-host";

// Seed an ordinary, never-started managed conversation. All Lead operations below use actual RPC.
export async function createProtectedLeadFixture({
  sessionId = "session",
  workspaceId = "workspace",
  deviceId = "initial-lead-responsibility",
  indexedSession = false,
  coordinated = true,
  sessionIndexEnabled = !coordinated,
  additionalWorkers = [],
  live = {
    sessionId,
    workspaceId,
    revision: 4,
    status: "idle",
    executionMode: "claude-managed",
    sendEnabled: true,
    stopEnabled: false,
    approvals: [],
    questions: [],
  },
}: {
  sessionId?: string;
  workspaceId?: string;
  deviceId?: string;
  indexedSession?: boolean;
  coordinated?: boolean;
  sessionIndexEnabled?: boolean;
  additionalWorkers?: readonly { sessionId: string; workspaceId: string; nativeId?: string }[];
  live?: Live;
} = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ak-protected-resume-")));
  let backend: TypeScriptBackend | undefined;
  let closeAuthority: (() => void) | undefined;
  onTestFinished(async () => {
    try {
      await backend?.closeAsync();
    } finally {
      closeAuthority?.();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const data = join(directory, "data");
  const home = join(directory, "home");
  const workspace = join(directory, "workspace");
  const claude = join(home, ".claude");
  const records = join(data, "claude-managed");
  const ids = new Set(additionalWorkers.map((worker) => worker.workspaceId));
  ids.delete(workspaceId);
  const workspaces = new Map([
    [workspaceId, workspace],
    ...[...ids].map((id, index): [string, string] => [id, join(directory, `workspace-${index}`)]),
  ]);
  await Promise.all([
    ...[...workspaces.values()].map((path) => mkdir(path)),
    mkdir(claude, { recursive: true }),
    mkdir(records, { recursive: true, mode: 0o700 }),
  ]);
  const authority = coordinated ? openReadDeliveryAuthority(data) : undefined;
  if (authority) {
    const detach = installReadDeliveryWriteAuthority(data, authority);
    closeAuthority = () => {
      detach();
      authority.close();
    };
  }
  const createdAt = new Date().toISOString();
  const nativeId = randomUUID();
  await writeFile(
    join(data, "preferences.json"),
    JSON.stringify({ session_index_enabled: sessionIndexEnabled }),
  );
  const store = new BackendStore(join(data, "agentkib.db"));
  const workers = additionalWorkers.map((worker) =>
    worker.nativeId
      ? { ...worker, sessionId: store.sessions.id("claude-code", worker.nativeId) }
      : worker,
  );
  try {
    if (indexedSession) {
      sessionId = store.sessions.id("claude-code", nativeId);
      live = { ...live, sessionId };
    }
    for (const [id, path] of workspaces) {
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        id,
        path,
        `Fixture ${id}`,
        "healthy",
        createdAt,
      );
    }
    for (const row of [{ sessionId, workspaceId, nativeId }, ...workers]) {
      store.sql.run(
        "INSERT INTO conversation_sessions(id,workspace_id,agent,availability,last_indexed_at) VALUES(?,?,?,?,?)",
        row.sessionId,
        row.workspaceId,
        "claude-code",
        "readable",
        createdAt,
      );
    }
  } finally {
    store.close();
  }
  for (const row of [{ sessionId, workspaceId, nativeId }, ...workers]) {
    const path = workspaces.get(row.workspaceId)!;
    writeClaudeRecord(join(records, `${row.sessionId}.json`), {
      version: 1,
      id: row.sessionId,
      title: row.sessionId === sessionId ? "Protected Lead" : row.sessionId,
      workspaceId: row.workspaceId,
      workspace: path,
      registeredWorkspace: path,
      home: claude,
      nativeId: row.nativeId ?? randomUUID(),
      createdAt,
      adopted: false,
      released: false,
      fresh: true,
      fingerprint: null,
      snapshot: { ...live, sessionId: row.sessionId, workspaceId: row.workspaceId },
      completedRequests: [],
    });
  }
  vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
  vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
  vi.spyOn(HistorySearch.prototype, "refresh").mockImplementation(() => undefined);
  vi.spyOn(HistorySearch.prototype, "clear").mockResolvedValue();
  const runtime = new TypeScriptBackend({
    HOME: home,
    USERPROFILE: home,
    PATH: directory,
    CLAUDE_CONFIG_DIR: claude,
    CODEX_HOME: join(home, ".codex"),
    DSH_HOME: join(home, ".dsh"),
    DEVIN_SESSIONS_DIR: join(home, "devin"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    AGENTKIB_HOME: join(home, ".agentkib"),
    AGENTKIB_DSH_PLUGIN_DIR: "",
  });
  backend = runtime;
  const rpc = async <T>(method: string, params: unknown): Promise<T> => {
    const response = await runtime.handleAsync({
      jsonrpc: "2.0",
      id: randomUUID(),
      method,
      params,
    });
    if (response.error) throw new RuntimeRequestError(response.error);
    return response.result as T;
  };
  await rpc("backend.initialize", { dataDir: data });
  const handshake = await rpc<RuntimeHandshakeResult>(RUNTIME_METHODS.handshake, {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: "Protected Lead fixture", version: "1" },
  });
  const leadRequest = <T>(body: Record<string, unknown>) =>
    rpc<T>(RUNTIME_METHODS.claudeManaged, { sessionId, deviceId, ...body });
  expect(await leadRequest({ operation: "lead-designate" })).toMatchObject({
    lead: { paused: false, reason: null },
  });
  expect(await leadRequest({ operation: "lead-pause" })).toMatchObject({
    lead: { paused: true, reason: "user-paused" },
  });
  // Standalone commit exercises a persisted Lead whose indexed session is no longer managed.
  if (!coordinated) await rm(join(records, `${sessionId}.json`));
  return {
    authority,
    data,
    directory,
    workspace,
    workspaces,
    workspaceId,
    sessionId,
    nativeId,
    workers,
    deviceId,
    live,
    rpc,
    leadRequest,
    handshake,
  };
}
