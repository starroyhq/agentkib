// @vitest-environment node
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import {
  AntigravityAcp,
  type AcpEvent,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import {
  AntigravitySharedProcess,
  type AntigravitySharedProcessHost,
} from "../../../packages/backend/src/agents/antigravity/shared-process";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";

function fixture(promptTimeout?: number) {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-shared-process-")));
  const authBase = path.join(dataDir, "auth");
  const workspace = path.join(dataDir, "workspace");
  mkdirSync(authBase);
  mkdirSync(workspace);
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const options = {
    dataDir,
    authBase,
    bindingHostId: "binding-epoch",
    executable: process.execPath,
    environment: {},
  };
  const identity = { pid: 5012, pgid: 5012, startTime: "1797010100:243875" };
  const old = {
    authBase,
    slotId: "old-slot",
    bindingHostId: "old-salt",
    hostInstanceId: "old-host",
  };
  const frames: Record<string, unknown>[] = [];
  const trace: string[] = [];
  const states = new Set<string>();
  const events: AcpEvent[] = [];
  let client: AntigravityAcp;
  let reply: (frame: Record<string, unknown>) => void;
  let observedExit: (() => void) | undefined;
  let time = 0;
  const launch: AntigravitySharedProcessHost = {
    lock: vi.fn(() => () => trace.push("unlock")),
    inspect: vi.fn(() => ({ kind: "live", ...identity, executable: options.executable })),
    terminate: vi.fn(async () => true),
    now: () => time,
    wait: vi.fn(async (ms) => {
      time += ms;
    }),
    spawn: vi.fn(async (_options, _slotDir, onExit) => {
      trace.push("spawn");
      expect(readSharedSlotLease(dataDir, authBase)?.state).toBe("intent");
      const input = new PassThrough();
      reply = (frame) => input.write(`${stringifyAcpJson({ jsonrpc: "2.0", ...frame })}\n`);
      const sink = new Writable({
        write(chunk, _encoding, done) {
          const frame = parseAcpJson(chunk) as Record<string, unknown>;
          frames.push(frame);
          const params = frame.params as { sessionId?: string };
          if (frame.method === "initialize")
            reply({
              id: frame.id,
              result: {
                protocolVersion: 1n,
                agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: { resume: {}, close: {} },
                },
              },
            });
          else if (frame.method === "session/resume") {
            states.add(params.sessionId!);
            reply({ id: frame.id, result: {} });
          } else if (frame.method === "session/close") {
            states.delete(params.sessionId!);
            reply({ id: frame.id, result: {} });
          }
          done();
        },
      });
      client = new AntigravityAcp(input, sink, { sharedSessions: { promptTimeout }, timeout: 200 });
      vi.spyOn(client, "childPid", "get").mockReturnValue(identity.pid);
      observedExit = onExit;
      return client;
    }),
  };
  const processOwner = new AntigravitySharedProcess(options, launch);
  const target = (nativeId: string) => ({
    nativeId,
    workspace,
    onEvent: (event: AcpEvent) => events.push(event),
  });
  const oldLease = (active = true) => {
    const row = beginSharedSlotLease(dataDir, old);
    if (row.status !== "reserved") throw new Error("fixture could not reserve prior lease");
    if (active) expect(activateSharedSlotLease(dataDir, row.lease, identity)).toBe(true);
    return row.lease;
  };
  return {
    processOwner,
    options,
    launch,
    identity,
    oldLease,
    target,
    frames,
    trace,
    events,
    states,
    reply: (id: unknown) => reply({ id, result: { stopReason: "end_turn" } }),
    permission: (sessionId: string, requestId: bigint) => {
      reply({
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tool" } },
      });
      reply({
        method: "session/request_permission",
        id: requestId,
        params: {
          sessionId,
          toolCall: { toolCallId: "tool" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
    },
    exit: () => observedExit?.(),
    get client() {
      return client;
    },
  };
}

it("shares concurrent attach and restarts only the requested session while its peer has a turn", async () => {
  const f = fixture();
  const [a, b] = await Promise.all([
    f.processOwner.connect(f.target("A")),
    f.processOwner.connect(f.target("B")),
  ]);
  expect(f.launch.spawn).toHaveBeenCalledOnce();
  expect(f.states).toEqual(new Set(["A", "B"]));
  const aRequest = await a.prompt("A has a pending turn");
  f.permission("A", 501n);
  await vi.waitFor(() =>
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "permission",
        id: 501n,
      }),
    ),
  );
  await expect(b.respondPermission(501n, "allow")).rejects.toMatchObject({
    reason: "approval-not-waiting",
  });
  expect(f.processOwner.beforeLoginRetirement()).toBeUndefined();
  await b.restart();
  expect(f.frames.filter(({ method }) => method === "session/close")).toMatchObject([
    { params: { sessionId: "B" } },
  ]);
  expect(f.states).toEqual(new Set(["A", "B"]));
  expect(f.launch.spawn).toHaveBeenCalledOnce();
  const bRequest = await b.prompt("B has a new turn");
  f.reply(bRequest);
  f.reply(aRequest);
  await vi.waitFor(() =>
    expect(
      f.events.filter(({ type, method }) => type === "response" && method === "session/prompt"),
    ).toMatchObject([
      { id: bRequest, sessionId: "B" },
      { id: aRequest, sessionId: "A" },
    ]),
  );
  await b.close();
  await a.close();
  expect(f.client.transportOpen).toBe(true);
  const idle = f.processOwner.beforeLoginRetirement();
  expect(idle).toBeTypeOf("function");
  idle?.();
  expect(f.trace).toEqual(["spawn"]);
  f.exit();
  expect(f.trace).toEqual(["spawn", "unlock"]);
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)?.state).toBe("retired");
});

