import { randomUUID } from "node:crypto";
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

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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
  const observe = () => observer.observe(record, host);
  const line = (value: object) => JSON.stringify(value) + "\n";
  writeFileSync(transcript, line(user));
  return { record, host, observer, load, confirm, publish, observe, user, reply, line, transcript };
}

it("shares simultaneous live/settings proof attempts and skips an unchanged unsuccessful transcript", async () => {
  const { record, confirm, publish, observe, reply, line, transcript } = fixture();
  const list = vi.spyOn(ClaudeSessions.prototype, "list");
  const open = vi.spyOn(sessionLog, "openSessionLog");
  const proof = vi.spyOn(evidence, "readClaudeManagedCompletionModel");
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
  const proof = evidence.readClaudeManagedCompletionModel;
  vi.spyOn(evidence, "readClaudeManagedCompletionModel").mockImplementationOnce(async (...args) => {
    const result = await proof(...args);
    load.mockReturnValue({ ...record, workspaceId: randomUUID() });
    return result;
  });
  await expect(observe()).resolves.toBe(false);
  expect(confirm).not.toHaveBeenCalled();
});
