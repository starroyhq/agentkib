// @vitest-environment node
import { CLAUDE_BRIDGE_PATHS } from "@agentkib/runtime-protocol";
import { createHash, randomUUID } from "node:crypto";
import { request } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeBridge,
  type ClaudeBridgeTarget,
} from "../../../packages/backend/src/agents/claude/claude-bridge";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { ClaudeManagedRunnerProcess } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { ClaudeSessionOwnerProbe } from "../../../packages/backend/src/agents/claude/claude-session-owner";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { BackendStore } from "../../../packages/backend/src/store";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  readUnknownManagedCommands,
} from "../../../packages/backend/src/managed-ledger";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import type { Commands } from "../../../packages/backend/src/commands";
import { SessionReaders } from "../../../packages/backend/src/session-readers";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
  }
});

function fixture(
  options: {
    idleTimeoutMs?: number;
    badRegistry?: boolean;
    managedAliasOnly?: boolean;
    rollbackOwnership?: boolean;
  } = {},
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-bridge-auto-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const config = path.join(home, ".claude");
  const bin = path.join(root, "bin");
  const managed = path.join(root, "claude-managed");
  for (const directory of [workspace, home, config, bin, managed])
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  const sessionId = randomUUID();
  const nativeId = randomUUID();
  const indexedId = options.managedAliasOnly ? `indexed-${nativeId}` : sessionId;
  const transcript = path.join(config, `${nativeId}.jsonl`);
  const userId = randomUUID();
  writeFileSync(
    transcript,
    [
      {
        type: "user",
        uuid: userId,
        sessionId: nativeId,
        cwd: workspace,
        message: { role: "user", content: "Synthetic existing question" },
      },
      {
        type: "assistant",
        uuid: randomUUID(),
        parentUuid: userId,
        sessionId: nativeId,
        cwd: workspace,
        message: { role: "assistant", stop_reason: "end_turn", content: [] },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const log = path.join(root, "frames.jsonl");
  writeFileSync(
    path.join(bin, "claude"),
    `#!${process.execPath}\n${String.raw`
const fs = require("node:fs");
if (process.argv[2] === "--version") { console.log("2.1.302 (Claude Code)"); process.exit(0); }
const log = value => fs.appendFileSync(process.env.BRIDGE_AUTO_LOG, JSON.stringify(value) + "\n");
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
log({ started: true, pid: process.pid, args: process.argv.slice(2) });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line); log(frame);
  if (frame.type === "control_request") send({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: { models: [], commands: [] }
  }});
  else if (frame.type === "user") {
    fs.appendFileSync(process.env.CLAUDE_CONFIG_DIR + "/" + frame.session_id + ".jsonl",
      JSON.stringify({ type: "user", uuid: frame.uuid, sessionId: frame.session_id,
        cwd: process.cwd(), message: frame.message }) + "\n");
    send({ type: "assistant", parent_tool_use_id: null, message: {
      id: frame.uuid, model: "fixture-model", usage: { input_tokens: 1 }, content: []
    }});
    send({ type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: { "fixture-model": { contextWindow: 100 } } });
  }
});
`}`,
    { mode: 0o700 },
  );
  const environment = {
    PATH: bin,
    HOME: home,
    CLAUDE_CONFIG_DIR: config,
    XDG_DATA_HOME: path.join(home, "data"),
    BRIDGE_AUTO_LOG: log,
    ...(options.rollbackOwnership && { AGENTKIB_CLAUDE_MANAGED_OWNERSHIP: "0" }),
  };
  const target: ClaudeBridgeTarget = {
    sessionId,
    nativeId,
    workspaceId: "workspace",
    workspace,
    registeredWorkspace: workspace,
  };
  const ownership = vi
    .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
    .mockResolvedValue({ kind: "idle" });
  const verifyBridgeWorktree = vi.fn(() => transcript);
  let bridge: ClaudeBridge;
  const continuation = {
    idleTimeoutMs: options.idleTimeoutMs ?? 600_000,
    maintenanceIntervalMs: 20,
    isSessionBridged: (id: string) => {
      bridge.assertRegistryValid();
      return bridge.blocksManagedResume(id);
    },
  };
  const owner = new ClaudeManagedReadOwner(
    {
      workspacePath: () => workspace,
      sessions: {
        id: (_agent: string, id: string) => (id === nativeId ? indexedId : id),
        get: (id: string) =>
          id === indexedId
            ? {
                agent: "claude-code",
                workspace_id: "workspace",
                sidechain: false,
                availability: "readable",
              }
            : undefined,
      },
    } as unknown as BackendStore,
    {
      verifiedClaudeControlTarget: (id: string) => {
        if (id !== nativeId) throw new Error("unverified-session-identity");
        return transcript;
      },
      verifiedClaudeReadSource: () => ({
        nativeId,
        workspaceId: "workspace",
        workspace,
        transcript,
      }),
      claudeControlWorkspace: () => workspace,
      verifiedClaudeBridgeTranscript: SessionReaders.prototype.verifiedClaudeBridgeTranscript,
      verifyClaudeBridgeWorktree: verifyBridgeWorktree,
    } as unknown as SessionReaders,
    {
      run: vi.fn(async (_command: string, args: string[]) => {
        expect(args).toEqual(["--version"]);
        return { success: true, bytes: Buffer.from("2.1.302 (Claude Code)\n") };
      }),
    } as unknown as Commands,
    root,
    environment,
    randomUUID(),
    undefined,
    continuation,
  );
  cleanups.push(() => owner.shutdown());
  writeFileSync(
    path.join(managed, `${sessionId}.json`),
    JSON.stringify({
      version: 1,
      id: sessionId,
      workspaceId: "workspace",
      workspace,
      registeredWorkspace: workspace,
      home: config,
      nativeId,
      title: "Synthetic",
      createdAt: new Date().toISOString(),
      adopted: true,
      released: false,
      fresh: false,
      fingerprint: createHash("sha256")
        .update(JSON.stringify([nativeId.toLowerCase(), workspace]))
        .update(readFileSync(transcript))
        .digest("hex"),
      completedRequests: [],
      snapshot: {
        status: "idle",
        revision: 0,
        turnId: null,
        sendEnabled: true,
        stopEnabled: false,
        approvals: [],
        questions: [],
        streamText: "",
      },
    }),
    { mode: 0o600 },
  );
  if (options.badRegistry) {
    mkdirSync(path.join(root, "claude-bridge"), { mode: 0o700 });
    writeFileSync(path.join(root, "claude-bridge", "bindings-v1.json"), "{corrupt", {
      mode: 0o600,
    });
  }
  bridge = new ClaudeBridge({
    dataDir: root,
    bootId: owner.bootId,
    platform: "darwin",
    pluginDirectory: path.join(root, "plugin"),
    target: (id, sourceId) => owner.nativeBridgeTarget(id, sourceId),
    validate: (value, forControl, bindingId) =>
      owner.validateNativeBridgeTarget(value, forControl, bindingId),
    publish: () => {},
  });
  cleanups.push(() => bridge.close());
  const sends = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
  const frames = (): Array<Record<string, unknown>> =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const send = async (id = sessionId) => {
    const live = await owner.live(id, true);
    return owner.request({
      operation: "send",
      sessionId: id,
      requestId: randomUUID(),
      deviceId: "agentkib-local-owner",
      runtimeBootId: owner.bootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Synthetic continuation",
    });
  };
  const running = () => sends.mock.contexts.findLast((runner) => runner.sessionId === nativeId)!;
  const dispatch = async () => {
    await expect(send()).resolves.toMatchObject({ accepted: true });
    await expect.poll(() => running().snapshot().status).toBe("idle");
  };
  const connect = async () => {
    const result = (await bridge.management({
      operation: "bridge-challenge",
      sessionId,
      deviceId: "agentkib-local-owner",
    })) as { challenge: string };
    const ticket = JSON.parse(Buffer.from(result.challenge, "base64url").toString()) as {
      socketPath: string;
      ticket: string;
    };
    const instanceId = randomUUID();
    const post = (route: string, value: Record<string, unknown>, token?: string) =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = request(
          {
            socketPath: ticket.socketPath,
            path: route,
            method: "POST",
            headers: {
              Host: "localhost",
              "Content-Type": "application/json",
              Connection: "close",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            response.on("end", () =>
              resolve({
                status: response.statusCode!,
                body: JSON.parse(Buffer.concat(chunks).toString()),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(value));
      });
    const paired = await post(CLAUDE_BRIDGE_PATHS.pair, {
      protocol: 1,
      nativeId,
      cwd: workspace,
      cliVersion: "2.1.301",
      pluginVersion: "0.4.0",
      nativeCapabilities: {
        version: 1,
        available: [
          "session-identity",
          "session-messages",
          "session-usage",
          "credential-store",
          "credential-read",
        ],
      },
      instanceId,
      ticket: ticket.ticket,
    });
    expect(paired.status, JSON.stringify(paired.body)).toBe(200);
    expect(bridge.handles(sessionId)).toBe(true);
    const { bindingId, leaseId, token } = paired.body as {
      bindingId: string;
      leaseId: string;
      token: string;
    };
    const report = (value: Record<string, unknown>) =>
      post(
        CLAUDE_BRIDGE_PATHS.results,
        { bindingId, leaseId, nativeId, cwd: workspace, instanceId, ...value },
        token,
      );
    return { bindingId, report };
  };
  return {
    root,
    owner,
    bridge,
    target,
    ownership,
    sends,
    send,
    dispatch,
    running,
    frames,
    connect,
    environment,
    indexedId,
    verifyBridgeWorktree,
  };
}

async function rejection(action: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    return (await action) as Record<string, unknown>;
  } catch (error) {
    return { accepted: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function legacyBindingFixture(
  mode:
    | "settled"
    | "unresolved"
    | "active-legacy"
    | "missing-workspace"
    | "wrong-scope"
    | "wrong-credential"
    | "overlap"
    | "canonical-revoked"
    | "dev-revoked"
    | "dev-declined"
    | "canonical-inflight"
    | "canonical-unresolved",
) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-shared-bridge-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const dataDir = path.join(home, "Application Support/ai.agentkib");
  const legacyDataDir = path.join(home, "Application Support/ai.agentkib.dev");
  const legacyRoot = path.join(legacyDataDir, "claude-bridge");
  const discovery = path.join(home, ".agentkib", "claude-bridge", "auto-v1.json");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(legacyRoot, { recursive: true, mode: 0o700 });
  const nativeId = randomUUID();
  const bindingId = randomUUID();
  const sessionId = randomUUID();
  const legacySessionId = randomUUID();
  const token = "d".repeat(64);
  const oldSocket = "/tmp/synthetic-legacy-dev-bridge.sock";
  const workspace = path.join(home, "projects", "session");
  mkdirSync(workspace, { recursive: true });
  const legacyTarget = {
    sessionId: legacySessionId,
    nativeId,
    workspaceId: "legacy-workspace",
    workspace,
    registeredWorkspace: workspace,
  };
  const target = {
    ...legacyTarget,
    sessionId,
    workspaceId: "canonical-workspace",
    registeredWorkspace: mode === "wrong-scope" ? path.dirname(workspace) : workspace,
  };
  const registry = path.join(legacyRoot, "bindings-v1.json");
  const originalRegistry = JSON.stringify({
    version: 1,
    bindings: [
      {
        version: 1,
        bindingId,
        target: legacyTarget,
        token,
        revoked: mode === "dev-revoked",
        inflight: null,
      },
    ],
  });
  writeFileSync(registry, originalRegistry, { mode: 0o600 });
  const credentialPath = path.join(legacyRoot, `${bindingId}.credential.json`);
  const originalCredential = JSON.stringify({
    protocol: 1,
    nativeId,
    cwd: workspace,
    bindingId,
    token: mode === "wrong-credential" ? "b".repeat(64) : token,
    socketPath: oldSocket,
  });
  writeFileSync(credentialPath, originalCredential, { mode: 0o600 });
  if (mode === "dev-declined")
    writeFileSync(
      path.join(legacyRoot, "auto-v1.json"),
      JSON.stringify({
        version: 1,
        disabledWorkspaces: [],
        declined: [nativeId],
        autoBindings: [],
      }),
      { mode: 0o600 },
    );
  const canonicalBindingId = randomUUID();
  const canonicalToken = "e".repeat(64);
  const canonicalRoot = path.join(dataDir, "claude-bridge");
  const canonicalRegistry = path.join(canonicalRoot, "bindings-v1.json");
  const originalCanonicalRegistry = JSON.stringify({
    version: 1,
    bindings: [
      {
        version: 1,
        bindingId: canonicalBindingId,
        target,
        token: canonicalToken,
        revoked: mode === "canonical-revoked",
        inflight:
          mode === "canonical-inflight"
            ? { requestId: randomUUID(), commandId: randomUUID(), turnId: null }
            : null,
      },
    ],
  });
  if (mode === "overlap" || mode.startsWith("canonical-") || mode.startsWith("dev-")) {
    mkdirSync(canonicalRoot, { mode: 0o700 });
    writeFileSync(canonicalRegistry, originalCanonicalRegistry, { mode: 0o600 });
  }
  if (mode === "active-legacy")
    cleanups.push(acquirePortableFileLease(path.join(legacyRoot, "broker.lock")));
  const requestId = randomUUID();
  if (mode === "unresolved" || mode === "canonical-unresolved") {
    const receiptDir = mode === "unresolved" ? legacyDataDir : dataDir;
    claimManagedCommand(
      receiptDir,
      requestId,
      mode === "unresolved" ? legacySessionId : sessionId,
      "a".repeat(64),
      "agentkib-local-owner",
      {
        operation: "send",
        bindingId: mode === "unresolved" ? bindingId : canonicalBindingId,
        nativeId,
      },
    );
    dispatchManagedCommand(receiptDir, requestId);
  }
  const options: ConstructorParameters<typeof ClaudeBridge>[0] = {
    dataDir,
    legacyDataDir,
    sessionIdForNative: () => sessionId,
    bootId: randomUUID(),
    platform: "darwin",
    pluginDirectory: path.join(home, "plugin"),
    target: async () => target,
    autoTarget: async () => {
      if (mode === "missing-workspace") throw new Error("workspace-not-registered");
      return target;
    },
    validate: vi.fn(),
    publish: () => {},
    discoveryFile: discovery,
  };
  const start = () => {
    const bridge = new ClaudeBridge(options);
    cleanups.push(() => bridge.close());
    bridge.initialize();
    return bridge;
  };
  return {
    bridge: start(),
    start,
    dataDir,
    legacyDataDir,
    oldSocket,
    registry,
    originalRegistry,
    canonicalRegistry,
    originalCanonicalRegistry,
    canonicalBindingId,
    canonicalToken,
    credentialPath,
    originalCredential,
    discovery,
    bindingId,
    token,
    nativeId,
    workspace,
    sessionId,
    legacySessionId,
    requestId,
  };
}

function reconnectLegacyBinding(
  f: ReturnType<typeof legacyBindingFixture>,
  credential: { socketPath: string; token: string; bindingId: string },
) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request(
      {
        socketPath: credential.socketPath,
        path: "/v1/reconnect",
        method: "POST",
        headers: {
          Host: "localhost",
          Authorization: `Bearer ${credential.token}`,
          Connection: "close",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(
      JSON.stringify({
        protocol: 1,
        bindingId: credential.bindingId,
        nativeId: f.nativeId,
        cwd: f.workspace,
        cliVersion: "2.1.301",
        pluginVersion: "0.4.0",
        instanceId: randomUUID(),
        nativeCapabilities: {
          version: 1,
          available: [
            "session-identity",
            "session-messages",
            "session-usage",
            "credential-store",
            "credential-read",
          ],
        },
      }),
    );
  });
}

describe.skipIf(!["darwin", "linux"].includes(process.platform))("shared Claude bridge", () => {
  it("preserves a verified legacy Dev binding and reconnects it on the shared socket", async () => {
    const f = legacyBindingFixture("settled");
    await expect.poll(() => existsSync(f.discovery)).toBe(true);
    expect(readFileSync(f.registry, "utf8")).toBe(f.originalRegistry);
    const credential = JSON.parse(readFileSync(f.credentialPath, "utf8"));
    expect(credential).toMatchObject({
      bindingId: f.bindingId,
      token: f.token,
      nativeId: f.nativeId,
    });
    expect(credential.socketPath).not.toBe(f.oldSocket);
    const response = await reconnectLegacyBinding(f, credential);
    expect(response).toMatchObject({
      status: 200,
      body: { bindingId: f.bindingId, token: f.token, leaseId: expect.any(String) },
    });
    expect(f.bridge.blocksManagedResume(f.sessionId)).toBe(true);
  });

  it("reuses the existing canonical binding from an overlapping Dev credential after restart", async () => {
    const f = legacyBindingFixture("overlap");
    await expect.poll(() => existsSync(f.discovery)).toBe(true);
    const credential = JSON.parse(readFileSync(f.credentialPath, "utf8"));
    expect(credential).toMatchObject({
      bindingId: f.canonicalBindingId,
      token: f.canonicalToken,
      nativeId: f.nativeId,
      cwd: f.workspace,
    });
    expect(credential.socketPath).not.toBe(f.oldSocket);
    expect(readFileSync(f.registry, "utf8")).toBe(f.originalRegistry);
    expect(readFileSync(f.canonicalRegistry, "utf8")).toBe(f.originalCanonicalRegistry);
    await f.bridge.close();

    // The older plugin keeps the Dev path in its local store even after reconnecting.
    writeFileSync(f.credentialPath, JSON.stringify({ ...credential, socketPath: f.oldSocket }));
    const restarted = f.start();
    await expect.poll(() => existsSync(f.discovery)).toBe(true);
    const rewritten = JSON.parse(readFileSync(f.credentialPath, "utf8"));
    expect(rewritten).toEqual(credential);
    await expect(reconnectLegacyBinding(f, rewritten)).resolves.toMatchObject({
      status: 200,
      body: { bindingId: f.canonicalBindingId, token: f.canonicalToken },
    });
    expect(restarted.blocksManagedResume(f.sessionId)).toBe(true);
  });

  it.each([
    "canonical-revoked",
    "dev-revoked",
    "dev-declined",
    "canonical-inflight",
    "canonical-unresolved",
  ] as const)("keeps both bindings untouched when the overlap is %s", async (mode) => {
    const f = legacyBindingFixture(mode);
    await expect.poll(() => existsSync(f.discovery)).toBe(true);
    expect(readFileSync(f.registry, "utf8")).toBe(f.originalRegistry);
    expect(readFileSync(f.canonicalRegistry, "utf8")).toBe(f.originalCanonicalRegistry);
    expect(readFileSync(f.credentialPath, "utf8")).toBe(f.originalCredential);
    if (mode === "canonical-unresolved")
      expect(readUnknownManagedCommands(f.dataDir, f.sessionId)).toEqual([
        expect.objectContaining({ requestId: f.requestId }),
      ]);
  });

  it.each([
    "missing-workspace",
    "wrong-scope",
    "wrong-credential",
    "unresolved",
    "active-legacy",
  ] as const)("leaves the old Dev binding intact when migration is %s", async (mode) => {
    const f = legacyBindingFixture(mode);
    await expect.poll(() => existsSync(f.discovery)).toBe(true);
    expect(readFileSync(f.registry, "utf8")).toBe(f.originalRegistry);
    expect(readFileSync(f.credentialPath, "utf8")).toBe(f.originalCredential);
    expect(existsSync(path.join(f.dataDir, "claude-bridge", "bindings-v1.json"))).toBe(false);
    if (mode === "unresolved" || mode === "active-legacy") {
      expect(() => f.bridge.blocksManagedResume(f.sessionId)).toThrow(
        "control-outcome-unconfirmed",
      );
      await expect(f.bridge.request({ sessionId: f.sessionId, operation: "send" })).rejects.toThrow(
        "control-outcome-unconfirmed",
      );
      if (mode === "unresolved")
        expect(readUnknownManagedCommands(f.legacyDataDir, f.legacySessionId)).toEqual([
          expect.objectContaining({ requestId: f.requestId }),
        ]);
    } else expect(f.bridge.blocksManagedResume(f.sessionId)).toBe(false);
  });
});

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "Claude automatic continuation and terminal bridge exclusion",
  () => {
    it("binds and revalidates the terminal's verified worktree against its original session directory", async () => {
      const f = fixture({ managedAliasOnly: true });
      rmSync(path.join(f.root, "claude-managed", `${f.target.sessionId}.json`));
      const source = f.target.workspace;
      const worktree = path.join(source, ".claude", "worktrees", "native-worktree");
      mkdirSync(worktree, { recursive: true });
      const target = await f.owner.nativeBridgeTarget(f.indexedId, f.target.nativeId, worktree);
      expect(target).toMatchObject({ workspace: worktree, registeredWorkspace: source });
      expect(f.verifyBridgeWorktree).toHaveBeenCalledWith(f.target.nativeId, source, worktree);
      f.verifyBridgeWorktree.mockClear();
      f.owner.validateNativeBridgeTarget(target, true);
      expect(f.verifyBridgeWorktree).toHaveBeenCalledWith(f.target.nativeId, source, worktree);
    });

    it("admits the terminal plugin after automatic idle retirement without manual release", async () => {
      const f = fixture({ idleTimeoutMs: 50 });
      await f.dispatch();
      await expect.poll(() => f.running().hasWorker).toBe(false);
      await expect(
        f.owner.nativeBridgeTarget(f.target.sessionId, f.target.nativeId),
      ).resolves.toEqual(f.target);
      expect(() => f.owner.validateNativeBridgeTarget(f.target, false)).not.toThrow();
      expect(() => f.owner.validateNativeBridgeTarget(f.target, true)).not.toThrow();
      await f.connect();
    });

    it("rejects bridge admission while an owned worker is alive", async () => {
      const f = fixture();
      await f.dispatch();
      expect(f.running().hasWorker).toBe(true);
      await expect(
        f.owner.nativeBridgeTarget(f.target.sessionId, f.target.nativeId),
      ).rejects.toThrow("session-already-managed");
      expect(() => f.owner.validateNativeBridgeTarget(f.target, false)).toThrow(
        "session-already-managed",
      );
    });

    it("fences bridge admission during the asynchronous startup guard", async () => {
      const f = fixture();
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const entered = new Promise<void>((resolve) => (reached = resolve));
      f.ownership.mockImplementation(async () => {
        if (f.sends.mock.calls.length > 0) {
          reached();
          await blocked;
        }
        return { kind: "idle" };
      });
      const sending = f.send();
      try {
        await entered;
        expect(f.frames()).toEqual([]);
        await expect(
          f.owner.nativeBridgeTarget(f.target.sessionId, f.target.nativeId),
        ).rejects.toThrow("session-already-managed");
        expect(() => f.owner.validateNativeBridgeTarget(f.target, false)).toThrow(
          "session-already-managed",
        );
      } finally {
        release();
        await sending;
      }
    });

    it.each(["send", "release"] as const)(
      "distinguishes a pending %s receipt from an active managed writer",
      async (operation) => {
        const f = fixture();
        const id = randomUUID();
        claimManagedCommand(
          f.root,
          id,
          f.target.sessionId,
          "a".repeat(64),
          "agentkib-local-owner",
          {
            operation,
            executionMode: "claude-managed",
            nativeId: f.target.nativeId,
            workspaceId: f.target.workspaceId,
          },
        );
        dispatchManagedCommand(f.root, id);
        const target = f.owner.nativeBridgeTarget(f.target.sessionId, f.target.nativeId);
        const validate = () => f.owner.validateNativeBridgeTarget(f.target, true);
        if (operation === "release") {
          await expect(target).rejects.toThrow("control-outcome-unconfirmed");
          expect(validate).toThrow("control-outcome-unconfirmed");
        } else {
          await expect(target).resolves.toEqual(f.target);
          expect(validate).not.toThrow();
        }
        expect(readUnknownManagedCommands(f.root, f.target.sessionId)).toEqual([
          expect.objectContaining({ requestId: id }),
        ]);
        expect(f.frames()).toEqual([]);
      },
    );

    it("allows only the authenticated binding to report its matching unresolved terminal command", async () => {
      const f = fixture();
      const binding = await f.connect();
      const id = randomUUID();
      const commandId = randomUUID();
      claimManagedCommand(f.root, id, f.target.sessionId, "d".repeat(64), "agentkib-local-owner", {
        operation: "send",
        executionMode: "claude-follower",
        nativeId: f.target.nativeId,
        workspaceId: f.target.workspaceId,
        bindingId: binding.bindingId,
        commandId,
        runtimeBootId: f.owner.bootId,
      });
      dispatchManagedCommand(f.root, id);
      const lookup = () =>
        readControlReceipt(f.root, { requestId: id, deviceId: "agentkib-local-owner" });
      const ack = { commandId, status: "accepted", turnId: randomUUID(), revision: 1 };
      await expect(binding.report({ ...ack, bindingId: randomUUID() })).resolves.toMatchObject({
        status: 401,
      });
      await expect(binding.report({ ...ack, leaseId: randomUUID() })).resolves.toMatchObject({
        status: 410,
      });
      await expect(binding.report({ ...ack, commandId: randomUUID() })).resolves.toMatchObject({
        status: 200,
      });
      expect(lookup()).toMatchObject({ status: "unknown", ack: null, requestId: id });
      await expect(binding.report(ack)).resolves.toMatchObject({ status: 200 });
      expect(lookup()).toMatchObject({ status: "accepted", requestId: id });
      expect(f.frames()).toEqual([]);
    });

    it.each(["managed", "other workspace"] as const)(
      "never treats a command from %s as this terminal binding's recovery evidence",
      async (scope) => {
        const f = fixture();
        const binding = await f.connect();
        const id = randomUUID();
        const commandId = randomUUID();
        claimManagedCommand(
          f.root,
          id,
          f.target.sessionId,
          "e".repeat(64),
          "agentkib-local-owner",
          {
            operation: "send",
            executionMode: scope === "managed" ? "claude-managed" : "claude-follower",
            nativeId: f.target.nativeId,
            workspaceId: scope === "other workspace" ? "another-workspace" : f.target.workspaceId,
            bindingId: binding.bindingId,
            commandId,
            runtimeBootId: f.owner.bootId,
          },
        );
        dispatchManagedCommand(f.root, id);
        await expect(
          binding.report({ commandId, status: "accepted", turnId: randomUUID(), revision: 1 }),
        ).resolves.toMatchObject({ status: 200 });
        expect(
          readControlReceipt(f.root, { requestId: id, deviceId: "agentkib-local-owner" }),
        ).toMatchObject({
          status: "unknown",
          ack: null,
          requestId: id,
        });
        expect(f.frames()).toEqual([]);
      },
    );

    it("does not start another worker when a terminal bridge already owns the session", async () => {
      const f = fixture();
      await f.connect();
      await expect(rejection(f.send())).resolves.toMatchObject({
        accepted: false,
        error: "session-already-bridged",
      });
      expect(f.frames()).toEqual([]);
      expect(f.bridge.handles(f.target.sessionId)).toBe(true);
      expect(() => f.owner.validateNativeBridgeTarget(f.target, true)).not.toThrow();
    });

    it("does not infer freedom from a corrupt bridge credential registry", async () => {
      const f = fixture({ badRegistry: true });
      await expect(rejection(f.send())).resolves.toMatchObject({
        accepted: false,
        error: "claude-bridge-registry-invalid",
      });
      expect(f.frames()).toEqual([]);
      expect(() => f.bridge.assertRegistryValid()).toThrow("claude-bridge-registry-invalid");
      expect(readFileSync(path.join(f.root, "claude-bridge", "bindings-v1.json"), "utf8")).toBe(
        "{corrupt",
      );
    });

    it("protects a fresh terminal connection before its first display snapshot", async () => {
      const f = fixture();
      await f.connect();
      expect(f.bridge.live(f.target.sessionId, false)).toMatchObject({
        status: "unsupported",
        executionLocation: null,
      });
      expect(f.bridge.blocksManagedResume(f.target.sessionId)).toBe(true);
      await expect(rejection(f.send())).resolves.toMatchObject({
        accepted: false,
        error: "session-already-bridged",
      });
      expect(f.frames()).toEqual([]);
    });

    it("resumes automatically after a clean terminal lease expires without disconnecting credentials", async () => {
      const f = fixture();
      await f.connect();
      const realNow = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + 40_000);
      expect(f.bridge.handles(f.target.sessionId)).toBe(true);
      expect(f.bridge.blocksManagedResume(f.target.sessionId)).toBe(false);
      await expect(f.send()).resolves.toMatchObject({ accepted: true });
      expect(f.frames().filter((frame) => frame.started)).toHaveLength(1);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(existsSync(path.join(f.root, "claude-bridge", "bindings-v1.json"))).toBe(true);
    });

    it("keeps expired terminal leases fenced when native control is unresolved", async () => {
      const f = fixture();
      await f.connect();
      const id = randomUUID();
      claimManagedCommand(f.root, id, f.target.sessionId, "c".repeat(64), "agentkib-local-owner", {
        operation: "send",
        executionMode: "claude-follower",
      });
      dispatchManagedCommand(f.root, id);
      const realNow = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + 40_000);
      expect(f.bridge.blocksManagedResume(f.target.sessionId)).toBe(true);
      await expect(rejection(f.send())).resolves.toMatchObject({ accepted: false });
      expect(f.frames()).toEqual([]);
    });

    it("allows a retired managed alias without inventing an indexed session identity", async () => {
      const f = fixture({ idleTimeoutMs: 50, managedAliasOnly: true });
      await f.dispatch();
      await expect.poll(() => f.running().hasWorker).toBe(false);
      await expect(
        f.owner.nativeBridgeTarget(f.target.sessionId, f.target.nativeId),
      ).resolves.toEqual(f.target);
      expect(() => f.owner.validateNativeBridgeTarget(f.target, true)).not.toThrow();
      await expect(f.owner.nativeBridgeTarget(f.target.sessionId, randomUUID())).rejects.toThrow(
        "unverified-session-identity",
      );
      expect(() =>
        f.owner.validateNativeBridgeTarget({ ...f.target, nativeId: randomUUID() }, true),
      ).toThrow("unverified-session-identity");
      await f.connect();
    });

    it("rejects indexed-alias bridge admission while the same native session has an owned worker", async () => {
      const f = fixture({ managedAliasOnly: true });
      await f.dispatch();
      expect(f.running().hasWorker).toBe(true);
      await expect(f.owner.nativeBridgeTarget(f.indexedId, f.target.nativeId)).rejects.toThrow(
        "session-already-managed",
      );
      expect(() =>
        f.owner.validateNativeBridgeTarget({ ...f.target, sessionId: f.indexedId }, true),
      ).toThrow("session-already-managed");
    });

    it.each(["send", "release"] as const)(
      "applies the pending %s receipt rules across aliases of the same native session",
      async (operation) => {
        const f = fixture({ managedAliasOnly: true });
        const id = randomUUID();
        claimManagedCommand(
          f.root,
          id,
          f.target.sessionId,
          "b".repeat(64),
          "agentkib-local-owner",
          {
            operation,
            executionMode: "claude-managed",
            nativeId: f.target.nativeId,
            workspaceId: f.target.workspaceId,
          },
        );
        dispatchManagedCommand(f.root, id);
        const indexed = { ...f.target, sessionId: f.indexedId };
        const target = f.owner.nativeBridgeTarget(f.indexedId, f.target.nativeId);
        const validate = () => f.owner.validateNativeBridgeTarget(indexed, true);
        if (operation === "release") {
          await expect(target).rejects.toThrow("control-outcome-unconfirmed");
          expect(validate).toThrow("control-outcome-unconfirmed");
        } else {
          await expect(target).resolves.toEqual(indexed);
          expect(validate).not.toThrow();
        }
        expect(readUnknownManagedCommands(f.root, f.target.sessionId)).toEqual([
          expect.objectContaining({ requestId: id }),
        ]);
        expect(f.frames()).toEqual([]);
      },
    );

    it.each([
      { rollbackOwnership: true, reason: "session-already-bridged" },
      { rollbackOwnership: false, reason: "session-unavailable" },
    ])(
      "does not start the indexed alias of a bound terminal (rollback=$rollbackOwnership)",
      async ({ rollbackOwnership, reason }) => {
        const f = fixture({ managedAliasOnly: true, rollbackOwnership });
        await f.connect();
        await expect(rejection(f.send(f.indexedId))).resolves.toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: reason,
        });
        expect(f.frames()).toEqual([]);
        expect(f.bridge.handles(f.target.sessionId)).toBe(true);
        expect(() => f.owner.validateNativeBridgeTarget(f.target, true)).not.toThrow();
      },
    );

    it("keeps real Backend managed sends fenced by an unreadable bridge registry", async () => {
      const f = fixture({ badRegistry: true });
      const history = path.join(f.environment.CLAUDE_CONFIG_DIR, "projects", "synthetic");
      mkdirSync(history, { recursive: true });
      writeFileSync(
        path.join(history, `${f.target.nativeId}.jsonl`),
        readFileSync(path.join(f.environment.CLAUDE_CONFIG_DIR, `${f.target.nativeId}.jsonl`)),
      );
      writeFileSync(
        path.join(f.root, "preferences.json"),
        JSON.stringify({
          session_index_enabled: true,
          session_content_search_enabled: false,
        }),
      );
      const store = new BackendStore(path.join(f.root, "agentkib.db"));
      let indexedId: string;
      try {
        store.sql.run(
          "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
          "workspace",
          f.target.workspace,
          "Synthetic",
          "healthy",
          "2026-10-19T00:00:00Z",
        );
        store.sessions.sync("workspace", "claude-code", [
          {
            native_ref: f.target.nativeId,
            agent: "claude-code",
            title: "Synthetic",
            created_at: "2026-10-19T00:00:00Z",
            updated_at: "2026-10-19T00:00:00Z",
            message_count: 2,
            git_branch: null,
            archived: false,
            sidechain: false,
            availability: "readable",
            origin: "interactive",
          },
        ]);
        indexedId = store.sessions.id("claude-code", f.target.nativeId);
      } finally {
        store.close();
      }
      // Make the indexed ID a managed session so the send reaches the bridge registry fence.
      const managedDir = path.join(f.root, "claude-managed");
      const managedPath = path.join(managedDir, `${f.target.sessionId}.json`);
      const record = JSON.parse(readFileSync(managedPath, "utf8"));
      writeFileSync(
        path.join(managedDir, `${indexedId}.json`),
        JSON.stringify({ ...record, id: indexedId }),
        { mode: 0o600 },
      );
      vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
      vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
      const backend = new TypeScriptBackend(f.environment);
      cleanups.push(() => backend.close());
      const rpc = (method: string, params: unknown) =>
        backend.handleAsync({
          jsonrpc: "2.0",
          id: randomUUID(),
          method,
          params,
        });
      const initialized = await rpc("backend.initialize", { dataDir: f.root });
      expect(initialized.error).toBeUndefined();
      const command = await rpc("web.request", {
        operation: "resume-command",
        sessionId: indexedId,
      });
      expect(command.error).toBeUndefined();
      expect(command.result).toMatchObject({ available: true, runOn: "host" });
      expect((command.result as { command: string }).command).toContain(
        `claude --resume '${f.target.nativeId}'`,
      );
      const state = await rpc("claude.managed", {
        operation: "live",
        sessionId: indexedId,
        experimentalEnabled: true,
      });
      expect(state.error).toBeUndefined();
      const live = state.result as { runtimeBootId: string; revision: number };
      const sent = await rpc("claude.managed", {
        operation: "send",
        sessionId: indexedId,
        requestId: randomUUID(),
        deviceId: "agentkib-local-owner",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Synthetic continuation",
      });
      expect(sent.error || (sent.result as { accepted?: boolean }).accepted === false).toBeTruthy();
      expect(JSON.stringify(sent)).toContain("claude-bridge-registry-invalid");
      expect(f.frames()).toEqual([]);
      expect(readFileSync(path.join(f.root, "claude-bridge", "bindings-v1.json"), "utf8")).toBe(
        "{corrupt",
      );
    });
  },
);
