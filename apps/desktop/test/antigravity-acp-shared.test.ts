// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { performance } from "node:perf_hooks";
import { PassThrough, Writable } from "node:stream";
import { onTestFinished, expect, it, vi } from "vitest";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import { traceAntigravityFrame } from "../../../packages/backend/src/agents/antigravity/admission-trace";
import { traceAntigravityApprovalRequested } from "../../../packages/backend/src/agents/antigravity/approval-trace";
import {
  AntigravityAcp,
  type AcpId,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import {
  controlRequestFingerprint,
  currentWorkerSendRequestId,
  withWorkerSendTrace,
} from "../../../packages/backend/src/control-delivery-trace";

import { nativeAcpPermission } from "../../../packages/backend/src/agents/acp/permission-request";

import { createAcpFrameWriter } from "../../../packages/backend/src/agents/acp/frame-write";
import {
  acknowledgeAcpRestartClose,
  bindAcpRestart,
  finishDelegatedAcpRestart,
  issueDelegatedAcpRestart,
  sealAcpRestartFrame,
  type AcpRestartFrame,
} from "../../../packages/backend/src/managed/effect-handoff";

const cwd = process.cwd();
const endTurn = { stopReason: "end_turn" };

function peer(
  shared: {
    timeout?: number;
    promptTimeout?: number;
    close?: boolean;
    useDefault?: true;
    onWrite?: (frame: Record<string, unknown>) => void | Promise<void>;
    failWrite?: string;
    observeD4Write?: (event: { phase: string; method: string; sessionId?: string }) => void;
  } = {},
) {
  const reader = new PassThrough();
  const frames: Array<Record<string, unknown>> = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      const frame = parseAcpJson(chunk) as Record<string, unknown>;
      frames.push(frame);
      const written = shared.onWrite?.(frame);
      if (shared.failWrite && frame.method === shared.failWrite)
        return done(new Error("fixture writer failed"));
      if (written) void written.then(() => done(), done);
      else done();
    },
  });
  const client = new AntigravityAcp(reader, output, {
    timeout: shared.timeout ?? 1000,
    sharedSessions: shared.useDefault ? undefined : { promptTimeout: shared.promptTimeout },
    traceRequest: traceAntigravityFrame,
    observeD4Write: shared.observeD4Write,
  });
  onTestFinished(() => client.shutdown());
  const send = (frame: Record<string, unknown>) =>
    reader.write(`${stringifyAcpJson({ jsonrpc: "2.0", ...frame })}\n`);
  const reply = (id: AcpId, result: unknown = {}) => send({ id, result });
  const refuse = (id: AcpId, code: bigint) => send({ id, error: { code, message: "Fixture" } });
  const update = (sessionId: string, sessionUpdate: string, fields = {}) =>
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
  const permission = (id: AcpId, sessionId: string, toolCallId: string) =>
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
  const start = async (...sessions: string[]) => {
    reply(await client.initialize(), {
      protocolVersion: 1n,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, ...(shared.close !== false && { close: {} }) },
      },
    });
    await client.nextEvent();
    for (const sessionId of sessions) {
      reply(await client.newSession(cwd), { sessionId });
      await client.nextEvent();
    }
  };
  return {
    reader,
    client,
    frames,
    reply,
    refuse,
    update,
    permission,
    send,
    start,
    endInput: () => reader.end(),
  };
}

it("keeps two prompts live, queues a third and settles in response-id order", async () => {
  const f = peer();
  await f.start("A", "B", "C");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  const c = f.client.prompt("C", "C");
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: b, sessionId: "B" });
  f.reply(await c, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", sessionId: "C" });
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: a, sessionId: "A" });
});

it("does not turn a consumed permit without a writer frame into success", async () => {
  const events: { phase: string; method: string; sessionId?: string }[] = [];
  const f = peer({ failWrite: "session/prompt", observeD4Write: (event) => events.push(event) });
  await f.start("A");
  await expect(f.client.prompt("A", "blocked")).rejects.toThrow("fixture writer failed");
  expect(events).toContainEqual({
    phase: "permit-consumed",
    method: "session/prompt",
    sessionId: "A",
  });
  expect(events).not.toContainEqual({
    phase: "native-frame",
    method: "session/prompt",
    sessionId: "A",
  });
});

it("keeps management and prompt evidence linked to the initiating request across awaited replies", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ak-agy-admission-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const f = peer();
  await f.start("A");
  const diagnostics = startLocalRuntimeDiagnostics(root);
  let requestId: string | undefined;
  try {
    const business = await withWorkerSendTrace(async () => {
      requestId = currentWorkerSendRequestId();
      const management = await f.client.setConfigOption("A", "model", "fixture");
      await withWorkerSendTrace(async () => {
        f.reply(management);
        expect(await f.client.nextEvent()).toMatchObject({ id: management });
      });
      return f.client.prompt("A", "private fixture input");
    });
    await withWorkerSendTrace(async () => {
      f.reply(business, endTurn);
      expect(await f.client.nextEvent()).toMatchObject({ id: business });
      await expect(
        f.client.prompt("A", "private fixture input", () => {
          throw new Error("fixture blocked the native write");
        }),
      ).rejects.toThrow("fixture blocked the native write");
    });
  } finally {
    await diagnostics.close();
  }
  if (!requestId) throw new Error("missing worker send trace");
  const fingerprint = controlRequestFingerprint(requestId);
  expect(fingerprint).toEqual(expect.any(String));
  const raw = await readFile(localRuntimeTracePaths(root)[0]!, "utf8");
  const rows = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows.filter(({ requestFingerprint }) => requestFingerprint === fingerprint)).toMatchObject(
    [
      { stage: "management-frame", result: "possibly-written" },
      { stage: "management-frame", result: "acknowledged" },
      { stage: "business-frame", result: "possibly-written" },
      { stage: "business-frame", result: "acknowledged" },
    ],
  );
  expect(rows).toContainEqual(
    expect.objectContaining({ stage: "business-frame", result: "not-written" }),
  );
  expect(raw).not.toContain(requestId);
  expect(raw).not.toContain("private fixture input");
  expect(raw).not.toContain("fixture blocked the native write");
});

