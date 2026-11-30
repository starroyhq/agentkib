import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeTerminalDisplay } from "../../../packages/backend/src/agents/claude/claude-terminal-display";
import * as transcriptProof from "../../../packages/backend/src/agents/claude/claude-transcript-proof";
import * as sessionLog from "../../../packages/backend/src/session-log-reader";
import type { ClaudeBridgeSnapshot } from "@agentkib/runtime-protocol";
import {
  MAX_CLAUDE_TAIL_BYTES,
  readClaudeManagedCompletion,
  readClaudeManagedCompletionModel,
  readClaudeTerminalMainModel,
  readClaudeTerminalTurnEvidence,
} from "../../../packages/backend/src/agents/claude/claude-terminal-turn-evidence";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-terminal-turn-"));
  roots.push(root);
  const sessionId = randomUUID();
  const transcript = path.join(root, "transcript.jsonl");
  const record = (type: string, parentUuid: string | null, fields: Record<string, unknown>) => ({
    type,
    parentUuid,
    uuid: randomUUID(),
    sessionId,
    isSidechain: false,
    ...fields,
  });
  const prompt = (parent: string | null = null) =>
    record("user", parent, {
      message: { role: "user", content: [{ type: "text", text: "Read the title" }] },
    });
  const answer = (parent: string, message: Record<string, unknown> = {}) =>
    record("assistant", parent, {
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "The title is Example." }],
        ...message,
      },
    });
  const end = (parent: string) =>
    record("system", parent, { subtype: "turn_duration", durationMs: 4, isMeta: false });
  const lines = (...rows: object[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
  const write = (...rows: object[]) => writeFileSync(transcript, lines(...rows));
  const append = (...rows: object[]) => appendFileSync(transcript, lines(...rows));
  const read = () => readClaudeTerminalTurnEvidence(transcript, sessionId);
  return { sessionId, transcript, record, prompt, answer, end, write, append, read };
}

it("matches the native reply and explicit end across attachments and a block boundary", async () => {
  const { record, prompt, answer, end, write, append, read } = fixture();
  const user = prompt();
  const reminder = record("attachment", user.uuid, {
    attachment: { type: "total_tokens_reminder", details: "A".repeat(66_000) },
  });
  write(user, reminder);
  const open = await read();
  expect(open).toEqual({
    transcriptIdentity: expect.any(String),
    promptId: user.uuid,
    completed: false,
  });
  const reply = answer(reminder.uuid);
  const snapshot = record("attachment", reply.uuid, { attachment: { type: "prompt_snapshot" } });
  append(reply, snapshot);
  expect(await read()).toEqual(open);
  append(end(snapshot.uuid));
  expect(await read()).toEqual({ ...open, completed: true });
});

it("keeps the latest prompt open when an older end arrives after it", async () => {
  const { prompt, answer, end, write, append, read } = fixture();
  const first = prompt();
  const firstAnswer = answer(first.uuid);
  const second = prompt(firstAnswer.uuid);
  write(first, firstAnswer, second, end(firstAnswer.uuid));
  expect(await read()).toMatchObject({ promptId: second.uuid, completed: false });
  const secondAnswer = answer(second.uuid);
  append(secondAnswer, end(secondAnswer.uuid));
  expect(await read()).toMatchObject({ promptId: second.uuid, completed: true });
});

it("reads the latest main reply's model across tool and attachment links, ignoring later background models", async () => {
  const { sessionId, transcript, record, prompt, answer, end, write } = fixture();
  const first = prompt();
  const oldReply = answer(first.uuid, { model: "claude-haiku-5-5" });
  const user = prompt(oldReply.uuid);
  const tool = answer(user.uuid, { model: "claude-fable-5-2", stop_reason: "tool_use" });
  const result = record("user", tool.uuid, {
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool" }] },
  });
  const attachment = record("attachment", result.uuid, {
    attachment: { type: "prompt_snapshot" },
  });
  const reply = answer(attachment.uuid, { model: "claude-fable-5-2" });
  const background = answer(user.uuid, { model: "claude-haiku-5-5" });
  write(
    first,
    oldReply,
    end(oldReply.uuid),
    user,
    tool,
    result,
    attachment,
    reply,
    end(reply.uuid),
    { ...background, uuid: randomUUID(), isSidechain: true },
    { ...background, uuid: randomUUID(), agentId: "subagent" },
    { ...background, uuid: randomUUID(), parent_tool_use_id: "tool" },
    { ...background, uuid: randomUUID(), isCompactSummary: true },
    { ...background, uuid: randomUUID(), isSynthetic: true },
    { ...background, parentUuid: randomUUID() },
    { type: "ai-title", sessionId, model: "claude-haiku-5-5" },
  );
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBe("claude-fable-5-2");
});

it("uses a linked end-turn reply without a duration and forgets it for a newer unanswered prompt", async () => {
  const { sessionId, transcript, prompt, answer, write, append } = fixture();
  const user = prompt();
  const reply = answer(user.uuid, { model: "claude-fable-5-2" });
  write(user, reply);
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBe("claude-fable-5-2");
  append(prompt(reply.uuid));
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBeUndefined();
});

it("rechecks the main-thread model after equal-length writes within one filesystem timestamp", async () => {
  // Model a filesystem reporting the same timestamps for successive writes to this inode.
  vi.spyOn(transcriptProof, "sameClaudeTranscript").mockImplementation(
    (left, right) =>
      right.isFile() &&
      left.dev === right.dev &&
      left.ino === right.ino &&
      left.size === right.size,
  );
  const { transcript, sessionId, prompt, answer, write } = fixture();
  const main = prompt();
  const fable = answer(main.uuid, { model: "claude-fable-5-2" });
  const orphan = prompt(randomUUID());
  const haiku = answer(orphan.uuid, { model: "claude-haiku-5-5" });
  write(main, fable, orphan, haiku);
  const size = statSync(transcript).size;
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBeUndefined();

  const next = prompt(fable.uuid);
  write(main, fable, next, answer(next.uuid, { model: "claude-fable-5-2" }));
  expect(statSync(transcript).size).toBe(size);
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBe("claude-fable-5-2");

  write(main, fable, orphan, haiku);
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBeUndefined();
});

it.each([
  "missing ancestor",
  "missing parent field",
  "missing ancestor parent field",
  "separate null root",
] as const)("withholds the model of an unmarked Haiku branch with %s", async (kind) => {
  const { transcript, sessionId, prompt, answer, write } = fixture();
  const user = prompt();
  const main = answer(user.uuid, { model: "claude-fable-5-2" });
  const detached = answer(randomUUID(), { model: "claude-haiku-5-5" });
  const newer = prompt(detached.uuid);
  const reply = answer(newer.uuid, { model: "claude-haiku-5-5" });
  if (kind === "missing ancestor") write(user, main, detached, newer, reply);
  else if (kind === "missing parent field")
    write(user, main, { ...newer, parentUuid: undefined }, reply);
  else if (kind === "missing ancestor parent field")
    write(user, main, { ...detached, parentUuid: undefined }, newer, reply);
  else write(user, main, { ...newer, parentUuid: null }, reply);
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBeUndefined();
});

it("reads the proved model in the main segment after a native compaction", async () => {
  const { transcript, sessionId, record, prompt, answer, end, write } = fixture();
  const user = prompt();
  const reply = answer(user.uuid, { model: "claude-haiku-5-5" });
  const boundary = record("system", null, {
    subtype: "compact_boundary",
    logicalParentUuid: reply.uuid,
  });
  const summary = { ...prompt(boundary.uuid), isCompactSummary: true };
  const next = prompt(summary.uuid);
  const final = answer(next.uuid, { model: "claude-fable-5-2" });
  write(
    user,
    reply,
    { type: "api-request-blob", data: "a".repeat(MAX_CLAUDE_TAIL_BYTES) },
    boundary,
    summary,
    next,
    final,
    end(final.uuid),
  );
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBe("claude-fable-5-2");
});

it.each(["chain root", "latest prompt"] as const)(
  "proves the terminal model in a 10 MB transcript with the %s outside the tail",
  async (outside) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { transcript, sessionId, prompt, answer, end, write } = fixture();
    const root = prompt();
    const older = answer(root.uuid, { model: "claude-haiku-5-5" });
    const latest = prompt(older.uuid);
    const reply = answer(latest.uuid, { model: "claude-fable-5-2" });
    const padding = Array.from({ length: 153 }, () => ({
      sessionId,
      type: "api-request-blob",
      data: "x".repeat(64 * 1024),
    }));
    write(
      root,
      older,
      ...(outside === "chain root" ? padding : []),
      latest,
      ...(outside === "latest prompt" ? padding : []),
      reply,
      end(reply.uuid),
      { ...answer(latest.uuid, { model: "claude-haiku-5-5" }), isSidechain: true },
    );
    expect(statSync(transcript).size).toBeGreaterThan(10_000_000);
    expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBe("claude-fable-5-2");
  },
);

