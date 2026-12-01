import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeHandoverModelObservation } from "../../../packages/backend/src/agents/claude/claude-handover-model-observation";
import type { ClaudeHostState } from "../../../packages/backend/src/agents/claude/claude-host-state";
import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { ClaudeSessions } from "../../../packages/backend/src/agents/claude/claude-sessions";
import * as evidence from "../../../packages/backend/src/agents/claude/claude-terminal-turn-evidence";
import * as sessionLog from "../../../packages/backend/src/session-log-reader";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, lstat: vi.fn(actual.lstat), realpath: vi.fn(actual.realpath) };
});

const roots: string[] = [];
const observations: ClaudeHandoverModelObservation[] = [];

afterEach(() => {
  for (const observation of observations.splice(0)) observation.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(fs.lstat).mockReset();
  vi.mocked(fs.realpath).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-handover-model-")));
  roots.push(root);
  const home = path.join(root, "claude");
  const workspace = path.join(root, "workspace");
  const project = path.join(home, "projects", "original-project-key");
  const otherProject = path.join(home, "projects", "unrelated");
  const nativeId = randomUUID();
  const turnId = randomUUID();
  const transcript = path.join(project, nativeId + ".jsonl");
  mkdirSync(project, { recursive: true });
  mkdirSync(otherProject, { recursive: true });
  mkdirSync(workspace);
  writeFileSync(path.join(otherProject, randomUUID() + ".jsonl"), "unrelated");
  const record: ClaudeRecord = {
    version: 1,
    id: randomUUID(),
    workspaceId: randomUUID(),
    workspace,
    registeredWorkspace: workspace,
    home,
    nativeId,
    title: "Example",
    createdAt: new Date().toISOString(),
    adopted: true,
    terminalHandover: true,
    terminalHandoverTranscript: transcript,
    fresh: false,
    released: false,
    fingerprint: null,
    snapshot: { status: "idle", turnId, terminalResult: { turnId, success: true } },
    completedRequests: [],
  };
  const host: ClaudeHostState = {
    version: 1,
    bootId: "test",
    revision: 0,
    title: null,
    settings: {},
    nativeHandoverModel: { generation: 1 },
    paused: false,
    reason: null,
    goal: null,
    work: [],
    settledRequests: [],
  };
  const user = {
    type: "user",
    entrypoint: "sdk-cli",
    sessionId: nativeId,
    cwd: workspace,
    uuid: turnId,
    parentUuid: null,
    isSidechain: false,
    message: { role: "user", content: [{ type: "text", text: "Question" }] },
  };
  const reply = {
    type: "assistant",
    entrypoint: "sdk-cli",
    sessionId: nativeId,
    cwd: workspace,
    uuid: randomUUID(),
    parentUuid: turnId,
    isSidechain: false,
    message: {
      role: "assistant",
      model: "claude-haiku-5-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Answer" }],
    },
  };
  const load = vi.fn(() => record);
  const confirm = vi.fn(() => true);
  const publish = vi.fn();
  const observer = new ClaudeHandoverModelObservation(load, confirm, publish);
  observations.push(observer);
  const observe = () => observer.observe(record, host);
  const line = (value: object) => JSON.stringify(value) + "\n";
  writeFileSync(transcript, line(user));
  return { record, host, observer, load, confirm, publish, observe, user, reply, line, transcript };
}