it.each(["cancelled", "closed", "disconnected", "timed-out"] as const)(
  "traces the verified approval boundary %s once",
  async (phase) => {
    const root = await mkdtemp(path.join(tmpdir(), "ak-agy-approval-trace-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const pausedWrite = Promise.withResolvers<void>();
    const f = peer({
      onWrite(frame) {
        if (phase === "timed-out" && frame.id === "synthetic-blocked") return pausedWrite.promise;
      },
    });
    await f.start("A");
    await f.client.prompt("A", "synthetic private prompt");
    const diagnostics = startLocalRuntimeDiagnostics(root);
    const request = async (id: string) => {
      f.update("A", "tool_call", { toolCallId: id });
      await f.client.nextEvent();
      f.permission(id, "A", id);
      const event = await f.client.nextEvent();
      if (event?.type !== "permission") throw new Error("Expected a permission request");
      traceAntigravityApprovalRequested(event.request);
      traceAntigravityApprovalRequested(event.request);
    };
    try {
      await request("synthetic-blocked");
      switch (phase) {
        case "cancelled":
          await f.client.cancel("A");
          break;
        case "closed":
          f.client.shutdown();
          break;
        case "disconnected":
          f.endInput();
          expect(await f.client.nextEvent()).toMatchObject({
            type: "request-unknown",
            reason: "connection",
          });
          break;
        case "timed-out":
          await request("synthetic-neighbor");
          await expect(f.client.respondPermission("synthetic-blocked", "allow")).rejects.toThrow(
            "timed out",
          );
          break;
      }
      // Cleanup after a terminal observation must not write another row.
      f.client.shutdown();
    } finally {
      pausedWrite.resolve();
      await diagnostics.close();
    }
    const raw = await readFile(localRuntimeTracePaths(root)[0]!, "utf8");
    const phases = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ kind }) => kind === "antigravity-approval");
    expect(phases).toEqual(
      (phase === "timed-out"
        ? ["requested", "requested", "timed-out", "disconnected"]
        : ["requested", phase]
      ).map((phase) => ({ v: 1, at: expect.any(Number), kind: "antigravity-approval", phase })),
    );
    expect(raw).not.toMatch(/synthetic-(blocked|neighbor)|synthetic private prompt/);
  },
);

it("records a sent default-library prompt as unconfirmed when ACP disconnects", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ak-agy-default-disconnect-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const f = peer({ useDefault: true });
  await f.start("A");
  const diagnostics = startLocalRuntimeDiagnostics(root);
  let requestId: string | undefined;
  try {
    await withWorkerSendTrace(() => {
      requestId = currentWorkerSendRequestId();
      return f.client.prompt("A", "No response expected");
    });
    f.client.shutdown();
  } finally {
    await diagnostics.close();
  }
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  const raw = await readFile(localRuntimeTracePaths(root)[0]!, "utf8");
  const fingerprint = controlRequestFingerprint(requestId);
  expect(fingerprint).toEqual(expect.any(String));
  expect(
    raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((row) => row.requestFingerprint === fingerprint)
      .map((row) => row.result),
  ).toEqual(["possibly-written", "unconfirmed"]);
});

function tracedPeer({ holdFirstWrite = false } = {}) {
  const traces = new Map<string, string | undefined>();
  const guards: Array<[string, string | undefined]> = [];
  const writes: Array<[string, string | undefined]> = [];
  const didWrite = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = peer({
    onWrite(frame) {
      if (frame.method !== "session/prompt" && frame.method !== "session/set_config_option") return;
      const { sessionId } = frame.params as { sessionId: string };
      writes.push([sessionId, currentWorkerSendRequestId()]);
      if (holdFirstWrite && sessionId === "A") {
        didWrite.resolve();
        return release.promise;
      }
    },
  });
  const submit = <T>(name: string, command: () => Promise<T>) =>
    withWorkerSendTrace(() => {
      traces.set(name, currentWorkerSendRequestId());
      expect(traces.get(name)).toEqual(expect.any(String));
      return command();
    });
  const guard = (name: string) => {
    guards.push([name, currentWorkerSendRequestId()]);
  };
  return { ...f, traces, guards, writes, didWrite, release, submit, guard };
}

it.each(["prompt", "refused prompt", "setting"] as const)(
  "runs a serialized %s under the caller that submitted it",
  async (command) => {
    const f = tracedPeer({ holdFirstWrite: true });
    await f.start("A", "B");
    const first = f.submit("A", () => f.client.prompt("A", "first", () => f.guard("A")));
    await f.didWrite.promise;
    const refusal = new Error("fixture dispatch rejected");
    const second = f.submit("B", () => {
      const beforeDispatch = () => {
        f.guard("B");
        if (command === "refused prompt") throw refusal;
      };
      return command === "setting"
        ? f.client.setConfigOption("B", "model", "fixture", beforeDispatch)
        : f.client.prompt("B", "second", beforeDispatch);
    });
    const results = Promise.allSettled([first, second]);
    f.release.resolve();
    expect(await results).toMatchObject([
      { status: "fulfilled" },
      command === "refused prompt"
        ? { status: "rejected", reason: refusal }
        : { status: "fulfilled" },
    ]);
    const expected = [
      ["A", f.traces.get("A")],
      ["B", f.traces.get("B")],
    ];
    expect({ guards: f.guards, writes: f.writes }).toEqual({
      guards: expected,
      writes: command === "refused prompt" ? expected.slice(0, 1) : expected,
    });
  },
);

it("runs a capacity waiter under its own caller when another caller drains the queue", async () => {
  const f = tracedPeer();
  await f.start("A", "B", "C");
  const prompt = (id: string) => f.submit(id, () => f.client.prompt(id, id, () => f.guard(id)));
  const a = await prompt("A");
  const b = await prompt("B");
  const c = prompt("C");
  expect(f.writes.map(([id]) => id)).toEqual(["A", "B"]);
  await f.submit("event consumer", async () => {
    f.reply(b, endTurn);
    expect(await f.client.nextEvent()).toMatchObject({ id: b, sessionId: "B" });
    const third = await c;
    f.reply(third, endTurn);
    expect(await f.client.nextEvent()).toMatchObject({ id: third, sessionId: "C" });
  });
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: a, sessionId: "A" });
  const expected = ["A", "B", "C"].map((id) => [id, f.traces.get(id)]);
  expect({ guards: f.guards, writes: f.writes }).toEqual({ guards: expected, writes: expected });
});

it("expires a queued prompt before it can write, while the two original turns settle", async () => {
  const f = peer({ timeout: 75 });
  await f.start("A", "B", "C");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  const beforeDispatch = () => expect.unreachable("timed-out prompt was dispatched");
  await expect(f.client.prompt("C", "C", beforeDispatch)).rejects.toMatchObject({
    reason: "operation-busy",
  });
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  f.reply(b, endTurn);
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: b });
  expect(await f.client.nextEvent()).toMatchObject({ id: a });
  expect(f.client.transportOpen).toBe(true);
});

