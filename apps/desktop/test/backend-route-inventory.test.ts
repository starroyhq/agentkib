// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HISTORY_SEARCH_METHODS,
  PROTOCOL_VERSION,
  REMOTE_ERROR_CONTRACT,
  RUNTIME_METHODS,
} from "@agentkib/runtime-protocol";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { InsightRefreshWorker } from "../../../packages/backend/src/insight-refresh-worker";
import { McpManager } from "../../../packages/backend/src/mcp";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import * as backendMethods from "../../../packages/backend/src/migration";
import { ObsidianIntegration } from "../../../packages/backend/src/obsidian";
import { QuotaOwner } from "../../../packages/backend/src/quota";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { SkillsWorker } from "../../../packages/backend/src/skills-worker";
import { WebReadRequests } from "../../../packages/backend/src/web-read";

const { handshake, shutdown, ...initializedMethods } = RUNTIME_METHODS;
const { BACKEND_INITIALIZE } = backendMethods;
// Old native-runtime messages have no TypeScript backend caller.
const nativeOnlyMethods = new Set<string>([
  backendMethods.NATIVE_DISCOVERY,
  backendMethods.NATIVE_INSPECT,
  backendMethods.NATIVE_REMOTE_SESSION_INDEX_CHANGED,
]);
const backendRoutes = Object.values(backendMethods).filter(
  (value): value is string =>
    typeof value === "string" && value !== BACKEND_INITIALIZE && !nativeOnlyMethods.has(value),
);
const historyMethods = new Set<string>(Object.values(HISTORY_SEARCH_METHODS));
const methods = [
  ...new Set([...Object.values(initializedMethods), ...historyMethods, ...backendRoutes]),
];

let root: string | undefined;
let backend: TypeScriptBackend;
const rpc = (method: string, params: Record<string, unknown> = {}) =>
  backend.handleAsync({ jsonrpc: "2.0", id: 1, method, params });

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-route-inventory-")));
  const data = path.join(root, "data");
  const bin = path.join(root, "bin");
  mkdirSync(data);
  mkdirSync(bin);
  writeFileSync(
    path.join(data, "preferences.json"),
    JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
  );
  vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
  vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
  vi.spyOn(HistorySearch.prototype, "refresh").mockImplementation(() => {});
  vi.spyOn(HistorySearch.prototype, "clear").mockResolvedValue();
  vi.spyOn(HistorySearch.prototype, "request").mockImplementation(async (method) => ({ method }));
  vi.spyOn(SkillsWorker.prototype, "request").mockImplementation(async (method) => ({ method }));
  vi.spyOn(InsightRefreshWorker.prototype, "refresh").mockImplementation(async () => {
    throw new Error("fixture-insights-refresh");
  });
  vi.spyOn(ObsidianIntegration.prototype, "openApp").mockImplementation(async () => {
    throw new Error("fixture-obsidian-open");
  });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fixture-network-disabled")));
  const environment = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: path.join(root, "appdata"),
    AGENTKIB_HOME: path.join(root, "agentkib"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    CODEX_HOME: path.join(root, "codex"),
    DEVIN_SESSIONS_DIR: path.join(root, "devin"),
    DSH_HOME: path.join(root, "dsh"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "local", "share"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    PATH: bin,
  };
  for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
  backend = new TypeScriptBackend(environment);
  expect(
    await rpc(handshake, {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "route-inventory", version: "1" },
    }),
  ).toMatchObject({ result: { protocolVersion: PROTOCOL_VERSION } });
  expect((await rpc(BACKEND_INITIALIZE, { dataDir: data })).error).toBeUndefined();
});

afterAll(async () => {
  try {
    if (backend) expect(await rpc(shutdown)).toMatchObject({ result: null });
  } finally {
    await backend?.closeAsync();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

const probes: Record<string, Record<string, unknown>> = {
  [RUNTIME_METHODS.sessionRequest]: { operation: "capabilities" },
  [RUNTIME_METHODS.webRequest]: { operation: "session-pin" },
  [RUNTIME_METHODS.claudeManaged]: { operation: "usage-limit-auto-continue" },
  [RUNTIME_METHODS.codexManaged]: { operation: "inspect", sessionId: "fixture-session" },
  [RUNTIME_METHODS.stopMcpRuntime]: { serverId: "fixture-server" },
  [RUNTIME_METHODS.refreshQuota]: { provider: 0 },
  [RUNTIME_METHODS.refreshLocalCost]: { force: 0 },
  [RUNTIME_METHODS.observeLocalCosts]: { provider: "fixture-invalid" },
};

it("keeps the initialized method inventory complete during a split", () => {
  expect(methods).toHaveLength(207);
});

it.each(methods)("routes %s to a handler", async (method) => {
  // Most routes can be reached using empty arguments and their own validation.
  const invoke = () => rpc(method, probes[method]);
  if (method === RUNTIME_METHODS.stopMcpRuntime) {
    using stop = vi.spyOn(McpManager.prototype, "stop");
    expect(await invoke()).toMatchObject({ result: undefined });
    expect(stop).toHaveBeenCalledExactlyOnceWith("fixture-server");
    return;
  }
  if (method === RUNTIME_METHODS.quotaSnapshot) {
    using snapshot = vi.spyOn(QuotaOwner.prototype, "snapshot");
    expect(await invoke()).toMatchObject({ result: undefined });
    expect(snapshot).toHaveBeenCalledTimes(1);
    return;
  }
  if (method === RUNTIME_METHODS.codexManaged) {
    using inspect = vi.spyOn(WebReadRequests.prototype, "managedQuery");
    await invoke();
    expect(inspect).toHaveBeenCalledExactlyOnceWith(probes[method]);
    return;
  }
  const response = await invoke();
  if (method === RUNTIME_METHODS.claudeManaged)
    expect(response).toMatchObject({ result: { autoContinue: true } });
  else if (method.startsWith("skills.") || historyMethods.has(method))
    expect(response).toMatchObject({ result: { method } });
  else if (response.error) {
    expect(response.error.code, JSON.stringify(response.error)).not.toBe(
      REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode,
    );
    expect(response.error.data).not.toMatchObject({
      detail: expect.stringMatching(/^(?:Unknown |Cannot read properties|.* is not a function)/),
    });
  } else expect(response.result).not.toBeUndefined();
});

it.each(["fixture.missing", ...nativeOnlyMethods])(
  "rejects unregistered method %s",
  async (method) => {
    expect(await rpc(method)).toMatchObject({
      error: { code: REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode },
    });
  },
);

it("writes all six accent choices and restores Iris after the runtime restarts", async () => {
  const dataDir = path.join(root!, "data");
  for (const preference of [
    "minimal-neutral",
    "vtron",
    "claude",
    "sakura",
    "ocean-breeze",
    "violet",
  ]) {
    const expected = { accent_theme_preference: preference };
    expect(await rpc(RUNTIME_METHODS.setAccentThemePreference, { preference })).toMatchObject({
      result: expected,
    });
    expect(JSON.parse(readFileSync(path.join(dataDir, "preferences.json"), "utf8"))).toMatchObject(
      expected,
    );
  }

  const environment = backend.environment;
  await backend.closeAsync();
  backend = new TypeScriptBackend(environment);
  expect((await rpc(BACKEND_INITIALIZE, { dataDir })).error).toBeUndefined();
  expect(await rpc(RUNTIME_METHODS.runtimeInfo)).toMatchObject({
    result: { accent_theme_preference: "violet" },
  });
});
