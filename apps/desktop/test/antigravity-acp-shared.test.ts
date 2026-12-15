// @vitest-environment node
import { performance } from "node:perf_hooks";
import { PassThrough, Writable } from "node:stream";
import { onTestFinished, expect, it, vi } from "vitest";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import {
  AcpUndispatchedError,
  AntigravityAcp,
  type AcpId,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";

const cwd = process.cwd();
const endTurn = { stopReason: "end_turn" };

function peer(shared: { timeout?: number; promptTimeout?: number; close?: boolean } = {}) {
  const reader = new PassThrough();
  const frames: Array<Record<string, unknown>> = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      frames.push(parseAcpJson(chunk) as Record<string, unknown>);
      done();
    },
  });
  const client = new AntigravityAcp(reader, output, {
    timeout: shared.timeout ?? 1000,
    sharedSessions: { promptTimeout: shared.promptTimeout },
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
  return { client, frames, reply, refuse, update, permission, send, start };
}

it("does not accept a late or repeated consumption of a frame permit", async () => {
  const f = peer();
  await f.start("A");
  const start = f.frames.length;
  let late!: () => void;
  await expect(
    f.client.closeSession("A", undefined, undefined, {
      submit(write) {
        late = write;
      },
    }),
  ).rejects.toThrow("control-outcome-unconfirmed");
  expect(late).toThrow("session-unavailable");
  expect(f.frames.slice(start)).toEqual([]);
  const closed = await f.client.closeSession("A", undefined, undefined, {
    submit(write) {
      write();
      expect(write).toThrow("session-unavailable");
    },
  });
  expect(f.frames.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
  f.reply(closed);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: closed });
});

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

it.each([false, true])("keeps the seat after an empty prompt response (late: %s)", async (late) => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  onTestFinished(() => clock.mockRestore());
  const f = peer({ timeout: 100, promptTimeout: 200 });
  await f.start("A", "B");
  await f.client.prompt("A", "Existing A");
  const b = await f.client.prompt("B", "Existing B");
  if (late) {
    clock.mockReturnValue(1_190);
    f.update("A", "agent_message_chunk", { content: { type: "text", text: "Still working" } });
    await f.client.nextEvent();
    clock.mockReturnValue(1_201);
    expect(await f.client.nextEvent()).toMatchObject({ type: "request-unknown", id: b });
  }
  f.reply(b, {});
  f.update("A", "agent_message_chunk", { content: { type: "text", text: "Another update" } });
  const handled = await f.client.nextEvent();
  if (handled?.type === "response") await f.client.nextEvent();
  expect(() => f.client.reserveCreation("new turn", 2_000)).toThrow("antigravity-capacity-busy");
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});
it.each([1_060, 1_120])(
  "reserves a free seat only after checking the older prompt deadline at %s",
  async (reservationTime) => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    onTestFinished(() => clock.mockRestore());
    const f = peer({ timeout: 100 });
    await f.start("A", "B");
    await f.client.prompt("A", "Existing running prompt");
    f.client.reserveCreation("expiring creation", 1_050);
    const queued = f.client.prompt("B", "Older waiting prompt").catch((error: unknown) => error);
    clock.mockReturnValue(reservationTime);
    if (reservationTime === 1_060) {
      expect(() => f.client.reserveCreation("fresh creation")).toThrow("antigravity-capacity-busy");
      expect(await queued).toEqual(expect.any(BigInt));
      expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
    } else {
      expect(f.client.reserveCreation("fresh creation")).toMatchObject({
        requestId: "fresh creation",
      });
      expect(await queued).toMatchObject({ reason: "operation-busy" });
      expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    }
  },
);