it("keeps the connection and the peer turn after a request times out and its response arrives late", async () => {
  const f = peer({ timeout: 50 });
  await f.start("A", "B");
  const b = await f.client.prompt("B", "B");
  const a = await f.client.setConfigOption("A", "model", "fixture");
  expect(await f.client.nextEvent(300)).toMatchObject({
    type: "request-unknown",
    id: a,
    sessionId: "A",
    reason: "timeout",
  });
  f.reply(a);
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: b, sessionId: "B" });
  expect(f.client.transportOpen).toBe(true);
});

it("closes only the target generation, retires old replies and cancels old approvals", async () => {
  const f = peer();
  await f.start("A", "B");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  f.update("A", "tool_call", { toolCallId: "old" });
  f.permission(11n, "A", "old");
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 11n });
  const closing = await f.client.closeSession("A");
  expect(f.frames).toContainEqual({
    jsonrpc: "2.0",
    id: 11n,
    result: { outcome: { outcome: "cancelled" } },
  });
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: a,
    reason: "closed",
  });
  await expect(f.client.prompt("A", "blocked")).rejects.toThrow();
  f.refuse(closing, -32002n);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: closing, result: {} });
  f.update("A", "agent_message_chunk", { content: { type: "text", text: "old" } });
  const attach = await f.client.resumeSession("A", cwd);
  f.update("A", "tool_call_update", { toolCallId: "old", status: "completed" });
  f.reply(a, endTurn);
  f.reply(attach);
  expect(await f.client.nextEvent()).toMatchObject({ id: attach });
  const current = await f.client.prompt("A", "new");
  f.update("A", "tool_call", { toolCallId: "old" });
  f.permission(12n, "A", "old");
  f.update("A", "tool_call", { toolCallId: "new" });
  f.permission(13n, "A", "new");
  expect(await f.client.nextEvent()).toMatchObject({
    type: "session-update",
    update: { toolCallId: "new" },
  });
  expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 13n });
  expect(f.frames).toContainEqual({
    jsonrpc: "2.0",
    id: 12n,
    result: { outcome: { outcome: "cancelled" } },
  });
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: b, sessionId: "B" });
  f.reply(current, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: current, sessionId: "A" });
});

it("rejects a hidden future grant at the native response boundary", async () => {
  const f = peer();
  await f.start("A");
  const prompt = await f.client.prompt("A", "A");
  f.update("A", "tool_call", { toolCallId: "tool" });
  f.send({
    id: 42n,
    method: "session/request_permission",
    params: {
      sessionId: "A",
      toolCall: { toolCallId: "tool" },
      options: [
        { optionId: "future", name: "Allow", kind: "allow_once", scope: "future" },
        { optionId: "deny", name: "Reject", kind: "reject_once" },
      ],
    },
  });
  await f.client.nextEvent();
  const event = await f.client.nextEvent();
  expect(event).toMatchObject({ type: "permission", id: 42n });
  if (event?.type !== "permission") throw new Error("Expected a permission request");
  expect(nativeAcpPermission(event.request)?.options[0]).toMatchObject({ scope: "future" });
  expect(JSON.stringify(event.request)).not.toContain("future");
  await expect(f.client.respondPermission(42n, "future")).rejects.toThrow("approval-not-waiting");
  expect(f.frames.some(({ id }) => id === 42n)).toBe(false);
  await f.client.respondPermission(42n, "deny");
  expect(f.frames.filter(({ id }) => id === 42n)).toEqual([
    { jsonrpc: "2.0", id: 42n, result: { outcome: { outcome: "selected", optionId: "deny" } } },
  ]);
  f.reply(prompt, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: prompt });
});

it("cancels duplicate native choice ids without interrupting the neighboring session", async () => {
  const f = peer();
  await f.start("A", "B");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  f.update("A", "tool_call", { toolCallId: "tool" });
  f.send({
    id: 43n,
    method: "session/request_permission",
    params: {
      sessionId: "A",
      toolCall: { toolCallId: "tool" },
      options: [
        { optionId: "same", name: "Allow", kind: "allow_once" },
        { optionId: "same", name: "Reject", kind: "reject_once" },
      ],
    },
  });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update" });
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: b });
  expect(f.frames.filter(({ id }) => id === 43n)).toEqual([
    { jsonrpc: "2.0", id: 43n, result: { outcome: { outcome: "cancelled" } } },
  ]);
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: a });
});

it("admits historical updates only while load is pending", async () => {
  const f = peer();
  await f.start();
  const load = await f.client.loadSession("A", cwd);
  const chunk = { content: { type: "text", text: "history" } };
  f.update("A", "agent_message_chunk", chunk);
  f.reply(load);
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  expect(await f.client.nextEvent()).toMatchObject({ id: load });
  f.update("A", "agent_message_chunk", chunk);
  const resume = await f.client.resumeSession("B", cwd);
  f.update("B", "agent_message_chunk", chunk);
  f.reply(resume);
  expect(await f.client.nextEvent()).toMatchObject({ id: resume });
});

it("does not write close when the server lacks its capability", async () => {
  const f = peer({ close: false });
  await f.start("A");
  await expect(f.client.closeSession("A")).rejects.toMatchObject({
    reason: "unsupported-operation",
  });
  expect(f.frames.some(({ method }) => method === "session/close")).toBe(false);
});

it("reports each written turn separately after transport failure", async () => {
  const f = peer();
  await f.start("A", "B", "C");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  const waiting = f.client.prompt("C", "C").catch((error: unknown) => error);
  f.reader.destroy(new Error("fixture I/O failure"));
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: a,
    sessionId: "A",
    reason: "connection",
  });
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: b,
    sessionId: "B",
    reason: "connection",
  });
  expect(await waiting).toMatchObject({ reason: "session-unavailable" });
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});

