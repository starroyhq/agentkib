import { randomUUID } from "node:crypto";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readClaudeCatalog } from "../../../packages/backend/src/agents/claude/claude-catalog";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { ClaudeSessionOwnerProbe } from "../../../packages/backend/src/agents/claude/claude-session-owner";
import { ClaudeSessions } from "../../../packages/backend/src/agents/claude/claude-sessions";
import {
  ClaudeMissingHistory,
  CLAUDE_HISTORY_ABSENCE_MS,
} from "../../../packages/backend/src/agents/claude/claude-missing-history";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  readPendingManagedCommands,
} from "../../../packages/backend/src/managed-ledger";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import { Commands } from "../../../packages/backend/src/commands";
import type { CursorBridge } from "../../../packages/backend/src/cursor-bridge";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import * as v0372Records from "./fixtures/claude-v0372-records";
import { createFakeClaude } from "./fixtures/claude-fake-cli";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Claude local in-place registration", () => {
  it("registers once with no process, changed transcript or L1 activity", async () => {
    const f = await fixture();
    const bytes = readFileSync(f.file);
    const mtime = statSync(f.file).mtimeMs;
    const run = vi.mocked(f.commands.run);
    run.mockClear();
    const first = await f.owner.registerInPlace(f.id, "workspace");
    const again = await f.owner.registerInPlace(f.id, "workspace");
    expect(first).toEqual({ sessionId: f.id, updatedAt: f.originalAt });
    expect(again).toEqual(first);
    expect(f.owner.catalog().find(({ id }) => id === f.id)).toMatchObject({
      updated_at: f.originalAt,
      executionMode: "claude-managed",
    });
    expect(readFileSync(f.file)).toEqual(bytes);
    expect(statSync(f.file).mtimeMs).toBe(mtime);
    expect(existsSync(path.join(f.root, "codex-managed", "executions.sqlite"))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("uses native creation time for the record and for the catalog without verified history", async () => {
    const f = await fixture();
    const createdAt = "2026-10-01T00:00:00Z";
    const recordFile = path.join(f.root, "claude-managed", `${f.id}.json`);
    await f.owner.registerInPlace(f.id, "workspace");
    expect(JSON.parse(readFileSync(recordFile, "utf8"))).toMatchObject({ createdAt });

    renameSync(f.file, `${f.file}.unavailable`);
    expect(
      f
        .makeOwner()
        .catalog()
        .find(({ id }) => id === f.id),
    ).toMatchObject({
      created_at: createdAt,
      updated_at: createdAt,
    });
  });

  it("refuses registration when another managed record owns the native ID", async () => {
    const f = await fixture();
    const directory = path.join(f.root, "claude-managed");
    const targetFile = path.join(directory, `${f.id}.json`);
    const otherId = randomUUID();
    const otherFile = path.join(directory, `${otherId}.json`);
    await f.owner.registerInPlace(f.id, "workspace");
    const record: ClaudeRecord = JSON.parse(readFileSync(targetFile, "utf8"));
    const otherRecord = JSON.stringify({ ...record, id: otherId });
    renameSync(targetFile, otherFile);
    writeFileSync(otherFile, otherRecord);
    const owner = f.makeOwner();
    expect(owner.managedNativeIds()).toContain(f.nativeId);

    await expect(owner.registerInPlace(f.id, "workspace")).rejects.toThrow("session-not-adoptable");
    expect(existsSync(targetFile)).toBe(false);
    expect(readFileSync(otherFile, "utf8")).toBe(otherRecord);
  });

  it("refuses a known bridge writer and a different workspace without registration", async () => {
    const f = await fixture();
    const run = vi.mocked(f.commands.run);
    run.mockClear();
    await expect(f.owner.registerInPlace(f.id, "other")).rejects.toThrow(
      "session-workspace-mismatch",
    );
    f.owner.continuation.isSessionBridged = (id) => id === f.id;
    await expect(f.owner.registerInPlace(f.id, "workspace")).rejects.toThrow("claude-owner-busy");
    expect(f.owner.catalog()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});

function managedRuntime(
  root: string,
  workspace: string,
  environment: NodeJS.ProcessEnv,
  maintenanceIntervalMs?: number,
  isProjectAgentMember?: (id: string) => boolean,
) {
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const commands = new Commands();
  cleanups.push(() => commands.close());
  vi.spyOn(commands, "run").mockImplementation(async (program, args) => ({
    success: true,
    bytes: Buffer.from(
      program === "/bin/ps" ? "" : args[0] === "agents" ? "[]" : "2.1.301 (Claude Code)",
    ),
    error: "",
    truncated: false,
    exitCode: 0,
  }));
  const store = new BackendStore(path.join(root, "backend.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Offline",
    "healthy",
    "2026-10-01T00:00:00.000Z",
  );
  const sessions = new SessionReaders(store.sessions, commands, environment, {
    profiles: () => [],
  } as unknown as CursorBridge);
  cleanups.push(() => sessions.close());
  const makeOwner = () => {
    const owner = new ClaudeManagedReadOwner(
      store,
      sessions,
      commands,
      root,
      environment,
      randomUUID(),
      undefined,
      { maintenanceIntervalMs, isProjectAgentMember },
    );
    cleanups.push(() => owner.shutdown());
    return owner;
  };
  return { commands, store, sessions, makeOwner };
}

async function fixture(
  titleKind: "prompt" | "ai" | "custom" = "prompt",
  maintenanceIntervalMs?: number,
  isProjectAgentMember?: (id: string) => boolean,
) {
  const { root, workspace, config, environment } = createFakeClaude("agentkib-claude-catalog-");
  const { commands, store, sessions, makeOwner } = managedRuntime(
    root,
    workspace,
    environment,
    maintenanceIntervalMs,
    isProjectAgentMember,
  );
  const project = path.join(config, "projects", "fixture");
  mkdirSync(project, { recursive: true, mode: 0o700 });
  const nativeId = randomUUID();
  const file = path.join(project, `${nativeId}.jsonl`);
  const user = randomUUID();
  const expectedTitle =
    titleKind === "prompt"
      ? "Original user request"
      : titleKind === "ai"
        ? "Generated native title"
        : "Custom native title";
  const rows = [
    {
      type: "user",
      uuid: user,
      sessionId: nativeId,
      cwd: workspace,
      timestamp: "2026-10-01T00:00:00.000Z",
      message: { role: "user", content: "Original user request" },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      parentUuid: user,
      sessionId: nativeId,
      cwd: workspace,
      timestamp: "2026-10-01T00:01:00.000Z",
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Completed reply" }],
      },
    },
    ...(titleKind === "prompt"
      ? []
      : [
          {
            type: titleKind === "ai" ? "ai-title" : "custom-title",
            sessionId: nativeId,
            ...(titleKind === "ai" ? { aiTitle: expectedTitle } : { customTitle: expectedTitle }),
          },
        ]),
  ];
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const originalAt = "2026-10-01T00:02:00Z";
  utimesSync(file, new Date(originalAt), new Date(originalAt));
  store.sessions.sync(
    "workspace",
    "claude-code",
    (await sessions.list("claude-code", workspace)).sessions,
  );
  const id = store.sessions.id("claude-code", nativeId);
  const owner = makeOwner();
  const send = async (target = owner, sessionId = id) => {
    await target.request({
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId: "browser-device-a",
      runtimeBootId: target.bootId,
      expectedRevision: (await target.live(sessionId, true)).revision,
      experimentalEnabled: true,
      text: "Continue the session",
    });
    await expect.poll(async () => (await target.live(sessionId, true)).status).toBe("idle");
  };
  const control = async (operation: string, sessionId = id, target = owner) =>
    target.request({
      operation,
      sessionId,
      requestId: randomUUID(),
      deviceId: "browser-device-a",
      runtimeBootId: target.bootId,
      expectedRevision: (await target.live(sessionId, true)).revision,
      ...(operation === "release" ? {} : { experimentalEnabled: true }),
    }) as Promise<Record<string, any>>;
  return {
    root,
    environment,
    store,
    owner,
    makeOwner,
    send,
    control,
    id,
    nativeId,
    file,
    expectedTitle,
    originalAt,
    workspace,
    sessions,
    commands,
  };
}

describe.skipIf(process.platform === "win32")("Claude verified managed catalog metadata", () => {
  it("keeps the workspace affiliation across ordinary output and retires it across release and reuse", async () => {
    const f = await fixture();
    const current = () => f.owner.observeWorkspaceAffiliation(f.id);
    await f.owner.registerInPlace(f.id, "workspace");
    const initial = current();
    expect(initial).toMatchObject({ workspaceId: "workspace", workspace: f.workspace });
    await f.send();
    expect(current()).toEqual(initial);

    await expect(f.control("release")).resolves.toMatchObject({ accepted: true });
    await f.send();
    // Both visible endpoints agree. The release was never observed between the two reads.
    expect(current()).toMatchObject({ workspaceId: "workspace", workspace: f.workspace });
    expect(current()?.epoch).not.toBe(initial?.epoch);
  });

  it("retires the observed affiliation of all aliases deleted by the native session owner", async () => {
    const f = await fixture();
    await f.owner.registerInPlace(f.id, "workspace");
    const directory = path.join(f.root, "claude-managed");
    const record = JSON.parse(
      readFileSync(path.join(directory, `${f.id}.json`), "utf8"),
    ) as ClaudeRecord;
    const alias = randomUUID();
    const aliasFile = path.join(directory, `${alias}.json`);
    writeFileSync(aliasFile, JSON.stringify({ ...record, id: alias }), { mode: 0o600 });
    const initial = f.owner.observeWorkspaceAffiliation(alias);
    expect(initial).toMatchObject({ workspaceId: "workspace" });

    await expect(f.control("delete")).resolves.toMatchObject({ deleted: true });
    expect(existsSync(aliasFile)).toBe(false);
    const removed = f.owner.observeWorkspaceAffiliation(alias);
    expect(removed).toMatchObject({ workspaceId: null });
    expect(removed?.epoch).not.toBe(initial?.epoch);
  });

  it("reads an indexed Claude affiliation contender without repairing metadata or retiring its epoch", async () => {
    const f = await fixture();
    expect(f.owner.readWorkspaceAffiliation(f.id)).toBeNull();
    await f.owner.registerInPlace(f.id, "workspace");
    expect(f.owner.readWorkspaceAffiliation(f.id)).toBe("workspace");
    const proof = f.owner.observeWorkspaceAffiliation(f.id);
    expect(proof).toMatchObject({ workspaceId: "workspace" });

    const file = path.join(f.root, "claude-managed", `${f.id}.json`);
    chmodSync(file, 0o644);
    expect(f.owner.readWorkspaceAffiliation(f.id)).toBeUndefined();
    expect(statSync(file).mode & 0o777).toBe(0o644);
    chmodSync(file, 0o600);
    expect(f.owner.observeWorkspaceAffiliation(f.id)).toEqual(proof);
  });

  function persistColdOutcome(f: Awaited<ReturnType<typeof fixture>>, knownPath = true) {
    const directory = path.join(f.root, "claude-managed");
    mkdirSync(directory, { mode: 0o700 });
    const file = path.join(directory, f.id + ".json");
    const record: ClaudeRecord = {
      version: 1,
      id: f.id,
      workspaceId: "workspace",
      workspace: f.workspace,
      registeredWorkspace: f.workspace,
      home: f.environment.CLAUDE_CONFIG_DIR!,
      nativeId: f.nativeId,
      title: f.expectedTitle,
      createdAt: f.originalAt,
      adopted: true,
      terminalHandover: true,
      ...(knownPath && { terminalHandoverTranscript: f.file }),
      released: false,
      fresh: false,
      fingerprint: "previously-verified-transcript",
      snapshot: { status: "outcome-unknown", sendEnabled: false, revision: 9, turnId: null },
      completedRequests: [],
    };
    writeFileSync(file, JSON.stringify(record));
    return { file, record };
  }

  function advanceMissingHistory() {
    // Advance only after the first asynchronous sample has taken a turn.
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    return () => vi.setSystemTime(Date.now() + CLAUDE_HISTORY_ABSENCE_MS + 1);
  }

  it.each([true, false])(
    "retires a vanished adopted transcript after repeated absence (recorded path %s)",
    async (knownPath) => {
      const f = await fixture("prompt", 15);
      if (!knownPath) {
        const project = path.join(
          f.environment.CLAUDE_CONFIG_DIR!,
          "projects",
          f.workspace.replace(/[^a-zA-Z0-9-]/g, "-"),
        );
        renameSync(path.dirname(f.file), project);
        f.file = path.join(project, path.basename(f.file));
      }
      const { file } = persistColdOutcome(f, knownPath);
      rmSync(f.file);
      const advance = advanceMissingHistory();
      expect(readClaudeCatalog(f.owner).records).toHaveLength(1);
      await expect
        .poll(() => {
          advance();
          return readClaudeCatalog(f.owner).records;
        })
        .toHaveLength(0);
      expect(existsSync(file)).toBe(false);
      expect(f.store.sessions.get(f.id)).toBeNull();
    },
  );

  it.each(["worker", "lead", "assigned during retirement"] as const)(
    "keeps a %s with missing native history assigned and refuses archive",
    async (role) => {
      const isMember = vi.fn<(id: string) => boolean>();
      const f = await fixture("prompt", 15, isMember);
      const lead = role === "lead" ? f.id : "surviving-lead";
      const worker = role === "lead" ? "surviving-worker" : f.id;
      const deleteOwner = {
        sessionId: lead,
        workspaceId: "workspace",
        deviceId: "browser-device-a",
      };
      const session = (id: string) =>
        [lead, worker].includes(id)
          ? { agent: "claude-code", workspaceId: "workspace", title: null }
          : null;
      const roles = projectAgentRoleAdapters({
        session,
        claude: f.owner,
        web: async () => {
          throw new Error("unexpected web read");
        },
        antigravityEnabled: false,
      });
      const control = vi.fn(async () => {
        throw new Error("unexpected native control");
      });
      const orchestration = new OrchestrationService(
        f.root,
        f.owner.bootId,
        {
          control,
          live: (id) =>
            id === f.id && f.owner.hasManagedSession(id)
              ? f.owner.live(id, true)
              : Promise.resolve({ status: "idle", sendEnabled: true }),
          events: async () => [],
          session,
          workspaces: () => [{ id: "workspace", name: "Offline" }],
          projectAgentRole: (id, kind, live) =>
            id === f.id && f.owner.hasManagedSession(id) && live
              ? roles(id, kind, live)
              : Promise.resolve({ executionSide: "agentkib" }),
        },
        () => true,
        (id, device, report, _allowed, reportId) =>
          f.owner.queueReport(id, device, report, reportId),
      );
      cleanups.push(() => orchestration.close());
      isMember.mockImplementation(
        (id) => !!(orchestration.registry.get(id) || orchestration.registry.leadOfLane(id)),
      );
      orchestration.designate(deleteOwner);
      const assign = () => orchestration.assignWorkers({ ...deleteOwner, workers: [worker] });
      if (role !== "assigned during retirement") await assign();

      const { file } = persistColdOutcome(f);
      rmSync(f.file);
      const advance = advanceMissingHistory();
      const ownerCheck = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      if (role === "assigned during retirement") {
        vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementationOnce(async () => {
          ownerCheck.resolve();
          await proceed.promise;
          return { kind: "idle" };
        });
        cleanups.push(() => proceed.resolve());
      }
      expect(readClaudeCatalog(f.owner).records).toHaveLength(1);
      await expect
        .poll(() => {
          advance();
          return readClaudeCatalog(f.owner).records[0]?.continuation;
        })
        .toMatchObject({ reason: "claude-transcript-missing" });
      if (role === "assigned during retirement") {
        await ownerCheck.promise;
        try {
          await assign();
        } finally {
          proceed.resolve();
        }
        await expect
          .poll(() => isMember.mock.results.some(({ value }) => value === true))
          .toBe(true);
      }

      expect(existsSync(file)).toBe(true);
      expect(orchestration.registry.leadOfLane(worker)?.lead.sessionId).toBe(lead);
      const capabilities = await f.owner.capabilities(f.id, true);
      expect(capabilities.features).not.toHaveProperty("archive");
      expect(capabilities.features).toMatchObject({ delete: { available: true } });
      await expect(f.control("archive")).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(readClaudeCatalog(f.owner).records).toHaveLength(1);
      expect(existsSync(file)).toBe(true);

      if (role === "lead") {
        expect(orchestration.status(lead)?.lanes).toHaveLength(1);
        const report = {
          reportId: randomUUID(),
          text: "Park this Worker report",
          sourceLaneIds: [orchestration.registry.leadOfLane(worker)!.lane.id],
        };
        seedLeadFixture(orchestration.registry, lead, (current) => {
          current.reportDeliveries = [report];
        });
        await orchestration.catchUp();
        expect(orchestration.registry.get(lead)?.reportDeliveries).toMatchObject([
          { ...report, failure: { code: "session-unavailable" } },
        ]);
        expect(f.owner.queuedReports(lead)).toBe(0);
      } else {
        const workerName = orchestration.status(lead)!.lanes[0]!.name;
        for (const [tool, args] of [
          ["worker_send", { text: "Try to dispatch" }],
          ["worker_settings", { modelId: "sonnet" }],
          ["worker_stop", {}],
        ] as const) {
          const response = await orchestration.call(lead, tool, { worker: workerName, ...args });
          expect(JSON.parse(response.text)).toMatchObject({
            accepted: false,
            reason: "claude-transcript-missing",
            controlOutcome: "not-dispatched",
          });
        }
        expect(control).not.toHaveBeenCalled();
      }

      await expect(f.control("delete")).resolves.toMatchObject({ deleted: true });
      await orchestration.sessionGone(f.id);
      expect(existsSync(file)).toBe(false);
      expect(orchestration.registry.leadOfLane(worker)).toBeNull();
      if (role === "lead") expect(orchestration.status(lead)).toBeNull();
    },
  );

  it("does not restore old host state when an externally deleted transcript comes back", async () => {
    const f = await fixture("prompt", 15);
    const { file } = persistColdOutcome(f);
    const state = new ClaudeHostStateStore(f.root, f.owner.bootId);
    const revision = 9;
    state.renameLocalTitle(
      {
        operation: "rename",
        name: "Old local title",
        sessionId: f.id,
        runtimeBootId: f.owner.bootId,
        deviceId: "browser-device-a",
        requestId: randomUUID(),
        expectedRevision: revision,
        experimentalEnabled: true,
      },
      { sessionId: f.id, workspaceId: "workspace", executionMode: "claude-managed", revision },
    );
    expect(state.peek(f.id)?.localTitle).toBe("Old local title");
    const transcript = readFileSync(f.file);
    rmSync(f.file);
    const advance = advanceMissingHistory();
    expect(readClaudeCatalog(f.owner).records).toHaveLength(1);
    await expect
      .poll(() => {
        advance();
        return existsSync(file);
      })
      .toBe(false);
    expect(state.peek(f.id)).toBeNull();

    writeFileSync(f.file, transcript);
    f.store.sessions.sync(
      "workspace",
      "claude-code",
      (await f.sessions.list("claude-code", f.workspace)).sessions,
    );
    expect(f.store.sessions.get(f.id)?.id).toBe(f.id);
    await f.send();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      id: f.id,
      nativeId: f.nativeId,
    });
    expect(state.peek(f.id)?.localTitle).toBeUndefined();
  });

  it("waits for a native writer to leave before retiring missing history", async () => {
    const f = await fixture("prompt", 15);
    const { file } = persistColdOutcome(f);
    const check = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
    check.mockResolvedValue({ kind: "interactive", pid: 123 });
    rmSync(f.file);
    const advance = advanceMissingHistory();
    await expect
      .poll(() => {
        advance();
        return readClaudeCatalog(f.owner).records[0]?.continuation;
      })
      .toMatchObject({ reason: "claude-transcript-missing" });
    await expect.poll(() => check.mock.calls.length).toBeGreaterThan(0);
    expect(existsSync(file)).toBe(true);
    check.mockResolvedValue({ kind: "idle" });
    await expect
      .poll(() => {
        advance();
        return existsSync(file);
      })
      .toBe(false);
  });

  it.each(["prepared", "dispatched"] as const)(
    "archives the catalog entry while preserving a %s receipt and the writer fence",
    async (phase) => {
      const f = await fixture("prompt", 15);
      const { file } = persistColdOutcome(f);
      const request = randomUUID();
      claimManagedCommand(f.root, request, f.id, "fixture", "browser-device-a", {
        operation: "send",
        runtimeBootId: f.owner.bootId,
        executionMode: "claude-managed",
      });
      if (phase === "dispatched") dispatchManagedCommand(f.root, request);
      const before = readPendingManagedCommands(f.root, f.id);
      const originalHistory = readFileSync(f.file);
      rmSync(f.file);
      const advance = advanceMissingHistory();
      await expect
        .poll(() => {
          advance();
          return readClaudeCatalog(f.owner).records[0]?.continuation;
        })
        .toMatchObject({ reason: "claude-transcript-missing", status: "outcome-unknown" });
      expect(existsSync(file)).toBe(true);
      await expect(f.owner.capabilities(f.id, false)).resolves.toMatchObject({
        features: { archive: { available: false } },
      });
      await expect(f.owner.capabilities(f.id, true)).resolves.toMatchObject({
        features: {
          archive: { available: true },
          delete: { available: false },
          send: { available: false },
        },
      });
      await expect(f.owner.events(f.id, null, 50)).resolves.toMatchObject({
        events: [],
        warnings: ["CLAUDE_TRANSCRIPT_MISSING"],
      });
      writeFileSync(f.file, originalHistory);
      await expect(f.control("archive")).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(readFileSync(f.file)).toEqual(originalHistory);
      rmSync(f.file);
      await expect
        .poll(() => {
          advance();
          return readClaudeCatalog(f.owner).records[0]?.continuation;
        })
        .toMatchObject({ reason: "claude-transcript-missing" });
      await expect(f.control("archive")).resolves.toMatchObject({ accepted: true, archived: true });
      expect(readClaudeCatalog(f.owner).records).toHaveLength(0);
      expect(readClaudeCatalog(f.owner).aliases.has(f.id)).toBe(true);
      expect(f.owner.catalogScopes(f.id, false)).toHaveLength(1);
      const archivedRecord = JSON.parse(readFileSync(file, "utf8"));
      expect(v0372Records.parseClaudeRecord(archivedRecord, f.id)).toMatchObject({
        id: f.id,
        adopted: true,
      });
      expect(archivedRecord).toMatchObject({
        catalogDismissed: true,
        snapshot: { status: "outcome-unknown" },
      });
      expect(readPendingManagedCommands(f.root, f.id)).toEqual(before);
      await f.owner.shutdown();
      const reopened = f.makeOwner();
      expect(readClaudeCatalog(reopened).records).toHaveLength(0);
      writeFileSync(f.file, originalHistory);
      expect(readClaudeCatalog(reopened).records).toMatchObject([{ id: f.id }]);
      await expect
        .poll(() => JSON.parse(readFileSync(file, "utf8")).catalogDismissed)
        .toBeUndefined();
      expect(readPendingManagedCommands(f.root, f.id)).toEqual(before);
    },
  );

  it("keeps lost parents, transiently missing history, and relocated history out of retirement", async () => {
    const f = await fixture();
    const { record } = persistColdOutcome(f);
    const history = new ClaudeMissingHistory();
    const advance = advanceMissingHistory();
    const retired = vi.fn();
    const sweep = () => history.sweep(retired);
    const parent = path.dirname(f.file);
    renameSync(parent, parent + "-offline");
    history.observe(record, false);
    await sweep();
    advance();
    await sweep();
    expect(history.confirmed(record)).toBe(false);
    renameSync(parent + "-offline", parent);

    const backup = readFileSync(f.file);
    rmSync(f.file);
    advance();
    await sweep();
    // Even a valid absence sample expires if a matching file returns.
    writeFileSync(f.file, backup);
    advance();
    await sweep();
    expect(history.confirmed(record)).toBe(false);

    mkdirSync(parent + "-moved");
    renameSync(f.file, path.join(parent + "-moved", path.basename(f.file)));
    advance();
    await sweep();
    advance();
    await sweep();
    expect(retired).not.toHaveBeenCalled();
    expect(history.confirmed(record)).toBe(false);
    await expect(f.control("archive")).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
  });

  it("keeps a returned terminal Worker in the default catalog after transcript replacement", async () => {
    const f = await fixture();
    const native = new ClaudeSessions(f.environment);
    const origin = (id: string) =>
      native.list(f.workspace).sessions.find((source) => source.session.native_ref === id)?.session
        .origin;
    expect(origin(f.nativeId)).toBe("interactive");

    const directory = path.join(f.root, "claude-managed");
    mkdirSync(directory, { mode: 0o700 });
    const record: ClaudeRecord = {
      version: 1,
      id: f.id,
      workspaceId: "workspace",
      workspace: f.workspace,
      registeredWorkspace: f.workspace,
      home: f.environment.CLAUDE_CONFIG_DIR!,
      nativeId: f.nativeId,
      title: f.expectedTitle,
      createdAt: f.originalAt,
      adopted: true,
      terminalHandover: true,
      terminalHandoverTranscript: f.file,
      released: true,
      fresh: false,
      fingerprint: null,
      snapshot: {},
      completedRequests: [],
    };
    const save = (value: ClaudeRecord) =>
      writeFileSync(path.join(directory, `${value.id}.json`), JSON.stringify(value), {
        mode: 0o600,
      });
    save(record);

    const sdkPrompt = (sessionId: string) => ({
      type: "user",
      uuid: randomUUID(),
      sessionId,
      cwd: f.workspace,
      entrypoint: "sdk-cli",
      message: { role: "user", content: "Synthetic SDK prompt" },
    });
    const replacement = `${f.file}.replacement`;
    writeFileSync(
      replacement,
      readFileSync(f.file, "utf8") +
        [
          ...Array.from({ length: 300 }, () => ({ type: "progress", sessionId: f.nativeId })),
          sdkPrompt(f.nativeId),
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") +
        "\n",
    );
    renameSync(replacement, f.file);

    // Programmatic sessions stay hidden both without a host record and after ordinary release.
    const programs = [randomUUID(), randomUUID()];
    for (const id of programs) {
      writeFileSync(
        path.join(path.dirname(f.file), `${id}.jsonl`),
        JSON.stringify(sdkPrompt(id)) + "\n",
      );
    }
    save({
      ...record,
      id: f.store.sessions.id("claude-code", programs[1]),
      nativeId: programs[1],
      terminalHandover: undefined,
      terminalHandoverTranscript: undefined,
    });
    expect(origin(f.nativeId)).toBe("execution");
    expect(programs.map(origin)).toEqual(["execution", "execution"]);

    const owner = f.makeOwner();
    const index = new SessionIndex(
      f.store.sessions,
      f.sessions,
      () => true,
      () => {},
      () => owner.managedNativeIds(),
    );
    cleanups.push(() => index.close());
    const rows = await index.refresh({ workspaceId: "workspace", force: true });
    const origins = new Map(rows.map(({ id, origin }) => [id, origin]));
    expect(origins.get(f.id)).toBe("interactive");
    for (const id of programs) {
      expect(origins.get(f.store.sessions.id("claude-code", id))).toBe("execution");
    }
  });

  it("reads only selected managed metadata while suppressing native aliases of hidden records", async () => {
    const f = await fixture();
    const hidden = path.join(f.root, "hidden");
    mkdirSync(hidden);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "hidden",
      hidden,
      "Hidden",
      "healthy",
      f.originalAt,
    );
    const nativeId = randomUUID();
    const alias = f.store.sessions.id("claude-code", nativeId);
    const directory = path.join(f.root, "claude-managed");
    mkdirSync(directory, { mode: 0o700 });
    const visible: ClaudeRecord = {
      version: 1,
      id: f.id,
      workspaceId: "workspace",
      workspace: f.workspace,
      registeredWorkspace: f.workspace,
      home: f.environment.CLAUDE_CONFIG_DIR!,
      nativeId: f.nativeId,
      title: "Visible managed session",
      createdAt: f.originalAt,
      adopted: true,
      released: false,
      fresh: false,
      fingerprint: null,
      snapshot: {},
      completedRequests: [],
    };
    const invisible = {
      ...visible,
      id: randomUUID(),
      workspaceId: "hidden",
      workspace: hidden,
      registeredWorkspace: hidden,
      nativeId,
    };
    for (const record of [visible, invisible])
      writeFileSync(path.join(directory, `${record.id}.json`), JSON.stringify(record), {
        mode: 0o600,
      });

    const metadata = vi.spyOn(f.sessions, "verifiedClaudeControlMetadata");
    const workspaces = new Set(["workspace"]);
    const catalog = readClaudeCatalog(f.owner, undefined, { workspaces });
    expect(catalog.records).toMatchObject([{ id: f.id, workspace_id: "workspace" }]);
    expect(catalog.aliases).toEqual(new Set([f.id, alias]));
    expect(metadata.mock.calls.map(([id]) => id)).toEqual([f.nativeId]);
    expect(
      readClaudeCatalog(f.owner, undefined, { workspaces, agents: new Set(["codex"]) }),
    ).toMatchObject({ records: [], aliases: new Set() });
    expect(metadata).toHaveBeenCalledTimes(1);
  });

  it("lists managed sessions before the default Claude config exists and rejects a redirected location", async () => {
    const { root, workspace, environment, frames } = createFakeClaude("agentkib-claude-catalog-");
    // This fixture exercises the default directory, so isolate the process home
    // as well as the runtime environment.
    vi.stubEnv("HOME", environment.HOME);
    vi.stubEnv("USERPROFILE", environment.HOME);
    const { makeOwner } = managedRuntime(root, workspace, {
      ...environment,
      CLAUDE_CONFIG_DIR: undefined,
    });
    const config = path.join(environment.HOME, ".claude");
    const owner = makeOwner();
    const created = await owner.request({
      operation: "create",
      workspaceId: "workspace",
      requestId: randomUUID(),
      deviceId: "browser-device-a",
    });
    expect(created).toMatchObject({ accepted: true, sessionId: expect.any(String) });
    const { sessionId } = created as { sessionId: string };
    const row = expect.objectContaining({ id: sessionId, executionMode: "claude-managed" });
    expect(owner.catalog()).toEqual([row]);
    expect(existsSync(config)).toBe(false);
    expect(frames()).toEqual([]);

    const redirected = path.join(root, "redirected-config");
    symlinkSync(redirected, config);
    expect(owner.catalog()).toEqual([]);
    mkdirSync(redirected);
    expect(owner.catalog()).toEqual([]);
    rmSync(config);
    mkdirSync(path.join(config, "projects"), { recursive: true });
    expect(owner.catalog()).toEqual([row]);

    const sent = await owner.request({
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId: "browser-device-a",
      runtimeBootId: owner.bootId,
      expectedRevision: (await owner.live(sessionId, true)).revision,
      experimentalEnabled: true,
      text: "Keep the captured home after the first send",
    });
    expect(sent).toMatchObject({ accepted: true });
    await expect.poll(async () => (await owner.live(sessionId, true)).status).toBe("idle");
    expect(frames().filter((frame) => frame.type === "user")).toHaveLength(1);

    rmSync(config, { recursive: true });
    expect(owner.catalog()).toEqual([row]);
    symlinkSync(redirected, config);
    expect(owner.catalog()).toEqual([]);
  });

  it.each(["prompt", "ai", "custom"] as const)(
    "preserves the native %s title through continuation, release and backend restart",
    async (kind) => {
      const f = await fixture(kind);
      const before = readFileSync(f.file);
      await f.send();
      expect(f.owner.catalog().find((row) => row.id === f.id)?.title).toBe(f.expectedTitle);
      await f.control("release");
      await f.owner.shutdown();
      const next = f.makeOwner();
      await f.send(next);
      expect(next.catalog().find((row) => row.id === f.id)?.title).toBe(f.expectedTitle);
      expect(readFileSync(f.file)).toEqual(before);
    },
  );

  it("gives a lazy native fork its verified source title and opaque source relationship without starting the CLI", async () => {
    const f = await fixture("custom");
    const before = readFileSync(f.file);
    const fork = await f.control("fork");
    expect(f.owner.catalog().find((row) => row.id === fork.sessionId)).toMatchObject({
      title: f.expectedTitle,
      forked_from_session_id: f.id,
    });
    await f.owner.shutdown();
    expect(
      f
        .makeOwner()
        .catalog()
        .find((row) => row.id === fork.sessionId),
    ).toMatchObject({ title: f.expectedTitle, forked_from_session_id: f.id });
    expect(readFileSync(f.file)).toEqual(before);
    expect(f.commands.run).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(["--print"]),
      expect.anything(),
    );
  });

  it("repairs only the legacy fork placeholder from a verified source without migrating either file", async () => {
    const f = await fixture("custom");
    const fork = await f.control("fork");
    const recordFile = path.join(f.root, "claude-managed", `${fork.sessionId}.json`);
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    writeFileSync(recordFile, JSON.stringify({ ...record, title: "Claude Code (fork)" }));
    const nativeBefore = readFileSync(f.file);
    const managedBefore = readFileSync(recordFile);
    expect(f.owner.catalog().find((row) => row.id === fork.sessionId)?.title).toBe(f.expectedTitle);
    expect(readFileSync(f.file)).toEqual(nativeBefore);
    expect(readFileSync(recordFile)).toEqual(managedBefore);
  });

  it("does not repair a legacy fork placeholder from unverified source history", async () => {
    const f = await fixture("custom");
    const fork = await f.control("fork");
    const recordFile = path.join(f.root, "claude-managed", `${fork.sessionId}.json`);
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    writeFileSync(recordFile, JSON.stringify({ ...record, title: "Claude Code (fork)" }));
    writeFileSync(
      f.file,
      JSON.stringify({
        type: "user",
        sessionId: randomUUID(),
        cwd: f.workspace,
        message: { role: "user", content: "Unrelated title" },
      }) + "\n",
    );
    expect(f.owner.catalog().find((row) => row.id === fork.sessionId)?.title).toBe(
      "Claude Code (fork)",
    );
  });

  it("keeps an explicit rename and a normal fork title ahead of legacy source-title repair", async () => {
    const f = await fixture("ai");
    const fork = await f.control("fork");
    const recordFile = path.join(f.root, "claude-managed", `${fork.sessionId}.json`);
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    writeFileSync(recordFile, JSON.stringify({ ...record, title: "Ordinary fork title" }));
    expect(f.owner.catalog().find((row) => row.id === fork.sessionId)?.title).toBe(
      "Ordinary fork title",
    );
    writeFileSync(recordFile, JSON.stringify({ ...record, title: "Claude Code (fork)" }));
    await f.owner.request({
      operation: "rename",
      sessionId: fork.sessionId,
      name: "Explicit fork title",
      requestId: randomUUID(),
      deviceId: "browser-device-a",
      runtimeBootId: f.owner.bootId,
      expectedRevision: (await f.owner.live(fork.sessionId, true)).revision,
      experimentalEnabled: true,
    });
    expect(f.owner.catalog().find((row) => row.id === fork.sessionId)?.title).toBe(
      "Explicit fork title",
    );
  });

  it("keeps every fresh-fork read passive before a first send", async () => {
    const f = await fixture("ai");
    const fork = await f.control("fork");
    const reads = [
      "live",
      "capabilities",
      "inspect",
      "context",
      "events",
      "settings-state",
      "goal",
      "resources",
      "queue-list",
      "usage",
    ];
    for (const operation of reads) {
      await expect(
        f.owner.request({ operation, sessionId: fork.sessionId, experimentalEnabled: true }),
      ).resolves.toBeTruthy();
    }
    expect(await f.owner.settingsState(fork.sessionId)).toMatchObject({
      available: true,
      writable: { permissionMode: { available: true } },
    });
    expect(await f.owner.events(fork.sessionId, undefined, undefined)).toEqual({
      events: [],
      next_cursor: null,
      warnings: [],
    });
    expect(f.commands.run).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(["--print"]),
      expect.anything(),
    );
    expect(f.owner.catalog().find((row) => row.id === fork.sessionId)).toMatchObject({
      title: f.expectedTitle,
      forked_from_session_id: f.id,
    });
  });

  it("resolves a continued Claude session and its aliases without enumerating native transcripts", async () => {
    const f = await fixture("custom");
    await f.send();
    const web = new WebReadRequests(f.store, f.sessions, f.root, () => 0n, f.environment);
    cleanups.push(() => web.closeAsync());
    const scope = (sessionId: string) =>
      web.scopedSessionRead({ operation: "catalog-scope", sessionId }, f.owner);
    const expectedScope = (id: string) => ({
      handled: true,
      session: { id, workspace_id: "workspace", agent: "claude-code", workspaceRegistered: true },
    });
    const discovery = vi.spyOn(ClaudeSessions.prototype, "list");
    expect(f.owner.catalog()).toEqual([
      expect.objectContaining({
        id: f.id,
        workspace_id: "workspace",
        agent: "claude-code",
        title: f.expectedTitle,
      }),
    ]);
    expect(discovery).toHaveBeenCalledTimes(1);
    discovery.mockClear();
    expect(await scope(f.id)).toEqual(expectedScope(f.id));

    const recordFile = path.join(f.root, "claude-managed", `${f.id}.json`);
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    const alias = f.store.sessions.id("claude-code", randomUUID());
    const aliasFile = path.join(f.root, "claude-managed", `${alias}.json`);
    rmSync(recordFile);
    writeFileSync(aliasFile, JSON.stringify({ ...record, id: alias }), { mode: 0o600 });
    expect(await scope(f.id)).toEqual({ handled: true, session: null });
    expect(await scope(alias)).toEqual(expectedScope(alias));

    writeFileSync(aliasFile, JSON.stringify({ ...record, id: alias, workspace: f.root }));
    expect(await scope(alias)).toEqual({ handled: true, session: null });
    expect(await scope(f.id)).toEqual(expectedScope(f.id));

    writeFileSync(recordFile, JSON.stringify({ ...record, released: true }), { mode: 0o600 });
    expect(await scope(f.id)).toEqual(expectedScope(f.id));
    expect(discovery).not.toHaveBeenCalled();
  });

  it("shares native discovery within a catalog read while verifying each session", async () => {
    const f = await fixture();
    await f.send();
    const secondNativeId = randomUUID();
    writeFileSync(
      path.join(path.dirname(f.file), `${secondNativeId}.jsonl`),
      readFileSync(f.file, "utf8").replaceAll(f.nativeId, secondNativeId),
    );
    // Both active records participate, so a per-record full discovery would be observable.
    const listing = await f.sessions.list("claude-code", f.workspace);
    f.store.sessions.sync("workspace", "claude-code", listing.sessions);
    const secondId = f.sessions.store.id("claude-code", secondNativeId);
    await f.send(f.owner, secondId);
    const discover = vi.spyOn(ClaudeSessions.prototype, "list");
    f.owner.catalog();
    expect(discover).toHaveBeenCalledTimes(1);
    f.owner.catalog();
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it("checks who owns every open session with one claude agents call per interval", async () => {
    const f = await fixture();
    const secondNativeId = randomUUID();
    writeFileSync(
      path.join(path.dirname(f.file), `${secondNativeId}.jsonl`),
      readFileSync(f.file, "utf8").replaceAll(f.nativeId, secondNativeId),
    );
    const listing = await f.sessions.list("claude-code", f.workspace);
    f.store.sessions.sync("workspace", "claude-code", listing.sessions);
    const secondId = f.sessions.store.id("claude-code", secondNativeId);
    const run = vi.mocked(f.commands.run);
    const agents = () => run.mock.calls.filter(([, args]) => args[0] === "agents").length;
    const processes = () => run.mock.calls.filter(([program]) => program === "/bin/ps").length;
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const before = { agents: agents(), processes: processes() };
    // Two open sessions polled several times within one interval share one observation.
    for (let poll = 0; poll < 3; poll++) {
      expect((await f.owner.live(f.id)).ownershipReason).toBeNull();
      expect((await f.owner.live(secondId)).ownershipReason).toBeNull();
    }
    expect(agents() - before.agents).toBe(1);
    expect(processes() - before.processes).toBe(1);
    // The next interval observes again, once for both.
    now.mockReturnValue(1_003_000);
    await f.owner.live(f.id);
    await f.owner.live(secondId);
    expect(agents() - before.agents).toBe(2);
    expect(processes() - before.processes).toBe(2);
  });

  it("projects verified native activity time and never refreshes it just by reading settings or catalog", async () => {
    const f = await fixture();
    await f.send();
    expect(f.owner.catalog().find((row) => row.id === f.id)?.updated_at).toBe(f.originalAt);
    await f.owner.settingsState(f.id);
    expect(f.owner.catalog().find((row) => row.id === f.id)?.updated_at).toBe(f.originalAt);
    const updated = "2026-10-02T00:00:00Z";
    appendFileSync(
      f.file,
      JSON.stringify({
        type: "custom-title",
        sessionId: f.nativeId,
        customTitle: "Changed in terminal",
      }) + "\n",
    );
    utimesSync(f.file, new Date(updated), new Date(updated));
    expect(f.owner.catalog().find((row) => row.id === f.id)).toMatchObject({
      title: "Changed in terminal",
      updated_at: updated,
    });
    expect(f.owner.catalog().find((row) => row.id === f.id)?.updated_at).toBe(updated);
  });

  it("omits unverified native metadata rather than borrowing the timestamp or title of another session", async () => {
    const f = await fixture("ai");
    await f.send();
    writeFileSync(
      f.file,
      JSON.stringify({
        type: "user",
        sessionId: randomUUID(),
        cwd: f.workspace,
        message: { role: "user", content: "Unrelated title" },
      }) + "\n",
    );
    const row = f.owner.catalog().find((item) => item.id === f.id)!;
    expect(row.title).toBe(f.expectedTitle);
    expect(row.updated_at).toBe(row.created_at);
  });
});