it.each([
  { step: "creation", error: "operation-busy" },
  { step: "first prompt", error: "operation-busy" },
  { step: "creation", error: "authorization-lost" },
  { step: "first prompt", error: "authorization-lost" },
] as const)(
  "keeps the seat and wire unchanged when $step preflight fails with $error",
  async ({ step, error }) => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    onTestFinished(() => clock.mockRestore());
    const f = peer({ timeout: 100 });
    await f.start();
    const ticket = f.client.reserveCreation("new turn", 21_000);
    if (step === "first prompt") {
      f.reply(await f.client.newSession(cwd, [], undefined, ticket), { sessionId: "new" });
      await f.client.nextEvent();
      f.client.bindCreation(ticket, "new");
    }
    const before = f.frames.length;
    const send = (beforeDispatch?: () => void) =>
      step === "first prompt"
        ? f.client.prompt("new", "Must not write after preflight fails", beforeDispatch, ticket)
        : f.client.newSession(cwd, [], beforeDispatch, ticket);
    const refused = send(() => {
      if (error === "operation-busy") clock.mockReturnValue(1_110);
      else throw new Error(error);
    });
    if (error === "operation-busy") await expect(refused).rejects.toMatchObject({ reason: error });
    else await expect(refused).rejects.toThrow(error);
    expect(f.frames.slice(before)).toEqual([]);
    expect(f.client.transportOpen).toBe(true);

    // A zero-write refusal leaves the reservation usable, with no pending RPC or skipped ID.
    const nextId = BigInt(before + 1);
    expect(await send()).toBe(nextId);
    f.reply(nextId, step === "creation" ? { sessionId: "new" } : endTurn);
    expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: nextId });
    expect(f.frames.slice(before)).toHaveLength(1);
  },
);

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
  f.client.reader.destroy(new Error("fixture I/O failure"));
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
  f.client.reader.destroy(new Error("fixture disconnect"));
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

it("will not close or attach again until the original shared close is confirmed", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  onTestFinished(() => clock.mockRestore());
  const f = peer({ timeout: 100 });
  await f.start("A", "B");
  const neighbor = await f.client.prompt("B", "Neighbor");
  const close = await f.client.closeSession("A");
  clock.mockReturnValue(1_101);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "request-unknown",
    id: close,
    reason: "timeout",
  });
  const writes = f.frames.length;
  const forbid = async () => {
    await expect(f.client.closeSession("A")).rejects.toThrow();
    await expect(f.client.loadSession("A", cwd)).rejects.toThrow();
    await expect(f.client.resumeSession("A", cwd)).rejects.toThrow();
    expect(f.frames).toHaveLength(writes);
  };
  await forbid();
  f.reply(neighbor, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: neighbor });
  await forbid();
  f.reply(close, null);
  const stillLive = await f.client.setConfigOption("B", "mode", "fixture");
  f.reply(stillLive);
  expect(await f.client.nextEvent()).toMatchObject({ id: stillLive });
  await expect(f.client.resumeSession("A", cwd)).rejects.toThrow();
  f.refuse(close, -32002n);
  expect(await f.client.nextEvent()).toMatchObject({
    type: "response",
    method: "session/close",
    sessionId: "A",
    id: close,
  });
  const load = await f.client.loadSession("A", cwd);
  f.reply(load);
  expect(await f.client.nextEvent()).toMatchObject({ id: load, method: "session/load" });
  expect(f.frames.filter(({ method }) => method === "session/close")).toHaveLength(1);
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
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ id: b });
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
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

it("keeps the written stop and never retries an approval answer without fresh authority", async () => {
  const f = peer();
  await f.start("A", "B");
  const a = await f.client.prompt("A", "A");
  const b = await f.client.prompt("B", "B");
  f.update("A", "tool_call", { toolCallId: "original", status: "pending" });
  f.permission(51n, "A", "original");
  expect(await f.client.nextEvent()).toMatchObject({ type: "session-update", sessionId: "A" });
  expect(await f.client.nextEvent()).toMatchObject({ type: "permission", id: 51n });
  const before = f.frames.length;
  const authorize = vi.fn((write: () => void) => {
    if (authorize.mock.calls.length > 1) throw new AcpUndispatchedError("access_changed");
    write();
  });
  await expect(f.client.cancel("A", undefined, { submit: authorize })).resolves.toBeUndefined();
  f.permission(52n, "A", "original");
  f.reply(a, { stopReason: "cancelled" });
  f.reply(b, endTurn);
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: a, sessionId: "A" });
  expect(await f.client.nextEvent()).toMatchObject({ type: "response", id: b, sessionId: "B" });
  expect(authorize).toHaveBeenCalledTimes(3);
  expect(f.frames.slice(before)).toEqual([
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "A" } },
  ]);
  expect(f.client.transportOpen).toBe(true);
});