it("keeps A's approval actionable through progress, three peer creations and the prompt deadline", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const f = peer();
  await f.start("A");
  const a = await f.client.prompt("A", "A");
  f.update("A", "tool_call", { toolCallId: "tool" });
  f.permission(21n, "A", "tool");
  await f.client.nextEvent();
  expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 21n });
  now.mockReturnValue(10_000);
  f.update("A", "agent_thought_chunk", { content: { type: "text", text: "progress" } });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  for (const sessionId of ["B", "C", "D"]) {
    const create = await f.client.newSession(cwd);
    f.reply(create, { sessionId });
    expect(await f.client.nextEvent()).toMatchObject({ id: create });
    const peerTurn = await f.client.prompt(sessionId, sessionId);
    f.reply(peerTurn, endTurn);
    expect(await f.client.nextEvent()).toMatchObject({ id: peerTurn, sessionId });
  }
  now.mockReturnValue(400_000);
  f.update("A", "tool_call_update", { toolCallId: "tool", status: "pending" });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  await expect(f.client.respondPermission(21n, "allow", undefined, "B")).rejects.toThrow(
    "approval-not-waiting",
  );
  await f.client.respondPermission(21n, "allow", undefined, "A");
  await expect(f.client.respondPermission(21n, "allow", undefined, "A")).rejects.toThrow(
    "approval-not-waiting",
  );
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", sessionId: "A", id: a });
  expect(f.frames.filter(({ id }) => id === 21n)).toMatchObject([
    { result: { outcome: { outcome: "selected", optionId: "allow" } } },
  ]);
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(4);
});

it("keeps approval attached to A while the peer slot drains, but drops it on real disconnect", async () => {
  const f = peer();
  await f.start("A");
  const a = await f.client.prompt("A", "A");
  f.update("A", "tool_call", { toolCallId: "tool" });
  f.permission(31n, "A", "tool");
  await f.client.nextEvent();
  expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 31n });
  const create = await f.client.newSession(cwd);
  const others = await Promise.allSettled([f.client.newSession(cwd), f.client.newSession(cwd)]);
  expect(others).toMatchObject([
    { status: "rejected", reason: { reason: "operation-busy" } },
    { status: "rejected", reason: { reason: "operation-busy" } },
  ]);
  f.reply(create, { sessionId: "B" });
  expect(await f.client.nextEvent()).toMatchObject({ id: create });
  const b = await f.client.prompt("B", "B");
  for (const sessionId of ["C", "D"]) {
    const id = await f.client.newSession(cwd);
    f.reply(id, { sessionId });
    expect(await f.client.nextEvent()).toMatchObject({ id });
  }
  const c = f.client.prompt("C", "C");
  const d = f.client.prompt("D", "D");
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: b });
  f.reply(await c, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ sessionId: "C" });
  f.reply(await d, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ sessionId: "D" });
  expect(f.client.activePromptId("A")).toBe(a);
  f.reader.destroy(new Error("fixture disconnect"));
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: a,
    reason: "connection",
  });
  await expect(f.client.respondPermission(31n, "allow", undefined, "A")).rejects.toThrow();
  expect(f.frames.some((frame) => frame.id === 31n)).toBe(false);
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(4);
});

it("keeps a progressing prompt and its late approval alive while an idle neighbour times out", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const f = peer();
  await f.start("A", "B");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  now.mockReturnValue(290_000);
  f.update("A", "tool_call", { toolCallId: "read", status: "in_progress" });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  now.mockReturnValue(300_001);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: b,
    reason: "timeout",
  });
  for (const [time, kind] of [
    [580_000, "tool_call_update"],
    [870_000, "agent_thought_chunk"],
    [1_160_000, "agent_message_chunk"],
  ] as const) {
    now.mockReturnValue(time);
    f.update(
      "A",
      kind,
      kind === "tool_call_update"
        ? { toolCallId: "read", status: "completed" }
        : { content: { type: "text", text: "progress" } },
    );
    expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  }
  now.mockReturnValue(1_450_000);
  f.update("A", "tool_call", { toolCallId: "next" });
  await f.client.nextEvent();
  f.permission(21n, "A", "next");
  expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 21n });
  await f.client.respondPermission(21n, "allow", undefined, "A");
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: a, sessionId: "A" });
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});

function toolOutput(text: string) {
  return [{ type: "content", content: { type: "text", text } }];
}

it.each([
  { firstAt: 40_000, later: "ab", expected: "timeout" },
  { firstAt: 100_000, later: "ab", expected: "timeout" },
  { firstAt: 100_000, later: "abc", expected: "response" },
])(
  "tracks tool output across approval (ab at $firstAt, then $later → $expected)",
  async ({ firstAt, later, expected }) => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    onTestFinished(() => now.mockRestore());
    const f = peer();
    await f.start("A");
    const a = await f.client.prompt("A", "A");
    const report = async (time: number, text: string) => {
      now.mockReturnValue(time);
      f.update("A", time === 0 ? "tool_call" : "tool_call_update", {
        toolCallId: "X",
        status: "in_progress",
        content: toolOutput(text),
      });
      expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
    };
    await report(0, "a");
    if (firstAt === 40_000) await report(firstAt, "ab");
    now.mockReturnValue(50_000);
    f.update("A", "tool_call", { toolCallId: "Y" });
    f.permission(21n, "A", "Y");
    await f.client.nextEvent();
    expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 21n });
    if (firstAt === 100_000) await report(firstAt, "ab");
    now.mockReturnValue(400_000);
    await f.client.respondPermission(21n, "allow", undefined, "A");
    await report(690_000, later);
    now.mockReturnValue(700_001);
    f.reply(a, endTurn);
    expect(await f.client.nextEvent()).toMatchObject(
      expected === "timeout"
        ? { type: "request-unknown", id: a, reason: "timeout" }
        : { type: "response", id: a },
    );
  },
);

it.each([1, 2])(
  "remembers tool status while B expires (pending approvals on A: %i)",
  async (count) => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    onTestFinished(() => now.mockRestore());
    const f = peer();
    await f.start("A", "B");
    const a = await f.client.prompt("A", "A");
    const b = await f.client.prompt("B", "B");
    f.update("A", "tool_call", { toolCallId: "X", status: "pending" });
    await f.client.nextEvent();
    now.mockReturnValue(50_000);
    for (const id of [21n, 22n].slice(0, count)) {
      f.update("A", "tool_call", { toolCallId: String(id) });
      f.permission(id, "A", String(id));
      await f.client.nextEvent();
      expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id });
    }
    const running = { toolCallId: "X", status: "in_progress" };
    now.mockReturnValue(100_000);
    f.update("A", "tool_call_update", running);
    expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
    now.mockReturnValue(300_001);
    expect(await f.client.nextEvent()).toMatchObject({
      type: "request-unknown",
      id: b,
      reason: "timeout",
    });
    now.mockReturnValue(400_000);
    await f.client.respondPermission(21n, "allow", undefined, "A");
    if (count === 2) {
      // Reading past the first answer's window must not expire A while the second is pending.
      now.mockReturnValue(700_001);
      f.update("A", "usage_update");
      expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
      now.mockReturnValue(800_000);
      await f.client.respondPermission(22n, "allow", undefined, "A");
    }
    const answeredAt = performance.now();
    now.mockReturnValue(answeredAt + 290_000);
    f.update("A", "tool_call_update", running);
    expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
    now.mockReturnValue(answeredAt + 300_001);
    f.reply(a, endTurn);
    expect(await f.client.nextEvent()).toMatchObject({
      type: "request-unknown",
      id: a,
      reason: "timeout",
    });
  },
);

