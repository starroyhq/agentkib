import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import {
  ClaudeManagedRunnerProcess,
  type ClaudeRunnerSnapshot,
} from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import type { Commands } from "../../../packages/backend/src/commands";
import type { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { BackendStore } from "../../../packages/backend/src/store";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
  }
});

function fixture() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-claude-retire-")));
  const home = path.join(directory, "home");
  const workspace = path.join(directory, "workspace");
  const bin = path.join(directory, "bin");
  const dataHome = path.join(directory, "xdg-data");
  const claudeHome = path.join(home, ".claude");
  for (const target of [home, workspace, bin, dataHome, claudeHome])
    mkdirSync(target, { mode: 0o700 });
  const executable = path.join(bin, "claude");
  // Only this temporary Node program is started; no installed Agent or user config is read.
  writeFileSync(
    executable,
    `#!${process.execPath}\n${String.raw`
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
input.on("line", (line) => {
  const value = JSON.parse(line);
  if (value.type === "control_request") {
    send({ type: "control_response", response: {
      subtype: "success", request_id: value.request_id,
      ...(value.request.subtype === "initialize" && {
        response: { models: [
          { value: "selected-a", displayName: "A" },
          { value: "selected-b", resolvedModel: "new-model", displayName: "B" },
        ] },
      }),
    } });
    const initModel = path.join(process.env.CLAUDE_CONFIG_DIR, "native-init");
    if (value.request.subtype === "initialize" && fs.existsSync(initModel)) {
      send({ type: "system", subtype: "init", model: fs.readFileSync(initModel, "utf8") });
    }
  } else if (value.type === "user") {
    const append = row => require('node:fs').appendFileSync(process.env.CLAUDE_CONFIG_DIR+'/'+value.session_id+'.jsonl', JSON.stringify({sessionId:value.session_id,cwd:process.cwd(),...row})+'\n');
    append({type:'user',uuid:value.uuid,message:value.message});
    append({type:'assistant',uuid:require('node:crypto').randomUUID(),parentUuid:value.uuid,message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'Synthetic complete'}]}});
    const control = path.join(process.env.CLAUDE_CONFIG_DIR, 'usage-mode');
    const mode = fs.existsSync(control) ? fs.readFileSync(control, 'utf8') : 'full';
    if (mode === 'post-compaction') {
      send({ type: "system", subtype: "status", status: "compacting" });
      send({ type: "system", subtype: "compact_boundary", compact_metadata: { post_tokens: 2 } });
      send({ type: "result", subtype: "success", modelUsage: {} });
      return;
    }
    const model = mode === 'new-model' ? 'new-model' : 'synthetic-model';
    const count = mode === 'full' ? 10 : 25;
    if (mode === 'compacting') send({ type: "system", subtype: "status", status: "compacting" });
    send({ type: "assistant", parent_tool_use_id: null, message: {
      id: value.uuid, model, ...(mode === 'missing' || mode === 'new-model' ? {} :
        { usage: { input_tokens: count } }), content: [],
    } });
    send({ type: "result", subtype: "success", modelUsage: mode === 'partial' ? {} : {
      [model]: { contextWindow: mode === 'recovered' ? 200 : 100 },
    } });
  }
});
`}`,
    { mode: 0o700 },
  );
  const environment = {
    PATH: bin,
    HOME: home,
    XDG_DATA_HOME: dataHome,
    CLAUDE_CONFIG_DIR: claudeHome,
  };
  cleanups.push(async () => rmSync(directory, { recursive: true, force: true }));
  return { directory, home, workspace, bin, executable, environment };
}

