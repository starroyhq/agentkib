import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { ClaudeHostScheduler } from "../electron/main/web/claude-scheduler";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import type {
  ClaudeLoginCoordinator,
  ClaudeLoginHold,
} from "../../../packages/backend/src/agents/claude/claude-login-hold";
import { claudeWorkerControlInput } from "../../../packages/backend/src/agents/claude/claude-host-control-input";
import type { ClaudeBridge } from "../../../packages/backend/src/agents/claude/claude-bridge";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { ClaudeManagedRunnerProcess } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import {
  ClaudeSessionOwnerProbe,
  type ClaudeOwnerObservationShare,
} from "../../../packages/backend/src/agents/claude/claude-session-owner";
import { ClaudeSessionProvider } from "../../../packages/backend/src/agents/claude/session-provider";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { controlRequestFingerprint } from "../../../packages/backend/src/control-delivery-trace";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import {
  OrchestrationService,
  type WorkerRestartRequest,
} from "../../../packages/backend/src/orchestration-service";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { LEAD_DEFAULTS } from "../../../packages/backend/src/orchestration/lead-scope";
import type { Commands } from "../../../packages/backend/src/commands";
import * as sessionLog from "../../../packages/backend/src/session-log-reader";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import type { SessionReaders } from "../../../packages/backend/src/session-readers";
import { QuitWork } from "../../../packages/backend/src/sessions/quit-work";
import type { BackendStore } from "../../../packages/backend/src/store";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