it("withholds the model when the earlier main chain is outside the bounded backread", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { transcript, sessionId, prompt, answer, end, write } = fixture();
  const user = prompt();
  const reply = answer(user.uuid, { model: "claude-haiku-5-5" });
  const marker = end(reply.uuid);
  const next = prompt(marker.uuid);
  write(
    user,
    reply,
    ...Array.from({ length: 256 }, () => ({
      type: "api-request-blob",
      data: "a".repeat(64 * 1024),
    })),
    marker,
    next,
    answer(next.uuid, { model: "claude-fable-5-2" }),
  );
  const open = sessionLog.openSessionLog;
  let totalBytes = 0;
  let largestBlock = 0;
  vi.spyOn(sessionLog, "openSessionLog").mockImplementation(async (path) => {
    const log = await open(path);
    return {
      ...log,
      readCurrent: async (...args) => {
        largestBlock = Math.max(largestBlock, args[2]);
        const result = await log.readCurrent(...args);
        totalBytes += result.bytesRead;
        return result;
      },
    };
  });
  expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBeUndefined();
  expect(totalBytes).toBe(16 * 1024 * 1024);
  expect(totalBytes).toBeLessThan(statSync(transcript).size);
  expect(largestBlock).toBe(64 * 1024);
});

it.each([
  ["terminal", 16_462_893],
  ["managed", 3 * 1024 * 1024],
] as const)(
  "abandons a valid oversized %s model record before assembling it",
  async (mode, size) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { transcript, sessionId, prompt, answer, end, write } = fixture();
    const user = { ...prompt(), entrypoint: "sdk-cli" };
    const reply = {
      ...answer(user.uuid, {
        model: "claude-fable-5-2",
        content: [{ type: "text", text: "x".repeat(size) }],
      }),
      entrypoint: "sdk-cli",
    };
    write(user, reply, end(reply.uuid));
    if (mode === "managed") {
      // The byte budget is specific to model evidence. The same record still proves completion.
      await expect(readClaudeManagedCompletion(transcript, sessionId, user.uuid)).resolves.toEqual(
        expect.objectContaining({ size: BigInt(statSync(transcript).size) }),
      );
    }
    const open = sessionLog.openSessionLog;
    let bytesRead = 0;
    vi.spyOn(sessionLog, "openSessionLog").mockImplementation(async (path) => {
      const log = await open(path);
      return {
        ...log,
        readCurrent: async (...args) => {
          const result = await log.readCurrent(...args);
          bytesRead += result.bytesRead;
          return result;
        },
      };
    });
    const model =
      mode === "terminal"
        ? readClaudeTerminalMainModel(transcript, sessionId)
        : readClaudeManagedCompletionModel(transcript, sessionId, user.uuid);
    await expect(model).resolves.toBeUndefined();
    expect(bytesRead).toBeLessThanOrEqual((512 + 2 * 64) * 1024);
  },
);