function managedFixture(f: ReturnType<typeof fixture>) {
  const events: Array<{ id: string; type: string; live: Record<string, unknown> }> = [];
  const run = vi.fn(async (command: string, args: string[]) => {
    if (command === "/bin/ps") return { success: true, bytes: Buffer.from("") };
    if (args[0] === "agents") return { success: true, bytes: Buffer.from("[]\n") };
    expect(args).toEqual(["--version"]);
    return { success: true, bytes: Buffer.from("2.1.286 (Claude Code)\n") };
  });
  let complete: ((id: string, turnId: unknown) => void) | undefined;
  function open() {
    const owner = new ClaudeManagedReadOwner(
      {
        workspacePath: () => f.workspace,
        sessions: { id: (_agent: string, id: string) => id },
      } as unknown as BackendStore,
      {
        verifiedClaudeControlTarget: (id: string) =>
          path.join(f.environment.CLAUDE_CONFIG_DIR, `${id}.jsonl`),
      } as unknown as SessionReaders,
      { run } as unknown as Commands,
      f.directory,
      f.environment,
      randomUUID(),
      {
        publish: (id, type, _payload, live) => {
          events.push({ id, type, live });
          if (type === "state" && live.status === "idle") complete?.(id, live.turnId);
        },
        alias: () => undefined,
      },
    );
    cleanups.push(() => owner.shutdown());
    return owner;
  }
  const create = () => {
    const sessionId = randomUUID();
    const sourceSessionId = randomUUID();
    const directory = path.join(f.directory, "claude-managed");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(directory, `${sessionId}.json`),
      JSON.stringify({
        version: 1,
        id: sessionId,
        workspaceId: "workspace",
        workspace: f.workspace,
        registeredWorkspace: f.workspace,
        home: f.environment.CLAUDE_CONFIG_DIR,
        nativeId: sourceSessionId,
        title: "Synthetic",
        createdAt: new Date().toISOString(),
        adopted: false,
        released: false,
        fresh: true,
        fingerprint: null,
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
    return { sessionId, sourceSessionId };
  };
  const dispatch = async (owner: ClaudeManagedReadOwner, id: string) => {
    const live = await owner.live(id, true);
    const requestId = randomUUID();
    const ended = Promise.withResolvers<void>();
    complete = (endedId, turnId) => {
      if (endedId === id && turnId === requestId) ended.resolve();
    };
    await expect(
      owner.request({
        operation: "send",
        sessionId: id,
        requestId,
        deviceId: "agentkib-local-owner",
        runtimeBootId: owner.bootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "synthetic ordinary request",
      }),
    ).resolves.toMatchObject({ accepted: true, controlOutcome: "accepted" });
    await ended.promise;
    complete = undefined;
  };
  return { open, create, dispatch, events };
}

function expectStaleUsage(value: unknown, reportId: number | undefined) {
  expect(value).toMatchObject({
    available: true,
    state: "stale",
    reason: "connection-unavailable",
    usedTokens: 10,
    contextWindow: 100,
    reportId,
  });
  expect(value).not.toHaveProperty("percent");
}

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "Claude worker retirement context usage",
  () => {
    it("retains the persisted reading after a cold startup with an unresolved alias and the same native init model", async () => {
      const f = fixture();
      const ended = Promise.withResolvers<void>();
      const runner = new ClaudeManagedRunnerProcess(
        f.workspace,
        randomUUID(),
        false,
        20,
        f.environment,
        (live) => {
          if (live.status === "idle" && live.lastOutcome === "succeeded") ended.resolve();
        },
        false,
        undefined,
        {
          model: "selected-a",
          usageSnapshot: {
            model: "synthetic-model",
            usage: { available: true, state: "ready", usedTokens: 10, contextWindow: 100 },
          },
        },
      );
      cleanups.push(() => runner.shutdown());
      expect(runner.snapshot().usage).toMatchObject({
        available: true,
        state: "stale",
        usedTokens: 10,
      });
      writeFileSync(path.join(f.environment.CLAUDE_CONFIG_DIR, "usage-mode"), "missing");
      writeFileSync(path.join(f.environment.CLAUDE_CONFIG_DIR, "native-init"), "synthetic-model");
      await runner.send(
        f.executable,
        "synthetic request",
        randomUUID(),
        runner.snapshot().revision,
      );
      await ended.promise;
      expect(runner.snapshot().model).toBe("synthetic-model");
      expect(runner.snapshot().usage).toMatchObject({
        available: true,
        state: "stale",
        usedTokens: 10,
        contextWindow: 100,
      });
    });

    it("persists a confirmed settings model with its post-compaction count across restart", async () => {
      const f = fixture();
      const { open, create, dispatch } = managedFixture(f);
      const { sessionId } = create();
      const record = path.join(f.directory, "claude-managed", `${sessionId}.json`);
      const mode = path.join(f.environment.CLAUDE_CONFIG_DIR, "usage-mode");
      const owner = open();
      await dispatch(owner, sessionId);
      const original = await owner.live(sessionId, true);
      expect(original.usage).toMatchObject({ state: "ready", usedTokens: 10, contextWindow: 100 });

      await expect(
        owner.request({
          operation: "settings",
          sessionId,
          requestId: randomUUID(),
          deviceId: "agentkib-local-owner",
          runtimeBootId: owner.bootId,
          expectedRevision: original.revision,
          experimentalEnabled: true,
          model: "selected-b",
        }),
      ).resolves.toMatchObject({ accepted: true, controlOutcome: "accepted" });
      writeFileSync(mode, "post-compaction");
      await dispatch(owner, sessionId);
      const compacted = (await owner.live(sessionId, true)).usage;
      const reading = {
        available: true,
        state: "stale",
        reason: "claude-post-compaction-usage",
        usedTokens: 2,
        updatedAt: (compacted as { updatedAt: string }).updatedAt,
      };
      expect(compacted).toMatchObject(reading);
      expect(compacted).not.toHaveProperty("contextWindow");
      await owner.shutdown();

      const saved = JSON.parse(readFileSync(record, "utf8")).snapshot;
      const restarted = open();
      writeFileSync(path.join(f.environment.CLAUDE_CONFIG_DIR, "native-init"), "new-model");
      writeFileSync(mode, "new-model");
      await dispatch(restarted, sessionId);
      expect({ saved, restarted: await restarted.live(sessionId, true) }).toMatchObject({
        saved: { model: "new-model", usage: reading },
        restarted: { usage: reading },
      });
    });

    it.each(["send", "prepare"] as const)(
      "checks ownership before every %s restart of the same retired runner",
      async (operation) => {
        const f = fixture();
        let blocked = false;
        const beforeStart = vi.fn(async () => {
          if (blocked) throw new Error("claude-owner-busy");
        });
        const runner = new ClaudeManagedRunnerProcess(
          f.workspace,
          randomUUID(),
          true,
          0,
          f.environment,
          () => {},
          false,
          undefined,
          { beforeStart },
        );
        cleanups.push(() => runner.shutdown());
        await runner.send(f.executable, "first", randomUUID(), 0);
        await expect.poll(() => runner.snapshot().status).toBe("idle");
        await expect(runner.retireIfInactive()).resolves.toBe(true);
        blocked = true;
        const restart = () =>
          operation === "send"
            ? runner.send(f.executable, "blocked", randomUUID(), runner.snapshot().revision)
            : runner.prepare(f.executable);
        await expect(restart()).rejects.toThrow("claude-owner-busy");
        expect(beforeStart).toHaveBeenCalledTimes(2);
        expect(runner.hasWorker).toBe(false);
        expect(runner.snapshot().status).toBe("idle");
        blocked = false;
        await restart();
        expect(beforeStart).toHaveBeenCalledTimes(3);
        expect(runner.hasWorker).toBe(true);
      },
    );

    it("publishes stale usage on retirement and restores readiness only after explicit restart", async () => {
      const f = fixture();
      const snapshots: ClaudeRunnerSnapshot[] = [];
      const runner = new ClaudeManagedRunnerProcess(
        f.workspace,
        randomUUID(),
        true,
        0,
        f.environment,
        (snapshot) => snapshots.push(snapshot),
      );
      cleanups.push(() => runner.shutdown());

      await runner.send(f.executable, "first report", randomUUID(), 0);
      await expect.poll(() => runner.snapshot().status).toBe("idle");
      const before = runner.snapshot();
      expect(before.usage).toMatchObject({ state: "ready", percent: 10, reportId: 1 });
      const reportGeneration = before.usage.reportGeneration;
      expect(reportGeneration).toBeGreaterThan(0);
      expect(runner.hasWorker).toBe(true);
      snapshots.length = 0;

      await expect(runner.retireIfInactive()).resolves.toBe(true);
      expect(runner.hasWorker).toBe(false);
      const retired = runner.snapshot();
      expectStaleUsage(retired.usage, before.usage.reportId);
      expect(retired.usage.reportGeneration).toBe(reportGeneration);
      expect(retired.status).toBe("idle");
      expect(retired.sendEnabled).toBe(true);
      expect(retired.revision).toBeGreaterThan(before.revision);
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.usage).toEqual(retired.usage);
      expect(runner.retireIfInactive()).toBeNull();
      expect(snapshots).toHaveLength(1);

      await runner.send(f.executable, "new ordinary report", randomUUID(), retired.revision);
      await expect.poll(() => runner.snapshot().status).toBe("idle");
      expect(runner.hasWorker).toBe(true);
      expect(runner.snapshot().usage).toMatchObject({
        state: "ready",
        percent: 10,
        reportId: 2,
        reportGeneration,
      });
      expect(snapshots.at(-1)?.usage).toEqual(runner.snapshot().usage);
    });

    it("keeps confirmed worker cleanup when the retirement snapshot listener fails", async () => {
      const f = fixture();
      let failListener = false;
      const runner = new ClaudeManagedRunnerProcess(
        f.workspace,
        randomUUID(),
        true,
        0,
        f.environment,
        () => {
          if (failListener) throw new Error("synthetic retirement listener failure");
        },
      );
      cleanups.push(() => runner.shutdown());
      await runner.send(f.executable, "ordinary report", randomUUID(), 0);
      await expect.poll(() => runner.snapshot().status).toBe("idle");
      failListener = true;

      await expect(runner.retireIfInactive()).resolves.toBe(true);
      expect(runner.hasWorker).toBe(false);
      expect(runner.isRetiring).toBe(false);
      expect(runner.cleanupError).toBeNull();
      expect(runner.snapshot()).toMatchObject({
        status: "outcome-unknown",
        sendEnabled: false,
        reason: "synthetic retirement listener failure",
      });
      await expect(runner.shutdown()).resolves.toBeUndefined();
    });

    it("keeps live, usage reads, and events consistent after independent worker retirement", async () => {
      const f = fixture();
      const { open, create, dispatch, events } = managedFixture(f);
      const owner = open();
      const send = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
      const first = create();
      await dispatch(owner, first.sessionId);
      const before = await owner.live(first.sessionId, true);
      expect(before.usage).toMatchObject({ state: "ready", percent: 10, reportId: 1 });
      const reportGeneration = (before.usage as Record<string, unknown>).reportGeneration;
      expect(reportGeneration).toBeGreaterThan(0);
      const firstRunner = send.mock.contexts.find(
        (runner) => runner.sessionId === first.sourceSessionId,
      );
      expect(firstRunner?.hasWorker).toBe(true);
      expect(owner.catalog().find((row) => row.id === first.sessionId)?.continuation).toMatchObject(
        { status: "idle", executionLocation: "agentkib" },
      );
      const snapshotRead = vi.spyOn(firstRunner!, "snapshot").mockImplementation(() => {
        throw new Error("catalog must not materialize the conversation");
      });
      expect(owner.catalogContinuation(first.sessionId)).toMatchObject({
        status: "idle",
        executionLocation: "agentkib",
      });
      expect(snapshotRead).not.toHaveBeenCalled();
      snapshotRead.mockRestore();
      const eventOffset = events.length;

      const second = create();
      await dispatch(owner, second.sessionId);
      expect(firstRunner?.hasWorker).toBe(true);
      await expect(firstRunner!.retireIfInactive()).resolves.toBe(true);
      expect(firstRunner?.hasWorker).toBe(false);
      const retired = await owner.live(first.sessionId, true);
      expect(retired.status).toBe("idle");
      expect(retired.sendEnabled).toBe(true);
      expect(
        owner.catalog().find((row) => row.id === first.sessionId)?.continuation,
      ).toBeUndefined();
      expectStaleUsage(retired.usage, 1);
      expect((retired.usage as Record<string, unknown>).reportGeneration).toBe(reportGeneration);
      const usage = await owner.request({ operation: "usage", sessionId: first.sessionId });
      expectStaleUsage(usage, 1);
      expect((usage as Record<string, unknown>).reportGeneration).toBe(reportGeneration);
      const retirementEvent = events
        .slice(eventOffset)
        .find((event) => event.id === first.sessionId && event.type === "state");
      expect(retirementEvent?.live.usage).toEqual(retired.usage);
      expect(retirementEvent?.live.revision).toEqual(retired.revision);
      expect(firstRunner?.hasWorker).toBe(false);
      expect(send).toHaveBeenCalledTimes(2);

      await dispatch(owner, first.sessionId);
      expect(send.mock.contexts[2]).toBe(firstRunner);
      expect(firstRunner?.hasWorker).toBe(true);
      const restarted = await owner.live(first.sessionId, true);
      expect(restarted.usage).toMatchObject({
        state: "ready",
        percent: 10,
        reportId: 2,
        reportGeneration,
      });
      expect(events.findLast((event) => event.id === first.sessionId)?.live.usage).toEqual(
        restarted.usage,
      );
    });
    it.each(["settings", "startup"] as const)(
      "drops the previous model's reading when the CLI confirms a model change through %s",
      async (change) => {
        const f = fixture();
        const completed = Promise.withResolvers<void>();
        const nativeId = randomUUID();
        const original = new ClaudeManagedRunnerProcess(
          f.workspace,
          nativeId,
          true,
          0,
          f.environment,
          (snapshot) => {
            if (snapshot.status === "idle" && snapshot.lastOutcome === "succeeded")
              completed.resolve();
          },
        );
        cleanups.push(() => original.shutdown());
        await original.send(f.executable, "verified reading", randomUUID(), 0);
        await completed.promise;
        const saved = original.snapshot();
        expect(saved.usage).toMatchObject({ state: "ready", usedTokens: 10, contextWindow: 100 });
        if (change === "settings") {
          await original.configure({ model: "selected-b" }, saved.revision);
          expect(original.snapshot().usage).toMatchObject({ available: false });
          return;
        }
        await original.shutdown();
        const reopened = new ClaudeManagedRunnerProcess(
          f.workspace,
          nativeId,
          false,
          saved.revision,
          f.environment,
          () => {},
          false,
          undefined,
          { model: "selected-b", usageSnapshot: saved },
        );
        cleanups.push(() => reopened.shutdown());
        await reopened.prepare(f.executable);
        expect(reopened.snapshot().usage).toMatchObject({ available: false });
      },
    );

    it.each(["current", "legacy"] as const)(
      "keeps a %s reading through empty reports and restarts without lending it to another model",
      async (format) => {
        const f = fixture();
        const { open, create, dispatch, events } = managedFixture(f);
        const { sessionId } = create();
        const mode = path.join(f.environment.CLAUDE_CONFIG_DIR, "usage-mode");
        const recordPath = path.join(f.directory, "claude-managed", sessionId + ".json");
        const readSaved = () => JSON.parse(readFileSync(recordPath, "utf8")).snapshot;
        const first = open();
        await dispatch(first, sessionId);
        const original = await first.live(sessionId, true);
        expect(original.usage).toMatchObject({
          state: "ready",
          usedTokens: 10,
          contextWindow: 100,
        });
        const lastReading = {
          available: true,
          state: "stale",
          usedTokens: 10,
          contextWindow: 100,
          updatedAt: (original.usage as { updatedAt: string }).updatedAt,
        };

        writeFileSync(mode, "missing");
        await dispatch(first, sessionId);
        expect((await first.live(sessionId, true)).usage).toMatchObject(lastReading);
        writeFileSync(mode, "compacting");
        await dispatch(first, sessionId);
        expect((await first.live(sessionId, true)).usage).toMatchObject(lastReading);
        await first.shutdown();
        const savedReason =
          format === "legacy" ? "connection-unavailable" : "context-report-pending";
        if (format === "legacy") {
          const saved = JSON.parse(readFileSync(recordPath, "utf8"));
          saved.snapshot.usage = { ...lastReading, reason: savedReason };
          writeFileSync(recordPath, JSON.stringify(saved));
        }

        const reopened = open();
        const offset = events.length;
        let savedBeforeSend: unknown;
        const send = ClaudeManagedRunnerProcess.prototype.send;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(function (
          this: ClaudeManagedRunnerProcess,
          ...args
        ) {
          savedBeforeSend = readSaved();
          return send.apply(this, args);
        });
        writeFileSync(mode, "partial");
        await dispatch(reopened, sessionId);
        expect(savedBeforeSend).toMatchObject({
          model: "synthetic-model",
          usage: { ...lastReading, reason: savedReason },
        });
        const live = await reopened.live(sessionId, true);
        expect(live.usage).toMatchObject(lastReading);
        expect(await reopened.request({ operation: "usage", sessionId })).toMatchObject(
          lastReading,
        );
        expect(readSaved()).toMatchObject({ model: "synthetic-model", usage: lastReading });
        expect(events.slice(offset).filter((event) => event.type === "state")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              live: expect.objectContaining({
                status: "running",
                usage: expect.objectContaining(lastReading),
              }),
            }),
          ]),
        );
        expect(live.usage).not.toHaveProperty("percent");
        await reopened.shutdown();

        const recovered = open();
        expect((await recovered.live(sessionId, true)).usage).toMatchObject(lastReading);
        writeFileSync(mode, "recovered");
        await dispatch(recovered, sessionId);
        const ready = await recovered.live(sessionId, true);
        expect(ready.usage).toMatchObject({
          state: "ready",
          usedTokens: 25,
          contextWindow: 200,
          percent: 12.5,
          reportId: 1,
        });

        writeFileSync(mode, "new-model");
        await dispatch(recovered, sessionId);
        expect((await recovered.live(sessionId, true)).usage).toMatchObject({ available: false });
        expect(readSaved().usage).not.toHaveProperty("contextWindow");
      },
    );
  },
);