it("shares simultaneous live/settings proof attempts and skips an unchanged unsuccessful transcript", async () => {
  const { record, confirm, publish, observe, reply, line, transcript } = fixture();
  const list = vi.spyOn(ClaudeSessions.prototype, "list");
  const open = vi.spyOn(sessionLog, "openSessionLog");
  const proof = vi.spyOn(evidence, "verifyClaudeManagedCompletionModel");
  const first = observe();
  expect(first).toBeInstanceOf(Promise);
  expect(observe()).toBe(first);
  expect(observe()).toBe(first);
  await expect(first).resolves.toBe(false);
  for (let reading = 0; reading < 8; reading += 1) await expect(observe()).resolves.toBe(false);
  expect(list).not.toHaveBeenCalled();
  expect(open.mock.calls).toEqual([[transcript]]);
  expect(proof).toHaveBeenCalledExactlyOnceWith(
    transcript,
    record.nativeId,
    reply.parentUuid,
    expect.any(Function),
    expect.any(Function),
  );
  expect(confirm).not.toHaveBeenCalled();

  appendFileSync(transcript, line(reply));
  await expect(observe()).resolves.toBe(true);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(
    record.id,
    1,
    reply.parentUuid,
    reply.message.model,
  );
  expect(publish).toHaveBeenCalledExactlyOnceWith(record.id);
  expect(open.mock.calls).toEqual([[transcript], [transcript]]);
  expect(list).not.toHaveBeenCalled();
});

it("only backfills a transcript whose header still belongs to the managed workspace", async () => {
  const { record, confirm, observe, user, reply, line, transcript } = fixture();
  writeFileSync(transcript, line({ ...user, cwd: record.home }) + line(reply));
  await expect(observe()).resolves.toBe(false);
  expect(confirm).not.toHaveBeenCalled();
});

it("drops a completed proof after the managed record changes during the read", async () => {
  const { record, load, confirm, observe, reply, line, transcript } = fixture();
  appendFileSync(transcript, line(reply));
  const proof = evidence.verifyClaudeManagedCompletionModel;
  vi.spyOn(evidence, "verifyClaudeManagedCompletionModel").mockImplementationOnce(
    async (...args) => {
      const result = await proof(...args);
      load.mockReturnValue({ ...record, workspaceId: randomUUID() });
      return result;
    },
  );
  await expect(observe()).resolves.toBe(false);
  expect(confirm).not.toHaveBeenCalled();
});

it("yields during a dense header and skips rows that cannot carry the native identity", async () => {
  const { observe, user, reply, line, transcript } = fixture();
  const irrelevant = JSON.stringify({ type: "api-request-blob", data: "not an identity row" });
  const userLine = JSON.stringify(user);
  const content = "\n".repeat(192 * 1024) + `${irrelevant}\n`.repeat(64) + line(user) + line(reply);
  writeFileSync(transcript, content);
  const size = Buffer.byteLength(content);
  let queued = false;
  let yielded = false;
  const open = sessionLog.openSessionLog;
  vi.spyOn(sessionLog, "openSessionLog").mockImplementation(async (file) => {
    const log = await open(file);
    return {
      ...log,
      readCurrent: async (buffer, offset, length, position) => {
        const result = await log.readCurrent(buffer, offset, length, position);
        if (!queued && position + result.bytesRead === size) {
          queued = true;
          setImmediate(() => {
            yielded = true;
          });
        }
        return result;
      },
    };
  });
  const checked: boolean[] = [];
  const parse = JSON.parse;
  const read = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (text === userLine) checked.push(yielded);
    return parse(text, reviver);
  });

  await expect(observe()).resolves.toBe(true);
  expect(checked[0]).toBe(true);
  expect(read.mock.calls.some(([text]) => !text || text === irrelevant)).toBe(false);
});

it("rejects an earlier conflicting identity with an escaped property name", async () => {
  const { user, reply, line, observe, transcript, confirm } = fixture();
  const wrongSession = line({
    type: "custom-title",
    sessionId: randomUUID(),
    cwd: user.cwd,
  }).replace('"sessionId"', String.raw`"session\u0049d"`);
  writeFileSync(transcript, wrongSession + line(user) + line(reply));
  await expect(observe()).resolves.toBe(false);
  expect(confirm).not.toHaveBeenCalled();
});

