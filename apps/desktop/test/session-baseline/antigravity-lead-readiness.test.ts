// @vitest-environment node
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { Server as HttpServer, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import * as launch from "../../../../packages/backend/src/agents/acp/native-launch";
import { AntigravityAcp } from "../../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityManagedRunner } from "../../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import type { LeadToolRegistration } from "../../../../packages/backend/src/orchestration-endpoint";
import { LeadEndpointRegistry } from "../../../../packages/backend/src/orchestration-lead-endpoints";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../../packages/backend/src/orchestration-registry";
import {
  AntigravityLeadReadiness,
  type AntigravityLeadEvidence,
} from "../../../../packages/backend/src/orchestration/antigravity-lead-readiness";
import type { LeadCallerWait } from "../../../../packages/backend/src/orchestration/caller-wait";
import type { LaneHost } from "../../../../packages/backend/src/orchestration/lane-host";

const requireBackend = createRequire(
  new URL("../../../../packages/backend/package.json", import.meta.url),
);
type McpClient = {
  connect(transport: object): Promise<void>;
  close(): Promise<void>;
  callTool(
    request: { name: string; arguments: Record<string, unknown> },
    resultSchema?: undefined,
    options?: { signal: AbortSignal },
  ): Promise<{ content: unknown }>;
  listTools(): Promise<{ tools: { name: string }[] }>;
};
const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js") as {
  Client: new (identity: { name: string; version: string }) => McpClient;
};
const { StreamableHTTPClientTransport } = requireBackend(
  "@modelcontextprotocol/sdk/client/streamableHttp.js",
) as { StreamableHTTPClientTransport: new (url: URL, options: { fetch: typeof fetch }) => object };

const sessionId = "agy-lead";
const workspaceId = "workspace";
const deviceId = "owner-device";
const replyMarker = "current-lane-read-proof";
type Server = { type: string; name: string; url: string };
type Frame = { method: string; id: number | string; params?: { mcpServers?: Server[] } };
type AgentAction = (client: McpClient) => Promise<unknown>;

async function callTool(
  client: McpClient,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  const result = await client.callTool({ name, arguments: args }, undefined, signal && { signal });
  if (!Array.isArray(result.content)) throw new Error("Missing MCP content");
  const block = result.content[0] as { text: string };
  return JSON.parse(block.text) as Record<string, unknown>;
}