it("renews only the running tool's prompt on growing output, including partial updates", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const f = peer();
  await f.start("A", "B");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  const tool = { toolCallId: "shell", status: "in_progress", kind: "execute" };
  f.update("A", "tool_call", { ...tool, content: toolOutput("one") });
  await f.client.nextEvent();
  now.mockReturnValue(290_000);
  f.update("A", "tool_call_update", { ...tool, content: toolOutput("one two") });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  now.mockReturnValue(300_001);
  expect(await f.client.nextEvent()).toMatchObject({ type: "request-unknown", id: b });
  now.mockReturnValue(580_000);
  f.update("A", "tool_call_update", { toolCallId: "shell", content: toolOutput("one two three") });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  now.mockReturnValue(600_001);
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: a });
});

it("does not renew on repeated, shrinking, padded or inactive tool output", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const f = peer();
  await f.start("A");
  const a = await f.client.prompt("A", "A");
  const tool = { toolCallId: "shell", status: "in_progress" };
  f.update("A", "tool_call", { ...tool, content: toolOutput("abc") });
  f.update("A", "tool_call", { toolCallId: "finished", status: "completed" });
  await f.client.nextEvent();
  await f.client.nextEvent();
  now.mockReturnValue(290_000);
  for (const update of [
    { ...tool, content: toolOutput("abc") },
    { ...tool, content: toolOutput("a") },
    { ...tool, content: toolOutput("xyz") },
    { ...tool, content: toolOutput("a b c  \n") },
    { ...tool, content: [{ type: "terminal", terminalId: "metadata" }] },
    { ...tool, status: "pending", content: toolOutput("reversed") },
    { toolCallId: "finished", status: "completed", content: toolOutput("result") },
  ]) {
    f.update("A", "tool_call_update", update);
    expect(await f.client.nextEvent()).toMatchObject({ type: "session-update" });
  }
  now.mockReturnValue(300_001);
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: a,
    reason: "timeout",
  });
});

it("does not renew a prompt on metadata, empty text, stray tools or repeated tool status", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const f = peer();
  await f.start("A");
  const a = await f.client.prompt("A", "A");
  const tool = { toolCallId: "read", status: "in_progress" };
  f.update("A", "tool_call", tool);
  await f.client.nextEvent();
  now.mockReturnValue(290_000);
  f.update("A", "tool_call_update", { toolCallId: "stray", status: "completed" });
  f.update("A", "tool_call", tool);
  f.update("A", "tool_call_update", tool);
  f.update("A", "tool_call_update", { ...tool, status: "pending" });
  f.update("A", "agent_message_chunk", { content: { type: "text", text: "" } });
  f.update("A", "session_info_update");
  for (let i = 0; i < 5; i++)
    expect(await f.client.nextEvent()).toMatchObject({ type: "session-update" });
  now.mockReturnValue(300_001);
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: a,
    reason: "timeout",
  });
});

it("pauses only the waiting session until the last answer and then times out an unresponsive turn", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const f = peer();
  await f.start("A", "B");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  for (const id of [31n, 32n]) {
    f.update("A", "tool_call", { toolCallId: String(id) });
    f.permission(id, "A", String(id));
    await f.client.nextEvent();
    expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id });
  }
  await f.client.respondPermission(31n, "allow", undefined, "A");
  now.mockReturnValue(300_001);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: b,
    reason: "timeout",
  });
  await f.client.respondPermission(32n, "allow", undefined, "A");
  now.mockReturnValue(600_002);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: a,
    reason: "timeout",
  });
  expect(f.client.transportOpen).toBe(true);
});

it("does not extend a cancelled prompt on late progress", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const f = peer();
  await f.start("A");
  const a = await f.client.prompt("A", "A");
  await f.client.cancel("A");
  now.mockReturnValue(290_000);
  f.update("A", "agent_message_chunk", { content: { type: "text", text: "late" } });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  now.mockReturnValue(300_001);
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: a,
    sessionId: "A",
    reason: "timeout",
  });
});

it("keeps a timed-out native prompt counted after cancellation until its original response arrives", async () => {
  const f = peer({ timeout: 300, promptTimeout: 110 });
  await f.start("A", "B", "C");
  const a = await f.client.prompt("A", "A");
  f.update("A", "tool_call", { toolCallId: "current" });
  f.permission(21n, "A", "current");
  await f.client.nextEvent();
  expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 21n });
  await f.client.cancel("A");
  const b = await f.client.prompt("B", "B");
  const c = f.client.prompt("C", "C");

  expect(await f.client.nextEvent()).toMatchObject({ type: "request-unknown", id: a });
  expect(f.frames).toContainEqual({
    jsonrpc: "2.0",
    id: 21n,
    result: { outcome: { outcome: "cancelled" } },
  });
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  f.reply(a, endTurn);
  f.reply(b, endTurn);
  const fence = await f.client.newSession(cwd);
  f.reply(fence, { sessionId: "D" });
  for (;;) {
    const event = await f.client.nextEvent();
    if (event?.type === "request-unknown") {
      expect(event.id).toBe(b);
    } else if (event?.type === "response" && event.id === fence) {
      break;
    } else {
      expect(event).toMatchObject({ type: "response", id: b });
    }
  }
  f.reply(await c, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", sessionId: "C" });
});

it("refuses settings and attach writes in the close window, keeping the peer usable", async () => {
  const f = peer();
  await f.start("A", "B");
  const closing = await f.client.closeSession("A");
  await expect(f.client.setConfigOption("A", "mode", "fixture")).rejects.toThrow();
  await expect(f.client.resumeSession("A", cwd)).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  const b = await f.client.prompt("B", "B");
  f.refuse(closing, -32603n);
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: closing, error: { code: -32603n } });
  expect(await f.client.nextEvent()).toMatchObject({ id: b, sessionId: "B" });
  expect(f.frames.map(({ method }) => method)).not.toContain("session/set_config_option");
  expect(f.frames.map(({ method }) => method)).not.toContain("session/resume");
});