function fixture(
  options: {
    idleTimeoutMs?: number;
    maintenanceIntervalMs?: number;
    isSessionObserved?: (id: string) => boolean;
    registerWorkers?: boolean;
    quitSettings?: boolean;
    planProgress?: boolean;
    quitContinuationPending?: (sessionId: string) => boolean;
    onState?: (sessionId: string, live: Record<string, unknown>) => void;
    quitTranscript?: "long" | "invalid" | "steered";
    quitProbeUnavailable?: () => boolean;
    changeHistoryDuringResume?: boolean;
    changedResumeModel?: string;
    /** Put a launcher on PATH that runs the CLI as its child, as Volta-style shims do. */
    shim?: boolean;
    login?: ClaudeLoginCoordinator;
    userSent?: (sessionId: string) => void;
  } = {},
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-claude-auto-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const config = path.join(home, ".claude");
  const bin = path.join(root, "bin");
  const real = path.join(root, "real");
  for (const directory of [home, workspace, config, bin, real])
    mkdirSync(directory, { mode: 0o700 });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const executable = path.join(bin, "claude");
  const cli = options.shim ? path.join(real, "claude") : executable;
  const log = path.join(root, "frames.jsonl");
  const ready = path.join(root, "external-ready");
  const resultGate = path.join(root, "result-gate");
  const agentsFile = path.join(root, "agents.json");
  const externalProcesses = new Map<number, string[]>();
  writeFileSync(agentsFile, "[]");
  // All processes use this isolated fixture. It never reads the installed CLI or user home.
  writeFileSync(
    cli,
    `#!${process.execPath}\n${String.raw`
const fs = require("node:fs");
if (process.env.AUTO_EXTERNAL === "1") {
  const nativeId = process.env.AUTO_EXTERNAL_PLAN_TURN;
  if (nativeId) {
    const uuid = require("node:crypto").randomUUID;
    const prompt = uuid(), reply = uuid();
    const record = { sessionId: nativeId, cwd: process.cwd(), timestamp: new Date().toISOString() };
    const rows = [
      { ...record, uuid: prompt, type: "user", message: { role: "user", content: "External next prompt" } },
      { ...record, uuid: reply, parentUuid: prompt, type: "assistant",
        message: { role: "assistant", stop_reason: "end_turn", content: "External next reply" } },
      { ...record, uuid: uuid(), parentUuid: reply, type: "system", subtype: "turn_duration", durationMs: 1 },
    ];
    const transcript = process.env.CLAUDE_CONFIG_DIR + "/" + nativeId + ".jsonl";
    fs.appendFileSync(transcript, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  }
  fs.writeFileSync(process.env.AUTO_READY, String(process.pid));
  setTimeout(() => process.exit(124), 60_000);
} else if (process.argv[2] === "agents") {
  process.stdout.write(fs.readFileSync(process.env.AUTO_AGENTS, "utf8"));
} else if (process.argv[2] === "--version") {
  process.stdout.write("2.1.302 (Claude Code)\n");
} else {
  const log = (value) => fs.appendFileSync(process.env.AUTO_LOG, JSON.stringify(value) + "\n");
  const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
  if (process.env.AUTO_REGISTER_WORKERS === "1") {
    const args = process.argv.slice(2);
    const sessionId = args.find((arg) => arg.startsWith("--session-id="))?.slice(13)
      ?? args.find((arg) => arg.startsWith("--resume="))?.slice(9);
    const registry = process.env.CLAUDE_CONFIG_DIR + "/sessions";
    fs.mkdirSync(registry, { recursive: true });
    fs.writeFileSync(registry + "/" + process.pid + ".json", JSON.stringify({
      pid: process.pid, sessionId, kind: "background", pidDomain: process.platform,
      procStart: "Mon Oct 19 00:00:00 2026",
    }));
    const agents = JSON.parse(fs.readFileSync(process.env.AUTO_AGENTS, "utf8"));
    agents.push({ pid: process.pid, sessionId, kind: "background" });
    fs.writeFileSync(process.env.AUTO_AGENTS, JSON.stringify(agents));
  }
  const resumedSession = process.argv.find((arg) => arg.startsWith("--resume="))?.slice(9);
  if (resumedSession && process.env.AUTO_QUIT_CHANGE_HISTORY === "1") {
    const transcript = process.env.CLAUDE_CONFIG_DIR + "/" + resumedSession + ".jsonl";
    fs.appendFileSync(transcript, JSON.stringify({
      type: "user", uuid: require("node:crypto").randomUUID(), sessionId: resumedSession,
      message: { role: "user", content: "A new task entered during startup" },
    }) + "\n");
  }
  log({ started: true, pid: process.pid, ppid: process.ppid, args: process.argv.slice(2) });
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const frame = JSON.parse(line);
    log(frame);
    if (frame.type === "control_request") {
      if (process.env.AUTO_QUIT_SETTINGS === "1")
        send({ type: "system", subtype: "init",
          model: (resumedSession && process.env.AUTO_QUIT_RESUME_MODEL) || "synthetic-model",
          permissionMode: "default" });
      send({ type: "control_response", response: {
        subtype: "success", request_id: frame.request_id,
        response: { models: [], commands: [] },
      } });
    } else if (frame.type === "user") {
      const transcript = process.env.CLAUDE_CONFIG_DIR + "/" + frame.session_id + ".jsonl";
      const steered = process.env.AUTO_QUIT_TRANSCRIPT === "steered" && frame.priority === "next";
      fs.appendFileSync(transcript, JSON.stringify({ type: "user", uuid: frame.uuid,
        sessionId: frame.session_id, cwd: process.cwd(), message: frame.message,
        ...(steered && { entrypoint: "sdk-cli" }) }) + "\n");
      if (steered) {
        send({ type: "command_lifecycle", state: "started", command_uuid: frame.uuid,
          session_id: frame.session_id });
        send({ type: "assistant", uuid: require("node:crypto").randomUUID(), parent_tool_use_id: null,
          message: { model: "synthetic-model", content: [{ type: "text", text: "Quit fixture steer started" }] } });
        return;
      }
      if (frame.message.content === "fixture: revoked before execution") {
        send({ type: "assistant", parent_tool_use_id: null, error: "authentication_failed",
          is_api_error_message: true, uuid: require("node:crypto").randomUUID(),
          message: { model: "<synthetic>", content: [{ type: "text", text: "Signed out" }] } });
        send({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error",
          api_error_status: 401, num_turns: 1, result: "Signed out", user_message_uuid: frame.uuid });
        return;
      }
      if (process.env.AUTO_QUIT_TRANSCRIPT && frame.message.content === "hold result") {
        if (process.env.AUTO_QUIT_TRANSCRIPT === "invalid")
          fs.appendFileSync(transcript, "{invalid fixture record}\n");
        const uuid = require("node:crypto").randomUUID;
        let parentUuid = frame.uuid;
        const appendReply = (text) => {
          const row = { type: "assistant", uuid: uuid(), parentUuid, sessionId: frame.session_id,
            cwd: process.cwd(), entrypoint: "sdk-cli", timestamp: new Date().toISOString(),
            message: { id: "msg_" + uuid(), role: "assistant", model: "synthetic-model",
              content: [{ type: "text", text }] } };
          fs.appendFileSync(transcript, JSON.stringify(row) + "\n");
          parentUuid = row.uuid;
          return row;
        };
        if (process.env.AUTO_QUIT_TRANSCRIPT === "long")
          for (let chunk = 0; chunk < 20; chunk++) appendReply("x".repeat(256 * 1024));
        const row = appendReply("Quit fixture transcript ready");
        send({ type: "assistant", uuid: row.uuid, parent_tool_use_id: null, message: row.message });
      }
      const finish = () => {
        if (process.env.AUTO_PLAN_PROGRESS === "1") {
          send({ type: "assistant", uuid: require("node:crypto").randomUUID(), parent_tool_use_id: null,
            message: { id: "msg_plan", role: "assistant", model: "synthetic-model",
              content: [{ type: "tool_use", id: "toolu_plan", name: "TodoWrite",
                input: { todos: [{ content: "Review the managed plan", status: "in_progress" }] } }] } });
          send({ type: "user", parent_tool_use_id: null,
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_plan",
              is_error: false, content: "TodoWrite result" }] } });
        }
        send({ type: "assistant", parent_tool_use_id: null, message: {
          id: frame.uuid, model: "synthetic-model", usage: { input_tokens: 10 }, content: [],
        } });
        send({ type: "result", subtype: "success", usage: { input_tokens: 10, output_tokens: 1 },
          modelUsage: { "synthetic-model": { contextWindow: 100 } } });
      };
      if (["hold result", "Continue the interrupted task."].includes(frame.message.content)) {
        const gate = process.env.AUTO_RESULT_GATE;
        const release = () => {
          if (!fs.existsSync(gate)) return;
          watcher.close();
          finish();
        };
        const watcher = fs.watch(require("node:path").dirname(gate), { persistent: false }, release);
        release();
      } else finish();
    }
  });
}
`}`,
    { mode: 0o700 },
  );
  if (options.shim)
    writeFileSync(
      executable,
      `#!${process.execPath}\n${String.raw`
const fs = require("node:fs");
fs.appendFileSync(process.env.AUTO_LOG,
  JSON.stringify({ shim: true, pid: process.pid, args: process.argv.slice(2) }) + "\n");
const child = require("node:child_process").spawn(process.env.AUTO_REAL_CLI,
  process.argv.slice(2), { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));
`}`,
      { mode: 0o700 },
    );
  const environment = {
    PATH: bin,
    HOME: home,
    CLAUDE_CONFIG_DIR: config,
    XDG_DATA_HOME: path.join(home, "data"),
    AUTO_LOG: log,
    AUTO_READY: ready,
    AUTO_RESULT_GATE: resultGate,
    AUTO_AGENTS: agentsFile,
    AUTO_REGISTER_WORKERS: options.registerWorkers ? "1" : "0",
    AUTO_QUIT_SETTINGS: options.quitSettings ? "1" : "0",
    AUTO_PLAN_PROGRESS: options.planProgress ? "1" : "0",
    AUTO_QUIT_TRANSCRIPT: options.quitTranscript ?? "",
    AUTO_QUIT_RESUME_MODEL: options.changedResumeModel ?? "",
    AUTO_QUIT_CHANGE_HISTORY: options.changeHistoryDuringResume ? "1" : "0",
    AUTO_REAL_CLI: cli,
  };
  const events: Array<{ id: string; type: string; live: Record<string, unknown> }> = [];
  const stateListeners = new Set<(id: string, live: Record<string, unknown>) => void>();
  const nextState = (id: string, matches: (live: Record<string, unknown>) => boolean) =>
    new Promise<void>((resolve) => {
      const listener = (sessionId: string, live: Record<string, unknown>) => {
        if (sessionId !== id || !matches(live)) return;
        stateListeners.delete(listener);
        resolve();
      };
      stateListeners.add(listener);
    });
  let commandsClosed = false;
  const loggedIn = vi.fn(() => true);
  const makeCommands = (closed: () => boolean) =>
    ({
      close: vi.fn(),
      run: vi.fn(async (command: string, args: string[]) => {
        if (closed()) throw new Error("Backend command supervisor is closed");
        if (args.join(" ") === "auth status --json") {
          const signedIn = loggedIn();
          return {
            success: signedIn,
            exitCode: signedIn ? 0 : 1,
            bytes: Buffer.from(JSON.stringify({ loggedIn: signedIn })),
          };
        }
        return {
          success: true,
          bytes:
            command === "/bin/ps"
              ? processTable()
              : Buffer.from(
                  args[0] === "agents"
                    ? readFileSync(agentsFile, "utf8")
                    : "2.1.302 (Claude Code)\n",
                ),
        };
      }),
    }) as unknown as Commands;
  const openOwner = () =>
    new ClaudeManagedReadOwner(
      {
        workspacePath: () => workspace,
        sessions: {
          id: (_agent: string, id: string) => id,
          identitySalt: () => "synthetic-login-salt",
        },
      } as unknown as BackendStore,
      {
        verifiedClaudeControlTarget: (id: string) => path.join(config, `${id}.jsonl`),
      } as unknown as SessionReaders,
      makeCommands(() => commandsClosed),
      root,
      environment,
      randomUUID(),
      {
        publish: (id, type, _payload, live) => {
          events.push({ id, type, live });
          if (type === "state") {
            options.onState?.(id, live);
            for (const listener of stateListeners) listener(id, live);
          }
        },
        alias: () => undefined,
      },
      {
        ...options,
        quitCommands: () => makeCommands(options.quitProbeUnavailable ?? (() => false)),
      },
    );
  let owner = openOwner();
  cleanups.push(() => owner.shutdown());
  const reopen = async () => {
    await owner.shutdown();
    commandsClosed = false;
    owner = openOwner();
    return owner;
  };
  const sends = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
  const frames = (): Array<Record<string, unknown>> =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  // The probe gets only the fixture's real live processes. Its full OS output parser is covered
  // separately; repeated whole-machine scans would make these lifecycle tests depend on load.
  const processTable = () => {
    const processes = new Map<number, { group: number; command: string }>();
    for (const [pid, args] of externalProcesses)
      processes.set(pid, { group: pid, command: `${cli} ${args.join(" ")}` });
    for (const frame of frames()) {
      const pid = Number(frame.pid);
      const args = (frame.args as string[] | undefined)?.join(" ") ?? "";
      // AgentKib spawns workers detached, as leaders of their own process groups. A shim's
      // CLI child stays in the group led by the process AgentKib spawned.
      if (frame.shim) processes.set(pid, { group: pid, command: `${executable} ${args}` });
      else if (frame.started)
        processes.set(
          pid,
          frame.ppid === process.pid
            ? { group: pid, command: `${executable} ${args}` }
            : { group: Number(frame.ppid), command: `${cli} ${args}` },
        );
    }
    const rows: string[] = [];
    for (const [pid, row] of processes) {
      try {
        process.kill(pid, 0);
      } catch {
        continue;
      }
      rows.push(`${pid} ${row.group} Mon Oct 19 00:00:00 2026 ${row.command}`);
    }
    return Buffer.from(rows.join("\n"));
  };
  const create = () => {
    const id = randomUUID();
    const nativeId = randomUUID();
    const directory = path.join(root, "claude-managed");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(directory, `${id}.json`),
      JSON.stringify({
        version: 1,
        id,
        workspaceId: "workspace",
        workspace,
        registeredWorkspace: workspace,
        home: config,
        nativeId,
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
    return { id, nativeId };
  };
  const control = async (id: string, operation = "send", fields: Record<string, unknown> = {}) => {
    const live = await owner.live(id, true);
    return owner.request({
      operation,
      sessionId: id,
      requestId: randomUUID(),
      deviceId: "agentkib-local-owner",
      runtimeBootId: owner.bootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      ...(operation === "send" ? { text: "synthetic message" } : {}),
      ...fields,
    });
  };
  const dispatch = async (id: string) => {
    await expect(control(id)).resolves.toMatchObject({ accepted: true });
    await expect.poll(async () => (await owner.live(id, true)).status).toBe("idle");
  };
  const runner = (nativeId: string) => {
    const result = sends.mock.contexts.findLast((candidate) => candidate.sessionId === nativeId);
    expect(result).toBeDefined();
    return result!;
  };
  const startExternal = async (
    nativeId: string,
    registeredKind?: "interactive" | "background",
    externalPlanTurn = false,
  ) => {
    rmSync(ready, { force: true });
    const child = spawn(cli, registeredKind ? [] : [`--session-id=${nativeId}`], {
      cwd: workspace,
      env: {
        ...environment,
        AUTO_EXTERNAL: "1",
        ...(externalPlanTurn && { AUTO_EXTERNAL_PLAN_TURN: nativeId }),
      },
      stdio: "ignore",
    });
    cleanups.push(() => stop(child));
    await expect.poll(() => existsSync(ready)).toBe(true);
    expect(child.pid).toBeGreaterThan(0);
    externalProcesses.set(child.pid!, registeredKind ? [] : [`--session-id=${nativeId}`]);
    if (registeredKind) {
      expect(child.spawnargs.at(-1)).toBe(cli);
      writeFileSync(
        agentsFile,
        JSON.stringify([
          {
            pid: child.pid,
            sessionId: nativeId,
            cwd: workspace,
            kind: registeredKind,
            status: "idle",
            startedAt: Date.now(),
          },
        ]),
      );
    }
    return child;
  };
  return {
    root,
    get owner() {
      return owner;
    },
    reopen,
    closeCommands: () => {
      commandsClosed = true;
      return () => (commandsClosed = false);
    },
    create,
    control,
    dispatch,
    runner,
    frames,
    startExternal,
    resultGate,
    loggedIn,
    events,
    nextState,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "managed Claude login holds",
  () => {
    it("places the native opening rejected by authentication back on the queue", async () => {
      const observed = Promise.withResolvers<string>();
      let scope = "";
      let hold: ClaudeLoginHold | null = null;
      const f = fixture({
        login: {
          loginHold: (key) => (key === scope ? hold : null),
          observeLogin: (event) => {
            if (event.state !== "authentication-failed") return;
            scope = event.scope;
            hold = {
              generation: "revoked",
              state: "held",
              sessions: [{ sessionId: event.sessionId, workspaceId: event.workspaceId }],
            };
            observed.resolve(event.phase);
          },
        },
      });
      const { id } = f.create();
      await f.control(id, "queue-add", { text: "fixture: revoked before execution" });
      await f.control(id, "queue-add", { text: "next" });
      const list = (await f.owner.request({ operation: "schedule-list", sessionId: id })) as {
        sessions: Array<{ revision: number; next: Record<string, unknown> }>;
      };
      const { next, revision } = list.sessions[0]!;
      const permit = (await f.owner.request({
        operation: "schedule-prepare",
        sessionId: id,
        ...next,
        expectedRevision: revision,
        runtimeBootId: f.owner.bootId,
      })) as Record<string, unknown>;
      await f.owner.request({ ...permit, operation: "schedule-dispatch" });
      expect(await observed.promise).toBe("before-execution");
      const store = new ClaudeHostStateStore(f.root, f.owner.bootId);
      const state = store.peek(id)!;
      expect(state).toMatchObject({
        paused: true,
        work: [
          { id: next.itemId, status: "pending", input: "fixture: revoked before execution" },
          { status: "pending", input: "next" },
        ],
      });
      expect(state.work[0]!.requestId).not.toBe(next.requestId);
    });

    it.each([false, true])(
      "still sends from a saved login pause without a coordinator (allowQueue: %s)",
      async (allowQueue) => {
        const f = fixture();
        const { id } = f.create();
        const store = new ClaudeHostStateStore(f.root, f.owner.bootId);
        store.pause(id, "claude-auth-failed");
        expect(store.peek(id)).toMatchObject({ paused: true, reason: "claude-auth-failed" });
        f.loggedIn.mockReturnValue(true);

        const result = await f.control(id, "send", {
          text: "send after login",
          ...(allowQueue && { allowQueue: true }),
        });
        expect(result).toMatchObject({ accepted: true });
        expect(result).not.toHaveProperty("status", "queued");
        expect(store.peek(id)?.work).toEqual([]);
        await expect
          .poll(() => f.frames().filter((frame) => frame.type === "user"))
          .toMatchObject([{ message: { content: "send after login" } }]);
      },
    );

    const holdCases = [
      "scope hold",
      "manual and scope hold",
      "unknown queue item and scope hold",
      "stored login pause",
    ] as const;
    it.each(holdCases)("queues a person's send during %s", async (scenario) => {
      let scope: string | undefined;
      let hold: ClaudeLoginHold | null = null;
      const userSent = vi.fn();
      const f = fixture({
        userSent,
        login: {
          loginHold: (key) => (key === scope ? hold : null),
          observeLogin: (event) => {
            if (event.state !== "signed-out") return;
            scope = event.scope;
            hold = {
              generation: "hold-1",
              state: "held",
              sessions: [{ sessionId: event.sessionId, workspaceId: event.workspaceId }],
            };
          },
        },
      });
      const first = f.create().id;
      const second = f.create().id;
      if (scenario === "manual and scope hold") {
        await f.control(second, "queue-add", { text: "existing personal input" });
        await f.control(second, "queue-pause");
      }
      if (scenario === "unknown queue item and scope hold")
        await f.control(second, "queue-add", { text: "unconfirmed previous input" });
      await f.control(first, "queue-add", { text: "first session work" });
      const prepared = (await f.owner.request({
        operation: "schedule-list",
        sessionId: first,
      })) as {
        sessions: Array<{ revision: number; next: Record<string, unknown> }>;
      };
      f.loggedIn.mockReturnValue(false);
      await expect(
        f.owner.request({
          operation: "schedule-prepare",
          sessionId: first,
          ...prepared.sessions[0]!.next,
          expectedRevision: prepared.sessions[0]!.revision,
          runtimeBootId: f.owner.bootId,
        }),
      ).rejects.toThrow(codes.accountUnavailable);
      const store = new ClaudeHostStateStore(f.root, f.owner.bootId);
      if (scenario === "stored login pause") {
        hold = null;
        store.pause(second, "claude-auth-failed");
      }
      if (scenario === "unknown queue item and scope hold") {
        store.update(second, (state) => {
          state.work[0]!.status = "unknown";
        });
        expect(store.peek(second)?.work).toMatchObject([
          { status: "unknown", input: "unconfirmed previous input" },
        ]);
      }
      const before = store.peek(second);
      const live = await f.owner.live(second, true);
      const send = {
        operation: "send",
        sessionId: second,
        requestId: randomUUID(),
        deviceId: "agentkib-local-owner",
        experimentalEnabled: true,
        runtimeBootId: f.owner.bootId,
        expectedRevision: live.revision,
        text: "keep me queued",
      };
      await expect(f.owner.request({ ...send, requestId: randomUUID() })).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: codes.accountUnavailable,
      });
      expect(store.peek(second)?.work ?? []).toEqual(before?.work ?? []);
      if (scenario === "manual and scope hold")
        expect(before).toMatchObject({ paused: true, reason: "user-paused" });

      const response = await f.owner.request({ ...send, allowQueue: true });
      expect(response).toMatchObject({
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
        status: "queued",
        queuedSubmission: {
          id: send.requestId,
          clientUserMessageId: send.requestId,
          status: "pending",
        },
      });
      expect(
        readControlReceipt(f.root, {
          requestId: send.requestId,
          deviceId: send.deviceId,
        }),
      ).toMatchObject({ status: "accepted", executionMode: "claude-managed", ack: response });
      expect(await f.owner.request(send)).toEqual(response);
      expect(store.peek(second)?.work).toMatchObject([
        ...(before?.work ?? []),
        { status: "pending", input: "keep me queued", originRequestId: send.requestId },
      ]);

      expect((await f.owner.live(second, true)).schedule).toMatchObject({ paused: true });
      if (before?.paused) {
        const stored = store.peek(second);
        expect(stored).toMatchObject({ paused: true, reason: before.reason });
        expect(stored?.userScheduleStopped).toBe(before.userScheduleStopped);
      }
      if (scenario === "scope hold") {
        store.pause(second, "usage-limit");
        await expect(
          f.control(second, "send", { text: "keep both holds", allowQueue: true }),
        ).resolves.toMatchObject({ status: "queued" });
        expect(store.peek(second)).toMatchObject({
          paused: true,
          reason: "usage-limit",
          work: [{ input: "keep me queued" }, { input: "keep both holds" }],
        });
      }

      // The account's own persisted pause also accepts a tail input and remains paused.
      const heldBefore = store.peek(first);
      const whilePaused = await f.control(first, "send", {
        text: "keep the pause",
        allowQueue: true,
      });
      expect(whilePaused).toMatchObject({ status: "queued" });
      expect(heldBefore).toMatchObject({ paused: true, reason: "claude-auth-failed" });
      expect(store.peek(first)).toMatchObject({
        paused: true,
        reason: "claude-auth-failed",
        work: [{ input: "first session work" }, { input: "keep the pause" }],
      });
      for (const sessionId of [first, second])
        expect(await f.owner.request({ operation: "schedule-list", sessionId })).toMatchObject({
          sessions: [{ next: null }],
        });
      expect(userSent.mock.calls).toEqual([
        [second],
        ...(scenario === "scope hold" ? [[second]] : []),
        [first],
      ]);
      expect(f.frames()).toEqual([]);
    });

    function takeoverFixture() {
      let scope = "";
      let hold: ClaudeLoginHold | null = null;
      let orchestration: OrchestrationService | undefined;
      const userSent = vi.fn((sessionId: string) => orchestration?.userSpoke(sessionId));
      const f = fixture({
        userSent,
        login: {
          loginHold: (key) => {
            scope = key;
            return hold;
          },
          observeLogin: () => {},
        },
      });
      const { id } = f.create();
      const store = new ClaudeHostStateStore(f.root, f.owner.bootId);
      const reportQueued = Promise.withResolvers<void>();

      return {
        f,
        id,
        store,
        userSent,
        reportQueued: reportQueued.promise,
        holdLogin() {
          hold = {
            generation: "signed-out",
            state: "held",
            sessions: [{ sessionId: id, workspaceId: "workspace" }],
          };
        },
        async resumeLogin() {
          hold = { ...hold!, state: "resuming" };
          expect(await f.owner.applyLoginRecovery(scope, hold.generation, id)).toBe(true);
          hold = null;
        },
        async prepare() {
          const { sessions } = (await f.owner.request({
            operation: "schedule-list",
            sessionId: id,
          })) as {
            sessions: Array<{ revision: number; next: Record<string, unknown> }>;
          };
          const { next, revision } = sessions[0]!;
          const permit = (await f.owner.request({
            operation: "schedule-prepare",
            sessionId: id,
            ...next,
            expectedRevision: revision,
            runtimeBootId: f.owner.bootId,
          })) as Record<string, unknown>;
          expect(permit.accepted).toBe(true);
          return permit;
        },
        pauseLeadWithReport(report: string) {
          const lead = new OrchestrationService(
            f.root,
            f.owner.bootId,
            {
              control: (request) => f.owner.request(request),
              live: (sessionId) => f.owner.live(sessionId, true),
              events: async () => [],
              session: (sessionId) =>
                sessionId === id
                  ? { agent: "claude-code", workspaceId: "workspace", title: null }
                  : null,
              managed: async () => true,
              workspaces: () => [{ id: "workspace", name: "Synthetic workspace" }],
            },
            (sessionId) => sessionId === id,
            (sessionId, deviceId, text, canSend, reportId, _timing, options) => {
              expect(canSend?.()).toBe(true);
              const merged = f.owner.queueReport(sessionId, deviceId, text, reportId, options);
              reportQueued.resolve();
              return merged;
            },
          );
          orchestration = lead;
          cleanups.push(() => lead.close());
          lead.designate({
            sessionId: id,
            deviceId: "agentkib-local-owner",
            workspaceId: "workspace",
          });
          seedLeadFixture(lead.registry, id, (record) => {
            record.scope.maxAutoTurns = 2;
            record.autoTurns = 2;
            record.paused = true;
            record.reason = "auto-turn-limit";
            record.pendingReports.push(report);
          });
          return lead.registry;
        },
      };
    }

    it("pauses the active goal on a queued personal send and keeps the login and quota pauses", async () => {
      const { f, id, store, holdLogin } = takeoverFixture();
      await f.control(id, "goal-set", { goal: { objective: "Finish setup" } });
      store.update(id, (state) => {
        state.paused = true;
        state.reason = "usage-limit";
      });
      expect(store.read(id).goal?.status).toBe("active");
      holdLogin();
      await expect(f.control(id, "send", { allowQueue: true })).resolves.toMatchObject({
        status: "queued",
      });
      expect(store.read(id)).toMatchObject({
        paused: true,
        reason: "usage-limit",
        goal: { status: "paused", reason: "user-message" },
      });
      expect(await f.owner.request({ operation: "schedule-list", sessionId: id })).toMatchObject({
        sessions: [{ next: null }],
      });
      expect(f.frames()).toEqual([]);
    });

    it.each([true, false])(
      "does not add a quota continue ahead of stopped personal work: %s",
      async (personalQueued) => {
        const { f, id, store, holdLogin, resumeLogin, prepare } = takeoverFixture();
        const older = "Older queue item";
        const personal = "Personal input during login hold";
        await f.control(id, "queue-add", { text: older });
        store.stopUserSchedule(id);
        const deadline = Date.now() + 60_000;
        store.update(id, (state) => {
          state.paused = true;
          state.reason = "usage-limit";
          state.usageLimit = {
            agent: "claude-code",
            resetsAt: deadline,
            continueAt: deadline,
            kind: "five-hour",
            scope: null,
            message: "Synthetic quota hold",
            manual: null,
            autoContinues: 0,
            deviceId: "agentkib-local-owner",
            bootId: f.owner.bootId,
          };
        });
        holdLogin();
        if (personalQueued)
          await expect(
            f.control(id, "send", { text: personal, allowQueue: true }),
          ).resolves.toMatchObject({
            status: "queued",
          });
        expect(store.read(id).usageLimit?.continueAt).toBe(deadline);
        expect(f.frames()).toEqual([]);
        await resumeLogin();
        store.update(id, (state) => {
          state.usageLimit!.resetsAt = Date.now() - 1;
          state.usageLimit!.continueAt = state.usageLimit!.resetsAt;
        });
        await expect(
          f.owner.request({ operation: "schedule-continue", sessionId: id }),
        ).resolves.toEqual({
          accepted: true,
          outcome: "continued",
        });
        const after = store.read(id);
        expect(after).toMatchObject({
          paused: true,
          reason: "cancelled",
          userScheduleStopped: true,
          usageLimit: { continueAt: null },
        });
        expect(after.work.map(({ kind }) => kind)).toEqual(
          personalQueued ? ["queue", "queue"] : ["queue", "continue"],
        );
        expect(f.frames()).toEqual([]);
        if (!personalQueued) return;

        await f.control(id, "queue-resume");
        for (const input of [older, personal]) {
          const permit = await prepare();
          const finished = f.nextState(
            id,
            (state) => state.turnId === permit.requestId && state.lastOutcome === "succeeded",
          );
          await expect(
            f.owner.request({ ...permit, operation: "schedule-dispatch" }),
          ).resolves.toMatchObject({
            accepted: true,
          });
          await finished;
          expect(
            f
              .frames()
              .filter(({ type }) => type === "user")
              .at(-1)?.message.content,
          ).toBe(input);
        }
        expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(2);
      },
    );

    it("releases a Lead turn-limit hold during login hold and sends the personal input first after recovery", async () => {
      const { f, id, store, holdLogin, resumeLogin, prepare, pauseLeadWithReport, reportQueued } =
        takeoverFixture();
      const personal = "A message sent during login hold";
      const report = "A report held by the Lead";
      const registry = pauseLeadWithReport(report);
      store.pause(id, "claude-auth-failed");
      holdLogin();
      await expect(
        f.control(id, "send", { text: personal, allowQueue: true }),
      ).resolves.toMatchObject({
        status: "queued",
      });
      expect(registry.get(id)).toMatchObject({ paused: false, reason: null, pendingReports: [] });
      await reportQueued;
      expect(store.read(id).work.map(({ input }) => input)).toEqual([personal, report]);
      expect(await f.owner.request({ operation: "schedule-list", sessionId: id })).toMatchObject({
        sessions: [{ next: null }],
      });
      expect(f.frames()).toEqual([]);

      await resumeLogin();
      for (const _ of [personal, report]) {
        const permit = await prepare();
        const finished = f.nextState(
          id,
          (state) => state.turnId === permit.requestId && state.lastOutcome === "succeeded",
        );
        await expect(
          f.owner.request({ ...permit, operation: "schedule-dispatch" }),
        ).resolves.toMatchObject({
          accepted: true,
        });
        await finished;
      }
      expect(f.frames().filter(({ type }) => type === "user")).toMatchObject([
        { message: { content: personal } },
        { message: { content: report } },
      ]);
    });

    it.each([true, false])(
      "preserves an armed quota continue and changes takeover state only for allowQueue=%s",
      async (allowQueue) => {
        const { f, id, store, userSent, holdLogin, prepare, pauseLeadWithReport } =
          takeoverFixture();
        await f.control(id, "goal-set", { goal: { objective: "Finish setup" } });
        await f.control(id, "queue-add", { text: "Older input" });
        const permit = await prepare();
        const resetsAt = Date.now() + 60_000;
        store.update(id, (state) => {
          state.paused = true;
          state.reason = "usage-limit";
          state.usageLimit = {
            agent: "claude-code",
            resetsAt,
            continueAt: resetsAt,
            kind: "five-hour",
            scope: null,
            message: "Synthetic quota hold",
            manual: null,
            autoContinues: 0,
            deviceId: "agentkib-local-owner",
            bootId: f.owner.bootId,
          };
        });
        const registry = allowQueue ? undefined : pauseLeadWithReport("Keep this report held");
        const leadBefore = registry?.get(id);
        const before = store.read(id);
        expect(before.usageLimit?.continueAt).toBe(resetsAt);
        expect(before.work[0]).toMatchObject({ status: "claimed" });
        holdLogin();
        const reply = await f.control(id, "send", allowQueue ? { allowQueue: true } : {});
        const after = store.read(id);
        expect(after).toMatchObject({
          paused: true,
          reason: "usage-limit",
          usageLimit: before.usageLimit,
        });
        const dispatch = () => f.owner.request({ ...permit, operation: "schedule-dispatch" });
        if (allowQueue) {
          expect(reply).toMatchObject({ status: "queued" });
          expect(after.work[0]).toMatchObject({ status: "pending" });
          await expect(dispatch()).rejects.toThrow("schedule-permit-unavailable");
          expect(userSent).toHaveBeenCalledExactlyOnceWith(id);
        } else {
          expect(reply).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: codes.accountUnavailable,
          });
          expect(after).toEqual(before);
          expect(registry?.get(id)).toEqual(leadBefore);
          expect(userSent).not.toHaveBeenCalled();
          await expect(dispatch()).resolves.toMatchObject({
            controlOutcome: "not-dispatched",
            error: codes.accountUnavailable,
          });
        }
        expect(f.frames().filter(({ type }) => type === "user")).toEqual([]);
      },
    );

    it("projects queue and goal resume as unavailable during a scoped login hold", async () => {
      let hold: ClaudeLoginHold | null = null;
      const f = fixture({
        login: { loginHold: () => hold, observeLogin: () => {} },
      });
      const { id } = f.create();
      await f.control(id, "queue-add", { text: "pending" });
      await f.control(id, "goal-set", { goal: { objective: "Finish setup" } });
      await f.control(id, "goal-pause");
      await f.control(id, "queue-pause");
      const capabilities = () => f.owner.capabilities(id, true);
      expect(await capabilities()).toMatchObject({
        features: { "queue-resume": { available: true }, "goal-resume": { available: true } },
      });

      hold = {
        generation: "hold-a",
        state: "held",
        sessions: [{ sessionId: id, workspaceId: "workspace" }],
      };
      expect(await capabilities()).toMatchObject({
        features: {
          "queue-resume": { available: false, reason: "claude-auth-failed" },
          "goal-resume": { available: false, reason: "claude-auth-failed" },
        },
      });
      for (const operation of ["queue-resume", "goal-resume"])
        await expect(f.control(id, operation)).rejects.toMatchObject({
          message: codes.accountUnavailable,
          result: { accepted: false, controlOutcome: "not-dispatched" },
        });
    });

    it("refuses a prepared dispatch from before the current login generation", async () => {
      let scope = "";
      let hold: ClaudeLoginHold | null = null;
      const f = fixture({
        login: {
          loginHold: (key) => (key === scope ? hold : null),
          observeLogin: (event) => {
            scope = event.scope;
          },
        },
      });
      const { id } = f.create();
      await f.control(id, "queue-add", { text: "keep the obsolete permit's item" });
      const list = (await f.owner.request({ operation: "schedule-list", sessionId: id })) as {
        sessions: Array<{ revision: number; next: Record<string, unknown> }>;
      };
      const { next, revision } = list.sessions[0]!;
      const permit = (await f.owner.request({
        operation: "schedule-prepare",
        sessionId: id,
        ...next,
        expectedRevision: revision,
        runtimeBootId: f.owner.bootId,
      })) as Record<string, unknown>;
      expect(permit.accepted).toBe(true);
      expect(scope).not.toBe("");
      hold = {
        generation: "new",
        state: "resuming",
        sessions: [{ sessionId: id, workspaceId: "workspace" }],
      };
      await expect(
        f.owner.request({ ...permit, operation: "schedule-dispatch" }),
      ).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: codes.accountUnavailable,
      });
      expect(f.frames().filter(({ type }) => type === "user")).toEqual([]);
    });

    it("rotates a refused opening's dispatch ID without consuming it or moving the next item", async () => {
      const f = fixture();
      const { id } = f.create();
      await f.control(id, "queue-add", { text: "retry this" });
      await f.control(id, "queue-add", { text: "then this" });
      const store = new ClaudeHostStateStore(f.root, f.owner.bootId);
      const first = store.next(id)!;
      store.claim(id, first.id, first.deviceId);
      store.dispatched(id, first.id);
      store.complete(id, first.requestId, {
        success: false,
        usage: null,
        authFailure: "before-execution",
      });
      const held = store.peek(id)!;
      expect(held).toMatchObject({
        paused: true,
        reason: "claude-auth-failed",
        settledRequests: [],
      });
      expect(held.work).toMatchObject([
        { id: first.id, status: "pending", input: "retry this" },
        { input: "then this" },
      ]);
      expect(held.work[0]!.requestId).not.toBe(first.requestId);
      expect(store.next(id)).toBeNull();
      store.resumeAfterLogin(id);
      const retry = store.next(id)!;
      store.claim(id, retry.id, retry.deviceId);
      store.dispatched(id, retry.id);
      store.complete(id, first.requestId, {
        success: false,
        usage: null,
        authFailure: "before-execution",
      });
      expect(store.peek(id)).toMatchObject({
        paused: false,
        work: [
          { id: first.id, requestId: retry.requestId, status: "dispatched" },
          { status: "pending" },
        ],
      });
    });

    it("finishes a partial turn and admits one continuation ahead of later messages after login", async () => {
      const f = fixture();
      const { id } = f.create();
      await f.control(id, "queue-add", { text: "partially performed" });
      await f.control(id, "queue-add", { text: "wait for continuation" });
      const store = new ClaudeHostStateStore(f.root, f.owner.bootId);
      const first = store.next(id)!;
      store.claim(id, first.id, first.deviceId);
      store.dispatched(id, first.id);
      store.complete(id, first.requestId, {
        success: false,
        usage: null,
        authFailure: "after-progress",
      });
      expect(store.peek(id)).toMatchObject({
        paused: true,
        work: [{ status: "failed", input: "" }, { status: "pending" }],
      });
      const interrupted = { turnId: first.requestId, deviceId: first.deviceId };
      store.resumeAfterLogin(id, interrupted);
      store.resumeAfterLogin(id, interrupted);
      const continuation = store.next(id)!;
      expect(continuation.kind).toBe("continue");
      expect(store.peek(id)?.work.filter((item) => item.kind === "continue")).toHaveLength(1);
      store.claim(id, continuation.id, continuation.deviceId);
      store.dispatched(id, continuation.id);
      store.complete(id, continuation.requestId, { success: true, usage: null });
      expect(store.next(id)).toMatchObject({ input: "wait for continuation" });
    });
  },
);

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await exited;
}

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "Claude plan after retirement",
  () => {
    it.each([
      { mode: "same turn", leave: true, reopen: true },
      { mode: "idle owner only", leave: true, reopen: false },
      { mode: "external turn", leave: true, reopen: false },
      { mode: "external turn", leave: false, reopen: true },
      { mode: "unverified transcript", leave: true, reopen: true },
    ] as const)(
      "uses the verified latest prompt after retirement ($mode, detach=$leave, reopen=$reopen)",
      async ({ mode, leave, reopen }) => {
        let watched = true;
        const f = fixture({
          isSessionObserved: () => watched,
          maintenanceIntervalMs: 50,
          idleTimeoutMs: leave ? 60_000 : 250,
          planProgress: true,
        });
        const { id, nativeId } = f.create();
        await f.dispatch(id);
        const resident = await f.owner.live(id, true);
        expect(resident).toMatchObject({
          status: "idle",
          planProgress: { turnId: resident.turnId, steps: [{ text: "Review the managed plan" }] },
        });
        const worker = f.runner(nativeId);
        f.owner.observeSession(id);
        watched = !leave;
        await expect.poll(() => worker.hasWorker, { timeout: 5_000 }).toBe(false);
        expect(await f.owner.live(id, true)).toMatchObject({ planProgress: resident.planProgress });
        watched = false;

        if (mode === "external turn" || mode === "idle owner only") {
          const terminal = await f.startExternal(nativeId, undefined, mode === "external turn");
          // In the replacement case a real CLI fixture writes the whole native round before
          // any further live read or subscription. An occupied terminal alone adds no prompt.
          if (mode === "external turn") await stop(terminal);
        } else if (mode === "unverified transcript") {
          appendFileSync(
            path.join(f.root, "home", ".claude", `${nativeId}.jsonl`),
            '{"type":"user"',
          );
        }
        if (reopen) await f.reopen();

        expect(f.owner.externalTurn(id)).toBeUndefined();
        const reattached = await f.owner.live(id, true);
        expect(reattached).toMatchObject({
          status: "idle",
          turnId: resident.turnId,
          planProgress:
            mode === "external turn" || mode === "unverified transcript"
              ? null
              : resident.planProgress,
        });
        if (mode === "idle owner only")
          expect(reattached.ownershipReason).toBe("claude-owner-busy");
        if (mode === "external turn") {
          expect(await f.owner.live(id, true)).toMatchObject({ planProgress: null });
          await f.dispatch(id);
          const next = await f.owner.live(id, true);
          expect(next.turnId).not.toBe(resident.turnId);
          expect(next.planProgress).toMatchObject({ turnId: next.turnId });
        }
      },
    );

    it("updates a parked stream when a retired Claude plan loses its native turn", async () => {
      let watched = true;
      const f = fixture({
        isSessionObserved: () => watched,
        maintenanceIntervalMs: 50,
        idleTimeoutMs: 60_000,
        planProgress: true,
      });
      const { id, nativeId } = f.create();
      await f.dispatch(id);
      const worker = f.runner(nativeId);
      f.owner.observeSession(id);
      watched = false;
      await expect.poll(() => worker.hasWorker, { timeout: 5_000 }).toBe(false);
      const last = await f.owner.live(id, true);
      expect(last.planProgress).toMatchObject({ turnId: last.turnId });
      const notify = vi.fn();
      const stream = new SessionStreamHub(
        f.owner.bootId,
        async (sessionId) => ({
          live: await f.owner.live(sessionId, true),
          items: [],
          completeItems: true,
        }),
        notify,
      );
      cleanups.push(() => stream.close());
      const subscription = await stream.subscribe(id);
      expect(subscription.events[0]).toMatchObject({
        type: "snapshot",
        payload: { live: { revision: last.revision, planProgress: last.planProgress } },
      });

      await stop(await f.startExternal(nativeId, undefined, true));
      await expect
        .poll(() => notify.mock.calls.map(([event]) => event), { timeout: 6_000 })
        .toContainEqual(
          expect.objectContaining({
            sessionId: id,
            subscriptionId: subscription.subscriptionId,
            type: "snapshot",
            payload: expect.objectContaining({
              live: expect.objectContaining({
                status: "idle",
                revision: last.revision,
                turnId: last.turnId,
                planProgress: null,
              }),
            }),
          }),
        );
    });
  },
);

