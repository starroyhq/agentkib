// @vitest-environment node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { expect, it, onTestFinished } from "vitest";
import { BackendStore } from "../../../packages/backend/src/store";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import { startHost } from "./session-baseline/harness";

const { createIsolatedWorkerEnvironment } = createRequire(import.meta.url)(
  "../scripts/backend-worker-smoke-environment.cjs",
) as { createIsolatedWorkerEnvironment(root: string): NodeJS.ProcessEnv };

const bundle = resolve(process.env.AGENTKIB_TEST_BACKEND_BUNDLE ?? "dist-electron/backend.cjs");
const preload = fileURLToPath(new URL("fixtures/antigravity-scope-powercut.cjs", import.meta.url));
const acpScript = fileURLToPath(new URL("fixtures/antigravity-scope-acp.cjs", import.meta.url));
type Boundary = "after-ledger-commit" | "inside-index-transaction" | "after-index-commit";
type Barrier = {
  boundary: Boundary;
  pid: number;
  inTransaction: boolean;
  state: Record<string, unknown>;
};

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentkib-i1b-powercut-")));
  const close: (() => Promise<unknown>)[] = [];
  onTestFinished(async () => {
    try {
      for (const dispose of close.reverse()) await dispose();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const home = join(root, "home");
  const data = join(root, "data");
  const workspace = join(root, "project");
  const nativeId = randomUUID();
  const requestId = randomUUID();
  const library = join(home, ".gemini", "antigravity-cli", "conversations");
  const acpLog = join(root, "acp.ndjson");
  for (const path of [library, data, workspace, join(home, "tmp")])
    mkdirSync(path, { recursive: true });
  const index = join(data, "agentkib.db");
  const ledger = join(data, "codex-managed", "executions.sqlite");
  const store = new BackendStore(index);
  let sessionId: string;
  try {
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "workspace",
      workspace,
      "Offline workspace",
      "healthy",
      "2026-11-20T00:00:00Z",
    );
    sessionId = store.sessions.id("antigravity", nativeId);
  } finally {
    store.close();
  }
  const listener = createServer();
  await new Promise<void>((done, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", done);
  });
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((done, reject) => {
    listener.close((error) => (error ? reject(error) : done()));
  });
  writeFileSync(
    join(data, "preferences.json"),
    JSON.stringify({
      session_index_enabled: true,
      session_content_search_enabled: false,
      mcp_network: { port, lan_enabled: false, lan_risk_accepted: false },
    }),
  );
  const executable = join(root, "agy");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(
    executable,
    ["#!/bin/sh", `exec ${quote(process.execPath)} ${quote(acpScript)} "$@"`, ""].join("\n"),
    { mode: 0o700 },
  );
  writeFileSync(acpLog, "");
  const environment = {
    ...createIsolatedWorkerEnvironment(home),
    PATH: "/usr/bin:/bin",
    AGENTKIB_DATA_DIR: data,
    AGENTKIB_CATALOG_SCOPE: "owned",
    AGENTKIB_DSH_PLUGIN_DIR: "",
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
    AGENTKIB_ANTIGRAVITY_PRIVATE_ROOT: root,
    AGENTKIB_ANTIGRAVITY_ACP_BIN: executable,
    AK_I1B_ACP_LOG: acpLog,
    AK_I1B_NATIVE: nativeId,
    AK_I1B_REQUEST: requestId,
    AK_I1B_SESSION: sessionId,
    AK_I1B_INDEX: index,
    AK_I1B_LEDGER: ledger,
  };
  return {
    root,
    workspace,
    data,
    index,
    ledger,
    sessionId,
    nativeId,
    requestId,
    environment,
    close,
    frames: () =>
      readFileSync(acpLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line).method as string),
    replaceSource() {
      const trajectory = join(library, nativeId + ".db");
      const original = statSync(trajectory, { bigint: true });
      renameSync(trajectory, trajectory + ".original");
      new DatabaseSync(trajectory).close();
      const replacement = statSync(trajectory, { bigint: true });
      expect([replacement.dev, replacement.ino]).not.toEqual([original.dev, original.ino]);
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function startRuntime(f: Fixture, boundary?: Boundary) {
  const child = spawn(process.execPath, ["--require", preload, bundle], {
    cwd: f.root,
    env: { ...f.environment, AK_I1B_BOUNDARY: boundary },
    stdio: "pipe",
  });
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>();
  const barrier = Promise.withResolvers<Barrier>();
  const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let stderr = "";
  let dead = false;
  child.stdin.on("error", () => {});
  child.once("error", (error) => {
    for (const request of pending.values()) request.reject(error);
    exit.reject(error);
  });
  child.once("exit", (code, signal) => {
    dead = true;
    for (const request of pending.values())
      request.reject(new Error(`Backend exited ${signal ?? code}\n${stderr}`));
    pending.clear();
    exit.resolve({ code, signal });
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    if (line.startsWith("I1B_BOUNDARY ")) barrier.resolve(JSON.parse(line.slice(13)));
    else stderr = (stderr + line + "\n").slice(-8192);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const response = JSON.parse(line);
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    if (response.error) request.reject(new RuntimeRequestError(response.error));
    else request.resolve(response.result);
  });
  async function kill() {
    if (!dead) child.kill("SIGKILL");
    return exit.promise;
  }
  f.close.push(kill);
  async function rpc(method: string, params: unknown) {
    if (dead) throw new Error("Backend already exited");
    const id = randomUUID();
    const reply = Promise.withResolvers<unknown>();
    pending.set(id, reply);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return reply.promise;
  }
  const rpcDeadline = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) =>
      signal.addEventListener(
        "abort",
        () => {
          reject(new Error(`Backend timed out\n${stderr}`));
        },
        { once: true },
      ),
    );
  await Promise.race([
    rpc("backend.initialize", { dataDir: f.data }),
    rpcDeadline(AbortSignal.timeout(10_000)),
  ]);
  return {
    child,
    rpc,
    kill,
    async freezeWhile(reply: Promise<unknown>) {
      return Promise.race([
        barrier.promise,
        reply.then((result) => {
          throw new Error(
            `Create completed before ${boundary}: ${JSON.stringify(result)}\n${stderr}`,
          );
        }),
        rpcDeadline(AbortSignal.timeout(10_000)),
      ]);
    },
  };
}

function query(path: string, sql: string, ...params: SQLInputValue[]) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

function indexState(f: Fixture) {
  return query(
    f.index,
    `SELECT
    (SELECT COUNT(*) FROM conversation_sessions WHERE id=?) AS indexed,
    (SELECT COUNT(*) FROM session_scope_registry WHERE session_id=?) AS registered,
    (SELECT scope FROM session_scope_registry WHERE session_id=?) AS scope,
    (SELECT evidence FROM session_scope_registry WHERE session_id=?) AS evidence,
    (SELECT revoked_at FROM session_scope_registry WHERE session_id=?) AS revoked_at,
    registry_generation AS generation
    FROM session_scope_registry_meta WHERE id=1`,
    f.sessionId,
    f.sessionId,
    f.sessionId,
    f.sessionId,
    f.sessionId,
  );
}

function claim(f: Fixture) {
  return query(
    f.ledger,
    `SELECT c.device_id, c.request_id, c.phase, c.settlement_state, c.result,
    o.native_id, o.session_id, o.origin_state
    FROM managed_commands c JOIN managed_session_origins o ON o.create_request_id=c.request_id
    WHERE c.request_id=?`,
    f.requestId,
  );
}

async function desktopCreate(f: Fixture, runtime: Awaited<ReturnType<typeof startRuntime>>) {
  const host = await startHost({
    root: f.root,
    workspace: f.workspace,
    rpc: runtime.rpc,
    projectAgentPlatform: "darwin",
  });
  f.close.push(host.dispose);
  const { body } = await host.desktop("/access");
  const bootId = (body as { bootId: string }).bootId;
  return {
    invoke: () =>
      host.desktop("/managed/create", {
        bootId,
        requestId: f.requestId,
        agent: "antigravity",
        workspaceId: "workspace",
        prompt: "I1b fixture prompt",
      }),
    close: host.dispose,
  };
}

it.skipIf(process.platform === "win32").each([
  ["after-ledger-commit", false],
  ["inside-index-transaction", false],
  ["after-index-commit", false],
  ["after-ledger-commit", true],
] as const)(
  "I1b recovers the actual host SIGKILL at %s (replace native source: %s)",
  async (boundary, replaceSource) => {
    const f = await fixture();
    const first = await startRuntime(f, boundary);
    const firstDesktop = await desktopCreate(f, first);
    let repliedBeforeExit = false;
    const attempt = firstDesktop.invoke().then((reply) => {
      repliedBeforeExit = first.child.signalCode === null;
      return reply;
    });
    const observed = await first.freezeWhile(attempt);
    expect(observed).toMatchObject({
      boundary,
      pid: first.child.pid,
      inTransaction: boundary === "inside-index-transaction",
      state: {
        session_id: f.sessionId,
        ...(boundary === "after-ledger-commit"
          ? { phase: "resolved", settlement_state: "completed" }
          : { scope: "owned", evidence: "created" }),
      },
    });
    const settled = claim(f);
    expect(settled).toMatchObject({
      device_id: "desktop-local",
      request_id: f.requestId,
      session_id: f.sessionId,
      native_id: f.nativeId,
      phase: "resolved",
      settlement_state: "completed",
      origin_state: "accepted-completed",
    });
    const firstFrames = f.frames();
    expect(firstFrames).toEqual(["spawn", "initialize", "session/new", "session/prompt"]);
    const committed = boundary === "after-index-commit" ? 1 : 0;
    const beforeKill = indexState(f);
    expect(beforeKill).toMatchObject({
      indexed: committed,
      registered: committed,
      generation: committed,
    });

    // The child cannot finish its real SQLite call or emit a reply after the barrier.
    expect(await first.kill()).toEqual({ code: null, signal: "SIGKILL" });
    await attempt.catch(() => undefined);
    expect(repliedBeforeExit).toBe(false);
    await firstDesktop.close();
    expect(indexState(f)).toEqual(beforeKill);
    if (replaceSource) f.replaceSource();

    const second = await startRuntime(f);
    expect(second.child.pid).not.toEqual(first.child.pid);
    const secondDesktop = await desktopCreate(f, second);
    const catalog = () =>
      second.rpc(RUNTIME_METHODS.workspaceSessions, { workspaceId: "workspace" });
    if (committed)
      expect(await catalog()).toContainEqual(expect.objectContaining({ id: f.sessionId }));
    else expect(await catalog()).not.toContainEqual(expect.objectContaining({ id: f.sessionId }));
    expect(await secondDesktop.invoke()).toMatchObject({
      status: 200,
      body: { accepted: true, completed: true, requestId: f.requestId, sessionId: f.sessionId },
    });
    const published = indexState(f);
    expect(published).toMatchObject({
      registered: replaceSource ? 0 : 1,
      generation: replaceSource ? 0 : 1,
      scope: replaceSource ? null : "owned",
      evidence: replaceSource ? null : "created",
    });
    if (replaceSource)
      expect(await catalog()).not.toContainEqual(expect.objectContaining({ id: f.sessionId }));
    else expect(await catalog()).toContainEqual(expect.objectContaining({ id: f.sessionId }));

    await secondDesktop.close();
    const replayDesktop = await desktopCreate(f, second);
    expect(await replayDesktop.invoke()).toMatchObject({
      status: 200,
      body: { accepted: true, completed: true, requestId: f.requestId, sessionId: f.sessionId },
    });
    expect(indexState(f)).toEqual(published);
    expect(claim(f)).toEqual(settled);
    expect(f.frames()).toEqual(firstFrames);
    console.info(
      "I1B powercut",
      JSON.stringify({
        boundary,
        signal: first.child.signalCode,
        replaceSource,
        committedBeforeExit: beforeKill?.registered,
        registeredAfterReplay: published?.registered,
        generationAfterReplay: published?.generation,
        initialNew: firstFrames.filter((method) => method === "session/new").length,
        initialPrompt: firstFrames.filter((method) => method === "session/prompt").length,
        additionalNativeFrames: f.frames().length - firstFrames.length,
      }),
    );
  },
  30_000,
);