it.each(["closed", "already absent"])(
  "fences a timed-out shared close until its own late reply (%s)",
  async (outcome) => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    onTestFinished(() => now.mockRestore());
    const f = peer();
    await f.start("A", "B");
    const previous = await f.client.setConfigOption("A", "mode", "fixture");
    f.reply(previous);
    expect(await f.client.nextEvent()).toMatchObject({ id: previous });
    const close = await f.client.closeSession("A");
    now.mockReturnValue(1001);
    expect(await f.client.nextEvent()).toMatchObject({
      type: "request-unknown",
      id: close,
      method: "session/close",
      reason: "timeout",
    });

    const peerTurn = await f.client.prompt("B", "neighbor");
    f.reply(previous);
    f.reply(peerTurn, endTurn);
    expect(await f.client.nextEvent()).toMatchObject({ id: peerTurn });
    await expect(f.client.closeSession("A")).rejects.toMatchObject({
      reason: "control-outcome-unconfirmed",
    });
    await expect(f.client.loadSession("A", cwd)).rejects.toThrow("session-unavailable");
    await expect(f.client.resumeSession("A", cwd)).rejects.toThrow("session-unavailable");
    expect(f.frames.filter(({ method }) => method === "session/close")).toHaveLength(1);

    if (outcome === "closed") f.reply(close);
    else f.refuse(close, -32002n);
    const nextPeerTurn = await f.client.prompt("B", "neighbor again");
    f.reply(nextPeerTurn, endTurn);
    expect(await f.client.nextEvent()).toMatchObject({ id: nextPeerTurn });
    const resumed = await f.client.resumeSession("A", cwd);
    f.reply(resumed);
    expect(await f.client.nextEvent()).toMatchObject({ id: resumed, sessionId: "A" });
  },
);

it("keeps a timed-out shared close fenced after an inconclusive reply", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => now.mockRestore());
  const f = peer();
  await f.start("A", "B");
  const close = await f.client.closeSession("A");
  now.mockReturnValue(1001);
  expect(await f.client.nextEvent()).toMatchObject({ type: "request-unknown", id: close });

  f.refuse(close, -32603n);
  f.reply(close);
  const peerTurn = await f.client.prompt("B", "neighbor");
  f.reply(peerTurn, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: peerTurn });
  await expect(f.client.closeSession("A")).rejects.toMatchObject({
    reason: "control-outcome-unconfirmed",
  });
  await expect(f.client.resumeSession("A", cwd)).rejects.toThrow("session-unavailable");
  expect(f.frames.filter(({ method }) => method === "session/close")).toHaveLength(1);
});

it("refuses a valid-looking approval from an old turn even after the next turn starts", async () => {
  const f = peer();
  await f.start("A", "B");
  const first = await f.client.prompt("A", "A");
  f.update("A", "tool_call", { toolCallId: "old" });
  f.reply(first, endTurn);
  await f.client.nextEvent();
  await f.client.nextEvent();
  const next = await f.client.prompt("A", "A again");
  f.update("A", "tool_call", { toolCallId: "old" });
  f.permission(22n, "A", "old");
  f.update("B", "tool_call", { toolCallId: "foreign" });
  f.send({ id: 23n, method: "fs/write_text_file", params: { sessionId: "A", path: "fixture" } });
  f.reply(next, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "unsupported-request", id: 23n });
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: next });
  expect(f.frames).toContainEqual({
    jsonrpc: "2.0",
    id: 22n,
    result: { outcome: { outcome: "cancelled" } },
  });
  expect(f.frames).toContainEqual({
    jsonrpc: "2.0",
    id: 23n,
    error: { code: -32601n, message: "Unsupported client method" },
  });
});

it("still closes the connection for a response ID the client has never sent", async () => {
  const f = peer();
  await f.start("A");
  f.reply(9999n);
  await expect(f.client.nextEvent()).rejects.toThrow("response id is not pending");
  expect(f.client.transportOpen).toBe(false);
});

it("does not allow one session to exhaust another session's queue allowance", async () => {
  const f = peer({ timeout: 1000 });
  await f.start("A", "B", "C");
  await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  const queued = Array.from({ length: 32 }, (_, n) =>
    f.client.prompt("A", "queued " + n).catch((error: unknown) => error),
  );
  await expect(f.client.prompt("A", "overflow")).rejects.toMatchObject({
    reason: "operation-busy",
  });
  const peerTurn = f.client.prompt("C", "C");
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: b });
  f.reply(await peerTurn, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ sessionId: "C" });
  f.client.shutdown();
  for (const entry of await Promise.all(queued))
    expect(entry).toMatchObject({ reason: "session-unavailable" });
});

it("keeps a timed-out create separate from running native sessions", async () => {
  const f = peer({ timeout: 60 });
  await f.start("A");
  const a = await f.client.prompt("A", "A");
  const create = await f.client.newSession(cwd);
  expect(await f.client.nextEvent(300)).toMatchObject({
    type: "request-unknown",
    id: create,
    sessionId: null,
    reason: "timeout",
  });
  f.reply(create, { sessionId: "late" });
  f.reply(a, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: a, sessionId: "A" });
  await expect(f.client.prompt("late", "blocked")).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  await expect(f.client.newSession(cwd)).rejects.toMatchObject({ reason: "operation-busy" });
});

it("wakes the shared reader when another session starts a shorter request deadline", async () => {
  const f = peer({ timeout: 55 });
  await f.start("A", "B");
  const b = await f.client.prompt("B", "B");
  const waiting = f.client.nextEvent(1000);
  const a = await f.client.setConfigOption("A", "model", "fixture");
  expect(await waiting).toMatchObject({ type: "request-unknown", id: a, sessionId: "A" });
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: b, sessionId: "B" });
});

it("drops work queued for a closed generation before it can target the reattached ID", async () => {
  const f = peer();
  await f.start("A", "B");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  const queued = f.client.prompt("A", "queued").catch((error: unknown) => error);
  const close = await f.client.closeSession("A");
  expect(await queued).toMatchObject({ reason: "session-unavailable" });
  f.reply(close);
  const retired = await f.client.nextEvent();
  expect(retired).toMatchObject({ id: a, type: "request-unknown" });
  const closed = await f.client.nextEvent();
  expect(closed).toMatchObject({ id: close, type: "response" });
  if (retired?.type !== "request-unknown" || closed?.type !== "response")
    throw new Error("Expected close and retired prompt");
  expect(closed.generation).toBeGreaterThan(retired.generation);
  const resume = await f.client.resumeSession("A", cwd);
  f.reply(resume);
  expect(await f.client.nextEvent()).toMatchObject({ id: resume, generation: closed.generation });
  let dispatch: { id: AcpId; generation: number } | undefined;
  const current = await f.client.prompt("A", "current", (id, generation) => {
    dispatch = { id, generation };
  });
  f.send({ id: a, error: { code: -32603n, message: "quota exceeded" } });
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: b });
  f.reply(current, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({
    id: current,
    sessionId: "A",
    generation: closed.generation,
    result: endTurn,
  });
  expect(dispatch).toEqual({ id: current, generation: closed.generation });
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(3);
});

