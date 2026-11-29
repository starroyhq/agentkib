// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BroadcastChannel } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { BACKEND_INITIALIZE } from "../../../packages/backend/src/migration";
import { NativeHistoryWork } from "../../../packages/backend/src/native-history-work";
import { canonicalize } from "../../../packages/backend/src/paths";
import { BackendStore } from "../../../packages/backend/src/store";

const { createIsolatedWorkerEnvironment } = createRequire(import.meta.url)(
  "../scripts/backend-worker-smoke-environment.cjs",
) as {
  createIsolatedWorkerEnvironment(root: string): NodeJS.ProcessEnv;
};
const workerFilename = path.resolve("dist-electron/backend-handoff-read.cjs");
const registeredWorkspace = "registered-workspace";
const archiveWorkspace = "legacy-manifest";
const operationId = "2be5173c-9122-44a8-b129-9cc7ff063c5c";
const targetSessionId = "ses_00000000000000000000000000000001";
const listParams = { workspaceId: registeredWorkspace };
const { listNativeImports, sanitizeSessionHandoff, runtimeInfo } = RUNTIME_METHODS;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function unusedPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address();
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === "string") throw new Error("No fixture port");
  return address.port;
}

function nativeReceipt(data: string) {
  const namespace = createHash("sha256").update(archiveWorkspace).digest("hex").slice(0, 32);
  const directory = path.join(data, "continuations", namespace, operationId, "import");
  mkdirSync(directory, { recursive: true });
  const plan = JSON.stringify({
    schema_version: 1,
    operation_id: operationId,
    workspace_id: archiveWorkspace,
    source_session_id: "fixture-source-session",
    target_agent: "opencode",
    target_session_id: targetSessionId,
  });
  const filename = path.join(directory, "plan.json");
  writeFileSync(filename, plan);
  writeFileSync(
    path.join(directory, "receipt.json"),
    JSON.stringify({
      schema_version: 1,
      plan_hash: createHash("sha256").update(plan).digest("hex"),
      target_session_id: targetSessionId,
      verified: true,
    }),
  );
  return filename;
}