async function rejectedControl(action: Promise<unknown>) {
  try {
    return await action;
  } catch (error) {
    return { accepted: false, error: error instanceof Error ? error.message : String(error) };
  }
}

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "managed Claude quit continuation",
  () => {
    const continuation = "Continue the interrupted task.";
    it("skips live reads and leases when all managed Claude queues are empty", async () => {
      const f = fixture();
      const sessions = Array.from({ length: 8 }, () => f.create());
      const first = sessions[0]!.id;
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      host.update(first, (state) => {
        state.paused = true;
        state.reason = "user-paused";
        state.usageLimit = {
          agent: "claude-code",
          resetsAt: Date.now() + 60_000,
          continueAt: null,
          kind: "five-hour",
          scope: null,
          message: "Synthetic quota hold",
          manual: "off",
          autoContinues: 0,
          deviceId: "agentkib-local-owner",
          bootId: f.owner.bootId,
        };
      });
      const stale = sessions[2]!.id;
      host.update(stale, (state) => {
        state.paused = true;
        state.reason = "user-paused";
      });
      const probe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
      const readHostState = vi.spyOn(ClaudeHostStateStore.prototype, "read");

      expect(await f.owner.request({ operation: "schedule-list" })).toEqual({ sessions: [] });
      expect(probe).not.toHaveBeenCalled();
      expect(readHostState).not.toHaveBeenCalled();
      for (const { id } of sessions)
        expect(existsSync(path.join(f.root, "claude-managed", `${id}.lock`))).toBe(false);
      const stored = withManagedLedgerReader(f.root, (database) =>
        database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(stale),
      );
      expect(JSON.parse(String(stored?.record))).toMatchObject({
        paused: true,
        reason: "user-paused",
        work: [],
      });

      // Targeted calls return full state. A quota hold keeps the explicit pause, while a
      // stale pause on another empty session must not add it to the global candidate list.
      expect(await f.owner.request({ operation: "schedule-list", sessionId: first })).toMatchObject(
        {
          sessions: [{ sessionId: first, paused: true, next: null }],
        },
      );
      expect(await f.owner.request({ operation: "schedule-list", sessionId: stale })).toMatchObject(
        { sessions: [{ sessionId: stale, paused: false, next: null }] },
      );
      const queued = sessions[1]!.id;
      await expect(f.control(queued, "queue-add", { text: "Next task" })).resolves.toMatchObject({
        accepted: true,
      });
      expect(await f.owner.request({ operation: "schedule-list" })).toMatchObject({
        sessions: [{ sessionId: queued, paused: false, next: { kind: "queue" } }],
      });
    });

    it("checks live again after new goal work and retains an armed usage-limit pause", async () => {
      const f = fixture();
      const goal = f.create().id;
      const limited = f.create().id;
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      host.update(goal, (state) => {
        state.goal = {
          id: randomUUID(),
          generation: randomUUID(),
          objective: "Run the next fixture step",
          status: "active",
          deviceId: "agentkib-local-owner",
          tokenBudget: null,
          tokensUsed: 0,
          elapsedMs: 0,
          reason: null,
          lastReport: null,
        };
      });
      const before = host.peek(goal)!.revision;
      const continueAt = Date.now() + 60_000;
      host.update(limited, (state) => {
        state.paused = true;
        state.reason = "usage-limit";
        state.usageLimit = {
          agent: "claude-code",
          resetsAt: continueAt,
          continueAt,
          kind: "five-hour",
          scope: null,
          message: "Synthetic rate limit",
          manual: null,
          autoContinues: 0,
          deviceId: "agentkib-local-owner",
          bootId: f.owner.bootId,
        };
      });
      const { sessions } = (await f.owner.request({ operation: "schedule-list" })) as {
        sessions: Array<Record<string, unknown>>;
      };
      expect(sessions).toHaveLength(2);
      expect(sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: goal,
            revision: before + 1,
            scheduleRevision: before + 1,
            next: expect.objectContaining({ kind: "goal" }),
          }),
          expect.objectContaining({ sessionId: limited, paused: true, continueAt, next: null }),
        ]),
      );
    });

    async function running(f: ReturnType<typeof fixture>, id: string) {
      await expect(f.control(id, "send", { text: "hold result" })).resolves.toMatchObject({
        accepted: true,
      });
      await expect
        .poll(async () => (await f.owner.quitCandidate(id))?.turnId)
        .toMatch(/^[\da-f-]+$/);
      return (await f.owner.quitCandidate(id))!.turnId;
    }

    function updateNativeHistoryAtStop(
      f: ReturnType<typeof fixture>,
      nativeId: string,
      row: Record<string, unknown>,
    ) {
      const transcript = path.join(f.root, "home", ".claude", `${nativeId}.jsonl`);
      const runner = f.runner(nativeId);
      const restart = runner.restartForDelegation.bind(runner);
      vi.spyOn(runner, "restartForDelegation").mockImplementationOnce((revision, dispatch, stop) =>
        restart(
          revision,
          () => {
            dispatch();
            appendFileSync(
              transcript,
              `${JSON.stringify({ sessionId: nativeId, uuid: randomUUID(), ...row })}\n`,
            );
          },
          stop,
        ),
      );
      return transcript;
    }

    async function startTurnWithQuitTranscript(
      quitTranscript: "long" | "invalid" | "steered",
      quitProbeUnavailable?: () => boolean,
    ) {
      const f = fixture({ quitSettings: true, quitTranscript, quitProbeUnavailable });
      const { id, nativeId } = f.create();
      const transcript = path.join(f.root, "home", ".claude", `${nativeId}.jsonl`);
      const warmup = randomUUID();
      const warmed = f.nextState(
        id,
        (state) => state.turnId === warmup && state.lastOutcome === "succeeded",
      );
      await expect(f.control(id, "send", { requestId: warmup })).resolves.toMatchObject({
        accepted: true,
      });
      await warmed;

      const prehistoryBytes = 1152 * 1024 ** 2;
      if (quitTranscript === "long") {
        // Keep the earlier valid record and leave a sparse gap before the next input receipt.
        truncateSync(transcript, prehistoryBytes - 1);
        appendFileSync(transcript, "\n");
      }
      const turnId = randomUUID();
      const ready = f.nextState(
        id,
        (state) =>
          state.turnId === turnId &&
          typeof state.streamText === "string" &&
          state.streamText.includes("Quit fixture transcript ready"),
      );
      await expect(
        f.control(id, "send", { requestId: turnId, text: "hold result" }),
      ).resolves.toMatchObject({ accepted: true });
      await ready;
      if (quitTranscript === "long")
        expect(statSync(transcript).size - prehistoryBytes).toBeGreaterThan(4 * 1024 ** 2);
      return { f, id, nativeId, transcript, warmup, turnId };
    }

    const assignment = { leadId: "fixture-project-agent", laneId: "fixture-worker" };

    function quitJournal(
      f: ReturnType<typeof fixture>,
      id: string,
      report: ConstructorParameters<typeof QuitWork>[1]["report"],
    ) {
      return new QuitWork(f.root, {
        sessions: async () => [{ sessionId: id, agent: "claude-code", title: "Synthetic" }],
        manualCandidates: () => f.owner.manualQuitCandidates(),
        resumeByDefault: () => true,
        candidate: (session, note) => f.owner.quitCandidate(session.sessionId, note),
        assignment: () => assignment,
        interrupt: (session, turnId) => f.owner.interruptForQuit(session.sessionId, turnId),
        check: (entry, note) => f.owner.checkAfterQuit(entry.sessionId, entry.evidence, note),
        dispatch: (entry, text, note) =>
          f.owner.resumeAfterQuit(entry.sessionId, entry.evidence, entry.id, text, note),
        receipt: () => "unknown",
        report,
      });
    }

    it("continues a long Claude turn once after quit without reading the sparse prehistory", async () => {
      const { f, id, nativeId, transcript, warmup, turnId } =
        await startTurnWithQuitTranscript("long");
      await expect(f.control(id, "queue-add", { text: "Already queued" })).resolves.toMatchObject({
        accepted: true,
      });
      let bytes = 0;
      const open = sessionLog.openSessionLog;
      vi.spyOn(sessionLog, "openSessionLog").mockImplementation(async (file) => {
        const log = await open(file);
        if (file !== transcript) return log;
        return {
          ...log,
          readCurrent: async (...args) => {
            const result = await log.readCurrent(...args);
            bytes += result.bytesRead;
            return result;
          },
        };
      });
      const report = vi.fn();
      const before = quitJournal(f, id, report);
      const preview = await before.prepare();
      expect(preview.work).toMatchObject([{ resumable: true }]);
      const requestId = preview.work[0]!.id;
      await before.stop({ ticket: preview.ticket, resume: true });
      expect(f.runner(nativeId).hasWorker).toBe(false);

      await f.reopen();
      const finished = f.nextState(
        id,
        (state) => state.turnId === requestId && state.lastOutcome === "succeeded",
      );
      const after = quitJournal(f, id, report);
      after.start();
      await after.list();
      expect(report).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: requestId, turnId }),
        assignment,
        "continued",
      );
      await finished;
      await expect(f.owner.request({ operation: "schedule-list" })).resolves.toMatchObject({
        sessions: [{ sessionId: id, paused: false, next: { kind: "queue" } }],
      });
      expect(bytes).toBeGreaterThan(4 * 1024 ** 2);
      expect(bytes).toBeLessThan(32 * 1024 ** 2);
      await after.stop();
      const reopened = quitJournal(f, id, report);
      reopened.start();
      await reopened.list();
      expect(report).toHaveBeenCalledTimes(1);
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).toEqual([warmup, turnId, requestId]);
      expect(f.frames().findLast((frame) => frame.started)).toMatchObject({
        args: expect.arrayContaining([
          `--resume=${nativeId}`,
          "--model",
          "synthetic-model",
          "--permission-mode",
          "default",
        ]),
      });
    });

    it.each([
      ["invalid history", codes.quitWorkEvidenceChanged],
      ["an unavailable stop-time owner probe", codes.claudeOwnerCheckUnavailable],
      ["history that disagrees with the running turn", codes.quitWorkEvidenceChanged],
    ] as const)("journals a manual stop with %s", async (failure, reason) => {
      let unavailable = false;
      const { f, id, nativeId, transcript, warmup, turnId } = await startTurnWithQuitTranscript(
        failure === "invalid history" ? "invalid" : "steered",
        () => unavailable,
      );
      if (failure === "history that disagrees with the running turn") {
        appendFileSync(
          transcript,
          `${JSON.stringify({
            type: "user",
            sessionId: nativeId,
            uuid: randomUUID(),
            entrypoint: "sdk-cli",
            message: { role: "user", content: "A later native input" },
          })}\n`,
        );
      }
      const terminal = vi.fn();
      f.owner.observeWorkers({ isWorker: () => true, waiting: vi.fn(), turnEnded: terminal });
      expect(f.runner(nativeId).snapshot()).toMatchObject({ status: "running", turnId });
      const report = vi.fn();
      const before = quitJournal(f, id, report);
      const preview = await before.prepare();
      unavailable = failure === "an unavailable stop-time owner probe";
      expect(preview.work).toMatchObject(
        unavailable
          ? [{ resumable: true }]
          : [{ resumable: false, reason: codes.quitWorkCandidateUnavailable }],
      );
      const requestId = preview.work[0]!.id;
      await before.stop({ ticket: preview.ticket, resume: true });
      expect(f.runner(nativeId).hasWorker).toBe(false);
      expect(terminal).not.toHaveBeenCalled();
      const journal = JSON.parse(readFileSync(path.join(f.root, "quit-work.json"), "utf8"));
      expect(journal).toMatchObject({
        version: 1,
        entries: [
          { id: requestId, turnId, phase: "manual", reason, evidence: { manualOnly: true } },
        ],
      });

      await f.reopen();
      const after = quitJournal(f, id, report);
      after.start();
      await expect(after.list()).resolves.toMatchObject([
        { id: requestId, status: "interrupted", openSession: true, resumable: false },
      ]);
      await expect(after.resume(requestId)).resolves.toMatchObject({
        outcome: "manual-required",
        reason,
      });
      expect(report).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: requestId, turnId, reason }),
        assignment,
        "not-continued",
      );
      await after.stop();
      const reopened = quitJournal(f, id, report);
      reopened.start();
      await reopened.list();
      expect(report).toHaveBeenCalledTimes(1);
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).toEqual([warmup, turnId]);
    });

    it("records the active opener as manual when Claude has started a separate steering input", async () => {
      const { f, id, nativeId, warmup, turnId } = await startTurnWithQuitTranscript("steered");
      const steerId = randomUUID();
      const steered = f.nextState(
        id,
        (state) =>
          state.turnId === turnId &&
          typeof state.streamText === "string" &&
          state.streamText.includes("Quit fixture steer started"),
      );
      await expect(
        f.control(id, "steer", { requestId: steerId, turnId, text: "Steer the opener" }),
      ).resolves.toMatchObject({ accepted: true });
      await steered;
      const runner = f.runner(nativeId);
      expect(runner.snapshot()).toMatchObject({
        turnId,
        status: "running",
        pendingSteeringIds: [steerId],
      });

      const report = vi.fn();
      const before = quitJournal(f, id, report);
      const preview = await before.prepare();
      expect(preview.work).toMatchObject([{ resumable: false }]);
      const requestId = preview.work[0]!.id;
      await before.stop({ ticket: preview.ticket, resume: true });
      expect(runner.hasWorker).toBe(false);
      const record = JSON.parse(
        readFileSync(path.join(f.root, "claude-managed", `${id}.json`), "utf8"),
      );
      expect(record.snapshot).toMatchObject({ turnId, pendingSteeringIds: [steerId] });
      expect(
        readControlReceipt(f.root, { requestId: steerId, deviceId: "agentkib-local-owner" }),
      ).toMatchObject({
        found: true,
        status: "accepted",
      });

      await f.reopen();
      const after = quitJournal(f, id, report);
      after.start();
      await expect(after.list()).resolves.toMatchObject([
        { id: requestId, status: "interrupted", openSession: true, resumable: false },
      ]);
      expect(report).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: requestId, turnId }),
        assignment,
        "not-continued",
      );
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).toEqual([warmup, turnId, steerId]);
    });

    it("does not record a manual interruption when the owned Claude process could not stop", async () => {
      const { f, id, nativeId } = await startTurnWithQuitTranscript("invalid");
      const runner = f.runner(nativeId);
      const report = vi.fn();
      const before = quitJournal(f, id, report);
      const preview = await before.prepare();
      const interrupted = vi
        .spyOn(runner, "stopForQuit")
        .mockImplementationOnce(async (_, __, prepare) => {
          prepare();
          throw new Error("Synthetic process cleanup failure");
        });
      await before.stop({ ticket: preview.ticket, resume: true });
      expect(interrupted).toHaveBeenCalledOnce();
      expect(runner.hasWorker).toBe(true);
      expect(JSON.parse(readFileSync(path.join(f.root, "quit-work.json"), "utf8"))).toEqual({
        version: 1,
        entries: [],
      });
      expect(report).not.toHaveBeenCalled();
    });

    it("does not record a manual interruption when an unprovable Claude turn finishes while stopping", async () => {
      const { f, id, nativeId, transcript, turnId } = await startTurnWithQuitTranscript("invalid");
      const runner = f.runner(nativeId);
      const report = vi.fn();
      const before = quitJournal(f, id, report);
      const preview = await before.prepare();
      expect(preview.work).toMatchObject([{ resumable: false }]);
      const stop = runner.stopForQuit.bind(runner);
      vi.spyOn(runner, "stopForQuit").mockImplementationOnce((id, revision, prepare) =>
        stop(id, revision, () => {
          prepare();
          appendFileSync(
            transcript,
            `${JSON.stringify({ type: "system", subtype: "turn_duration", sessionId: nativeId, turn_id: turnId })}\n`,
          );
        }),
      );
      await before.stop({ ticket: preview.ticket, resume: true });
      expect(runner.hasWorker).toBe(false);
      expect(JSON.parse(readFileSync(path.join(f.root, "quit-work.json"), "utf8"))).toEqual({
        version: 1,
        entries: [],
      });
      expect(report).not.toHaveBeenCalled();
    });

    it("keeps the accepted quit continuation when reopening the paused queue fails", async () => {
      const f = fixture({ quitSettings: true, quitContinuationPending: () => true });
      const { id, nativeId } = f.create();
      const turnId = await running(f, id);
      await expect(f.control(id, "queue-add", { text: "Already queued" })).resolves.toMatchObject({
        accepted: true,
      });
      updateNativeHistoryAtStop(f, nativeId, {
        type: "assistant",
        message: { role: "assistant", content: "Last progress before exit" },
      });
      const evidence = await f.owner.interruptForQuit(id, turnId);
      expect(evidence).toMatchObject({ resumeQueue: true });
      const owner = await f.reopen();
      vi.spyOn(ClaudeHostStateStore.prototype, "resumeQueueAfterQuit").mockImplementationOnce(
        () => {
          throw new Error("Synthetic persistence error");
        },
      );
      const requestId = randomUUID();
      const note = vi.fn();
      await expect(
        owner.resumeAfterQuit(id, evidence!, requestId, continuation, note),
      ).resolves.toBe("continued");
      expect(note).toHaveBeenCalledExactlyOnceWith(codes.quitWorkQueueRestoreFailed);
      expect(readControlReceipt(f.root, { requestId, deviceId: "desktop-local" })).toMatchObject({
        found: true,
        status: "accepted",
      });
      await expect(owner.request({ operation: "schedule-list" })).resolves.toMatchObject({
        sessions: [expect.objectContaining({ sessionId: id, paused: true, next: null })],
      });
      await expect(owner.resumeAfterQuit(id, evidence!, requestId, continuation)).resolves.toBe(
        "skipped",
      );
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).toEqual([turnId, requestId]);
    });

    it("withholds a quit continuation when the native login is gone", async () => {
      const f = fixture({ quitSettings: true, quitContinuationPending: () => true });
      const { id, nativeId } = f.create();
      const turnId = await running(f, id);
      await f.control(id, "queue-add", { text: "Already queued" });
      updateNativeHistoryAtStop(f, nativeId, {
        type: "assistant",
        message: { role: "assistant", content: "Last progress before exit" },
      });
      const evidence = await f.owner.interruptForQuit(id, turnId);
      expect(evidence).toMatchObject({ resumeQueue: true });
      const owner = await f.reopen();
      const before = f.frames();
      f.loggedIn.mockReturnValue(false);
      const note = vi.fn();

      await expect(
        owner.resumeAfterQuit(id, evidence!, randomUUID(), continuation, note),
      ).resolves.toBe("manual-required");
      expect(note).toHaveBeenCalledExactlyOnceWith(codes.accountUnavailable);
      await expect(owner.checkAfterQuit(id, { ...evidence, manualOnly: true })).resolves.toBe(
        "open-session",
      );
      expect(f.frames()).toEqual(before);
      await expect(owner.request({ operation: "schedule-list" })).resolves.toMatchObject({
        sessions: [expect.objectContaining({ sessionId: id, paused: true, next: null })],
      });
    });

    it("holds the scheduler behind an automatic quit ticket and resumes the same native session once", async () => {
      let pendingTicketSession: string | undefined;
      const results = new Map<string, ReturnType<typeof deferred>>();
      const f = fixture({
        quitSettings: true,
        quitContinuationPending: (sessionId) => sessionId === pendingTicketSession,
        onState: (_sessionId, state) => {
          if (state.status === "idle" && state.lastOutcome === "succeeded")
            results.get(String(state.turnId))?.resolve();
        },
      });
      const { id, nativeId } = f.create();
      const turnId = randomUUID();
      const config = path.join(f.root, "home", ".claude");
      const transcriptPath = path.join(config, `${nativeId}.jsonl`);
      const recorded = deferred();
      const checkNativeInput = () => {
        if (existsSync(transcriptPath) && readFileSync(transcriptPath, "utf8").includes(turnId))
          recorded.resolve();
      };
      const watchNativeInput = watch(config, { persistent: false }, checkNativeInput);
      try {
        await expect(
          f.control(id, "send", { requestId: turnId, text: "hold result" }),
        ).resolves.toMatchObject({ accepted: true });
        checkNativeInput();
        await recorded.promise;
      } finally {
        watchNativeInput.close();
      }
      await expect(f.owner.quitCandidate(id)).resolves.toEqual({ turnId });
      const queued = (await f.control(id, "queue-add", { text: "already waiting" })) as {
        accepted: boolean;
        queuedSubmission: { requestId: string };
      };
      expect(queued).toMatchObject({
        accepted: true,
      });
      const queueRequestId = queued.queuedSubmission.requestId;
      const turnEnded = vi.fn();
      f.owner.observeWorkers({ isWorker: () => true, waiting: vi.fn(), turnEnded });
      const transcript = updateNativeHistoryAtStop(f, nativeId, {
        type: "assistant",
        message: { role: "assistant", content: "Last progress before exit" },
      });
      const allowOrdinaryCommands = f.closeCommands();
      const evidence = await f.owner.interruptForQuit(id, turnId);
      allowOrdinaryCommands();
      expect(evidence).toMatchObject({ resumeQueue: true });
      expect(f.runner(nativeId).hasWorker).toBe(false);
      expect(turnEnded).not.toHaveBeenCalled();
      expect(readFileSync(transcript, "utf8")).toContain("Last progress before exit");
      pendingTicketSession = id;
      await expect(f.owner.request({ operation: "schedule-list" })).resolves.toMatchObject({
        sessions: [expect.objectContaining({ sessionId: id, paused: true, next: null })],
      });
      const owner = await f.reopen();
      await expect(owner.checkAfterQuit(id, evidence!)).resolves.toBe(true);
      const requestId = randomUUID();
      const continued = deferred();
      results.set(requestId, continued);
      const queuedFinished = deferred();
      results.set(queueRequestId, queuedFinished);
      const invoke = vi.fn((input: unknown) => owner.request(input));
      const scheduler = new ClaudeHostScheduler(invoke);
      const unregister = scheduler.register({
        owns: (deviceId) => deviceId === "agentkib-local-owner",
        authorize: async () => undefined,
        reserve: () => true,
        release: () => undefined,
        settled: async () => undefined,
      });
      clearInterval((scheduler as unknown as { timer?: ReturnType<typeof setInterval> }).timer);
      const prompts = () => f.frames().filter((frame) => frame.type === "user");
      try {
        const ticketWaiting = deferred();
        const allowContinuation = deferred();
        const attempt = (async () => {
          ticketWaiting.resolve();
          await allowContinuation.promise;
          try {
            return await owner.resumeAfterQuit(id, evidence!, requestId, continuation);
          } finally {
            pendingTicketSession = undefined;
          }
        })();
        await ticketWaiting.promise;
        try {
          await scheduler.tick();
          expect(invoke.mock.calls).toEqual([[{ operation: "schedule-list" }]]);
          expect(prompts().map((frame) => frame.uuid)).toEqual([turnId]);
        } finally {
          allowContinuation.resolve();
          await attempt;
        }
        await expect(attempt).resolves.toBe("continued");
        await expect(owner.resumeAfterQuit(id, evidence!, requestId, continuation)).resolves.toBe(
          "skipped",
        );
        expect(f.frames().findLast((frame) => frame.started)).toMatchObject({
          args: expect.arrayContaining([
            `--resume=${nativeId}`,
            "--model",
            "synthetic-model",
            "--permission-mode",
            "default",
          ]),
        });
        writeFileSync(f.resultGate, "");
        await continued.promise;
        await scheduler.tick();
        await queuedFinished.promise;
        await scheduler.tick();
        expect(prompts().map((frame) => frame.uuid)).toEqual([turnId, requestId, queueRequestId]);
      } finally {
        unregister();
      }
    });

    it("skips a turn that already ended, even if the quit preview saw it running", async () => {
      const f = fixture({ quitSettings: true });
      const { id, nativeId } = f.create();
      const turnId = await running(f, id);
      writeFileSync(f.resultGate, "");
      await expect.poll(async () => (await f.owner.live(id)).status).toBe("idle");
      await expect(f.owner.interruptForQuit(id, turnId)).resolves.toBeUndefined();
      expect(f.runner(nativeId).hasWorker).toBe(true);
    });

    it("does not authorize continuation if the native turn ends while its process is stopping", async () => {
      const f = fixture({ quitSettings: true });
      const { id, nativeId } = f.create();
      const turnId = await running(f, id);
      updateNativeHistoryAtStop(f, nativeId, {
        type: "system",
        subtype: "turn_duration",
        turn_id: turnId,
      });
      await expect(f.owner.interruptForQuit(id, turnId)).resolves.toBeUndefined();
      expect(f.runner(nativeId).hasWorker).toBe(false);
    });

    it("keeps an explicitly paused queue paused across a quit continuation", async () => {
      const f = fixture({ quitSettings: true });
      const { id } = f.create();
      const turnId = await running(f, id);
      await expect(
        f.control(id, "queue-add", { text: "hold for the user" }),
      ).resolves.toMatchObject({
        accepted: true,
      });
      await expect(f.control(id, "queue-pause")).resolves.toMatchObject({ accepted: true });
      const evidence = await f.owner.interruptForQuit(id, turnId);
      expect(evidence).toBeDefined();
      const owner = await f.reopen();
      await expect(owner.resumeAfterQuit(id, evidence!, randomUUID(), continuation)).resolves.toBe(
        "continued",
      );
      writeFileSync(f.resultGate, "");
      await expect.poll(async () => (await owner.live(id)).status).toBe("idle");
      await expect(owner.request({ operation: "schedule-list" })).resolves.toMatchObject({
        sessions: [
          expect.objectContaining({
            sessionId: id,
            paused: true,
            reason: "user-paused",
            next: null,
          }),
        ],
      });
    });

    it.each(["external owner", "newer native history"])(
      "skips a stopped task with %s on the next boot",
      async (change) => {
        const f = fixture({ quitSettings: true });
        const { id, nativeId } = f.create();
        const turnId = await running(f, id);
        const evidence = await f.owner.interruptForQuit(id, turnId);
        expect(evidence).toBeDefined();
        const owner = await f.reopen();
        if (change === "external owner") await f.startExternal(nativeId);
        else {
          const transcript = path.join(f.root, "home", ".claude", `${nativeId}.jsonl`);
          appendFileSync(
            transcript,
            `${JSON.stringify({
              type: "user",
              uuid: randomUUID(),
              sessionId: nativeId,
              message: { role: "user", content: "A newer task elsewhere" },
            })}\n`,
          );
        }
        await expect(owner.checkAfterQuit(id, evidence!)).resolves.toBe(false);
        await expect(
          owner.resumeAfterQuit(id, evidence!, randomUUID(), continuation),
        ).resolves.toBe("skipped");
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      },
    );

    it.each([false, true])(
      "admits fresh personal sends after a rejected cold quit continuation (scheduled report: %s)",
      async (withReport) => {
        const f = fixture({
          quitSettings: true,
          quitTranscript: "steered",
          changeHistoryDuringResume: true,
        });
        const { id, nativeId } = f.create();
        const turnId = randomUUID();
        const ready = f.nextState(
          id,
          (state) =>
            state.turnId === turnId &&
            typeof state.streamText === "string" &&
            state.streamText.includes("Quit fixture transcript ready"),
        );
        await expect(
          f.control(id, "send", { requestId: turnId, text: "hold result" }),
        ).resolves.toMatchObject({ accepted: true });
        await ready;
        const evidence = await f.owner.interruptForQuit(id, turnId);
        expect(evidence).toBeDefined();
        const owner = await f.reopen();
        const host = new ClaudeHostStateStore(f.root, owner.bootId);
        host.update(id, (state) => {
          state.revision += 32;
        });

        await expect(owner.checkAfterQuit(id, evidence!)).resolves.toBe(true);
        const before = await owner.live(id, true);
        const firstEvent = f.events.length;
        const quitRequestId = randomUUID();
        await expect(
          owner.resumeAfterQuit(id, evidence!, quitRequestId, continuation),
        ).resolves.toBe("skipped");
        expect(
          readControlReceipt(f.root, { requestId: quitRequestId, deviceId: "desktop-local" }),
        ).toMatchObject({
          found: true,
          status: "not-dispatched",
          ack: { error: "quit-continuation-stale" },
        });
        expect(f.runner(nativeId).hasWorker).toBe(false);
        const resumed = f.events.slice(firstEvent).filter(({ type }) => type === "state");
        expect(resumed.find(({ live }) => live.status === "starting")?.live.revision).toBe(
          before.revision,
        );
        const restored = await owner.live(id, true);
        expect(resumed.at(-1)?.live).toMatchObject({
          revision: restored.revision,
          status: "idle",
          turnId: before.turnId,
        });
        expect(Number(restored.revision)).toBeGreaterThan(
          Math.max(...resumed.slice(0, -1).map(({ live }) => Number(live.revision))),
        );
        const nativeUserIds = () =>
          f
            .frames()
            .filter((frame) => frame.type === "user")
            .map((frame) => frame.uuid);
        expect(nativeUserIds()).toEqual([turnId]);

        const expectedNativeIds = [turnId];
        if (withReport) {
          new LeadRegistry(f.root, owner.bootId).create({
            sessionId: id,
            deviceId: "desktop-local",
            scope: { ...LEAD_DEFAULTS, workspaceIds: ["workspace"], policies: [] },
            createdAt: new Date().toISOString(),
            paused: false,
            reason: null,
          });
          const reportId = randomUUID();
          owner.queueReport(id, "desktop-local", "Synthetic Worker report", reportId);
          const { sessions } = (await owner.request({
            operation: "schedule-list",
            sessionId: id,
          })) as { sessions: Array<{ revision: number; next: Record<string, unknown> }> };
          const { next, revision } = sessions[0]!;
          expect(next).toMatchObject({ kind: "report" });
          const scheduledRequestId = next.requestId as string;
          const permit = (await owner.request({
            operation: "schedule-prepare",
            sessionId: id,
            ...next,
            expectedRevision: revision,
            runtimeBootId: owner.bootId,
          })) as Record<string, unknown>;
          expect(permit).toMatchObject({ accepted: true });
          const reported = f.nextState(
            id,
            (state) => state.turnId === scheduledRequestId && state.lastOutcome === "succeeded",
          );
          await expect(
            owner.request({ ...permit, operation: "schedule-dispatch" }),
          ).resolves.toMatchObject({ accepted: true });
          await reported;
          expectedNativeIds.push(scheduledRequestId);
          expect(nativeUserIds()).toEqual(expectedNativeIds);
        }

        const requestId = randomUUID();
        const done = f.nextState(
          id,
          (state) => state.turnId === requestId && state.lastOutcome === "succeeded",
        );
        const request = {
          operation: "send",
          sessionId: id,
          requestId,
          deviceId: "desktop-local",
          runtimeBootId: owner.bootId,
          expectedRevision: (await owner.live(id, true)).revision,
          experimentalEnabled: true,
          text: "Synthetic personal message after quit refusal",
        };
        const sent = await owner.request(request);
        expect(sent).toMatchObject({
          accepted: true,
          controlOutcome: "accepted",
        });
        await done;
        await expect(owner.request(request)).resolves.toMatchObject({
          accepted: true,
          controlOutcome: "accepted",
        });
        expect(nativeUserIds()).toEqual([...expectedNativeIds, requestId]);
      },
    );

    it("rechecks history immediately before sending to the freshly started CLI", async () => {
      const f = fixture({ quitSettings: true, changeHistoryDuringResume: true });
      const { id, nativeId } = f.create();
      const turnId = await running(f, id);
      const evidence = await f.owner.interruptForQuit(id, turnId);
      expect(evidence).toBeDefined();
      const owner = await f.reopen();
      await expect(owner.checkAfterQuit(id, evidence!)).resolves.toBe(true);
      await expect(owner.resumeAfterQuit(id, evidence!, randomUUID(), continuation)).resolves.toBe(
        "skipped",
      );
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(f.runner(nativeId).hasWorker).toBe(false);
    });

    it.each([
      ["preflight", "host-settings", "refused"],
      ["preflight-recheck", "turn-id", "refused"],
      ["startup-owner", "external-owner", "refused"],
      ["startup-owner", "external-owner", "unavailable"],
      ["before-write", "model", "refused"],
      ["before-write", "transcript-size", "refused"],
    ] as const)(
      "records a refused quit at %s / %s (%s) without input or raw evidence",
      async (stage, check, outcome) => {
        const changedModel = "private-synthetic-model";
        const f = fixture({
          quitSettings: true,
          quitTranscript: "steered",
          changeHistoryDuringResume: check === "transcript-size",
          changedResumeModel: check === "model" ? changedModel : undefined,
        });
        const { id, nativeId } = f.create();
        const turnId = randomUUID();
        const ready = f.nextState(
          id,
          (state) =>
            state.turnId === turnId &&
            typeof state.streamText === "string" &&
            state.streamText.includes("Quit fixture transcript ready"),
        );
        await expect(
          f.control(id, "send", { requestId: turnId, text: "hold result" }),
        ).resolves.toMatchObject({
          accepted: true,
        });
        await ready;
        const evidence = await f.owner.interruptForQuit(id, turnId);
        expect(evidence).toBeDefined();
        const owner = await f.reopen();
        const requestId = randomUUID();
        const secret = "private-synthetic-continuation";
        const input = check === "turn-id" ? { ...evidence!, turnId: randomUUID() } : evidence!;
        if (check === "host-settings") {
          new ClaudeHostStateStore(f.root, owner.bootId).update(id, (state) => {
            state.settings = { ...state.settings, model: changedModel };
          });
        } else if (check === "external-owner") {
          const verify = ClaudeSessionOwnerProbe.prototype.check;
          vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(function (
            this: ClaudeSessionOwnerProbe,
            ...args
          ) {
            if (args[1] && f.frames().filter((frame) => frame.started).length > 1) {
              return outcome === "refused"
                ? Promise.resolve({ kind: "interactive", pid: 1, source: "ps" })
                : Promise.reject(new Error(codes.claudeOwnerCheckUnavailable));
            }
            return verify.apply(this, args);
          });
        }
        const diagnostics = startLocalRuntimeDiagnostics(f.root);
        try {
          await expect(owner.resumeAfterQuit(id, input, requestId, secret)).resolves.toBe(
            "skipped",
          );
        } finally {
          await diagnostics.close();
        }
        const trace = readFileSync(localRuntimeTracePaths(f.root)[0]!, "utf8");
        const rows = trace
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(rows.filter((row) => row.kind === "claude-quit-validation")).toEqual([
          {
            v: 1,
            at: expect.any(Number),
            kind: "claude-quit-validation",
            stage,
            check,
            outcome,
            requestFingerprint: controlRequestFingerprint(requestId),
          },
        ]);
        expect(trace).not.toContain(secret);
        expect(trace).not.toContain(changedModel);
        expect(trace).not.toContain(f.root);
        expect(trace).not.toContain(nativeId);
        expect(trace).not.toContain(turnId);
        expect(trace).not.toContain(requestId);
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
        if (stage === "startup-owner" || stage === "before-write") {
          expect(
            readControlReceipt(f.root, { requestId, deviceId: "desktop-local" }),
          ).toMatchObject({
            status: "not-dispatched",
            ack: { error: "quit-continuation-stale" },
          });
        }
      },
    );
  },
);

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "managed Claude Worker restart",
  () => {
    it("records a delegated send as not dispatched without starting a signed-out runner", async () => {
      const f = fixture();
      const { id } = f.create();
      f.loggedIn.mockReturnValue(false);
      const requestId = randomUUID();

      await expect(
        f.control(id, "send", claudeWorkerControlInput({ operation: "send", requestId })),
      ).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: codes.accountUnavailable,
      });
      expect(f.frames()).toEqual([]);
      expect(f.loggedIn).toHaveBeenCalledOnce();
      expect(new ClaudeHostStateStore(f.root, f.owner.bootId).peek(id)).toMatchObject({
        paused: true,
        reason: "claude-auth-failed",
      });
    });

    it("reconciles a cold Worker during catch-up and sends only the next delegation", async () => {
      const f = fixture();
      const { id, nativeId } = f.create();
      const deviceId = "agentkib-local-owner";
      const workspaceId = "workspace";
      const leadId = "fixture-project-agent";
      const provider = new ClaudeSessionProvider(
        f.owner,
        {
          sessionOperations: new Map(),
          claimsExecution: () => false,
        } as unknown as ClaudeBridge,
        (_value, result) => result,
        () => {},
      );
      const native = vi.spyOn(provider, "native");
      const control = vi.fn((value: Record<string, unknown>) => provider.native(value));
      const orchestration = new OrchestrationService(
        f.root,
        f.owner.bootId,
        {
          control,
          live: (sessionId) => f.owner.live(sessionId, true),
          observe: (sessionId) => provider.observeWorker(sessionId, () => null),
          events: async () => [],
          session: (sessionId) =>
            sessionId === id || sessionId === leadId
              ? { agent: "claude-code", workspaceId, title: null }
              : null,
          projectAgentRole: async (sessionId) => ({
            executionSide: "agentkib",
            reason: sessionId === id ? await f.owner.projectAgentControlRefusal(id) : undefined,
          }),
          workspaces: () => [{ id: workspaceId, name: "Synthetic workspace" }],
        },
        (sessionId) => sessionId === leadId,
      );
      cleanups.push(() => orchestration.close());
      await orchestration.assignWorkers({
        sessionId: leadId,
        deviceId,
        workspaceId,
        workers: [id],
      });
      const previous = randomUUID();
      claimManagedCommand(f.root, previous, id, "a".repeat(64), deviceId, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId,
        runtimeBootId: randomUUID(),
      });
      dispatchManagedCommand(f.root, previous);
      const file = path.join(f.root, "claude-managed", `${id}.json`);
      const record = JSON.parse(readFileSync(file, "utf8")) as {
        snapshot: Record<string, unknown>;
      };
      record.snapshot = {
        ...record.snapshot,
        status: "outcome-unknown",
        sendEnabled: false,
        turnId: previous,
        turnOrigin: "host",
      };
      writeFileSync(file, JSON.stringify(record));

      await orchestration.catchUp();
      expect(native).toHaveBeenCalledExactlyOnceWith({ operation: "live", sessionId: id });
      expect(control).not.toHaveBeenCalled();
      expect(f.frames()).toEqual([]);
      expect(readControlReceipt(f.root, { requestId: previous, deviceId })).toMatchObject({
        status: "unknown",
        ack: null,
      });
      await orchestration.catchUp();
      expect(native).toHaveBeenCalledTimes(2);

      const next = await orchestration.call(leadId, "worker_send", {
        worker: "worker-1",
        text: "New assignment",
      });
      expect(JSON.parse(next.text)).toMatchObject({ accepted: true });
      expect(control).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          operation: "send",
          sessionId: id,
          requestId: expect.any(String),
          text: "New assignment",
        }),
        undefined,
        undefined,
        expect.any(Function),
      );
      expect(control.mock.calls[0]?.[0].requestId).not.toBe(previous);
      expect(readControlReceipt(f.root, { requestId: previous, deviceId })).toMatchObject({
        status: "unknown",
        ack: { controlOutcome: "unknown" },
      });
      const transcript = path.join(f.root, "home", ".claude", `${nativeId}.jsonl`);
      const readOriginal = () =>
        f.owner.receipt(readControlReceipt(f.root, { requestId: previous, deviceId }), deviceId);
      const append = (row: Record<string, unknown>) =>
        appendFileSync(transcript, JSON.stringify({ sessionId: nativeId, ...row }) + "\n");
      const message = { role: "user", content: "Already delivered input" };
      append({ type: "user", uuid: randomUUID(), message });
      await expect(readOriginal()).resolves.toMatchObject({ status: "unknown" });
      append({ type: "user", uuid: previous, message });
      append({
        type: "assistant",
        uuid: randomUUID(),
        parentUuid: previous,
        message: { role: "assistant", content: [{ type: "text", text: "Already answered" }] },
      });
      await expect(readOriginal()).resolves.toMatchObject({
        status: "unknown",
        requestId: previous,
        ack: { recovery: "orphaned-claude-command" },
      });
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).not.toContain(previous);
    });

    async function restartRequest(owner: ClaudeManagedReadOwner, sessionId: string) {
      const live = await owner.live(sessionId, true);
      return {
        sessionId,
        workspaceId: "workspace",
        deviceId: "agentkib-local-owner",
        requestId: randomUUID(),
        runtimeBootId: owner.bootId,
        expectedRevision: Number(live.revision),
        turnId: typeof live.turnId === "string" && live.turnId ? live.turnId : null,
        experimentalEnabled: true,
      } satisfies WorkerRestartRequest;
    }

    it("retires a running Worker, preserving its transcript, pending queue and resume identity", async () => {
      const f = fixture();
      const { id, nativeId } = f.create();
      expect(await f.control(id, "send", { text: "hold result" })).toMatchObject({
        accepted: true,
      });
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("running");
      expect(await f.control(id, "queue-add", { text: "keep me waiting" })).toMatchObject({
        accepted: true,
      });
      const queue = () => f.owner.request({ operation: "queue-list", sessionId: id });
      const waiting = await queue();
      expect(waiting).toMatchObject({
        data: [{ status: "pending", input: [{ type: "text", text: "keep me waiting" }] }],
      });
      const transcript = path.join(f.root, "home", ".claude", `${nativeId}.jsonl`);
      await expect.poll(() => existsSync(transcript)).toBe(true);
      const history = readFileSync(transcript, "utf8");
      const runner = f.runner(nativeId);
      const restart = await restartRequest(f.owner, id);
      const beforeDispatch = vi.fn();
      const source = vi.fn();
      const result = await f.owner.restartWorker(restart, beforeDispatch, source);
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(runner.hasWorker).toBe(false);
      expect(await queue()).toMatchObject({ data: (waiting as { data: unknown }).data });
      expect(readFileSync(transcript, "utf8")).toBe(history);
      expect(
        readControlReceipt(f.root, {
          requestId: restart.requestId,
          deviceId: restart.deviceId,
        }),
      ).toMatchObject({ status: "accepted", operation: "worker-restart" });

      await f.dispatch(id);
      expect(f.runner(nativeId)).not.toBe(runner);
      expect(
        f
          .frames()
          .filter((frame) => frame.started)
          .at(-1),
      ).toMatchObject({
        args: expect.arrayContaining([`--resume=${nativeId}`]),
      });
      expect(readFileSync(transcript, "utf8").startsWith(history)).toBe(true);
      expect(await f.owner.restartWorker(restart, beforeDispatch, source)).toEqual(result);
      expect(beforeDispatch).toHaveBeenCalledTimes(1);
    });

    it("refuses a Worker with an external owner", async () => {
      const f = fixture();
      const { id, nativeId } = f.create();
      await f.dispatch(id);
      const restart = await restartRequest(f.owner, id);
      const runner = f.runner(nativeId);
      await f.startExternal(nativeId);
      const beforeDispatch = vi.fn();
      expect(await f.owner.restartWorker(restart, beforeDispatch, vi.fn())).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "worker-restart-user-only",
      });
      expect(runner.hasWorker).toBe(true);
      expect(beforeDispatch).not.toHaveBeenCalled();
    });

    it("keeps a terminal execution claim out of the managed restart path", async () => {
      const f = fixture();
      const { id, nativeId } = f.create();
      await f.dispatch(id);
      const provider = new ClaudeSessionProvider(
        f.owner,
        {
          sessionOperations: new Map(),
          claimsExecution: (sessionId: string) => sessionId === id,
        } as unknown as ClaudeBridge,
        (_value, result) => result,
        () => {},
      );
      const beforeDispatch = vi.fn();
      expect(
        await provider.restartWorker(await restartRequest(f.owner, id), beforeDispatch, vi.fn()),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "worker-restart-user-only",
      });
      expect(f.runner(nativeId).hasWorker).toBe(true);
      expect(beforeDispatch).not.toHaveBeenCalled();
    });

    it("does not terminate when the dispatch-time permission check fails", async () => {
      const f = fixture();
      const { id, nativeId } = f.create();
      await f.dispatch(id);
      const restart = await restartRequest(f.owner, id);
      expect(
        await f.owner.restartWorker(
          restart,
          () => {
            throw new Error("delegation-paused");
          },
          vi.fn(),
        ),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "delegation-paused",
      });
      expect(f.runner(nativeId).hasWorker).toBe(true);
    });

    it("replays a lost restart confirmation without dispatching twice", async () => {
      const f = fixture();
      const { id, nativeId } = f.create();
      await f.dispatch(id);
      const restart = await restartRequest(f.owner, id);
      const runner = f.runner(nativeId);
      const nativeRestart = vi
        .spyOn(runner, "restartForDelegation")
        .mockImplementationOnce(async (_revision, dispatch) => {
          dispatch();
          throw new Error("lost cleanup confirmation");
        });
      const beforeDispatch = vi.fn();
      const source = vi.fn();
      expect(await f.owner.restartWorker(restart, beforeDispatch, source)).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
        reason: "control-outcome-unconfirmed",
      });
      expect(await f.owner.restartWorker(restart, beforeDispatch, source)).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
        reason: "control-outcome-unconfirmed",
      });
      expect(
        await f.owner.restartWorker(
          { ...restart, requestId: randomUUID() },
          beforeDispatch,
          source,
        ),
      ).toMatchObject({ accepted: false, controlOutcome: "unknown" });
      expect(nativeRestart).toHaveBeenCalledTimes(1);
      expect(beforeDispatch).toHaveBeenCalledTimes(1);
    });
  },
);

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "Claude automatic continuation ownership boundaries (offline CLI)",
  () => {
    it.each([undefined, "", "   "])(
      "keeps default configuration semantics for a resume request when the override is %j",
      async (override) => {
        const host = fixture();
        host.owner.environment.CLAUDE_CONFIG_DIR = override;
        const { id, nativeId } = host.create();
        const before = readFileSync(path.join(host.root, "claude-managed", `${id}.json`), "utf8");
        const probe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
        const command = await host.owner.request({ operation: "resume-command", sessionId: id });
        expect(command).toMatchObject({ available: true, runOn: "host", shell: "posix" });
        expect((command as { command: string }).command).toContain(`claude --resume '${nativeId}'`);
        expect((command as { command: string }).command).not.toContain("CLAUDE_CONFIG_DIR");
        expect(readFileSync(path.join(host.root, "claude-managed", `${id}.json`), "utf8")).toBe(
          before,
        );
        expect(host.frames()).toEqual([]);
        expect(probe).not.toHaveBeenCalled();
      },
    );

    it("reads a verified host resume command without checking owners, starting a CLI, or writing metadata", async () => {
      const host = fixture();
      const { id, nativeId } = host.create();
      const before = readFileSync(path.join(host.root, "claude-managed", `${id}.json`), "utf8");
      const probe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
      const command = await host.owner.request({ operation: "resume-command", sessionId: id });
      expect(command).toMatchObject({ available: true, runOn: "host", shell: "posix" });
      expect((command as { command: string }).command).toContain(`claude --resume '${nativeId}'`);
      expect((command as { command: string }).command).toContain("CLAUDE_CONFIG_DIR=");
      expect(readFileSync(path.join(host.root, "claude-managed", `${id}.json`), "utf8")).toBe(
        before,
      );
      expect(host.frames()).toEqual([]);
      expect(probe).not.toHaveBeenCalled();
    });
    it("exposes only a verified transcript source in details after the first native transcript exists", async () => {
      const host = fixture();
      const { id, nativeId } = host.create();
      expect(await host.owner.request({ operation: "context", sessionId: id })).toMatchObject({
        sourceFile: null,
      });
      expect(host.frames()).toEqual([]);
      await host.dispatch(id);
      const frames = host.frames();
      const context = (await host.owner.request({ operation: "context", sessionId: id })) as {
        sourceFile: string;
      };
      expect(path.basename(context.sourceFile)).toBe(`${nativeId}.jsonl`);
      expect(path.relative(host.root, context.sourceFile).startsWith("..")).toBe(false);
      expect(readFileSync(context.sourceFile, "utf8")).toContain(nativeId);
      expect(host.frames()).toEqual(frames);

      // A missing optional source must not make the pre-existing workspace context unavailable.
      rmSync(context.sourceFile);
      vi.spyOn(host.owner.sessions, "verifiedClaudeControlTarget").mockImplementationOnce(() => {
        throw new Error("unverified-session-identity");
      });
      expect(await host.owner.request({ operation: "context", sessionId: id })).toMatchObject({
        available: true,
        cwd: path.join(host.root, "workspace"),
        sourceFile: null,
      });
      expect(host.frames()).toEqual(frames);
    });
    it("rechecks an external writer before restarting a retained retired runner", async () => {
      const f = fixture();
      const session = f.create();
      await f.dispatch(session.id);
      const retained = f.runner(session.nativeId);
      await expect(retained.retireIfInactive()).resolves.toBe(true);
      expect(retained.hasWorker).toBe(false);
      const before = f.frames();
      const external = await f.startExternal(session.nativeId);

      const rejected = await rejectedControl(f.control(session.id));

      expect(rejected).toMatchObject({ accepted: false });
      expect(JSON.stringify(rejected)).toMatch(/claude-owner-busy|active in an external process/);
      expect(retained.hasWorker).toBe(false);
      expect(f.frames().filter((frame) => frame.started)).toHaveLength(
        before.filter((frame) => frame.started).length,
      );
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(
        before.filter((frame) => frame.type === "user").length,
      );

      await stop(external);
      await f.dispatch(session.id);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(2);
    });

    it.each(["send", "prepare"] as const)(
      "rejects an unconfirmed native alias before a retained runner restarts for %s",
      async (operation) => {
        const f = fixture();
        const session = f.create();
        await f.dispatch(session.id);
        const retained = f.runner(session.nativeId);
        await expect(retained.retireIfInactive()).resolves.toBe(true);
        const before = f.frames();
        const directory = path.join(f.root, "claude-managed");
        const alias = JSON.parse(readFileSync(path.join(directory, `${session.id}.json`), "utf8"));
        alias.id = randomUUID();
        alias.snapshot = {
          ...alias.snapshot,
          status: "outcome-unknown",
          sendEnabled: false,
          reason: "Claude process cleanup unconfirmed",
        };
        writeFileSync(path.join(directory, `${alias.id}.json`), JSON.stringify(alias), {
          mode: 0o600,
        });

        const executable = path.join(f.root, "bin", "claude");
        await expect(
          operation === "send"
            ? retained.send(
                executable,
                "must remain undispatched",
                randomUUID(),
                retained.snapshot().revision,
              )
            : retained.prepare(executable),
        ).rejects.toThrow("control-outcome-unconfirmed");
        expect(retained.hasWorker).toBe(false);
        expect(retained.snapshot()).toMatchObject({ status: "idle" });
        expect(f.frames()).toEqual(before);
      },
    );

    it("also rejects external ownership before the first worker starts", async () => {
      const f = fixture();
      const session = f.create();
      await f.startExternal(session.nativeId);

      const rejected = await rejectedControl(f.control(session.id));

      expect(rejected).toMatchObject({ accepted: false });
      expect(JSON.stringify(rejected)).toMatch(/claude-owner-busy|active in an external process/);
      expect(f.frames()).toEqual([]);
    });

    it.each(["interactive", "background"] as const)(
      "rejects a registered %s owner with no resume arguments before restarting",
      async (kind) => {
        const f = fixture();
        const session = f.create();
        await f.dispatch(session.id);
        const retained = f.runner(session.nativeId);
        await expect(retained.retireIfInactive()).resolves.toBe(true);
        const before = f.frames();
        await f.startExternal(session.nativeId, kind);

        const rejected = await rejectedControl(f.control(session.id));

        expect(rejected).toMatchObject({ accepted: false });
        expect(JSON.stringify(rejected)).toContain(
          kind === "background" ? "claude-background-session-running" : "claude-owner-busy",
        );
        expect(retained.hasWorker).toBe(false);
        expect(f.frames()).toEqual(before);
      },
    );

    it.each(["prepare", "dispatch"])(
      "checks login once per permit across schedule %s",
      async (when) => {
        const f = fixture();
        const { id } = f.create();
        await f.control(id, "queue-add", { text: "Keep the queued message" });
        const { sessions } = (await f.owner.request({
          operation: "schedule-list",
          sessionId: id,
        })) as { sessions: Array<{ next: Record<string, unknown>; revision: number }> };
        const { next, revision } = sessions[0]!;
        const prepare = () =>
          f.owner.request({
            operation: "schedule-prepare",
            sessionId: id,
            ...next,
            runtimeBootId: f.owner.bootId,
            expectedRevision: revision,
          });
        if (when === "prepare") {
          f.loggedIn.mockReturnValue(false);
          await expect(prepare()).rejects.toThrow(codes.accountUnavailable);
          expect(f.frames()).toEqual([]);
          expect(new ClaudeHostStateStore(f.root, f.owner.bootId).peek(id)).toMatchObject({
            paused: true,
            reason: "claude-auth-failed",
            work: [{ id: next.itemId, status: "pending", input: "Keep the queued message" }],
          });
        } else {
          const {
            accepted: _accepted,
            expiresAt: _expiresAt,
            ...permit
          } = (await prepare()) as Record<string, unknown>;
          expect(permit.permitId).toEqual(expect.any(String));
          expect(f.loggedIn).toHaveBeenCalledTimes(1);
          f.loggedIn.mockReturnValue(false);
          const dispatch = () => f.owner.request({ operation: "schedule-dispatch", ...permit });
          await expect(dispatch()).resolves.toMatchObject({ accepted: true });
          await expect(dispatch()).rejects.toThrow("schedule-permit-unavailable");
          await expect
            .poll(() => f.frames().filter((frame) => frame.type === "user"))
            .toEqual([
              expect.objectContaining({
                message: expect.objectContaining({ content: "Keep the queued message" }),
              }),
            ]);
        }
        expect(f.loggedIn).toHaveBeenCalledTimes(1);
      },
    );

    it("checks ownership again when a queued message prepares a retired runner", async () => {
      const f = fixture();
      const session = f.create();
      await f.dispatch(session.id);
      await f.control(session.id, "queue-add", { text: "queued continuation" });
      const schedule = (await f.owner.request({
        operation: "schedule-list",
        sessionId: session.id,
      })) as {
        sessions: Array<{
          next: { itemId: string; requestId: string; deviceId: string } | null;
        }>;
      };
      const next = schedule.sessions[0]!.next!;
      expect(next.deviceId).toBe("agentkib-local-owner");
      await f.control(session.id, "queue-pause");
      const retained = f.runner(session.nativeId);
      await expect(retained.retireIfInactive()).resolves.toBe(true);
      const before = f.frames();
      const external = await f.startExternal(session.nativeId);
      const resume = () => f.control(session.id, "queue-resume");
      const prepare = async () => {
        const live = await f.owner.live(session.id, true);
        return f.owner.request({
          operation: "schedule-prepare",
          sessionId: session.id,
          ...next,
          runtimeBootId: f.owner.bootId,
          expectedRevision: live.revision,
        });
      };

      const rejected = await rejectedControl(
        (async () => {
          await resume();
          return prepare();
        })(),
      );

      expect(rejected).toMatchObject({ accepted: false });
      expect(JSON.stringify(rejected)).toMatch(/claude-owner-busy|active in an external process/);
      expect(retained.hasWorker).toBe(false);
      expect(f.frames()).toEqual(before);

      await stop(external);
      await expect(resume()).resolves.toMatchObject({ accepted: true });
      const permit = (await prepare()) as Record<string, unknown>;
      expect(permit).toMatchObject({ accepted: true, deviceId: "agentkib-local-owner" });
      const { accepted: _accepted, expiresAt: _expiresAt, ...request } = permit;
      await expect(
        f.owner.request({ operation: "schedule-dispatch", ...request }),
      ).resolves.toMatchObject({ accepted: true });
      await expect.poll(() => f.frames().filter((frame) => frame.type === "user")).toHaveLength(2);
    });

    it("defaults to ten idle minutes and restarts automatically after the worker ends", async () => {
      const clock = Date.now.bind(Date);
      let offset = 0;
      vi.spyOn(Date, "now").mockImplementation(() => clock() + offset);
      let observed = true;
      const f = fixture({ maintenanceIntervalMs: 10, isSessionObserved: () => observed });
      const session = f.create();
      await f.dispatch(session.id);
      const retained = f.runner(session.nativeId);

      offset = 590_000;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(retained.hasWorker).toBe(true);

      offset = 600_001;
      await expect.poll(() => retained.hasWorker).toBe(false);
      expect(await f.owner.live(session.id, true)).toMatchObject({
        sendEnabled: true,
        executionLocation: null,
        continuationNotice: "background-ended",
      });
      const frames = f.frames();
      for (let i = 0; i < 3; i++) await f.owner.settingsState(session.id);
      expect(retained.hasWorker).toBe(false);
      expect(f.frames()).toEqual(frames);
      observed = false;
      expect(await f.owner.live(session.id, true)).toMatchObject({ continuationNotice: null });
      observed = true;
      f.owner.observeSession(session.id);
      expect(await f.owner.live(session.id, true)).toMatchObject({
        executionLocation: null,
        continuationNotice: null,
      });
      await f.dispatch(session.id);
      expect(f.frames().filter((frame) => frame.started)).toHaveLength(2);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(2);
    });

    it("honors a configured idle timeout", async () => {
      const f = fixture({ idleTimeoutMs: 40, maintenanceIntervalMs: 10 });
      const session = f.create();
      await f.dispatch(session.id);

      await expect.poll(() => f.runner(session.nativeId).hasWorker).toBe(false);
      expect(f.frames().filter((frame) => frame.started)).toHaveLength(1);
    });

    it("does not treat an unobserved background session as a subscriber leaving", async () => {
      const f = fixture({
        idleTimeoutMs: 60_000,
        maintenanceIntervalMs: 10,
        isSessionObserved: () => false,
      });
      const session = f.create();
      await f.dispatch(session.id);

      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(f.runner(session.nativeId).hasWorker).toBe(true);
    });

    it("keeps the worker while any subscriber remains and ends after the last one leaves", async () => {
      let subscribers = 2;
      const f = fixture({
        idleTimeoutMs: 60_000,
        maintenanceIntervalMs: 10,
        isSessionObserved: () => subscribers > 0,
      });
      const session = f.create();
      await f.dispatch(session.id);
      const retained = f.runner(session.nativeId);
      subscribers = 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(retained.hasWorker).toBe(true);

      subscribers = 0;

      await expect.poll(() => retained.hasWorker).toBe(false);
      expect(await f.owner.live(session.id, true)).toMatchObject({ sendEnabled: true });
    });

    it("preserves a running turn after leaving and ends the worker only after completion", async () => {
      let observed = true;
      const f = fixture({
        idleTimeoutMs: 30,
        maintenanceIntervalMs: 10,
        isSessionObserved: () => observed,
      });
      const session = f.create();
      await expect(f.control(session.id, "send", { text: "hold result" })).resolves.toMatchObject({
        accepted: true,
      });
      await expect.poll(async () => (await f.owner.live(session.id, true)).status).toBe("running");
      const retained = f.runner(session.nativeId);
      observed = false;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(retained.hasWorker).toBe(true);
      expect(await f.owner.live(session.id, true)).toMatchObject({ status: "running" });

      writeFileSync(f.resultGate, "complete");

      await expect.poll(() => retained.hasWorker).toBe(false);
      expect(await f.owner.live(session.id, true)).toMatchObject({
        status: "idle",
        sendEnabled: true,
      });
    });

    it("stops its running worker when an external owner appears and exposes a conflict", async () => {
      const probe = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
        .mockResolvedValue({ kind: "idle" });
      const f = fixture({ maintenanceIntervalMs: 10 });
      const session = f.create();
      await expect(f.control(session.id, "send", { text: "hold result" })).resolves.toMatchObject({
        accepted: true,
      });
      await expect.poll(async () => (await f.owner.live(session.id, true)).status).toBe("running");
      const retained = f.runner(session.nativeId);
      const workerPid = retained.processId;
      probe.mockResolvedValue({ kind: "interactive", pid: process.pid, source: "registry" });

      await expect.poll(() => retained.hasWorker).toBe(false);

      const live = await f.owner.live(session.id, true);
      expect(live).toMatchObject({ sendEnabled: false, executionLocation: "external" });
      expect(JSON.stringify(live)).toContain("owner-opened-elsewhere");
      expect(probe).toHaveBeenCalledWith(session.nativeId, workerPid, expect.anything());
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });

    it("keeps a running source worker while a registered fork writes its child session", async () => {
      const probe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
      const f = fixture({ maintenanceIntervalMs: 10, registerWorkers: true });
      const source = f.create();
      await f.dispatch(source.id);
      const retained = f.runner(source.nativeId);
      await expect(f.control(source.id, "send", { text: "hold result" })).resolves.toMatchObject({
        accepted: true,
      });
      await expect.poll(async () => (await f.owner.live(source.id, true)).status).toBe("running");
      const child = f.create();
      const file = path.join(f.root, "claude-managed", `${child.id}.json`);
      const record = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(
        file,
        JSON.stringify({
          ...record,
          forkSourceNativeId: source.nativeId,
          forkCutoff: randomUUID(),
        }),
        { mode: 0o600 },
      );

      await f.dispatch(child.id);
      const childRunner = f.runner(child.nativeId);
      const sourcePid = retained.processId;
      const maintenanceCalls = () =>
        probe.mock.calls.filter(
          ([nativeId, pid]) => nativeId === source.nativeId && pid === sourcePid,
        ).length;
      const before = maintenanceCalls();
      await expect.poll(() => !retained.hasWorker || maintenanceCalls() > before + 1).toBe(true);

      expect(retained.hasWorker).toBe(true);
      expect(childRunner.hasWorker).toBe(true);
      expect(await f.owner.live(source.id, true)).toMatchObject({
        status: "running",
        executionLocation: "agentkib",
        continuationNotice: null,
      });
      expect(f.frames().filter((frame) => frame.started)).toHaveLength(2);
      expect(f.frames().filter((frame) => frame.started)[1]!.args).toEqual(
        expect.arrayContaining([
          `--resume=${source.nativeId}`,
          "--fork-session",
          `--session-id=${child.nativeId}`,
        ]),
      );
      writeFileSync(f.resultGate, "complete");
      await expect.poll(async () => (await f.owner.live(source.id, true)).status).toBe("idle");
    });

    it("keeps its own worker when a launcher shim runs the registered CLI as a child", async () => {
      const probe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
      const f = fixture({ maintenanceIntervalMs: 10, registerWorkers: true, shim: true });
      const session = f.create();
      await f.dispatch(session.id);
      const retained = f.runner(session.nativeId);
      const shimPid = retained.processId;
      const started = f.frames().find((frame) => frame.started);
      // The CLI child registers its own PID, not the one AgentKib spawned.
      expect(started).toMatchObject({ ppid: shimPid });
      expect(started!.pid).not.toBe(shimPid);
      const maintenanceCalls = () =>
        probe.mock.calls.filter(
          ([nativeId, pid, share]) => nativeId === session.nativeId && pid === shimPid && !!share,
        ).length;
      const before = maintenanceCalls();
      await expect.poll(() => !retained.hasWorker || maintenanceCalls() > before + 2).toBe(true);

      expect(retained.hasWorker).toBe(true);
      expect(await f.owner.live(session.id, true)).toMatchObject({
        status: "idle",
        executionLocation: "agentkib",
        continuationNotice: null,
      });

      // A process outside the worker's group is still an external owner.
      await f.startExternal(session.nativeId);
      await expect.poll(() => retained.hasWorker).toBe(false);
      expect(JSON.stringify(await f.owner.live(session.id, true))).toContain(
        "owner-opened-elsewhere",
      );
    });

    it("evaluates every live worker against one ownership observation per maintenance tick", async () => {
      const check = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
      const observe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "observe");
      const f = fixture({ maintenanceIntervalMs: 10 });
      const first = f.create();
      const second = f.create();
      // Keep the first worker running while the other worker is idle.
      await expect(f.control(first.id, "send", { text: "hold result" })).resolves.toMatchObject({
        accepted: true,
      });
      await expect.poll(async () => (await f.owner.live(first.id, true)).status).toBe("running");
      await f.dispatch(second.id);
      const workers = new Map([
        [first.nativeId, f.runner(first.nativeId)],
        [second.nativeId, f.runner(second.nativeId)],
      ]);
      const ticks = () => {
        const shares = new Map<ClaudeOwnerObservationShare, string[]>();
        for (const [nativeId, pid, share] of check.mock.calls)
          if (share && workers.get(nativeId)?.processId === pid)
            shares.set(share, [...(shares.get(share) ?? []), nativeId]);
        return [...shares];
      };
      await expect
        .poll(() => ticks().filter(([, nativeIds]) => nativeIds.length === 2).length)
        .toBeGreaterThan(2);

      const observations = ticks().map(([share, nativeIds]) => {
        // Each worker is evaluated once per tick, against the tick's single observation.
        expect(new Set(nativeIds).size).toBe(nativeIds.length);
        expect(share.current).toBeDefined();
        return share.current;
      });
      expect(new Set(observations).size).toBe(observations.length);
      const started = observe.mock.results.map(({ value }) => value);
      expect(observations.every((observation) => started.includes(observation))).toBe(true);
      expect([...workers.values()].every((worker) => worker.hasWorker)).toBe(true);
      writeFileSync(f.resultGate, "complete");
    });

    it("checks every restart rather than retaining a prior idle ownership result", async () => {
      const f = fixture();
      const session = f.create();
      await f.dispatch(session.id);
      for (let cycle = 0; cycle < 2; cycle++) {
        const retained = f.runner(session.nativeId);
        await expect(retained.retireIfInactive()).resolves.toBe(true);
        const before = f.frames();
        const external = await f.startExternal(session.nativeId);

        const rejected = await rejectedControl(f.control(session.id));

        expect(rejected).toMatchObject({ accepted: false });
        expect(JSON.stringify(rejected)).toMatch(/claude-owner-busy|active in an external process/);
        expect(retained.hasWorker).toBe(false);
        expect(f.frames()).toEqual(before);
        await stop(external);
        await f.dispatch(session.id);
      }
      expect(f.frames().filter((frame) => frame.started)).toHaveLength(3);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(3);
    }, 15_000);

    it("rechecks ownership at the actual startup boundary after a successful send preflight", async () => {
      let externalAppeared = false;
      const originalSend = ClaudeManagedRunnerProcess.prototype.send;
      vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(async () =>
        externalAppeared
          ? { kind: "interactive", pid: process.pid, source: "agents" }
          : { kind: "idle" },
      );
      const f = fixture();
      const session = f.create();
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementation(function (...args) {
        externalAppeared = true;
        return originalSend.apply(this, args);
      });

      const rejected = await rejectedControl(f.control(session.id));

      expect(rejected).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(JSON.stringify(rejected)).toContain("claude-owner-busy");
      expect(f.frames()).toEqual([]);
      expect(f.runner(session.nativeId).hasWorker).toBe(false);
    });

    it("does not restart a retired worker when the external ownership check is unavailable", async () => {
      const probe = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
        .mockResolvedValue({ kind: "idle" });
      const f = fixture();
      const session = f.create();
      await f.dispatch(session.id);
      const retained = f.runner(session.nativeId);
      await expect(retained.retireIfInactive()).resolves.toBe(true);
      const before = f.frames();
      probe.mockRejectedValue(new Error("claude-owner-check-unavailable"));

      const rejected = await rejectedControl(f.control(session.id));

      expect(rejected).toMatchObject({ accepted: false });
      expect(JSON.stringify(rejected)).toContain("claude-owner-check-unavailable");
      expect(retained.hasWorker).toBe(false);
      expect(f.frames()).toEqual(before);
    });

    it("replays an accepted send before adoption after release, even when an external owner is now active", async () => {
      const f = fixture();
      const session = f.create();
      const live = await f.owner.live(session.id, true);
      const originalRequest = {
        operation: "send",
        sessionId: session.id,
        requestId: randomUUID(),
        deviceId: "agentkib-local-owner",
        runtimeBootId: f.owner.bootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "original accepted message",
      };
      const receipt = await f.owner.request(originalRequest);
      expect(receipt).toMatchObject({ accepted: true });
      await expect.poll(async () => (await f.owner.live(session.id, true)).status).toBe("idle");
      const beforeRelease = await f.owner.live(session.id, true);
      await expect(
        f.owner.request({
          operation: "release",
          sessionId: session.id,
          requestId: randomUUID(),
          deviceId: "agentkib-local-owner",
          runtimeBootId: f.owner.bootId,
          expectedRevision: beforeRelease.revision,
        }),
      ).resolves.toMatchObject({ accepted: true });
      const external = await f.startExternal(session.nativeId);
      const before = f.frames();

      await expect(f.owner.request(originalRequest)).resolves.toEqual(receipt);

      expect(f.frames()).toEqual(before);
      expect(
        JSON.parse(readFileSync(path.join(f.root, "claude-managed", `${session.id}.json`), "utf8")),
      ).toMatchObject({ released: true });
      await expect(
        f.owner.request({ ...originalRequest, text: "different input" }),
      ).rejects.toThrow("request-id-reused-with-different-input");
      const newSend = await rejectedControl(f.control(session.id));
      expect(newSend).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(JSON.stringify(newSend)).toContain("claude-owner-busy");
      expect(f.frames()).toEqual(before);

      await stop(external);
      await f.dispatch(session.id);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(2);
    });

    it("starts a ninth worker while the earlier workers are still running", async () => {
      const f = fixture();
      const finish = deferred();
      cleanups.push(() => finish.resolve());
      const workers = new Set<ClaudeManagedRunnerProcess>();
      const sessions = Array.from({ length: 9 }, () => f.create());
      const started = sessions.map(() => deferred());
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "hasWorker", "get").mockImplementation(
        function () {
          return workers.has(this);
        },
      );
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementation(
        async function (_executable, _content, turnId) {
          workers.add(this);
          this.state.status = "running";
          this.state.turnId = turnId;
          started[workers.size - 1]!.resolve();
          try {
            await finish.promise;
          } finally {
            this.state.status = "idle";
            this.state.turnId = "";
            workers.delete(this);
          }
        },
      );
      const pending: Promise<unknown>[] = [];
      for (const [index, session] of sessions.entries()) {
        const result = rejectedControl(f.control(session.id));
        pending.push(result);
        await expect(
          Promise.race([started[index]!.promise.then(() => "started"), result]),
        ).resolves.toBe("started");
      }
      expect([...f.owner.runningSessionIds()]).toEqual(sessions.map(({ id }) => id));
      finish.resolve();
      expect(await Promise.all(pending)).toEqual(
        sessions.map(() => expect.objectContaining({ accepted: true })),
      );
      expect([...f.owner.runningSessionIds()]).toEqual([]);
    });

    it("stops immediately and does not steer after detecting an external owner during a running turn", async () => {
      const probe = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
        .mockResolvedValue({ kind: "idle" });
      // A one-minute tick makes this assert the control path's immediate handling, rather than
      // succeeding because a later maintenance check eventually notices the same conflict.
      const f = fixture({ maintenanceIntervalMs: 60_000 });
      const session = f.create();
      await expect(f.control(session.id, "send", { text: "hold result" })).resolves.toMatchObject({
        accepted: true,
      });
      await expect.poll(async () => (await f.owner.live(session.id, true)).status).toBe("running");
      const retained = f.runner(session.nativeId);
      const before = await f.owner.live(session.id, true);
      probe.mockResolvedValue({ kind: "interactive", pid: process.pid, source: "registry" });
      const clock = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => clock() + 61_000);
      const busyCapabilities = await f.owner.capabilities(session.id, true);
      expect(retained.hasWorker).toBe(true);

      const rejected = await rejectedControl(
        f.control(session.id, "steer", {
          text: "must not reach the worker",
          turnId: before.turnId,
        }),
      );

      expect(rejected).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(JSON.stringify(rejected)).toContain("claude-owner-busy");
      expect(retained.hasWorker).toBe(false);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(await f.owner.live(session.id, true)).toMatchObject({
        sendEnabled: false,
        ownershipReason: "owner-opened-elsewhere",
        executionLocation: "external",
      });
      const capabilities = await f.owner.capabilities(session.id, true);
      for (const projected of [busyCapabilities, capabilities])
        expect(projected).toMatchObject({
          features: {
            steer: { available: false },
            approve: { available: false },
            answer: { available: false },
          },
        });
    });

    it("does not start a worker or retain leases after shutdown during the startup owner check", async () => {
      const entered = deferred();
      const gate = deferred();
      const originalSend = ClaudeManagedRunnerProcess.prototype.send;
      let atStartup = false;
      let blocked = false;
      vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(async () => {
        if (atStartup && !blocked) {
          blocked = true;
          entered.resolve();
          await gate.promise;
        }
        return { kind: "idle" };
      });
      const f = fixture();
      cleanups.push(() => gate.resolve());
      const session = f.create();
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementation(function (...args) {
        atStartup = true;
        return originalSend.apply(this, args);
      });
      const pending = rejectedControl(f.control(session.id));
      await expect(
        Promise.race([
          entered.promise.then(() => "entered"),
          pending.then((outcome) => JSON.stringify(outcome)),
        ]),
      ).resolves.toBe("entered");
      const retained = f.runner(session.nativeId);
      // Even a failing assertion must clean up a worker wrongly created after owner shutdown.
      cleanups.push(() => retained.shutdown());

      const shutdown = f.owner.shutdown();
      await new Promise<void>((resolve) => setImmediate(resolve));
      gate.resolve();
      const [outcome] = await Promise.all([pending, shutdown]);

      expect(outcome).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(retained.hasWorker).toBe(false);
      expect(f.frames()).toEqual([]);
      const dataHome =
        process.platform === "darwin"
          ? path.join(f.root, "home", "Library", "Application Support")
          : path.join(f.root, "home", "data");
      for (const lock of [
        path.join(f.root, "claude-managed", `${session.id}.lock`),
        path.join(dataHome, "agentkib", "claude-runner-locks", `${session.nativeId}.lock`),
      ]) {
        if (!existsSync(lock)) continue;
        const release = acquirePortableFileLease(lock);
        release();
      }
    });

    it("publishes starting during the owner check and remembers a subscriber that leaves before startup completes", async () => {
      const entered = deferred();
      const gate = deferred();
      const originalSend = ClaudeManagedRunnerProcess.prototype.send;
      let atStartup = false;
      let blocked = false;
      let observed = true;
      vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(async () => {
        if (atStartup && !blocked) {
          blocked = true;
          entered.resolve();
          await gate.promise;
        }
        return { kind: "idle" };
      });
      const f = fixture({
        idleTimeoutMs: 60_000,
        maintenanceIntervalMs: 10,
        isSessionObserved: () => observed,
      });
      cleanups.push(() => gate.resolve());
      const session = f.create();
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementation(function (...args) {
        atStartup = true;
        return originalSend.apply(this, args);
      });
      const pending = rejectedControl(f.control(session.id));
      await expect(
        Promise.race([
          entered.promise.then(() => "entered"),
          pending.then((outcome) => JSON.stringify(outcome)),
        ]),
      ).resolves.toBe("entered");
      const retained = f.runner(session.nativeId);
      cleanups.push(() => retained.shutdown());
      f.owner.observeSession(session.id);
      const starting = await f.owner.live(session.id, true);
      observed = false;
      gate.resolve();
      const outcome = await pending;

      expect(starting).toMatchObject({
        status: "starting",
        executionLocation: "agentkib",
        sendEnabled: false,
      });
      expect(f.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: session.id,
            type: "state",
            live: expect.objectContaining({ status: "starting", executionLocation: "agentkib" }),
          }),
        ]),
      );
      expect(outcome).toMatchObject({ accepted: true });
      await expect.poll(() => retained.hasWorker).toBe(false);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });
  },
);