async function fillClosedHistory(f: ReturnType<typeof peer>) {
  await f.start("tool-owner", "evicted", "peer");
  const toolTurn = await f.client.prompt("tool-owner", "first");
  f.update("tool-owner", "tool_call", { toolCallId: "old-tool" });
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update" });
  f.reply(toolTurn, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: toolTurn });
  const toolClose = await f.client.closeSession("tool-owner");
  f.reply(toolClose);
  expect(await f.client.nextEvent()).toMatchObject({ id: toolClose });

  const retiredTurn = await f.client.prompt("evicted", "interrupted");
  const close = await f.client.closeSession("evicted");
  expect(await f.client.nextEvent()).toMatchObject({ type: "request-unknown", id: retiredTurn });
  f.reply(close);
  expect(await f.client.nextEvent()).toMatchObject({ id: close });
  await fillHistory(f, 4093);
  return retiredTurn;
}

async function fillHistory(f: ReturnType<typeof peer>, count: number, withTools = false) {
  for (let index = 0; index < count; index++) {
    const id = `history-${index}`;
    const open = await f.client.newSession(cwd);
    f.reply(open, { sessionId: id });
    await f.client.nextEvent();
    if (withTools) {
      const turn = await f.client.prompt(id, "turn");
      f.update(id, "tool_call", { toolCallId: "tool" });
      f.reply(turn, endTurn);
      await f.client.nextEvent();
      await f.client.nextEvent();
    }
    const close = await f.client.closeSession(id);
    f.reply(close);
    await f.client.nextEvent();
  }
}

it("reclaims an idle closed session at capacity and preserves its neighbor's tool history", async () => {
  const f = peer();
  const retired = await fillClosedHistory(f);
  const newSession = await f.client.newSession(cwd);
  f.reply(newSession, { sessionId: "beyond-capacity" });
  expect(await f.client.nextEvent()).toMatchObject({ id: newSession });
  await expect(f.client.closeSession("evicted")).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  const reclaimed = await f.client.resumeSession("evicted", cwd);
  f.reply(reclaimed);
  expect(await f.client.nextEvent()).toMatchObject({ id: reclaimed });
  const current = await f.client.prompt("evicted", "reattached");
  f.reply(retired, endTurn);
  f.reply(current, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: current, sessionId: "evicted" });
  const attach = await f.client.resumeSession("tool-owner", cwd);
  f.reply(attach);
  expect(await f.client.nextEvent()).toMatchObject({ id: attach });
  const newTurn = await f.client.prompt("tool-owner", "second");
  f.update("tool-owner", "tool_call", { toolCallId: "old-tool" });
  f.permission(82n, "tool-owner", "old-tool");
  f.reply(newTurn, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: newTurn });
  expect(f.frames).toContainEqual({
    jsonrpc: "2.0",
    id: 82n,
    result: { outcome: { outcome: "cancelled" } },
  });
});

it.each(["response", "update", "approval"] as const)(
  "keeps the peer live after a late %s for a reclaimed session",
  async (type) => {
    const f = peer();
    const retiredTurn = await fillClosedHistory(f);
    const other = await f.client.newSession(cwd);
    f.reply(other, { sessionId: "beyond-capacity" });
    await f.client.nextEvent();
    const peerTurn = await f.client.prompt("peer", "still working");
    if (type === "response") f.reply(retiredTurn, endTurn);
    if (type === "update")
      f.update("evicted", "agent_message_chunk", { content: { type: "text", text: "late" } });
    if (type === "approval") f.permission(81n, "evicted", "late-tool");
    f.reply(peerTurn, endTurn);
    expect(await f.client.nextEvent()).toMatchObject({ id: peerTurn, sessionId: "peer" });
    expect(f.client.transportOpen).toBe(true);
    if (type === "approval")
      expect(f.frames).toContainEqual({
        jsonrpc: "2.0",
        id: 81n,
        result: { outcome: { outcome: "cancelled" } },
      });
  },
);

it("signals idle recycle when preserving tool histories exhausts the connection", async () => {
  const f = peer();
  await f.start("peer");
  await fillHistory(f, 4095, true);
  expect(f.client.sharedNeedsIdleRecycle).toBe(false);
  const turn = await f.client.prompt("peer", "live");
  await expect(f.client.newSession(cwd)).rejects.toMatchObject({ reason: "session-unavailable" });
  expect(f.client.sharedNeedsIdleRecycle).toBe(true);
  expect(f.client.sharedWorkPending).toBe(true);
  expect(f.client.transportOpen).toBe(true);
  f.reply(turn, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: turn });
  expect(f.client.sharedWorkPending).toBe(false);
});

it.each([128, 129, 131])("keeps the last 128 of %i timed-out resume routes", async (count) => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => now.mockRestore());
  const f = peer();
  const other = peer();
  await f.start("neighbor");
  await other.start("neighbor");

  const late: AcpId[] = [];
  const settled: AcpId[] = [];
  for (let index = 0; index < count; index++) {
    const expectedTarget = `repair-${index}`;
    const id: AcpId = await f.client.resumeSession(expectedTarget, cwd, [], undefined, () => {
      settled.push(id);
      return true;
    });
    late.push(id);
    now.mockReturnValue((index + 1) * 1001);
    expect(await f.client.nextEvent()).toMatchObject({
      type: "request-unknown",
      id,
      method: "session/resume",
      sessionId: expectedTarget,
    });
  }
  expect(settled).toEqual([]);

  const otherCalls: AcpId[] = [];
  const otherId: AcpId = await other.client.resumeSession("other", cwd, [], undefined, () => {
    otherCalls.push(otherId);
    return true;
  });
  expect(otherId).toBe(late[0]);
  other.refuse(otherId, -32002n);
  expect(await other.client.nextEvent()).toMatchObject({ id: otherId, sessionId: "other" });
  expect(otherCalls).toEqual([otherId]);
  expect(settled).toEqual([]);

  for (const id of late.toReversed()) {
    f.refuse(id, -32002n);
    f.refuse(id, -32002n);
  }
  const fence = await f.client.prompt("neighbor", "barrier");
  f.reply(fence, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: fence, sessionId: "neighbor" });
  expect(settled).toEqual(late.slice(-128).reverse());
  expect(otherCalls).toEqual([otherId]);
});