it("keeps login and idle retirement fenced after a written prompt times out", async () => {
  const f = fixture(40);
  const a = await f.processOwner.connect(f.target("A"));
  const request = await a.prompt("hold this prompt at the peer");
  await vi.waitFor(() =>
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "request-unknown",
        id: request,
        reason: "timeout",
      }),
    ),
  );
  expect(f.processOwner.beforeLoginRetirement()).toBeUndefined();
  expect(f.processOwner.retireIfUnused()).toBe(false);
  await expect(a.prompt("do not replay the prior write")).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  await a.restart();
  await a.close();
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  expect(f.processOwner.retireIfUnused()).toBe(true);
  f.exit();
});

it("does not spawn on an indeterminate old identity or an unconfirmed intent", async () => {
  const f = fixture();
  const prior = f.oldLease();
  vi.mocked(f.launch.inspect).mockImplementationOnce(() => {
    throw new Error("unavailable");
  });
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(f.launch.terminate).not.toHaveBeenCalled();
  expect(retireSharedSlotLease(f.options.dataDir, { ...prior, state: "active" })).toBe(true);
  const intent = beginSharedSlotLease(f.options.dataDir, { ...prior, slotId: "intent-slot" });
  expect(intent.status).toBe("reserved");
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();
});

it("does not initialize a fresh slot for a request naming an unattested old slot", async () => {
  const f = fixture();
  await expect(f.processOwner.connect({ ...f.target("A"), slotId: "orphan" })).rejects.toThrow(
    "session-unavailable",
  );
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toBeNull();
});

it("waits for verified orphan exit before replacement and spaces replacement launches", async () => {
  const f = fixture();
  const prior = f.oldLease();
  vi.mocked(f.launch.terminate).mockImplementationOnce(async () => {
    expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)?.state).toBe("active");
    return false;
  });
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();
  const a = await f.processOwner.connect(f.target("A"));
  expect(f.launch.terminate).toHaveBeenCalledTimes(2);
  expect(a.lease.leaseEpoch).toBe(prior.leaseEpoch + 1);
  await a.close();
  f.processOwner.beforeLoginRetirement()?.();
  f.exit();
  vi.mocked(f.launch.wait).mockClear();
  const replacement = await f.processOwner.connect(f.target("A"));
  expect(f.launch.wait).toHaveBeenCalledWith(15_000);
  expect(replacement.lease.leaseEpoch).toBe(a.lease.leaseEpoch + 1);
  await replacement.close();
  f.processOwner.beforeLoginRetirement()?.();
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toMatchObject({
    state: "active",
    leaseEpoch: replacement.lease.leaseEpoch,
  });
  f.exit();
});