async function fixture(worker?: (root: string, plan: string) => string) {
  const root = canonicalize(mkdtempSync(path.join(os.tmpdir(), "agentkib-transfer-read-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  const project = path.join(root, "project");
  for (const directory of [home, data, project, path.join(root, "bin"), path.join(home, "tmp")])
    mkdirSync(directory);
  const isolated = {
    ...createIsolatedWorkerEnvironment(home),
    PATH: path.join(root, "bin"),
  };
  // The backend overlays process.env. Mask every inherited alias, including Windows casing.
  const values = new Map(
    Object.entries(isolated).map(([key, value]) => [key.toUpperCase(), value]),
  );
  const environment = {
    ...Object.fromEntries(
      Object.keys(process.env).map((key) => [key, values.get(key.toUpperCase())]),
    ),
    ...isolated,
  };
  const database = path.join(data, "agentkib.db");
  const store = new BackendStore(database);
  try {
    store.sql.run(
      "INSERT INTO workspaces(id, canonical_path, name, manifest_workspace_id, status, last_discovered_at) VALUES (?, ?, ?, ?, ?, ?)",
      registeredWorkspace,
      project,
      "Transfer fixture",
      archiveWorkspace,
      "healthy",
      "2026-11-08T00:00:00Z",
    );
  } finally {
    store.close();
  }
  writeFileSync(
    path.join(data, "preferences.json"),
    JSON.stringify({
      session_index_enabled: false,
      session_content_search_enabled: false,
      mcp_network: { port: await unusedPort(), lan_enabled: false, lan_risk_accepted: false },
    }),
  );
  const plan = nativeReceipt(data);
  const filename = worker?.(root, plan);
  const backend = new TypeScriptBackend(
    environment,
    undefined,
    filename ? () => new NativeHistoryWork(filename) : undefined,
  );
  cleanups.push(() => backend.closeAsync());
  const frame = (method: string, params: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0",
    id: "read-fixture",
    method,
    params,
  });
  const initialized = await backend.handleAsync(frame(BACKEND_INITIALIZE, { dataDir: data }));
  expect(initialized.error).toBeUndefined();
  return {
    backend,
    data,
    database,
    direct: (method: string, params: Record<string, unknown>) =>
      backend.handle(frame(method, params)),
    request: (method: string, params?: Record<string, unknown>) =>
      backend.handleAsync(frame(method, params)),
  };
}

function blockedWorker(failDirectoryRead = false) {
  const channel = new BroadcastChannel(randomUUID());
  cleanups.push(() => channel.close());
  const entered = Promise.withResolvers<{
    threadId: number;
    buffer: SharedArrayBuffer;
    file: string;
  }>();
  channel.onmessage = ({ data }) => entered.resolve(data);
  return {
    entered: entered.promise,
    worker(root: string, plan: string) {
      const filename = path.join(root, "transfer-read.cjs");
      const method = failDirectoryRead ? "readdirSync" : "openSync";
      const tracked = failDirectoryRead ? path.resolve(plan, "../../..") : plan;
      writeFileSync(
        filename,
        `
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { BroadcastChannel, threadId } = require("node:worker_threads");
const tracked = ${JSON.stringify(tracked)};
const marker = ${JSON.stringify(path.join(root, "plan-read-entered"))};
const read = fs.${method};
fs.${method} = function(file, ...args) {
  if (file === tracked && !fs.existsSync(marker)) {
    fs.writeFileSync(marker, "entered");
    const buffer = new SharedArrayBuffer(4);
    const channel = new BroadcastChannel(${JSON.stringify(channel.name)});
    channel.postMessage({ threadId, buffer, file });
    channel.close();
    Atomics.wait(new Int32Array(buffer), 0, 0, 60_000);
    ${failDirectoryRead ? 'throw new Error("fixture archive read failed: " + file);' : ""}
  }
  return read.call(this, file, ...args);
};
syncBuiltinESMExports();
require(${JSON.stringify(workerFilename)});
`,
      );
      return filename;
    },
  };
}

function unblock(gate: Int32Array) {
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
}

function rebindArchive(database: string) {
  const writer = new DatabaseSync(database);
  try {
    writer
      .prepare("UPDATE workspaces SET manifest_workspace_id = ? WHERE id = ?")
      .run("changed-archive", registeredWorkspace);
  } finally {
    writer.close();
  }
}

it("registers the transfer reads and keeps success and error frames byte-for-byte identical", async () => {
  const direct = await fixture();
  const scheduled = await fixture(() => workerFilename);
  for (const method of [listNativeImports, sanitizeSessionHandoff])
    expect(scheduled.backend.runtimeMethodPolicy(method)).toMatchObject({
      lane: "read",
      timeoutMs: 30_000,
      concurrency: 8,
      trace: "method",
    });

  const cases = [
    [listNativeImports, listParams],
    [listNativeImports, { workspaceId: archiveWorkspace }],
    [listNativeImports, { workspaceId: "unknown-workspace" }],
    [listNativeImports, { workspaceId: 7 }],
    [sanitizeSessionHandoff, { format: "markdown", editedContent: "# First\nSecond\n" }],
    [sanitizeSessionHandoff, { format: "json", editedContent: '{"z":1,"password":"fixture"}' }],
    [sanitizeSessionHandoff, { format: "json", editedContent: "{" }],
    [sanitizeSessionHandoff, { format: "text", editedContent: "not a valid format" }],
  ] as const;
  for (const [method, params] of cases) {
    const expected = direct.direct(method, params);
    const response = await scheduled.request(method, params);
    expect(JSON.stringify(response)).toBe(
      JSON.stringify(expected.error ? expected : { ...expected, result: await expected.result }),
    );
  }
  expect((await scheduled.request(listNativeImports, listParams)).result).toMatchObject([
    {
      launch_request: { operation_id: operationId, workspace_id: archiveWorkspace },
      source_session_id: "fixture-source-session",
      target_session_id: targetSessionId,
      status: "verified",
    },
  ]);
  expect(
    (
      await scheduled.request(sanitizeSessionHandoff, {
        format: "json",
        editedContent: '{"password":"fixture"}',
      })
    ).result,
  ).toBe('{\n  "password": "[REDACTED]"\n}\n');
}, 15_000);

it("limits concurrent requests without blocking a fast RPC during a synchronous worker read", async () => {
  const blocked = blockedWorker();
  const runtime = await fixture(blocked.worker);
  const firstRead = runtime.request(listNativeImports, listParams);
  const { threadId, buffer } = await blocked.entered;
  const gate = new Int32Array(buffer);
  try {
    expect(threadId).toBeGreaterThan(0);
    const pending = Array.from({ length: 7 }, () => runtime.request(listNativeImports, listParams));
    const refused = await runtime.request(listNativeImports, listParams);
    expect(refused.error?.data).toEqual({ detail: "queue-full", stage: "not-dispatched" });
    expect((await runtime.request(runtimeInfo)).result).toMatchObject({ data_dir: runtime.data });
    expect(Atomics.load(gate, 0)).toBe(0);
    unblock(gate);
    const replies = await Promise.all([firstRead, ...pending]);
    expect(replies[0]?.result).toMatchObject([{ status: "verified" }]);
    expect(replies.every((reply) => JSON.stringify(reply) === JSON.stringify(replies[0]))).toBe(
      true,
    );
  } finally {
    unblock(gate);
  }
}, 15_000);

it("cancels a blocked import read at its deadline and serves the next read", async () => {
  const blocked = blockedWorker();
  const runtime = await fixture(blocked.worker);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const reading = runtime.request(listNativeImports, listParams);
  let settled = false;
  void reading.then(() => (settled = true));
  const { buffer } = await blocked.entered;
  const gate = new Int32Array(buffer);
  try {
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await reading).error?.data).toMatchObject({ detail: "deadline-exceeded" });
    vi.useRealTimers();
    expect((await runtime.request(listNativeImports, listParams)).result).toMatchObject([
      { status: "verified" },
    ]);
    expect(Atomics.load(gate, 0)).toBe(0);
  } finally {
    unblock(gate);
  }
}, 15_000);

it("rechecks native receipts' archive ownership after the worker read", async () => {
  const blocked = blockedWorker();
  const runtime = await fixture(blocked.worker);
  const reading = runtime.request(listNativeImports, listParams);
  const { buffer } = await blocked.entered;
  const gate = new Int32Array(buffer);
  try {
    rebindArchive(runtime.database);
  } finally {
    unblock(gate);
  }
  expect((await reading).error?.data).toEqual({
    detail: "Continuation workspace identity changed",
  });
  expect((await runtime.request(listNativeImports, listParams)).result).toEqual([]);
}, 15_000);

it.each([
  { rebound: true, description: "rejects an old archive error after a workspace rebind" },
  { rebound: false, description: "preserves the archive error while workspace identity is stable" },
])(
  "$description",
  async ({ rebound }) => {
    const blocked = blockedWorker(true);
    const runtime = await fixture(blocked.worker);
    const reading = runtime.request(listNativeImports, listParams);
    const { buffer, file } = await blocked.entered;
    try {
      if (rebound) rebindArchive(runtime.database);
    } finally {
      unblock(new Int32Array(buffer));
    }
    expect((await reading).error?.data).toEqual({
      detail: rebound
        ? "Continuation workspace identity changed"
        : `fixture archive read failed: ${file}`,
    });
  },
  15_000,
);