it.each(["initial stat", "realpath", "final stat"] as const)(
  "bounds %s inside the model proof deadline and discards late proof",
  async (phase) => {
    const { observer, observe, reply, line, transcript, confirm, publish } = fixture();
    appendFileSync(transcript, line(reply));
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    let proofRead = false;
    let held = false;
    const lstat = fs.lstat;
    const realpath = fs.realpath;
    const stat = vi.mocked(lstat).getMockImplementation()!;
    const resolvePath = vi.mocked(realpath).getMockImplementation()!;
    if (phase === "final stat") {
      const verify = evidence.verifyClaudeManagedCompletionModel;
      vi.spyOn(evidence, "verifyClaudeManagedCompletionModel").mockImplementation(
        async (...args) => {
          const proof = await verify(...args);
          proofRead = true;
          return proof;
        },
      );
    }
    const hold = async <T>(read: () => Promise<T>) => {
      held = true;
      entered.resolve();
      await unblock.promise;
      const result = await read();
      drained.resolve();
      return result;
    };
    vi.mocked(lstat).mockImplementation((async (file, options) => {
      if (file === transcript && !held && (phase === "initial stat" || proofRead))
        return hold(() => stat(file, options));
      return stat(file, options);
    }) as typeof fs.lstat);
    vi.mocked(realpath).mockImplementation((async (file, options) => {
      if (file === transcript && !held && phase === "realpath")
        return hold(() => resolvePath(file, options));
      return resolvePath(file, options);
    }) as typeof fs.realpath);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const attempt = observe();
    await entered.promise;
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(attempt).resolves.toBe(false);
      // Expiry releases the caller while coalescing the non-cancellable I/O.
      expect(observe()).toBe(attempt);
      observer.close();
    } finally {
      unblock.resolve();
      await drained.promise;
    }
    expect(confirm).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  },
);

it("does not leave a sibling path lookup in flight after a failed root lookup", async () => {
  const { observe, record, transcript } = fixture();
  const resolvePath = vi.mocked(fs.realpath);
  const realpath = resolvePath.getMockImplementation()!;
  const projects = path.join(record.home, "projects");
  resolvePath.mockImplementation((async (file, options) => {
    if (file === projects) throw new Error("projects temporarily unavailable");
    return realpath(file, options);
  }) as typeof fs.realpath);

  await expect(observe()).resolves.toBe(false);
  expect(resolvePath.mock.calls).toEqual([[projects]]);
  expect(resolvePath.mock.calls.some(([file]) => file === transcript)).toBe(false);
});

it("backs off and retries a transient failure on an unchanged proved transcript", async () => {
  const { observe, reply, line, transcript, confirm, publish } = fixture();
  appendFileSync(transcript, line(reply));
  const proved = Promise.withResolvers<void>();
  publish.mockImplementation(() => proved.resolve());
  const verify = vi.spyOn(evidence, "verifyClaudeManagedCompletionModel");
  verify.mockResolvedValueOnce(undefined);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await expect(observe()).resolves.toBe(false);
  await vi.advanceTimersByTimeAsync(249);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(observe()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await proved.promise;
  expect(verify).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    1,
    reply.parentUuid,
    reply.message.model,
  );
  expect(publish).toHaveBeenCalledTimes(1);
});

it("stops automatic retries after a bounded burst and allows a read after cooldown", async () => {
  const { observe } = fixture();
  let reached = Promise.withResolvers<void>();
  const verify = vi
    .spyOn(evidence, "verifyClaudeManagedCompletionModel")
    .mockImplementation(async () => {
      reached.resolve();
      return undefined;
    });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  await expect(observe()).resolves.toBe(false);
  for (const delay of [250, 1_000, 3_000]) {
    reached = Promise.withResolvers<void>();
    await vi.advanceTimersByTimeAsync(delay);
    await reached.promise;
    await expect(observe()).resolves.toBe(false);
  }
  expect(verify).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(observe()).toBeUndefined();
  expect(verify).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1);
  await expect(observe()).resolves.toBe(false);
  expect(verify).toHaveBeenCalledTimes(5);
});