it.each(
  (
    ["null-target", "numeric-target", "null-data", "inconclusive-commit", "other-code"] as const
  ).flatMap((shape) => [true, false].map((late) => ({ shape, late }))),
)("keeps the repair fence on $shape (late=$late)", async ({ shape, late }) => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => now.mockRestore());
  const f = peer();
  await f.start("neighbor");
  const settle = vi.fn(() => false);
  const id = await f.client.resumeSession("target", cwd, [], undefined, settle);
  if (late) {
    now.mockReturnValue(1001);
    expect(await f.client.nextEvent()).toMatchObject({ type: "request-unknown", id });
  }
  const data =
    shape === "null-data"
      ? null
      : {
          sessionId: shape === "null-target" ? null : shape === "numeric-target" ? 2n : "target",
        };
  f.send({
    id,
    error: { code: shape === "other-code" ? -32603n : -32002n, message: "Fixture", data },
  });
  if (!late) expect(await f.client.nextEvent()).toMatchObject({ type: "request-unknown", id });
  f.refuse(id, -32002n);
  const neighbor = await f.client.prompt("neighbor", "barrier");
  f.reply(neighbor, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: neighbor });
  expect(settle).toHaveBeenCalledTimes(shape === "inconclusive-commit" ? 1 : 0);
  const written = f.frames.length;
  await expect(f.client.resumeSession("target", cwd)).rejects.toThrow("session-unavailable");
  expect(f.frames).toHaveLength(written);
});

it("settles a repair in the context of its original write", async () => {
  const context = new AsyncLocalStorage<string>();
  const f = peer();
  await f.start("neighbor");
  const settle = vi.fn(() => context.getStore() === "repair");
  const original = await context.run("repair", () =>
    f.client.resumeSession("target", cwd, [], undefined, settle),
  );
  f.refuse(original, -32002n);
  expect(await context.run("reader", () => f.client.nextEvent())).toMatchObject({
    type: "response",
    id: original,
  });
  expect(settle).toHaveBeenCalledOnce();
  const next = await context.run("next", () => f.client.resumeSession("target", cwd));
  f.reply(next);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: next });
});

it("writes exactly one authorized ordinary and restart frame at the ACP handoff", async () => {
  const f = peer();
  await f.start("allowed", "held");
  const start = f.frames.length;
  let current = true;
  const assertCurrent = () => {
    if (!current) throw new Error("fixture authority expired at handoff");
  };
  const invalidate = () => {
    current = false;
  };

  const prompt = await f.client.prompt("allowed", "authorized", undefined, assertCurrent);
  f.reply(prompt, endTurn);
  await f.client.nextEvent();

  const allowed = f.client.bindSharedRestart(
    issueDelegatedAcpRestart({}, "antigravity", assertCurrent),
    "allowed",
    cwd,
    undefined,
    () => {},
    [],
  );
  const close = await allowed.close((deadline) => deadline());
  f.reply(close);
  await f.client.nextEvent();

  const held = f.client.bindSharedRestart(
    issueDelegatedAcpRestart({}, "antigravity", assertCurrent),
    "held",
    cwd,
    undefined,
    () => {},
    [],
  );
  await expect
    .soft(f.client.prompt("held", "withheld", invalidate, assertCurrent))
    .rejects.toThrow("fixture authority expired at handoff");
  current = true;
  await expect.soft(held.close(invalidate)).rejects.toThrow("fixture authority expired at handoff");

  expect(
    f.frames.slice(start).map(({ method, params }) => [method, params]),
    "acp-physical-frame-cardinality",
  ).toEqual([
    ["session/prompt", { sessionId: "allowed", prompt: [{ type: "text", text: "authorized" }] }],
    ["session/close", { sessionId: "allowed" }],
  ]);
});

it("consumes only an issued frame for the fixed ACP port and the next acknowledged step", async () => {
  const frames: string[] = [];
  const writer = new Writable({
    write(chunk, _encoding, done) {
      frames.push(String(chunk));
      done();
    },
  });
  const writeAcpFrame = createAcpFrameWriter(writer);
  const port = {};
  const otherPort = {};
  const request = {};
  const current = () => {};
  const grant = issueDelegatedAcpRestart(request, "antigravity", current);
  const target = bindAcpRestart(grant, port, "antigravity", "original", current);
  const send = (transport: object, ticket: AcpRestartFrame) =>
    writeAcpFrame(
      { transport, ticket },
      1000,
      () => new Error("expired"),
      current,
      current,
      current,
    );
  const close = sealAcpRestartFrame(
    target,
    port,
    "agy-close",
    "original",
    "session/close",
    "close",
  );
  await expect(send(port, {} as AcpRestartFrame)).rejects.toThrow("authorization failed");
  await expect(send(port, structuredClone(close))).rejects.toThrow("authorization failed");
  await expect(send(otherPort, close)).rejects.toThrow("authorization failed");
  expect(frames).toEqual([]);
  expect(() => issueDelegatedAcpRestart(request, "antigravity", current)).toThrow("not-dispatched");

  await send(port, close);
  await expect(send(port, close)).rejects.toThrow("authorization failed");
  expect(() =>
    sealAcpRestartFrame(target, port, "agy-resume", "original", "session/resume", "resume"),
  ).toThrow("not-dispatched");
  expect(frames).toEqual(["close"]);
  acknowledgeAcpRestartClose(target, port);
  expect(() =>
    sealAcpRestartFrame(target, port, "agy-resume", "another", "session/resume", "resume"),
  ).toThrow("not-dispatched");
  const resume = sealAcpRestartFrame(
    target,
    port,
    "agy-resume",
    "original",
    "session/resume",
    "resume",
  );
  await send(port, resume);
  expect(finishDelegatedAcpRestart(grant)).toBe(true);
  expect(frames).toEqual(["close", "resume"]);

  const devin = issueDelegatedAcpRestart({}, "devin", current);
  const devinTarget = bindAcpRestart(devin, port, "devin", "original", current);
  const cancel = sealAcpRestartFrame(
    devinTarget,
    port,
    "devin-cancel",
    "original",
    "session/cancel",
    "cancel",
  );
  expect(finishDelegatedAcpRestart(devin)).toBe(false);
  await expect(send(port, cancel)).rejects.toThrow("authorization failed");
  expect(frames).toEqual(["close", "resume"]);
});