/** The controlled ACP peer uses only the URL sent by the real runner on its attachment frame. */
function acpPeer() {
  const frames: Frame[] = [];
  let cancelled: ((status: number) => void) | undefined;
  const observeFetch: typeof fetch = async (request, init) => {
    const response = await fetch(request, init);
    if (typeof init?.body === "string") {
      const { method } = JSON.parse(init.body) as { method?: string };
      if (method === "notifications/cancelled") cancelled?.(response.status);
    }
    return response;
  };
  let prompt:
    | {
        action: AgentAction;
        resolve(value: unknown): void;
        reject(error: unknown): void;
        complete(): void;
      }
    | undefined;
  vi.spyOn(launch, "prepareAntigravityControlLaunch").mockResolvedValue(
    {} as launch.AcpLaunchTicket,
  );
  const spawn = vi
    .spyOn(AntigravityAcp, "spawn")
    .mockImplementation((_exe, _args, _cwd, _env, options) => {
      const input = new PassThrough();
      const output = new PassThrough();
      let endpoint: Server | undefined;
      let terminal: { id: string; complete(): void } | undefined;
      let terminalApplied: (() => void) | undefined;
      const reply = (id: Frame["id"], result: object) =>
        input.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      output.setEncoding("utf8").on("data", (data: string) => {
        const frame = JSON.parse(data) as Frame;
        frames.push(frame);
        if (frame.method === "initialize") {
          reply(frame.id, {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.6.7" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
          });
        } else if (frame.method === "session/resume") {
          endpoint = frame.params?.mcpServers?.[0];
          reply(frame.id, { configOptions: [] });
        } else if (frame.method === "session/prompt" && prompt) {
          const { action, resolve, reject, complete } = prompt;
          prompt = undefined;
          void (async () => {
            const client = new Client({ name: "controlled-agy-peer", version: "1" });
            try {
              if (!endpoint) throw new Error("ACP attachment advertised no MCP endpoint");
              await client.connect(
                new StreamableHTTPClientTransport(new URL(endpoint.url), { fetch: observeFetch }),
              );
              resolve(await action(client));
            } catch (error) {
              reject(error);
            } finally {
              await client.close();
              terminal = { id: String(frame.id), complete };
              reply(frame.id, { stopReason: "end_turn" });
            }
          })();
        }
      });
      const client = new AntigravityAcp(input, output, options);
      const nextEvent = client.nextEvent.bind(client);
      client.nextEvent = async (timeout) => {
        terminalApplied?.();
        terminalApplied = undefined;
        const event = await nextEvent(timeout);
        if (
          event?.type === "response" &&
          event.method === "session/prompt" &&
          terminal?.id === String(event.id)
        ) {
          terminalApplied = terminal.complete;
          terminal = undefined;
        }
        return event;
      };
      return client;
    });
  return {
    frames,
    spawn,
    cancellation() {
      const response = Promise.withResolvers<number>();
      cancelled = (status) => {
        cancelled = undefined;
        response.resolve(status);
      };
      return response.promise;
    },
    async prompt(runner: AntigravityManagedRunner, action: AgentAction) {
      const completed = Promise.withResolvers<unknown>();
      const applied = Promise.withResolvers<void>();
      prompt = {
        action,
        resolve: completed.resolve,
        reject: completed.reject,
        complete: applied.resolve,
      };
      const turn = runner.send("Read-only fixture turn", Number(runner.snapshot().revision));
      const [reply] = await Promise.all([
        completed.promise.then(
          (value) => ({ kind: "value" as const, value }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
        turn.then(() => applied.promise),
      ]);
      if (reply.kind === "error") throw reply.error;
      return reply.value;
    },
  };
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ak-agy-lead-read-")));
  const registry = new LeadRegistry(root, "host-boot");
  const endpoints = new LeadEndpointRegistry();
  const peer = acpPeer();
  const runners: AntigravityManagedRunner[] = [];
  onTestFinished(async () => {
    runners.forEach((runner) => runner.close());
    await endpoints.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  const evidence: { current: AntigravityLeadEvidence } = {
    current: {
      source: {
        kind: "verified",
        value: {
          sessionId,
          workspaceId,
          bindingGeneration: Symbol(),
          runtimeGeneration: Symbol(),
        },
      },
      scope: { kind: "verified", value: { deviceId, workspaceId, generation: Symbol() } },
      role: { kind: "ordinary" },
    },
  };
  let workerWorkspace = workspaceId;
  let wait:
    | {
        entered: (caller: LeadCallerWait) => void;
        exit: Promise<void>;
        projected: () => void;
      }
    | undefined;
  let verified = true;
  const read = vi.fn(
    async (_lead: unknown, tool: string, _input: unknown, caller: LeadCallerWait) => {
      const pending = wait;
      wait = undefined;
      pending?.entered(caller);
      await pending?.exit;
      return () => {
        pending?.projected();
        return {
          verified,
          result: {
            text: JSON.stringify(
              tool === "worker_list"
                ? { workers: [{ name: "worker-1" }] }
                : { replies: [{ text: replyMarker }] },
            ),
          },
        };
      };
    },
  );
  const lanes: LaneHost = {
    control: async () => {
      throw new Error("Unexpected control");
    },
    live: async () => ({}),
    events: async () => [],
    session: (id) =>
      id === sessionId
        ? { agent: "antigravity", workspaceId, title: null }
        : id === "assigned-worker"
          ? { agent: "codex", workspaceId: workerWorkspace, title: null }
          : null,
    workspaces: () => [{ id: workspaceId, name: "Test" }],
  };
  function makeReadiness(observe = () => evidence.current) {
    return new AntigravityLeadReadiness(sessionId, {
      registry,
      endpoints,
      lanes,
      serverName: "agentkib_workers",
      observe,
      read,
    });
  }
  const readiness = makeReadiness();

  return {
    readiness,
    peer,
    evidence,
    registry,
    read,
    makeReadiness,
    setWorkerWorkspace: (value: string) => {
      workerWorkspace = value;
    },
    setVerified: (value: boolean) => {
      verified = value;
    },
    holdNextRead() {
      const entered = Promise.withResolvers<LeadCallerWait>();
      const exit = Promise.withResolvers<void>();
      const projected = Promise.withResolvers<void>();
      wait = { entered: entered.resolve, exit: exit.promise, projected: projected.resolve };
      return { entered: entered.promise, release: exit.resolve, projected: projected.promise };
    },
    changeRuntime() {
      const { source } = evidence.current;
      if (source.kind !== "verified") throw new Error("Missing current source for runtime change");
      evidence.current = {
        ...evidence.current,
        source: { kind: "verified", value: { ...source.value, runtimeGeneration: Symbol() } },
      };
    },
    register() {
      const createdAt = "2027-01-02T00:00:00Z";
      registry.registerWorkers(
        sessionId,
        () => [
          {
            id: "current-lane",
            name: "worker-1",
            sessionId: "assigned-worker",
            agent: "codex",
            workspaceId,
            policyId: null,
            title: null,
            createdAt,
            reportedTurns: [],
            lastReport: null,
          },
        ],
        null,
        () => ({
          sessionId,
          deviceId,
          createdAt,
          paused: false,
          reason: null,
          scope: defaultLeadScope([workspaceId]),
        }),
      );
      evidence.current = { ...evidence.current, role: { kind: "lead", generation: Symbol() } };
    },
    async attach(registration: LeadToolRegistration | null, acknowledge = true) {
      const runner = await AntigravityManagedRunner.connect(
        process.execPath,
        root,
        "native-session",
        {},
        undefined,
        undefined,
        0,
        undefined,
        { leadTools: registration ?? undefined },
      );
      runners.push(runner);
      if (registration && acknowledge)
        expect(readiness.acknowledgeAttachment(registration)).not.toBeNull();
      return runner;
    },
  };
}

it("registers without frames and advances only after delivered reads on the attached MCP transport", async () => {
  const f = await fixture();
  expect(f.readiness.status()).toEqual({ state: "candidate" });
  expect(await f.readiness.open()).toBeNull();
  f.register();
  expect(f.readiness.status()).toEqual({ state: "registered-pending" });
  expect(f.peer.spawn).not.toHaveBeenCalled();
  expect(f.peer.frames).toEqual([]);

  const endpoint = await f.readiness.open();
  expect(endpoint).not.toBeNull();
  const runner = await f.attach(endpoint, false);
  expect(f.peer.frames).toEqual([
    expect.objectContaining({ method: "initialize" }),
    expect.objectContaining({
      method: "session/resume",
      params: expect.objectContaining({
        mcpServers: [{ name: "agentkib_workers", type: "http", url: endpoint!.url, headers: [] }],
      }),
    }),
  ]);
  expect(await f.peer.prompt(runner, (client) => callTool(client, "worker_list"))).toMatchObject({
    reason: "lead-unavailable",
  });
  expect(f.read).not.toHaveBeenCalled();
  expect(f.readiness.acknowledgeAttachment(endpoint!)).not.toBeNull();
  expect(f.readiness.acknowledgeAttachment(endpoint!)).toBeNull();
  expect(f.readiness.status()).toEqual({ state: "mounted" });

  expect(
    await f.peer.prompt(runner, async (client) => {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
        "worker_list",
        "worker_read",
      ]);
      expect(
        await callTool(client, "worker_send", { worker: "worker-1", text: "Must stay closed" }),
      ).toMatchObject({ reason: "tool-not-offered" });
      expect(await callTool(client, "worker_read", { worker: "elsewhere" })).toMatchObject({
        reason: "worker-not-assigned",
      });
      return callTool(client, "worker_list");
    }),
  ).toEqual({ workers: [{ name: "worker-1" }] });
  expect(f.readiness.status()).toEqual({ state: "mounted" });

  f.setVerified(false);
  await f.peer.prompt(runner, (client) => callTool(client, "worker_read", { worker: "worker-1" }));
  expect(f.readiness.status()).toEqual({ state: "mounted" });
  f.setVerified(true);
  expect(
    await f.peer.prompt(runner, (client) =>
      callTool(client, "worker_read", { worker: "worker-1" }),
    ),
  ).toEqual({ replies: [{ text: replyMarker }] });
  expect(f.readiness.status()).toEqual({ state: "read-ready" });
});

it.each(["ordinary", "worker"] as const)(
  "advertises no lead tools for an %s session",
  async (kind) => {
    const f = await fixture();
    f.evidence.current = { ...f.evidence.current, role: { kind } };
    expect(await f.readiness.open()).toBeNull();
    await f.attach(null);
    expect(f.peer.frames.at(-1)).toMatchObject({
      method: "session/resume",
      params: { mcpServers: [] },
    });
    expect(f.read).not.toHaveBeenCalled();
  },
);

it("keeps an MCP read cancelled before delivery from counting as readiness", async () => {
  const f = await fixture();
  f.register();
  const runner = await f.attach(await f.readiness.open());
  await f.peer.prompt(runner, (client) => callTool(client, "worker_list"));
  expect(f.readiness.status().state).toBe("mounted");

  const controller = new AbortController();
  const waiting = f.holdNextRead();
  const cancellation = f.peer.cancellation();
  const result = f.peer.prompt(runner, async (client) => {
    await expect(
      callTool(client, "worker_read", { worker: "worker-1" }, controller.signal),
    ).rejects.toThrow("cancelled");
    return cancellation;
  });
  try {
    const caller = await waitForReadStart(waiting.entered, result);
    expect(caller.abandoned()).toBe(false);
    controller.abort("cancelled");
    expect(await cancellation).toBe(202);
    expect(caller.abandoned()).toBe(true);
  } finally {
    waiting.release();
  }
  await Promise.all([waiting.projected, result]);
  expect(f.readiness.status().state).toBe("mounted");
  expect(
    await f.peer.prompt(runner, (client) =>
      callTool(client, "worker_read", { worker: "worker-1" }),
    ),
  ).toEqual({ replies: [{ text: replyMarker }] });
  expect(f.readiness.status().state).toBe("read-ready");
});

function waitForReadStart<T>(entered: Promise<T>, result: Promise<unknown>): Promise<T> {
  return Promise.race([
    entered,
    result.then(() => {
      throw new Error("The ACP turn finished before reaching the expected MCP read");
    }),
  ]);
}

it("does not carry a successfully written old MCP reply into a new attachment", async () => {
  const f = await fixture();
  f.register();
  const first = (await f.readiness.open())!;
  const oldRunner = await f.attach(first);
  await f.peer.prompt(oldRunner, (client) => callTool(client, "worker_list"));

  const waiting = f.holdNextRead();
  const result = f.peer.prompt(oldRunner, (client) =>
    callTool(client, "worker_read", { worker: "worker-1" }),
  );
  await waitForReadStart(waiting.entered, result);

  // Delay only the real Node HTTP finish notification. The SDK peer still receives the body.
  const port = Number(new URL(first.url).port);
  const finish = Promise.withResolvers<() => void>();
  const emit = ServerResponse.prototype.emit;
  let intercepted = false;
  const events = vi.spyOn(ServerResponse.prototype, "emit").mockImplementation(function (
    this: ServerResponse,
    event: string | symbol,
    ...args: unknown[]
  ) {
    if (
      !intercepted &&
      event === "finish" &&
      this.req.socket.localPort === port &&
      this.statusCode === 200
    ) {
      intercepted = true;
      finish.resolve(() => Reflect.apply(emit, this, [event, ...args]));
      return true;
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  waiting.release();
  const deliverFinish = await waitForReadStart(finish.promise, result);
  let runner: AntigravityManagedRunner;
  try {
    expect(await result).toEqual({ replies: [{ text: replyMarker }] });
    expect(f.readiness.status().state).toBe("mounted");
    f.changeRuntime();
    const second = await f.readiness.open();
    expect(second?.url).not.toBe(first.url);
    runner = await f.attach(second);
    await f.peer.prompt(runner, (client) => callTool(client, "worker_list"));
  } finally {
    events.mockRestore();
    deliverFinish();
  }
  expect(f.readiness.status().state).toBe("mounted");
  await f.peer.prompt(runner, (client) => callTool(client, "worker_read", { worker: "worker-1" }));
  expect(f.readiness.status().state).toBe("read-ready");
});

it("keeps the new MCP endpoint after old attachment ends", async () => {
  const f = await fixture();
  f.register();
  const first = (await f.readiness.open())!;
  const oldRunner = await f.attach(first, false);
  const oldMount = f.readiness.acknowledgeAttachment(first)!;
  f.changeRuntime();
  const second = (await f.readiness.open())!;
  expect(second.url).not.toBe(first.url);
  expect(f.readiness.acknowledgeAttachment(first)).toBeNull();
  const runner = await f.attach(second, false);
  const currentMount = f.readiness.acknowledgeAttachment(second)!;
  expect(
    await f.peer.prompt(runner, (client) =>
      callTool(client, "worker_read", { worker: "worker-1" }),
    ),
  ).toEqual({ replies: [{ text: replyMarker }] });
  expect(f.readiness.status().state).toBe("mounted");
  await f.peer.prompt(runner, (client) => callTool(client, "worker_list"));
  expect(f.readiness.status().state).toBe("read-ready");

  oldRunner.close();
  await oldMount.end();
  const observed = await f.peer
    .prompt(runner, (client) => callTool(client, "worker_list"))
    .then(
      () => "received",
      () => "closed",
    );
  expect([f.readiness.status().state, observed]).toEqual(["read-ready", "received"]);

  await currentMount.end();
  expect(f.readiness.status().state).toBe("registered-pending");
  await expect(
    f.peer.prompt(runner, (client) => callTool(client, "worker_list")),
  ).rejects.toThrow();
});

it("keeps a different readiness instance's MCP endpoint after the old owner ends", async () => {
  const f = await fixture();
  f.register();
  const oldEvidence = f.evidence.current;
  const previous = f.makeReadiness(() => oldEvidence);
  const first = (await previous.open())!;
  const oldRunner = await f.attach(first, false);
  const oldMount = previous.acknowledgeAttachment(first)!;
  f.changeRuntime();
  const next = (await f.readiness.open())!;
  expect(next.url).not.toBe(first.url);
  const runner = await f.attach(next);

  oldRunner.close();
  await oldMount.end();
  await expect(f.peer.prompt(runner, (client) => callTool(client, "worker_list"))).resolves.toEqual(
    {
      workers: [{ name: "worker-1" }],
    },
  );
  expect(f.readiness.status().state).toBe("mounted");
});

it("leaves the new owner's MCP endpoint in place when an old pending open finishes", async () => {
  const f = await fixture();
  f.register();
  const oldEvidence = f.evidence.current;
  const previous = f.makeReadiness(() => oldEvidence);
  const resumeListen = Promise.withResolvers<() => void>();
  const listen = HttpServer.prototype.listen;
  vi.spyOn(HttpServer.prototype, "listen").mockImplementationOnce(function (
    this: HttpServer,
    ...parameters: Parameters<HttpServer["listen"]>
  ) {
    resumeListen.resolve(() => Reflect.apply(listen, this, parameters));
    return this;
  });

  const stale = previous.open();
  const release = await waitForReadStart(resumeListen.promise, stale);
  let runner: AntigravityManagedRunner;
  try {
    f.changeRuntime();
    const replacement = await f.readiness.open();
    expect(replacement).not.toBeNull();
    runner = await f.attach(replacement);
  } finally {
    release();
  }
  expect(await stale).toBeNull();
  await expect(f.peer.prompt(runner, (client) => callTool(client, "worker_list"))).resolves.toEqual(
    {
      workers: [{ name: "worker-1" }],
    },
  );
});

it.each([
  ["source", codes.sessionUnavailable],
  ["scope", codes.workspaceNotAuthorized],
] as const)("does not mount with withheld %s evidence", async (key, reason) => {
  const f = await fixture();
  f.register();
  f.evidence.current = { ...f.evidence.current, [key]: { kind: "withheld", reason } };
  expect(f.readiness.status()).toEqual({ state: "unavailable", reason });
  expect(await f.readiness.open()).toBeNull();
  expect(f.peer.spawn).not.toHaveBeenCalled();
});

it("revokes a real endpoint and requires new mounting and readback after the same values are granted again", async () => {
  const f = await fixture();
  f.register();
  const first = (await f.readiness.open())!;
  const oldRunner = await f.attach(first);
  await f.peer.prompt(oldRunner, async (client) => {
    await callTool(client, "worker_list");
    return callTool(client, "worker_read", { worker: "worker-1" });
  });
  expect(f.readiness.status()).toEqual({ state: "read-ready" });

  f.registry.remove(sessionId);
  await f.readiness.revoke();
  await expect(
    f.peer.prompt(oldRunner, (client) => callTool(client, "worker_list")),
  ).rejects.toThrow();
  f.register();
  expect(f.readiness.status()).toEqual({ state: "registered-pending" });
  expect(f.readiness.acknowledgeAttachment(first)).toBeNull();

  const renewed = (await f.readiness.open())!;
  expect(renewed.url).not.toBe(first.url);
  expect(f.readiness.acknowledgeAttachment(first)).toBeNull();
  const newRunner = await f.attach(renewed);
  expect(f.readiness.status()).toEqual({ state: "mounted" });
  await f.peer.prompt(newRunner, async (client) => {
    await callTool(client, "worker_list");
    return callTool(client, "worker_read", { worker: "worker-1" });
  });
  expect(f.readiness.status()).toEqual({ state: "read-ready" });
});

it.each([
  "bindingGeneration",
  "runtimeGeneration",
  "deviceScope",
  "registration",
  "laneWorkspace",
] as const)(
  "withholds an in-flight MCP read when %s changes before transport delivery",
  async (change) => {
    const f = await fixture();
    f.register();
    const runner = await f.attach(await f.readiness.open());
    const waiting = f.holdNextRead();
    const result = f.peer.prompt(runner, (client) =>
      callTool(client, "worker_read", { worker: "worker-1" }),
    );
    await waitForReadStart(waiting.entered, result);
    const { source, scope, role } = f.evidence.current;
    if (change === "laneWorkspace") f.setWorkerWorkspace("other");
    else if (change === "registration" && role.kind === "lead")
      f.evidence.current = { source, scope, role: { kind: "lead", generation: Symbol() } };
    else if (change === "deviceScope" && scope.kind === "verified")
      f.evidence.current = {
        source,
        role,
        scope: { kind: "verified", value: { ...scope.value, generation: Symbol() } },
      };
    else if (
      (change === "bindingGeneration" || change === "runtimeGeneration") &&
      source.kind === "verified"
    )
      f.evidence.current = {
        role,
        scope,
        source: { kind: "verified", value: { ...source.value, [change]: Symbol() } },
      };
    waiting.release();
    expect(await result).not.toHaveProperty("replies");
    expect(f.readiness.status()).toEqual({
      state: change === "laneWorkspace" ? "mounted" : "registered-pending",
    });
  },
);