it("does not inherit a previous model past a valid oversized newer prompt", async () => {
  const { transcript, sessionId, prompt, answer, end, write } = fixture();
  const user = { ...prompt(), entrypoint: "sdk-cli" };
  const reply = { ...answer(user.uuid, { model: "claude-fable-5-2" }), entrypoint: "sdk-cli" };
  const later = {
    ...prompt(reply.uuid),
    entrypoint: "sdk-cli",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(640 * 1024) }] },
  };
  write(user, reply, end(reply.uuid));
  await expect(readClaudeTerminalMainModel(transcript, sessionId)).resolves.toBe(
    "claude-fable-5-2",
  );
  await expect(readClaudeManagedCompletionModel(transcript, sessionId, user.uuid)).resolves.toEqual(
    expect.objectContaining({ model: "claude-fable-5-2" }),
  );
  write(user, reply, end(reply.uuid), later);
  await expect(readClaudeTerminalMainModel(transcript, sessionId)).resolves.toBeUndefined();
  await expect(
    readClaudeManagedCompletionModel(transcript, sessionId, user.uuid),
  ).resolves.toBeUndefined();
});

it.each(["terminal", "managed"] as const)(
  "returns unknown on a stalled %s model read without starting another block after the deadline",
  async (mode) => {
    const { transcript, sessionId, prompt, answer, write } = fixture();
    const user = { ...prompt(), entrypoint: "sdk-cli" };
    write(
      user,
      { type: "api-request-blob", data: "x".repeat(128 * 1024) },
      { ...answer(user.uuid, { model: "claude-fable-5-2" }), entrypoint: "sdk-cli" },
    );
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const open = sessionLog.openSessionLog;
    let reads = 0;
    vi.spyOn(sessionLog, "openSessionLog").mockImplementation(async (path) => {
      const log = await open(path);
      return {
        ...log,
        readCurrent: async (...args) => {
          reads++;
          started.resolve();
          await resume.promise;
          return log.readCurrent(...args);
        },
        close: async () => {
          await log.close();
          closed.resolve();
        },
      };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const model =
        mode === "terminal"
          ? readClaudeTerminalMainModel(transcript, sessionId)
          : readClaudeManagedCompletionModel(transcript, sessionId, user.uuid);
      await started.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(model).resolves.toBeUndefined();
      resume.resolve();
      await closed.promise;
      expect(reads).toBe(1);
    } finally {
      resume.resolve();
      vi.useRealTimers();
    }
  },
);

it("verifies the SDK model from the exact latest input when the inherited root is outside the tail", async () => {
  const { sessionId, transcript, prompt, answer, record, write, append } = fixture();
  const root = prompt();
  const padding = { type: "api-request-blob", data: "x".repeat(MAX_CLAUDE_TAIL_BYTES) };
  const user = { ...prompt(root.uuid), entrypoint: "sdk-cli" };
  const tool = {
    ...answer(user.uuid, { model: "claude-haiku-5-5", stop_reason: "tool_use" }),
    entrypoint: "sdk-cli",
  };
  const toolResult = record("user", tool.uuid, {
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool" }] },
  });
  const reply = {
    ...answer(toolResult.uuid, { model: "claude-fable-5-2" }),
    entrypoint: "sdk-cli",
  };
  write(root, padding, user, tool, toolResult, reply, { ...tool, agentId: "subagent" });

  const read = (id: string) => readClaudeManagedCompletionModel(transcript, sessionId, id);
  await expect(read(user.uuid)).resolves.toEqual({
    model: "claude-fable-5-2",
    version: expect.objectContaining({ size: BigInt(statSync(transcript).size) }),
  });
  await expect(read(root.uuid)).resolves.toBeUndefined();
  await expect(read(randomUUID())).resolves.toBeUndefined();
  append({ ...prompt(reply.uuid), entrypoint: "sdk-cli" });
  await expect(read(user.uuid)).resolves.toBeUndefined();

  write(root, user, padding, tool, toolResult, reply);
  await expect(read(user.uuid)).resolves.toBeUndefined();
});

it.each([
  { name: "a sidechain reply", row: { isSidechain: true } },
  { name: "a subagent reply", row: { agentId: "subagent" } },
  { name: "a parent-tool reply", row: { parent_tool_use_id: "tool" } },
  { name: "a camel-case parent-tool reply", row: { parentToolUseId: "tool" } },
  { name: "a synthetic reply", row: { isSynthetic: true } },
  { name: "an API error", row: { isApiErrorMessage: true } },
  { name: "an SDK error", row: { error: "overloaded" } },
  { name: "a non-SDK reply", row: { entrypoint: "cli" } },
  { name: "an unrelated reply", row: { parentUuid: randomUUID() } },
  { name: "a different session", row: { sessionId: randomUUID() } },
  { name: "an unknown model", message: { model: undefined } },
  { name: "a synthetic model", message: { model: "<synthetic>" } },
  { name: "a model selector", message: { model: "default" } },
  { name: "invalid model characters", message: { model: "claude\ninvalid" } },
  { name: "an unfinished reply", message: { stop_reason: "tool_use" } },
])("does not use $name to prove the SDK model", async ({ row, message }) => {
  const { sessionId, transcript, prompt, answer, write } = fixture();
  const user = { ...prompt(), entrypoint: "sdk-cli" };
  write(user, {
    ...answer(user.uuid, { model: "claude-fable-5-2", ...message }),
    entrypoint: "sdk-cli",
    ...row,
  });
  await expect(
    readClaudeManagedCompletionModel(transcript, sessionId, user.uuid),
  ).resolves.toBeUndefined();
});

it.each(["competing final", "newer unfinished branch"] as const)(
  "leaves the SDK model unknown for a %s without changing completion evidence",
  async (branch) => {
    const { sessionId, transcript, prompt, answer, end, write } = fixture();
    const user = { ...prompt(), entrypoint: "sdk-cli" };
    const reply = { ...answer(user.uuid, { model: "claude-fable-5-2" }), entrypoint: "sdk-cli" };
    const competing = {
      ...answer(user.uuid, {
        model: "claude-haiku-5-5",
        stop_reason: branch === "competing final" ? "end_turn" : "tool_use",
      }),
      entrypoint: "sdk-cli",
    };
    write(user, reply, competing, end(reply.uuid));
    await expect(readClaudeManagedCompletion(transcript, sessionId, user.uuid)).resolves.toEqual(
      expect.objectContaining({ size: BigInt(statSync(transcript).size) }),
    );
    await expect(
      readClaudeManagedCompletionModel(transcript, sessionId, user.uuid),
    ).resolves.toBeUndefined();
  },
);

it("rejects the SDK model when the transcript is replaced while the reply is being read", async () => {
  const { sessionId, transcript, prompt, answer, write } = fixture();
  const user = { ...prompt(), entrypoint: "sdk-cli" };
  write(user, { ...answer(user.uuid, { model: "claude-fable-5-2" }), entrypoint: "sdk-cli" });
  const open = sessionLog.openSessionLog;
  vi.spyOn(sessionLog, "openSessionLog").mockImplementation(async (path) => {
    const log = await open(path);
    return {
      ...log,
      readCurrent: async (...args) => {
        const result = await log.readCurrent(...args);
        renameSync(transcript, transcript + ".previous");
        write(user, { ...answer(user.uuid, { model: "claude-haiku-5-5" }), entrypoint: "sdk-cli" });
        return result;
      },
    };
  });
  await expect(
    readClaudeManagedCompletionModel(transcript, sessionId, user.uuid),
  ).resolves.toBeUndefined();
});

it.each(["detached", "competing", "incomplete"] as const)(
  "leaves the model unknown for %s native evidence",
  async (example) => {
    const { sessionId, transcript, prompt, answer, end, write } = fixture();
    const user = prompt();
    const reply = answer(user.uuid, { model: "claude-fable-5-2" });
    const background = answer(randomUUID(), { model: "claude-haiku-5-5" });
    if (example === "detached") write(user, background);
    else if (example === "competing")
      write(user, reply, end(reply.uuid), { ...background, parentUuid: user.uuid });
    else {
      write(user, reply, end(reply.uuid));
      appendFileSync(transcript, '{"type":"user"');
    }
    expect(await readClaudeTerminalMainModel(transcript, sessionId)).toBeUndefined();
  },
);

it.each([
  "synthetic assistant",
  "intermediate assistant",
  "metadata marker",
  "sidechain marker",
  "another session",
  "missing parent",
  "newer response",
])("does not accept %s as completion evidence", async (example) => {
  const { prompt, answer, end, write, read } = fixture();
  const user = prompt();
  const reply = answer(
    user.uuid,
    example === "synthetic assistant"
      ? { model: "<synthetic>" }
      : example === "intermediate assistant"
        ? { stop_reason: "tool_use" }
        : {},
  );
  const marker = end(example === "missing parent" ? randomUUID() : reply.uuid);
  write(
    user,
    reply,
    {
      ...marker,
      ...(example === "metadata marker" && { isMeta: true }),
      ...(example === "sidechain marker" && { isSidechain: true }),
      ...(example === "another session" && { sessionId: randomUUID() }),
    },
    ...(example === "newer response" ? [answer(reply.uuid, { stop_reason: null })] : []),
  );
  expect(await read()).toMatchObject({ promptId: user.uuid, completed: false });
});

it.each(['{"type":"user"', "{malformed}\n"])(
  "rejects an older completion if subsequent bytes are incomplete or malformed",
  async (unfinished) => {
    const { transcript, prompt, answer, end, write, read } = fixture();
    const user = prompt();
    const reply = answer(user.uuid);
    write(user, reply, end(reply.uuid));
    appendFileSync(transcript, unfinished);
    expect(await read()).toBeUndefined();
  },
);

it("invalidates cached evidence after a same-size edit on the same file", async () => {
  const { transcript, prompt, answer, end, write, read } = fixture();
  const user = prompt();
  const reply = answer(user.uuid);
  const marker = end(reply.uuid);
  write(user, reply, marker);
  const completed = await read();
  expect(completed).toMatchObject({ completed: true });

  const interrupted = answer(user.uuid, { stop_reason: "tool_use" });
  write(user, { ...interrupted, uuid: reply.uuid }, marker);
  // Set mtime explicitly so the test does not depend on the filesystem clock's resolution.
  const changedAt = new Date(statSync(transcript).mtimeMs + 60_000);
  utimesSync(transcript, changedAt, changedAt);
  expect(await read()).toEqual({ ...completed, completed: false });
});

it("identifies a replacement as a different transcript even when the prompt is copied", async () => {
  const { transcript, prompt, answer, end, write, read } = fixture();
  const user = prompt();
  write(user);
  const open = await read();
  const reply = answer(user.uuid);
  renameSync(transcript, transcript + ".previous");
  write(user, reply, end(reply.uuid));
  const replacement = await read();
  expect(replacement).toMatchObject({ promptId: user.uuid, completed: true });
  expect(replacement?.transcriptIdentity).not.toBe(open?.transcriptIdentity);
});

it("binds the display preview to the witnessed prompt in this lease and file generation", async () => {
  const { sessionId, transcript, prompt, write } = fixture();
  const user = prompt();
  write(user);
  const display = new ClaudeTerminalDisplay();
  const snapshot = {
    status: "running",
    currentTurnId: "bridge-turn",
    compacting: false,
    waiting: null,
  } as ClaudeBridgeSnapshot;
  const lease = {
    identity: { nativeId: sessionId, instanceId: "instance" },
    leaseId: "lease",
    snapshot,
    gap: false,
  } as Parameters<typeof display.observe>[0];
  const live = { connectionGeneration: "lease", status: "running", turnId: "bridge-turn" };
  const observe = () =>
    display.observe(
      lease,
      () => transcript,
      () => true,
    );
  expect(display.live(lease, live)).toMatchObject({ ...live, transcriptTurnId: null });
  await observe();
  expect(display.live(lease, live)).toMatchObject({ ...live, transcriptTurnId: user.uuid });
  snapshot.waiting = "question";
  expect(display.live(lease, live)).toMatchObject({ ...live, transcriptTurnId: user.uuid });
  snapshot.waiting = null;
  expect(display.live(lease, { ...live, connectionGeneration: "other-lease" })).toMatchObject({
    transcriptTurnId: null,
  });

  renameSync(transcript, transcript + ".previous");
  write(user);
  await observe();
  expect(display.live(lease, live)).toMatchObject({ transcriptTurnId: null });
  snapshot.currentTurnId = "next-bridge-turn";
  const next = prompt(user.uuid);
  write(user, next);
  await observe();
  expect(display.live(lease, { ...live, turnId: snapshot.currentTurnId })).toMatchObject({
    transcriptTurnId: next.uuid,
  });
});

it("keeps an independent command unconfirmed when the witnessed native turn finishes", async () => {
  const { sessionId, transcript, prompt, answer, end, write, append } = fixture();
  const input = prompt();
  const reply = answer(input.uuid);
  const display = new ClaudeTerminalDisplay();
  const lease = {
    identity: { nativeId: sessionId, instanceId: "instance" },
    leaseId: "lease",
    gap: false,
    snapshot: { status: "running", currentTurnId: "bridge-turn", compacting: false, waiting: null },
  } as NonNullable<Parameters<typeof display.observe>[0]>;
  const observe = () =>
    display.observe(
      lease,
      () => transcript,
      () => true,
    );
  write(input);
  await observe();
  append(reply, end(reply.uuid));
  await observe();

  const live = { connectionGeneration: lease.leaseId, status: "running", turnId: "bridge-turn" };
  expect(display.live(lease, live)).toMatchObject({ status: "idle", turnId: null });
  const unconfirmed = {
    ...live,
    status: "outcome-unknown",
    reason: "control-outcome-unconfirmed",
    sendEnabled: false,
    steerEnabled: false,
    stopEnabled: false,
  };
  expect(display.live(lease, unconfirmed)).toEqual({
    ...unconfirmed,
    transcriptTurnId: input.uuid,
  });
});