it.each([false, true])(
  "proves the latest completion after expired I/O drains (superseded pending turn: %s)",
  async (superseded) => {
    const {
      record,
      host,
      observer,
      load,
      confirm,
      publish,
      observe,
      user,
      reply,
      line,
      transcript,
    } = fixture();
    appendFileSync(transcript, line(reply));
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    const resolvePath = vi.mocked(fs.realpath);
    resolvePath.mockImplementationOnce((async () => {
      entered.resolve();
      await unblock.promise;
      return path.join(record.home, "projects");
    }) as typeof fs.realpath);
    const verify = vi.spyOn(evidence, "verifyClaudeManagedCompletionModel");
    publish.mockImplementation(() => published.resolve());

    const newCompletion = (model: string) => {
      const turnId = randomUUID();
      appendFileSync(
        transcript,
        line({ ...user, uuid: turnId }) +
          line({
            ...reply,
            uuid: randomUUID(),
            parentUuid: turnId,
            message: { ...reply.message, model },
          }),
      );
      const completed: ClaudeRecord = {
        ...record,
        snapshot: { status: "idle", turnId, terminalResult: { turnId, success: true } },
      };
      load.mockReturnValue(completed);
      return { completed, turnId, model };
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const attempt = observe();
    await entered.promise;
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(attempt).resolves.toBe(false);

      let latest = newCompletion("claude-sonnet-4-5");
      expect(observer.observe(latest.completed, host)).toBeUndefined();
      if (superseded) {
        latest = newCompletion("claude-opus-4-8");
        expect(observer.observe(latest.completed, host)).toBeUndefined();
      }
      expect(resolvePath).toHaveBeenCalledTimes(1);
      expect(verify).not.toHaveBeenCalled();

      unblock.resolve();
      await published.promise;
      expect(verify).toHaveBeenCalledExactlyOnceWith(
        transcript,
        record.nativeId,
        latest.turnId,
        expect.any(Function),
        expect.any(Function),
      );
      expect(confirm).toHaveBeenCalledExactlyOnceWith(record.id, 1, latest.turnId, latest.model);
      expect(publish).toHaveBeenCalledExactlyOnceWith(record.id);
    } finally {
      unblock.resolve();
    }
  },
);

it("keeps a failed session in cooldown when a ninth session starts observing", async () => {
  const sessions = Array.from({ length: 9 }, () => fixture());
  const records = new Map(sessions.map(({ record }) => [record.id, record]));
  const observer = new ClaudeHandoverModelObservation(
    (id) => records.get(id) ?? null,
    () => false,
    vi.fn(),
  );
  observations.push(observer);
  const verify = vi.spyOn(evidence, "verifyClaudeManagedCompletionModel");
  verify.mockResolvedValue(undefined);
  const version = await fs.lstat(sessions[0]!.transcript, { bigint: true });
  vi.mocked(fs.lstat).mockResolvedValue(version);
  vi.mocked(fs.realpath).mockImplementation((async (file) => file) as typeof fs.realpath);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

  const read = ({ record, host }: (typeof sessions)[number]) => observer.observe(record, host);
  await Promise.all(sessions.slice(0, 8).map(read));
  for (const delay of [250, 1_000, 3_000]) await vi.advanceTimersByTimeAsync(delay);
  expect(verify).toHaveBeenCalledTimes(32);

  await expect(read(sessions[8]!)).resolves.toBe(false);
  expect(verify).toHaveBeenCalledTimes(33);
  expect(read(sessions[0]!)).toBeUndefined();
  expect(verify.mock.calls.filter(([file]) => file === sessions[0]!.transcript)).toHaveLength(4);

  await vi.advanceTimersByTimeAsync(30_000);
  await expect(read(sessions[0]!)).resolves.toBe(false);
  expect(verify.mock.calls.filter(([file]) => file === sessions[0]!.transcript)).toHaveLength(5);
});
