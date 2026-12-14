// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  SESSION_EVENT_NOTIFICATION,
  sessionRouteMessageLimit,
  type SessionStreamEvent,
  type SessionSubscription,
} from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityAcp,
  MAX_ACP_PROMPT_BYTES,
} from "../../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { SerialSessionQueue } from "../../../../packages/backend/src/sessions/serial-session-queue";
import { readQueuedUploadCustody } from "../../../../packages/backend/src/sessions/queued-upload-custody";
import { DevinManagedRunner } from "../../../../packages/backend/src/agents/devin/devin-managed-runner";
import { DevinSessionProvider } from "../../../../packages/backend/src/agents/devin/session-provider";
import { OrchestrationService } from "../../../../packages/backend/src/orchestration-service";
import { DevinSessionSettings } from "../../../../packages/backend/src/agents/devin/devin-session-settings";
import { DevinSessions } from "../../../../packages/backend/src/agents/devin/devin-sessions";
import { BackendStore } from "../../../../packages/backend/src/store";
import { expectUnpinnedQueueUploadRejected, startBackend, startHost } from "./harness";
import { AttachmentStore } from "../../electron/main/web/attachments";
import {
  settleClaudeAttachments,
  UploadReceiptRecovery,
} from "../../electron/main/web/claude-attachment-receipts";

// Version, models and login use the native CLI commands. An ACP turn records the session it starts or
// loads, the options set on it and its prompt, and starts a synthetic SQLite session on the first
// turn. It stays running until the test releases or cancels it.
const syntheticDevin = String.raw`
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { basename } = require("node:path");
const args = process.argv.slice(2);
const log = (call) => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(call) + "\n");
if (args.length === 1 && args[0] === "--version") {
  log({ args });
  console.log("devin 3000.14.30833 (a165b2eb0a68)");
} else if (args[0] === "auth") {
  log({ args });
  console.log("Logged in as fixture");
} else if (args[0] === "models") {
  log({ args });
  console.log(readFileSync(process.env.FIXTURE_MODELS, "utf8"));
} else if (args[0] === "acp") {
  const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
  const options = () => [
    {
      id: "mode", type: "select", currentValue: turn.config.mode ?? "accept-edits",
      options: ["accept-edits", "ask", "smart", "bypass"].map((value) => ({ value, name: value })),
    },
    {
      id: "model", type: "select", currentValue: turn.config.model ?? "fixture-model",
      options: ["fixture-model", "fixture-alternate"].map((value) => ({ value, name: value })),
    },
  ];
  const turn = { cwd: process.cwd(), config: {} };
  let pending = null;
  let holdTimer;
  const storeNew = () => {
    const db = new DatabaseSync(process.env.FIXTURE_DB);
    const now = Math.floor(Date.now() / 1000);
    db.prepare("INSERT INTO sessions (id, working_directory, title, model, created_at, last_activity_at, hidden) VALUES (?, ?, ?, ?, ?, ?, 0)").run(
      "new-otter", process.cwd(), "New fixture session", "fixture-alternate", now, now,
    );
    if (process.env.FIXTURE_STORE_AFTER_TURN) {
      const node = db.prepare("INSERT INTO message_nodes VALUES (?, ?, ?, ?, NULL, ?)");
      node.run("new-otter", 1, null, JSON.stringify({ role: "user", content: turn.prompt, metadata: { is_user_input: true } }), now);
      node.run("new-otter", 2, 1, JSON.stringify({ role: "assistant", content: "Persisted Devin reply" }), now);
      db.prepare("UPDATE sessions SET main_chain_id=2 WHERE id=?").run("new-otter");
    }
    db.close();
    if (process.env.FIXTURE_STORE_AFTER_TURN) log({ persisted: "new-otter" });
  };
  const finish = (stopReason) => {
    if (pending === null) return;
    clearInterval(holdTimer);
    if (stopReason === "end_turn" && turn.acp[0] === "session/new" && process.env.FIXTURE_STORE_AFTER_TURN) storeNew();
    send({ jsonrpc: "2.0", id: pending, result: { stopReason } });
    pending = null;
  };
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params = {} } = JSON.parse(line);
    if (method === "initialize") {
      if (process.env.FIXTURE_ATTACHMENTS) log({ initialize: true });
      const supportsFiles = process.env.FIXTURE_ATTACHMENTS && existsSync(process.env.FIXTURE_HOLD);
      const agentCapabilities = { loadSession: true,
        ...(process.env.FIXTURE_NATIVE_DELETE ? { sessionCapabilities: { delete: {} } } : {}),
        ...(supportsFiles || process.env.FIXTURE_ATTACHMENTS === "keep"
        ? { promptCapabilities: { image: true, embeddedContext: true } } : {}) };
      return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities } });
    }
    if (method === "session/new") {
      if (!process.env.FIXTURE_STORE_AFTER_TURN) storeNew();
      turn.acp = ["session/new"];
      return send({ jsonrpc: "2.0", id, result: { sessionId: "new-otter", configOptions: options() } });
    }
    if (method === "session/load") {
      turn.acp = ["session/load", params.sessionId];
      const edit = process.env.FIXTURE_HOLD + ".edit";
      if (existsSync(edit))
        require("node:fs").writeFileSync(readFileSync(edit, "utf8"), JSON.stringify({ note: "edited file" }));
      return send({ jsonrpc: "2.0", id, result: { configOptions: options() } });
    }
    if (method === "session/delete" && process.env.FIXTURE_NATIVE_DELETE) {
      log({ deleted: params.sessionId });
      const db = new DatabaseSync(process.env.FIXTURE_DB);
      db.prepare("DELETE FROM sessions WHERE id=?").run(params.sessionId);
      db.close();
      return send({ jsonrpc: "2.0", id, result: {} });
    }
    if (method === "session/set_config_option") {
      turn.config[params.configId] = params.value;
      return send({ jsonrpc: "2.0", id, result: { configOptions: options() } });
    }
    if (method === "session/prompt") {
      turn.prompt = (params.prompt ?? []).map((block) => block.text ?? "").join("");
      if (process.env.FIXTURE_ATTACHMENTS) turn.blocks = params.prompt;
      log(turn);
      const queued = process.env.FIXTURE_ATTACHMENTS && turn.prompt.startsWith("Next");
      if (queued) send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Received" } },
      } });
      if (turn.prompt === "Later") send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Later received" } },
      } });
      pending = id;
      // A held synthetic turn must not keep the CLI alive after stdin ends.
      clearInterval(holdTimer);
      holdTimer = setInterval(() => {
        if (existsSync(process.env.FIXTURE_HOLD + (queued ? ".next" : ""))) return;
        if (queued && existsSync(process.env.FIXTURE_HOLD + ".disconnect")) process.exit(0);
        if (queued && existsSync(process.env.FIXTURE_HOLD + ".unrecognized")) return finish("future-stop");
        if (queued && existsSync(process.env.FIXTURE_HOLD + ".missing-stop")) return finish(undefined);
        if (queued && existsSync(process.env.FIXTURE_HOLD + ".cancel")) return finish("cancelled");
        if (queued && existsSync(process.env.FIXTURE_HOLD + ".limit")) {
          clearInterval(holdTimer);
          return send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Usage limit reached" } });
        }
        if (queued && existsSync(process.env.FIXTURE_HOLD + ".error")) {
          clearInterval(holdTimer);
          return send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Fixture failed" } });
        }
        finish("end_turn");
      }, 20).unref();
      return;
    }
    if (method === "session/cancel") {
      log({ cancel: true });
      finish("cancelled");
    }
  });
} else {
  log({ args });
  process.exitCode = 2;
}
`;

const workspaceId = "workspace";
const existing = "brisk-otter";
const baseModel = "fixture-model";
const alternateModel = "fixture-alternate";
const requestIds = {
  create: "10000000-0000-4000-8000-000000000001",
  settings: "10000000-0000-4000-8000-000000000002",
  send: "10000000-0000-4000-8000-000000000003",
  stop: "10000000-0000-4000-8000-000000000004",
  empty: "10000000-0000-4000-8000-000000000005",
  steer: "10000000-0000-4000-8000-000000000006",
  queue: "10000000-0000-4000-8000-000000000007",
  approve: "10000000-0000-4000-8000-000000000008",
  answer: "10000000-0000-4000-8000-000000000009",
};
const version = { args: ["--version"] };
const auth = { args: ["auth", "status"] };
const modelQuery = { args: ["models", "list", "--format", "json"] };
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture({
  storeAfterTurn = false,
  existingHistory = false,
  sessionCount = 1,
  attachments = "",
  nativeDelete = false,
  queueUploads = true,
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentkib-baseline-devin-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const data = join(root, "backend");
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  const devin = join(home, "devin");
  const nativeDatabase = join(devin, "cli", "sessions.db");
  for (const directory of [bin, workspace, join(devin, "cli"), join(home, ".claude")])
    mkdirSync(directory, { recursive: true });
  writeFileSync(join(bin, "devin"), `#!${process.execPath}\n${syntheticDevin}`, { mode: 0o700 });
  const log = join(root, "calls.jsonl");
  const modelFile = join(root, "models.json");
  const hold = join(root, "hold-turn");
  writeFileSync(hold, "");
  writeFileSync(
    modelFile,
    JSON.stringify({
      families: [baseModel, alternateModel].map((id) => ({
        slug: id,
        variants: [{ model_uid: id, max_context_tokens: 200_000 }],
      })),
    }),
  );
  const native = new DatabaseSync(nativeDatabase);
  const nativeIds = [
    existing,
    ...Array.from({ length: sessionCount - 1 }, (_, index) => `coexisting-otter-${index}`),
  ];
  try {
    native.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL,
      title TEXT, model TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0);`);
    const insert = native.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 0)");
    for (const id of nativeIds)
      insert.run(
        id,
        workspace,
        "Existing fixture session",
        baseModel,
        1_794_400_000,
        1_794_400_000,
      );
    if (storeAfterTurn || existingHistory)
      native.exec(`ALTER TABLE sessions ADD COLUMN main_chain_id INTEGER;
        CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, parent_node_id INTEGER,
          chat_message TEXT, metadata TEXT, created_at INTEGER);`);
    if (existingHistory) {
      native.prepare("INSERT INTO message_nodes VALUES (?, 1, NULL, ?, NULL, ?)").run(
        existing,
        JSON.stringify({
          role: "user",
          content: "Existing user input",
          metadata: { is_user_input: true },
        }),
        1_794_400_000,
      );
      native.prepare("UPDATE sessions SET main_chain_id=1 WHERE id=?").run(existing);
    }
  } finally {
    native.close();
  }
  const environment = {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    DEVIN_SESSIONS_DIR: devin,
    PATH: `${bin}:/usr/bin:/bin`,
    FIXTURE_DB: nativeDatabase,
    FIXTURE_LOG: log,
    FIXTURE_MODELS: modelFile,
    FIXTURE_HOLD: hold,
    ...(attachments && {
      FIXTURE_ATTACHMENTS: attachments,
      ...(queueUploads && { AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS: "1" }),
      ...(nativeDelete && { FIXTURE_NATIVE_DELETE: "1" }),
      AGENTKIB_HOST_ATTACHMENTS_DIRS: JSON.stringify([join(root, "host", "attachments")]),
    }),
    ...(storeAfterTurn ? { FIXTURE_STORE_AFTER_TURN: "1" } : {}),
  };
  let onSessionEvent: ((event: SessionStreamEvent) => void) | undefined;
  const notify = (method: string, params: unknown) => {
    if (method === SESSION_EVENT_NOTIFICATION) onSessionEvent?.(params as SessionStreamEvent);
  };
  let backend = await startBackend({ data, workspace, indexSessions: true, environment, notify });
  cleanups.push(() => backend.close());
  const store = new BackendStore(join(data, "agentkib.db"));
  let sessionIds: string[];
  let createdId: string;
  try {
    // Seed only Devin's catalog so setup never probes other Agent installations.
    store.sessions.sync(
      workspaceId,
      "devin",
      new DevinSessions(environment).list(workspace).sessions,
    );
    sessionIds = nativeIds.map((id) => store.sessions.id("devin", id));
    createdId = store.sessions.id("devin", "new-otter");
  } finally {
    store.close();
  }
  let host = await startHost({
    root,
    workspace,
    rpc: backend.rpc,
    enableClaudeScheduler: !!attachments,
  });
  cleanups.push(() => host.dispose());

  const sessionId = sessionIds[0]!;
  return {
    ...host,
    rpc: backend.rpc,
    sessionId,
    sessionIds,
    createdId,
    data,
    live: (id = sessionId) => host.http(`/live?sessionId=${id}`),
    receipt: (id: string) => host.http(`/requests/${id}`),
    runtimeReceipt: (requestId: string, deviceId = host.deviceId) =>
      backend.rpc("control.receipt", { requestId, deviceId }),
    async restart({
      disableQueueUploads = false,
      afterClose,
      afterReceipt,
    }: {
      disableQueueUploads?: boolean;
      afterClose?: () => void;
      afterReceipt?: (params: unknown) => Promise<void> | void;
    } = {}) {
      await host.dispose();
      await backend.close();
      afterClose?.();
      if (disableQueueUploads) delete environment.AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS;
      backend = await startBackend({
        data,
        workspace,
        indexSessions: true,
        environment,
        reuseData: true,
        notify,
      });
      host = await startHost({
        root,
        workspace,
        async rpc(method, params) {
          const response = await backend.rpc(method, params);
          if (method === "control.receipt") await afterReceipt?.(params);
          return response;
        },
        enableClaudeScheduler: true,
      });
      return host;
    },
    async watchNextState(revision: number) {
      const { rpc } = backend;
      const { subscriptionId } = (await rpc(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId,
      })) as SessionSubscription;
      const state = Promise.withResolvers<SessionStreamEvent["payload"]>();
      onSessionEvent = (event) => {
        if (
          event.subscriptionId === subscriptionId &&
          event.sessionId === sessionId &&
          event.type === "state" &&
          event.payload.revision === revision
        )
          state.resolve(event.payload);
      };
      return {
        state: state.promise,
        async close() {
          onSessionEvent = undefined;
          await rpc(RUNTIME_METHODS.sessionsUnsubscribe, { subscriptionId });
        },
      };
    },
    runtimeCalls: (): Array<Record<string, unknown>> =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const call = JSON.parse(line) as Record<string, unknown>;
              return call.cwd === workspace ? { ...call, cwd: "<workspace>" } : call;
            })
        : [],
    release: () => rmSync(hold),
    hold,
    attachmentsDir: join(root, "host", "attachments"),
  };
}

async function expectRestartedSettingsPush(
  f: Awaited<ReturnType<typeof fixture>>,
  expected: { status: string; sendEnabled: boolean; reason: string | null },
) {
  const { sessionId } = f;
  const restarted = await f.restart();
  const read = () => restarted.http(`/live?sessionId=${sessionId}`);
  const initial = (await read()).body;
  expect(initial).toMatchObject({ revision: 0, ...expected });
  const notification = await f.watchNextState(1);
  try {
    expect(
      await restarted.http("/managed/action", {
        operation: "settings",
        sessionId,
        bootId: restarted.bootId,
        expectedRevision: initial.revision,
        requestId: randomUUID(),
        model: alternateModel,
        permissionMode: "auto",
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });
    const afterSettings = {
      sessionId,
      runtimeBootId: initial.runtimeBootId,
      revision: 1,
      ...expected,
    };
    expect(await notification.state).toMatchObject(afterSettings);
    expect(await read()).toMatchObject({ status: 200, body: afterSettings });
  } finally {
    await notification.close();
  }
  return restarted;
}

function liveBody(
  sessionId: string,
  runtimeBootId: unknown,
  revision: number,
  turn: { running?: string; completed?: string } = {},
) {
  return {
    executionMode: "devin-print",
    messageTextLimitBytes: sessionRouteMessageLimit("devin-print"),
    status: turn.running ? "running" : "idle",
    revision,
    turnId: turn.running ?? null,
    completedTurnId: turn.completed ?? null,
    planProgress: null,
    sendEnabled: !turn.running,
    stopEnabled: !!turn.running,
    cancelling: false,
    approvals: [],
    questions: [],
    reason: null,
    usageLimit: null,
    usage: { available: false, state: "unavailable" },
    sessionId,
    runtimeBootId,
    workspaceId,
  };
}

function acceptedReceipt(
  ack: unknown,
  operation: string,
  requestId: string,
  sessionId: string,
  runtimeBootId: unknown,
  expectedRevision: number | null,
  turnId: string | null = null,
) {
  return {
    status: 200,
    body: {
      found: true,
      requestId,
      sessionId,
      workspaceId,
      operation,
      executionMode: "devin-print",
      runtimeBootId,
      expectedRevision,
      turnId,
      status: "accepted",
      ack,
      completionObserved: false,
    },
  };
}

function refusal(error: string, status = 409, reason?: string) {
  return {
    status,
    body: { error, controlOutcome: "not-dispatched", ...(reason ? { reason } : {}) },
  };
}

describe.skipIf(process.platform === "win32")("Devin session HTTP baseline", () => {
  it("keeps queued attachments disabled by default, even with a valid pinned input", async () => {
    const f = await fixture({ attachments: "keep", queueUploads: false });
    const { sessionId, bootId, deviceId } = f;
    expect(
      await f.http("/send", {
        sessionId,
        bootId,
        expectedRevision: 0,
        requestId: randomUUID(),
        text: "Hold",
      }),
    ).toMatchObject({ status: 200 });
    const running = (await f.live()).body;
    const caps = await f.http(`/managed/capabilities?sessionId=${sessionId}`);
    const features = caps.body.features as Record<string, unknown>;
    expect(features.attachments).toMatchObject({ available: true });
    expect(features["queue-add"]).toEqual({ available: true });
    const upload = await f.http(
      `/attachments?sessionId=${sessionId}&name=draft.txt&mime=text%2Fplain`,
      { draft: true },
    );
    expect(upload.status).toBe(201);
    const store = new AttachmentStore(f.attachmentsDir, () => readQueuedUploadCustody(f.data));
    for (const operation of ["queue-add", "send"] as const) {
      const requestId = randomUUID();
      const input = await store.inputForAgent(
        deviceId,
        sessionId,
        [upload.body.id],
        "Queued",
        "acp",
        requestId,
      );
      await expect(
        f.rpc(RUNTIME_METHODS.sessionRequest, {
          operation,
          sessionId,
          requestId,
          deviceId,
          runtimeBootId: running.runtimeBootId,
          expectedRevision: running.revision,
          experimentalEnabled: true,
          ...(operation === "send" && { allowQueue: true }),
          input,
        }),
      ).rejects.toThrow("attachments_unavailable");
    }
    expect(
      await f.http("/managed/action", {
        operation: "queue-add",
        sessionId,
        bootId,
        expectedRevision: running.revision,
        requestId: randomUUID(),
        text: "Text can queue",
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });
    expect(
      f
        .runtimeCalls()
        .filter((call) => call.blocks)
        .map((call) => call.prompt),
    ).toEqual(["Hold"]);
  });

  it.each([
    ["queue-add", "keep"],
    ["send", "keep"],
    ["queue-add", "lose"],
    ["queue-add", "workspace-moved"],
    ["queue-add", "unpinned-host"],
    ["send", "unpinned-host"],
    ["queue-add", "missing-request"],
    ["send", "missing-request"],
    ["queue-add", "empty-request-ids"],
    ["queue-add", "damaged-withdrawal"],
    ["queue-add", "missing-references-restart-sweep"],
    ["queue-add", "missing-references-restart-manual"],
    ["queue-add", "missing-references-restart-session"],
    ...["queue-add", "send"].flatMap((action) =>
      ["partial", "missing"].flatMap((pin) =>
        ["sweep", "manual", "session"].map((operation) => [
          action,
          `conflicting-owner-restart-${pin}-${operation}`,
        ]),
      ),
    ),
    ...["queue-add", "send"].flatMap((action) =>
      ["missing-pin", "codex-mode", "dsh-mode"].flatMap((proof) =>
        ["sweep", "manual", "session"].map((operation) => [
          action,
          `custody-proof-restart-${proof}-${operation}`,
        ]),
      ),
    ),
    ["queue-add", "changed-on-load"],
    ["send", "changed-on-load"],
    ["send", "changed-at-write"],
    ["queue-add", "link"],
    ["send", "link-error"],
    ["queue-add", "link-unrecognized"],
    ["send", "link-unrecognized"],
    ["queue-add", "link-missing-stop"],
    ["send", "link-disconnect"],
    ["send", "link-disconnect-no-later"],
    ["send", "link-disconnect-empty-request-ids"],
    ["send", "link-completed-restart"],
    ["send", "link-completed-restart-wrong-id"],
    ["send", "link-completed-restart-wrong-id-and-device"],
    ["send", "link-completed-restart-file-missing"],
    ["send", "link-completed-restart-file-replaced"],
    ["send", "link-delete-after-complete"],
    ["send", "link-cancel"],
    ["queue-add", "link-limit"],
  ])(
    "rechecks Devin ACP support and workspace before dispatching a queued attachment (%s, %s)",
    async (action, state) => {
      const confirmedRestart = action === "send" && state === "keep";
      const completedRestart = state.startsWith("link-completed-restart");
      const deletion =
        state === "link-disconnect-no-later" ||
        state === "link-disconnect-empty-request-ids" ||
        state === "link-delete-after-complete";
      const disconnected = state.startsWith("link-disconnect");
      const f = await fixture({
        attachments: state === "lose" ? "lose" : "keep",
        existingHistory: deletion || disconnected || confirmedRestart || completedRestart,
        nativeDelete: deletion,
      });
      const { sessionId, bootId } = f;
      const queue = () => f.http(`/managed/queue?sessionId=${sessionId}&agent=devin`);
      const prompts = () => f.runtimeCalls().filter((call) => call.blocks);
      expect(
        await f.http("/send", {
          sessionId,
          bootId,
          expectedRevision: 0,
          requestId: randomUUID(),
          text: "Hold",
        }),
      ).toMatchObject({ status: 200 });
      const running = (await f.live()).body;
      expect(running.status).toBe("running");
      const link = state.startsWith("link");
      const unconfirmed =
        disconnected || ["link-unrecognized", "link-missing-stop"].includes(state);
      const data = { note: link ? "n".repeat(600 * 1024) : "queued file" };
      const upload = await f.http(
        `/attachments?sessionId=${sessionId}&name=next.txt&mime=text%2Fplain`,
        data,
      );
      expect(upload).toMatchObject({ status: 201, body: { id: expect.any(String) } });
      const conflictingOwner = state.startsWith("conflicting-owner-restart-");
      const incompleteProof = state.startsWith("custody-proof-restart-");
      const secondUpload =
        conflictingOwner || incompleteProof
          ? await f.http(`/attachments?sessionId=${sessionId}&name=second.txt&mime=text%2Fplain`, {
              note: "another queued file",
            })
          : undefined;
      if (secondUpload)
        expect(secondUpload).toMatchObject({ status: 201, body: { id: expect.any(String) } });
      const decoy = completedRestart
        ? (
            await f.http(`/attachments?sessionId=${sessionId}&name=draft.txt&mime=text%2Fplain`, {
              note: "draft",
            })
          ).body
        : undefined;
      if (state === "unpinned-host") {
        await expectUnpinnedQueueUploadRejected(
          f.rpc,
          f.deviceId,
          sessionId,
          running,
          action,
          upload.body,
        );
        expect((await queue()).body.data).toEqual([]);
        expect(prompts()).toHaveLength(1);
        return;
      }
      const message = {
        sessionId,
        bootId,
        expectedRevision: running.revision,
        requestId: randomUUID(),
        text: "Next",
        attachmentIds: [upload.body.id, ...(secondUpload ? [secondUpload.body.id] : [])],
      };
      const submit = () =>
        action === "send"
          ? f.http("/send", { ...message, allowQueue: true })
          : f.http("/managed/action", { ...message, operation: "queue-add", agent: "devin" });
      const accepted = await submit();
      expect(accepted).toMatchObject({ status: 200, body: { accepted: true } });
      expect(await submit()).toEqual(accepted);
      expect(await f.runtimeReceipt(message.requestId)).toMatchObject({
        found: true,
        completionObserved: false,
      });
      const queued = await queue();
      expect(queued.body.data).toMatchObject([
        { text: "Next", status: "pending", hasAttachments: true },
      ]);
      const [{ id }] = queued.body.data as Array<{ id: string }>;
      expect(await f.http(`/managed/capabilities?sessionId=${sessionId}`)).toMatchObject({
        body: {
          features: {
            "queue-add": { available: true, attachmentKinds: { image: true, files: true } },
            send: { available: false },
          },
        },
      });
      expect((await f.live()).body.turnId).toBe(running.turnId);
      if (state === "workspace-moved") {
        // Keep the catalog ID, but change the registered root under the resident runner.
        const store = new BackendStore(join(f.data, "agentkib.db"));
        try {
          store.sql.run(
            "UPDATE workspaces SET canonical_path = ? WHERE id = ?",
            f.data,
            workspaceId,
          );
        } finally {
          store.close();
        }
      }
      const file = join(f.attachmentsDir, String(upload.body.id));
      const damageRequest = async () => {
        const requestPath = join(f.attachmentsDir, "requests.json");
        const document = JSON.parse(readFileSync(requestPath, "utf8"));
        const pin = document.requests.find(
          ({ requestId }: { requestId: string }) => requestId === message.requestId,
        );
        expect(pin).toMatchObject({ settled: false, ids: [upload.body.id] });
        pin.ids = [];
        writeFileSync(requestPath, JSON.stringify(document));
        const store = new AttachmentStore(f.attachmentsDir, () => readQueuedUploadCustody(f.data));
        const clock = vi
          .spyOn(Date, "now")
          .mockReturnValue(Number(upload.body.createdAt) + 3 * 86_400_000);
        try {
          expect(await store.list("other-device", "other-session")).toEqual([]);
          expect(readFileSync(file, "utf8")).toBe(JSON.stringify(data));
        } finally {
          clock.mockRestore();
        }
      };
      if (state === "missing-request") rmSync(join(f.attachmentsDir, "requests.json"));
      if (state === "empty-request-ids") await damageRequest();
      if (state === "damaged-withdrawal") {
        const requestPath = join(f.attachmentsDir, "requests.json");
        const intact = readFileSync(requestPath, "utf8");
        await damageRequest();
        const withdraw = async () =>
          f.http("/managed/action", {
            sessionId,
            bootId,
            expectedRevision: (await f.live()).body.revision,
            requestId: randomUUID(),
            operation: "queue-delete",
            agent: "devin",
            queuedSubmissionId: id,
          });
        expect(await withdraw()).toMatchObject({
          status: 409,
          body: { controlOutcome: "not-dispatched", error: "attachment-changed" },
        });
        expect((await queue()).body.data).toMatchObject([{ id, hasAttachments: true }]);
        expect(await f.runtimeReceipt(message.requestId)).toMatchObject({
          completionObserved: false,
        });
        writeFileSync(requestPath, intact);
        expect(await withdraw()).toMatchObject({ status: 200 });
        expect((await queue()).body.data).toEqual([]);
        expect(prompts()).toHaveLength(1);
        return;
      }
      if (state.startsWith("missing-references-restart-") || conflictingOwner || incompleteProof) {
        const indexMoved = incompleteProof && state.includes("-missing-pin-");
        const wrongMode =
          incompleteProof && state.includes("-codex-mode-")
            ? "codex-managed"
            : incompleteProof && state.includes("-dsh-mode-")
              ? "dsh-follower"
              : undefined;
        const indexedDevice = indexMoved ? randomUUID() : f.deviceId;
        const waitsForRecovery = conflictingOwner && state.includes("-partial-");
        const expectedPasses =
          waitsForRecovery && action === "queue-add" && state.endsWith("-sweep") ? 2 : 1;
        const retryArrived = Promise.withResolvers<void>();
        const releaseRetry = Promise.withResolvers<void>();
        const reconciled = Promise.withResolvers<void>();
        let processed = 0;
        let returned = 0;
        const schedule = UploadReceiptRecovery.prototype.schedule;
        if (waitsForRecovery) {
          const spy = vi.spyOn(UploadReceiptRecovery.prototype, "schedule");
          spy.mockImplementation(function (this: UploadReceiptRecovery, delay) {
            schedule.call(this, delay);
            // For this fixture a new 30 s retry is scheduled only on completion of the
            // reconciliation pass. The transport callback alone cannot release this barrier.
            if (delay === 30_000 && returned > processed) {
              processed = returned;
              if (processed === expectedPasses) reconciled.resolve();
            }
          });
          cleanups.push(() => spy.mockRestore());
          cleanups.push(() => releaseRetry.resolve());
        }
        const restarted = await f.restart({
          disableQueueUploads: true,
          afterReceipt: waitsForRecovery
            ? async (params) => {
                if ((params as { requestId?: string }).requestId !== message.requestId) return;
                if (expectedPasses === 2 && returned === 1) {
                  retryArrived.resolve();
                  await releaseRetry.promise;
                }
                returned++;
              }
            : undefined,
          afterClose: () => {
            const ledger = new DatabaseSync(join(f.data, "codex-managed", "executions.sqlite"));
            try {
              const row = ledger
                .prepare(
                  "SELECT session_id, record FROM claude_host_states WHERE session_id LIKE ?",
                )
                .get(`serial-session-queue:${sessionId}:%`)!;
              const scope = JSON.parse(String(row.record));
              const work = scope.work.find((item: { id: string }) => item.id === id);
              expect(work).toMatchObject({
                status: "pending",
                requiresAttachments: true,
                deviceId: f.deviceId,
                originDeviceId: f.deviceId,
              });
              if (conflictingOwner || indexMoved) {
                expect(work.input).toHaveLength(3);
                work.input.splice(1, 1);
                if (conflictingOwner) work.originDeviceId = randomUUID();
              } else if (wrongMode) {
                work.input = "";
                ledger
                  .prepare(
                    "UPDATE managed_commands SET evidence=json_set(evidence, '$.executionMode', ?) WHERE request_id=?",
                  )
                  .run(wrongMode, message.requestId);
              } else work.input = [{ type: "text", text: "Next" }];
              ledger
                .prepare("UPDATE claude_host_states SET record = ? WHERE session_id = ?")
                .run(JSON.stringify(scope), row.session_id);
            } finally {
              ledger.close();
            }
            const requestsPath = join(f.attachmentsDir, "requests.json");
            if (conflictingOwner && state.includes("-partial-")) {
              const document = JSON.parse(readFileSync(requestsPath, "utf8"));
              const original = document.requests.find(
                ({ requestId }: { requestId: string }) => requestId === message.requestId,
              );
              expect(original.ids).toEqual(message.attachmentIds);
              original.ids.shift();
              writeFileSync(requestsPath, JSON.stringify(document));
            } else rmSync(requestsPath);
            if (indexMoved) {
              const indexPath = join(f.attachmentsDir, "index.json");
              const index = JSON.parse(readFileSync(indexPath, "utf8"));
              index.find(({ id }: { id: string }) => id === upload.body.id).deviceId =
                indexedDevice;
              writeFileSync(indexPath, JSON.stringify(index));
            }
          },
        });
        const cap = await restarted.http(`/managed/capabilities?sessionId=${sessionId}`);
        expect(cap.status).toBe(200);
        expect((cap.body.features as Record<string, unknown>)["queue-add"]).not.toHaveProperty(
          "attachmentKinds",
        );
        const guarded = new AttachmentStore(f.attachmentsDir, (pins) =>
          readQueuedUploadCustody(f.data, pins),
        );
        if (waitsForRecovery) {
          if (expectedPasses === 2) {
            await retryArrived.promise;
            try {
              expect(processed).toBe(1);
            } finally {
              releaseRetry.resolve();
            }
          }
          await reconciled.promise;
          expect(await guarded.requestState(f.deviceId, sessionId, message.requestId)).toBe(
            "pending",
          );
        }
        if (state.endsWith("-sweep")) {
          const clock = vi
            .spyOn(Date, "now")
            .mockReturnValue(Number(upload.body.createdAt) + 3 * 86_400_000);
          try {
            await guarded.list("other-device", "other-session");
          } finally {
            clock.mockRestore();
          }
        } else if (state.endsWith("-manual")) {
          await expect(
            guarded.remove(indexedDevice, sessionId, upload.body.id, upload.body.version),
          ).rejects.toThrow("attachment_in_use");
        } else {
          const cleanup = await guarded.captureSessionRemoval(sessionId);
          expect(await cleanup()).toBe(0);
        }
        expect(readFileSync(file, "utf8")).toBe(JSON.stringify(data));
        if (secondUpload)
          expect(readFileSync(join(f.attachmentsDir, String(secondUpload.body.id)), "utf8")).toBe(
            JSON.stringify({ note: "another queued file" }),
          );
        expect(prompts()).toHaveLength(1);
        return;
      }
      if (state === "changed-on-load") writeFileSync(f.hold + ".edit", file);
      if (state === "changed-at-write") {
        const prompt = AntigravityAcp.prototype.prompt;
        const intercept = vi
          .spyOn(AntigravityAcp.prototype, "prompt")
          .mockImplementationOnce(function (this: AntigravityAcp, ...args) {
            writeFileSync(file, JSON.stringify({ note: "edited file" }));
            return prompt.apply(this, args);
          });
        cleanups.push(() => intercept.mockRestore());
      }
      writeFileSync(f.hold + ".next", "");
      if (link && state !== "link" && !completedRestart)
        writeFileSync(
          f.hold + "." + (disconnected ? "disconnect" : state.slice("link-".length)),
          "",
        );
      const received = Promise.withResolvers<void>();
      const ended = Promise.withResolvers<void>();
      const laterReceived = Promise.withResolvers<void>();
      const next = AntigravityAcp.prototype.nextEvent;
      const observe = vi
        .spyOn(AntigravityAcp.prototype, "nextEvent")
        .mockImplementation(async function (this: AntigravityAcp, timeout) {
          const event = await next.call(this, timeout);
          if (
            event?.type === "session-update" &&
            event.update.sessionUpdate === "agent_message_chunk"
          ) {
            if ((event.update.content as { text?: unknown })?.text === "Later received")
              laterReceived.resolve();
            else received.resolve();
          }
          return event;
        });
      const settled = Promise.withResolvers<Record<string, unknown>>();
      const schedule = SerialSessionQueue.prototype.schedule;
      const spy = vi
        .spyOn(SerialSessionQueue.prototype, "schedule")
        .mockImplementation(async function (this: SerialSessionQueue, request) {
          const result = await schedule.call(this, request);
          if (
            request &&
            typeof request === "object" &&
            "operation" in request &&
            request.operation === "schedule-dispatch" &&
            "itemId" in request &&
            request.itemId === id
          )
            settled.resolve(result);
          return result;
        });
      try {
        f.release();
        await f.tickClaudeQueue();
        const dispatched = await settled.promise;
        if (!link && state !== "keep") {
          if (state.startsWith("changed-"))
            expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ note: "edited file" }));
          if (
            state.startsWith("changed-") ||
            state === "missing-request" ||
            state === "empty-request-ids"
          )
            expect(dispatched.reason).toBe("attachment_changed");
          expect(dispatched).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            scheduleNative: false,
            schedulePaused: true,
          });
          await f.tickClaudeQueue();
          expect((await queue()).body).toMatchObject({
            paused: true,
            data: [{ id, text: "Next", status: "pending", hasAttachments: true }],
          });
          expect(await f.runtimeReceipt(message.requestId)).toMatchObject({
            completionObserved: false,
          });
          if (state === "lose")
            expect(f.runtimeCalls().filter((call) => call.initialize)).toHaveLength(2);
          expect(prompts().map((call) => call.prompt)).toEqual(["Hold"]);
          return;
        }
        expect(dispatched).toMatchObject({ accepted: true, scheduleNative: true });
        expect((await queue()).body.data).toEqual([]);
        await received.promise;
        const remove = () =>
          f.http("/attachments/delete", {
            sessionId,
            attachmentId: upload.body.id,
            version: upload.body.version,
          });
        const second = (await f.live()).body;
        expect(second).toMatchObject({ status: "running", turnId: expect.any(String) });
        expect(await f.runtimeReceipt(message.requestId)).toMatchObject({
          completionObserved: false,
        });
        expect(await remove()).toMatchObject({ status: 409, body: { error: "attachment_in_use" } });
        expect(prompts()).toMatchObject([
          { prompt: "Hold" },
          {
            blocks: [
              { type: "text", text: "Next" },
              link
                ? { type: "resource_link", name: "next.txt" }
                : {
                    type: "resource",
                    resource: {
                      mimeType: "text/plain",
                      blob: Buffer.from(JSON.stringify(data)).toString("base64"),
                    },
                  },
              { type: "text", text: expect.stringContaining("[next.txt](") },
            ],
          },
        ]);
        const laterRequestId = randomUUID();
        if (link && !deletion && !completedRestart) {
          expect(
            await f.http("/managed/action", {
              operation: "queue-add",
              agent: "devin",
              sessionId,
              bootId,
              expectedRevision: second.revision,
              requestId: laterRequestId,
              text: "Later",
            }),
          ).toMatchObject({ status: 200, body: { accepted: true } });
        }
        // Wait for the provider to consume the terminal frame (or observe EOF).
        const snapshot = DevinManagedRunner.prototype.snapshot;
        const terminal = vi
          .spyOn(DevinManagedRunner.prototype, "snapshot")
          .mockImplementation(function (this: DevinManagedRunner) {
            const live = snapshot.call(this);
            if (live.completedTurnId === second.turnId || live.status === "outcome-unknown")
              ended.resolve();
            return live;
          });
        try {
          rmSync(f.hold + ".next");
          await ended.promise;
        } finally {
          terminal.mockRestore();
        }
        if (deletion) {
          if (unconfirmed) {
            expect(await f.runtimeReceipt(message.requestId)).toMatchObject({
              completionObserved: false,
            });
            expect((await queue()).body.data).toEqual([]);
          }
          const restarted = await expectRestartedSettingsPush(
            f,
            unconfirmed
              ? {
                  status: "outcome-unknown",
                  sendEnabled: false,
                  reason: "control-outcome-unconfirmed",
                }
              : { status: "idle", sendEnabled: true, reason: null },
          );
          if (state === "link-disconnect-empty-request-ids") await damageRequest();
          const current = (await restarted.http(`/live?sessionId=${sessionId}`)).body;
          const capability = await restarted.http(`/managed/capabilities?sessionId=${sessionId}`);
          const result = await restarted.http("/managed/action", {
            operation: "delete",
            sessionId,
            bootId: restarted.bootId,
            expectedRevision: current.revision,
            requestId: randomUUID(),
          });
          expect({
            capability,
            result,
            deletes: f.runtimeCalls().filter((call) => call.deleted),
          }).toMatchObject(
            unconfirmed
              ? {
                  capability: { body: { features: { delete: { available: false } } } },
                  result: { status: 409, body: { controlOutcome: "not-dispatched" } },
                  deletes: [],
                }
              : {
                  capability: { body: { features: { delete: { available: true } } } },
                  result: { status: 200, body: { accepted: true, deleted: true } },
                  deletes: [{ deleted: existing }],
                },
          );
          return;
        }
        if (unconfirmed) {
          expect(await f.runtimeReceipt(message.requestId)).toMatchObject({
            completionObserved: false,
          });
          expect(await remove()).toMatchObject({
            status: 409,
            body: { error: "attachment_in_use" },
          });
          await f.tickClaudeQueue();
          expect(prompts()).toHaveLength(2);
          expect(await queue()).toMatchObject({
            body: { data: [{ text: "Later", status: "pending" }] },
          });
          expect((await f.live()).body).toMatchObject({
            status: "outcome-unknown",
            sendEnabled: false,
            reason: "control-outcome-unconfirmed",
          });
          expect((await f.live()).body.completedTurnId).not.toBe(second.turnId);
          if (state === "link-disconnect") {
            const afterRestart = await expectRestartedSettingsPush(f, {
              status: "outcome-unknown",
              sendEnabled: false,
              reason: "control-outcome-unconfirmed",
            });
            const live = (await afterRestart.http(`/live?sessionId=${sessionId}`)).body;
            expect(live.runtimeBootId).not.toBe(second.runtimeBootId);
            expect(
              await afterRestart.http("/send", {
                sessionId,
                bootId: afterRestart.bootId,
                expectedRevision: live.revision,
                requestId: randomUUID(),
                text: "Must wait",
              }),
            ).toMatchObject(refusal("control_unavailable"));
            await afterRestart.tickClaudeQueue();
            expect(prompts()).toHaveLength(2);
            expect(
              await afterRestart.http(`/managed/queue?sessionId=${sessionId}&agent=devin`),
            ).toMatchObject({ body: { data: [{ text: "Later", status: "pending" }] } });
          }
          return;
        }
        expect(await f.runtimeReceipt(message.requestId)).toMatchObject({
          completionObserved: true,
          turnId: second.turnId,
        });
        if (completedRestart) {
          const wrongDevice = state === "link-completed-restart-wrong-id-and-device";
          const wrong = wrongDevice || state === "link-completed-restart-wrong-id";
          const missing = state === "link-completed-restart-file-missing";
          const replaced = state === "link-completed-restart-file-replaced";
          const publishes = !wrong && !missing && !replaced;
          const requestsPath = join(f.attachmentsDir, "requests.json");
          const document = JSON.parse(readFileSync(requestsPath, "utf8"));
          const pin = document.requests.find(
            ({ requestId }: { requestId: string }) => requestId === message.requestId,
          );
          expect(pin).toMatchObject({ settled: false, ids: [upload.body.id] });
          if (wrong) {
            pin.ids = [decoy!.id];
            writeFileSync(requestsPath, JSON.stringify(document));
          }
          const newContents = JSON.stringify({ note: "draft" });
          if (missing) rmSync(file);
          if (replaced || wrongDevice) {
            const indexPath = join(f.attachmentsDir, "index.json");
            const items = JSON.parse(readFileSync(indexPath, "utf8"));
            const entry = items.find((item: { id: string }) => item.id === upload.body.id);
            if (wrongDevice) entry.deviceId = "incorrect-device";
            else {
              writeFileSync(file, newContents);
              Object.assign(entry, { size: decoy!.size, version: decoy!.version });
            }
            writeFileSync(indexPath, JSON.stringify(items));
          }
          const expectFile = () => {
            if (missing) expect(existsSync(file)).toBe(false);
            else
              expect(readFileSync(file, "utf8")).toBe(
                replaced ? newContents : JSON.stringify(data),
              );
          };
          const restarted = await f.restart({ disableQueueUploads: true });
          const cap = await restarted.http(`/managed/capabilities?sessionId=${sessionId}`);
          expect(cap.status).toBe(200);
          expect((cap.body.features as Record<string, unknown>)["queue-add"]).not.toHaveProperty(
            "attachmentKinds",
          );
          const store = new AttachmentStore(f.attachmentsDir, () =>
            readQueuedUploadCustody(f.data),
          );
          const clock = vi
            .spyOn(Date, "now")
            .mockReturnValue(Number(upload.body.createdAt) + 3 * 86_400_000);
          try {
            await store.list("other-device", "other-session");
            expectFile();
            expect(
              await settleClaudeAttachments(
                store,
                ({ requestId, deviceId }) => f.runtimeReceipt(requestId, deviceId),
                sessionId,
              ),
            ).toBe(publishes);
            await store.list("other-device", "other-session");
            expectFile();
            if (wrongDevice)
              await expect(
                store.remove("incorrect-device", sessionId, upload.body.id, upload.body.version),
              ).rejects.toThrow("attachment_in_use");
            const entries = await store.list(f.deviceId, sessionId);
            expect(entries.filter(({ sent }) => sent).map(({ id }) => id)).toEqual(
              publishes ? [upload.body.id] : [],
            );
            if (wrong) expect(entries.find(({ id }) => id === decoy!.id)?.sent).toBe(false);
            expect(await store.requestState(f.deviceId, sessionId, message.requestId)).toBe(
              publishes ? "settled" : "pending",
            );
            expect(prompts()).toHaveLength(2);
          } finally {
            clock.mockRestore();
          }
          return;
        }
        expect(await remove()).toMatchObject({ status: 200 });
        if (confirmedRestart) {
          const afterRestart = await expectRestartedSettingsPush(f, {
            status: "idle",
            sendEnabled: true,
            reason: null,
          });
          expect(
            await afterRestart.http("/send", {
              sessionId,
              bootId: afterRestart.bootId,
              expectedRevision: 1,
              requestId: randomUUID(),
              text: "After confirmed completion",
            }),
          ).toMatchObject({ status: 200, body: { accepted: true } });
        }
        if (link) {
          await f.tickClaudeQueue();
          if (state === "link-limit") {
            expect((await f.live()).body.usageLimit).toMatchObject({
              agent: "devin",
              manual: "reset-unknown",
            });
            expect(await queue()).toMatchObject({
              body: { data: [{ text: "Later", status: "pending" }] },
            });
            expect(prompts()).toHaveLength(2);
          } else {
            await laterReceived.promise;
            await f.tickClaudeQueue();
            expect(prompts().map((call) => call.prompt)).toHaveLength(3);
            expect(prompts().at(-1)?.prompt).toBe("Later");
          }
        }
      } finally {
        observe.mockRestore();
        spy.mockRestore();
      }
    },
    45_000,
  );

  it("starts a ninth resumed session while the earlier turns are still running", async () => {
    const f = await fixture({ sessionCount: 9 });
    for (const sessionId of f.sessionIds) {
      expect(
        await f.http("/send", {
          sessionId,
          bootId: f.bootId,
          expectedRevision: 0,
          requestId: randomUUID(),
          text: "Hold this turn open.",
        }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
    }
    for (const sessionId of f.sessionIds) {
      expect(await f.live(sessionId)).toMatchObject({
        status: 200,
        body: { status: "running", turnId: expect.any(String) },
      });
    }
    f.release();
  });

  it("offers the native model catalog and reads capabilities, inspect, and idle live state", async () => {
    const f = await fixture();
    const modelCapabilities = await f.http("/managed/options?agent=devin&workspaceId=workspace");
    expect(modelCapabilities).toMatchObject({
      status: 200,
      body: {
        available: true,
        messageTextLimitBytes: MAX_ACP_PROMPT_BYTES,
        workspaces: [{ id: workspaceId, name: "Offline workspace" }],
        provider: {
          create: { mode: "with-first-message", catalogScope: "workspace" },
          models: { selection: "variants" },
          contextUsage: "last-request",
        },
        models: [baseModel, alternateModel].map((id) => ({
          id,
          efforts: [],
          serviceTierIds: [],
          maxContextTokens: 200_000,
          variants: [{ id, maxContextTokens: 200_000 }],
        })),
        permissionModes: ["auto", "accept-edits", "smart", "dangerous"].map((id) => ({ id })),
      },
    });
    const { sessionId } = f;
    const initial = await f.live();
    const { runtimeBootId } = initial.body;
    expect(runtimeBootId).toEqual(expect.any(String));
    expect(initial).toEqual({ status: 200, body: liveBody(sessionId, runtimeBootId, 0) });
    const base = {
      sessionId,
      runtimeBootId,
      executionMode: "devin-print",
      status: "idle",
      reason: null,
    };
    expect(await f.http(`/managed/capabilities?sessionId=${sessionId}`)).toMatchObject({
      status: 200,
      body: {
        ...base,
        planProgress: { live: true },
        features: {
          send: { available: true },
          stop: { available: false, reason: "session-not-running" },
          "settings-state": { available: true },
          settings: { available: true },
          resources: { available: true },
          files: { available: true },
          context: { available: false, reason: "unsupported-operation" },
          // Devin asks over ACP while a turn waits; nothing waits now.
          approve: { available: false, reason: "no-pending-approval" },
          answer: { available: false, reason: "unsupported-operation" },
          inspect: { available: true },
          resume: { available: false, reason: "permission_denied" },
          usage: { available: false, reason: "usage-not-reported" },
          "queue-list": { available: true },
          "queue-add": { available: true },
          "usage-limit-cancel": { available: false, reason: "usage-limit-continue-unavailable" },
          "usage-limit-continue": { available: false, reason: "usage-limit-continue-unavailable" },
        },
      },
    });
    expect(await f.http(`/managed/inspect?sessionId=${sessionId}`)).toEqual({
      status: 200,
      body: { ...base, revision: 0, turnId: null, approvals: [] },
    });
    expect(f.calls).toEqual(
      expect.arrayContaining([
        {
          method: "session.request",
          params: { operation: "provider-options", agent: "devin", workspaceId },
        },
        ...["live", "capabilities", "inspect"].map((operation) => ({
          method: "session.request",
          params: {
            operation,
            sessionId,
            experimentalEnabled: true,
          },
        })),
      ]),
    );
    expect(f.calls.filter(({ method }) => method === "control.receipt")).toEqual([]);
    expect(f.runtimeCalls()).toEqual([modelQuery, version, auth]);
  });

  it("creates only with a first prompt and exposes the new session ID in its HTTP receipt", async () => {
    const f = await fixture();
    const input = { agent: "devin", bootId: f.bootId, workspaceId };
    const empty = requestIds.empty;
    expect(await f.http("/managed/create", { ...input, requestId: empty })).toEqual(
      refusal("missing_prompt", 400),
    );
    expect(await f.receipt(empty)).toEqual({
      status: 200,
      body: { found: false, requestId: empty },
    });
    expect(f.runtimeCalls()).toEqual([]);

    const requestId = requestIds.create;
    const prompt = "First Devin message";
    const response = await f.http("/managed/create", {
      ...input,
      requestId,
      prompt,
      model: alternateModel,
      permissionMode: "auto",
    });
    const { runtimeBootId } = response.body;
    expect(runtimeBootId).toEqual(expect.any(String));
    const ack = {
      accepted: true,
      completed: true,
      requestId,
      runtimeBootId,
      executionMode: "devin-print",
      controlOutcome: "accepted",
      sessionId: f.createdId,
    };
    expect(response).toEqual({ status: 200, body: ack });
    expect(
      f.calls.filter(
        ({ params }) => (params as { operation?: string }).operation === "provider-create",
      ),
    ).toEqual([
      {
        method: "session.request",
        params: {
          operation: "provider-create",
          agent: "devin",
          requestId,
          prompt,
          workspaceId,
          model: alternateModel,
          permissionMode: "auto",
          deviceId: f.deviceId,
        },
      },
    ]);
    expect(await f.runtimeReceipt(requestId)).toEqual(
      acceptedReceipt(ack, "create", requestId, `devin-create:${requestId}`, runtimeBootId, null)
        .body,
    );
    const receipt = await f.receipt(requestId);
    expect(receipt).toEqual(
      acceptedReceipt(ack, "create", requestId, f.createdId, runtimeBootId, null),
    );
    const running = await f.live(receipt.body.sessionId as string);
    const turnId = running.body.turnId as string;
    expect(turnId).toEqual(expect.any(String));
    expect(running).toEqual({
      status: 200,
      body: liveBody(f.createdId, runtimeBootId, 1, { running: turnId }),
    });
    expect(new DevinSessionSettings(f.data).get("new-otter")).toEqual({
      model: alternateModel,
      permissionMode: "auto",
    });
    f.release();
    await expect
      .poll(() => f.live(f.createdId))
      .toEqual({
        status: 200,
        body: liveBody(f.createdId, runtimeBootId, 2, { completed: turnId }),
      });
    // The receipt confirms dispatch. The fixture writes its prompt log before completing the turn.
    expect(f.runtimeCalls()).toEqual([
      version,
      auth,
      modelQuery,
      {
        cwd: "<workspace>",
        acp: ["session/new"],
        // Read only is Devin's ACP "ask" mode, which answers without changing code.
        config: { model: alternateModel, mode: "ask" },
        prompt,
      },
    ]);
  });

  it("lists the session and its reply for a paired Web client when Devin persists after create acknowledges", async () => {
    const f = await fixture({ storeAfterTurn: true });
    const requestId = requestIds.create;
    const prompt = "Persist after acknowledging the start";
    const created = await f.http("/managed/create", {
      agent: "devin",
      bootId: f.bootId,
      workspaceId,
      requestId,
      model: alternateModel,
      prompt,
    });
    expect(created).toMatchObject({
      status: 200,
      body: { accepted: true, completed: true, sessionId: f.createdId },
    });
    expect(await f.receipt(requestId)).toMatchObject({
      status: 200,
      body: { status: "accepted", sessionId: f.createdId },
    });
    f.release();
    await expect.poll(f.runtimeCalls).toContainEqual({ persisted: "new-otter" });
    await expect
      .poll(() => f.http("/catalog"))
      .toMatchObject({
        status: 200,
        body: {
          sessions: expect.arrayContaining([
            expect.objectContaining({ id: f.createdId, agent: "devin", availability: "readable" }),
          ]),
        },
      });
    expect(await f.http(`/events?sessionId=${f.createdId}&limit=10`)).toMatchObject({
      status: 200,
      body: {
        events: expect.arrayContaining([
          expect.objectContaining({ content: "Persisted Devin reply" }),
        ]),
      },
    });
    expect(f.runtimeCalls().filter((call) => call.prompt === prompt)).toHaveLength(1);
  });

  it("stages model and permission for the next print turn, then sends and stops it", async () => {
    const f = await fixture();
    const { sessionId, deviceId, bootId } = f;
    const { runtimeBootId } = (await f.live()).body;
    const control = { bootId, sessionId };
    const settingsAck = {
      accepted: true,
      completed: true,
      appliesTo: "next-turn",
      sessionId,
      runtimeBootId,
      requestId: requestIds.settings,
    };
    expect(
      await f.http("/managed/action", {
        ...control,
        operation: "settings",
        requestId: requestIds.settings,
        expectedRevision: 0,
        model: alternateModel,
        permissionMode: "auto",
      }),
    ).toEqual({ status: 200, body: settingsAck });
    expect(await f.receipt(requestIds.settings)).toEqual(
      acceptedReceipt(settingsAck, "settings", requestIds.settings, sessionId, runtimeBootId, 0),
    );
    expect(new DevinSessionSettings(f.data).get(existing)).toEqual({
      model: alternateModel,
      permissionMode: "auto",
    });
    const choice = { modelId: alternateModel, permissionMode: "auto", maxContextTokens: 200_000 };
    expect(await f.http(`/managed/settings?sessionId=${sessionId}`)).toMatchObject({
      status: 200,
      body: {
        sessionId,
        available: true,
        revision: 1,
        current: choice,
        selected: choice,
        writable: { model: { available: true }, permissionMode: { available: true } },
      },
    });
    expect(f.runtimeCalls()).toEqual([version, auth, modelQuery]);
    expect(await f.live()).toEqual({ status: 200, body: liveBody(sessionId, runtimeBootId, 1) });

    const text = "Resume the Devin fixture";
    const sendAck = {
      accepted: true,
      completed: false,
      sessionId,
      runtimeBootId,
      requestId: requestIds.send,
    };
    expect(
      await f.http("/send", { ...control, requestId: requestIds.send, expectedRevision: 1, text }),
    ).toEqual({ status: 200, body: sendAck });
    expect(await f.receipt(requestIds.send)).toEqual(
      acceptedReceipt(sendAck, "send", requestIds.send, sessionId, runtimeBootId, 1),
    );
    const runtimeCalls = [
      version,
      auth,
      modelQuery,
      auth,
      {
        cwd: "<workspace>",
        acp: ["session/load", existing],
        config: { model: alternateModel, mode: "ask" },
        prompt: text,
      },
    ];
    await expect.poll(f.runtimeCalls).toEqual(runtimeCalls);
    const running = await f.live();
    const turnId = running.body.turnId as string;
    expect(turnId).toEqual(expect.any(String));
    expect(running).toEqual({
      status: 200,
      body: liveBody(sessionId, runtimeBootId, 2, { running: turnId }),
    });

    const stopAck = {
      accepted: true,
      completed: false,
      sessionId,
      runtimeBootId,
      requestId: requestIds.stop,
    };
    expect(
      await f.http("/stop", {
        ...control,
        requestId: requestIds.stop,
        expectedRevision: 2,
        turnId,
      }),
    ).toEqual({ status: 200, body: stopAck });
    await expect
      .poll(() => f.live())
      .toEqual({
        status: 200,
        body: liveBody(sessionId, runtimeBootId, 4, { completed: turnId }),
      });
    expect(await f.receipt(requestIds.stop)).toEqual(
      acceptedReceipt(stopAck, "stop", requestIds.stop, sessionId, runtimeBootId, 2, turnId),
    );
    expect(f.runtimeCalls()).toEqual([...runtimeCalls, { cancel: true }]);
    const rpcControl = { sessionId, deviceId, runtimeBootId, experimentalEnabled: true };
    const controls = f.calls.filter(({ params }) =>
      ["settings", "send", "stop"].includes((params as { operation: string }).operation),
    );
    expect(controls).toEqual([
      {
        method: "session.request",
        params: {
          ...rpcControl,
          operation: "settings",
          requestId: requestIds.settings,
          expectedRevision: 0,
          model: alternateModel,
          permissionMode: "auto",
        },
      },
      {
        method: "session.request",
        params: {
          ...rpcControl,
          operation: "send",
          requestId: requestIds.send,
          expectedRevision: 1,
          text,
        },
      },
      {
        method: "session.request",
        params: {
          ...rpcControl,
          operation: "stop",
          requestId: requestIds.stop,
          expectedRevision: 2,
          turnId,
        },
      },
    ]);
  });

  it("uses the typed Provider for first-message creation and the shared serial queue", async () => {
    const f = await fixture();
    const provider = vi.spyOn(DevinSessionProvider.prototype, "request");
    const interventions = vi.spyOn(OrchestrationService.prototype, "laneControlled");
    cleanups.push(() => {
      provider.mockRestore();
      interventions.mockRestore();
    });

    const deviceId = f.deviceId;
    const rpc = (operation: string, fields: Record<string, unknown>) =>
      f.rpc(RUNTIME_METHODS.sessionRequest, { operation, deviceId, ...fields });
    const prompt = "Start the typed Devin session";
    const { createdId: sessionId } = f;
    expect(
      await rpc("create", { agent: "devin", requestId: requestIds.create, workspaceId, prompt }),
    ).toMatchObject({
      operation: "create",
      result: { accepted: true, completed: true, sessionId },
    });
    const { body } = await f.live(sessionId);
    expect(body).toMatchObject({
      status: "running",
      revision: 1,
      sendEnabled: false,
      turnId: expect.any(String),
    });
    const scope = { sessionId, experimentalEnabled: true };
    expect(await rpc("capabilities", scope)).toMatchObject({
      operation: "capabilities",
      result: {
        execution: { owner: "agentkib" },
        features: { "queue-list": { available: true }, "queue-add": { available: true } },
      },
    });

    const control = { ...scope, runtimeBootId: body.runtimeBootId };
    const text = "Keep this message in the queue";
    await expect(
      rpc("queue-add", { ...control, requestId: requestIds.send, expectedRevision: 0, text }),
    ).rejects.toThrow("stale-or-disabled-control");
    expect(
      await rpc("queue-add", {
        ...control,
        requestId: requestIds.queue,
        expectedRevision: 1,
        text,
      }),
    ).toMatchObject({
      operation: "queue-add",
      result: { accepted: true, completed: false, sessionId, requestId: requestIds.queue },
    });
    const legacyQueue = (await f.rpc("web.request", { operation: "queue-list", sessionId })) as {
      data: Array<{ id: string }>;
    };
    expect(legacyQueue.data).toMatchObject([{ status: "pending", text }]);
    expect(await rpc("queue-list", scope)).toMatchObject({
      operation: "queue-list",
      result: { sessionId, data: [{ id: legacyQueue.data[0]!.id, status: "pending", text }] },
    });
    expect(provider.mock.calls.map(([value]) => value.operation)).toEqual([
      "create",
      "capabilities",
      "queue-add",
      "queue-add",
      "queue-list",
    ]);
    expect(interventions.mock.calls.filter(([id]) => id === sessionId)).toEqual([
      [sessionId, "queue-add"],
    ]);
    f.release();
    await expect
      .poll(() => f.live(sessionId))
      .toMatchObject({
        status: 200,
        body: { status: "idle", completedTurnId: body.turnId },
      });
    expect(f.runtimeCalls().filter((call) => typeof call.prompt === "string")).toMatchObject([
      { prompt },
    ]);
  });

  it("refuses native steering, approval and answers but shares the host queue for print turns", async () => {
    const f = await fixture();
    const { sessionId, bootId } = f;
    const activeTurn = await f.http("/send", {
      sessionId,
      bootId,
      expectedRevision: 0,
      requestId: requestIds.send,
      text: "Keep the turn active for unsupported controls",
    });
    expect(activeTurn).toMatchObject({ status: 200, body: { accepted: true } });
    const runtimeCalls = [
      version,
      auth,
      {
        cwd: "<workspace>",
        acp: ["session/load", existing],
        config: {},
        prompt: "Keep the turn active for unsupported controls",
      },
    ];
    await expect.poll(f.runtimeCalls).toEqual(runtimeCalls);
    const running = await f.live();
    const { runtimeBootId } = running.body;
    const turnId = running.body.turnId as string;
    expect(turnId).toEqual(expect.any(String));
    const control = { agent: "devin", sessionId, bootId, expectedRevision: 1 };
    for (const { path, requestId, fields, error, reason } of [
      {
        path: "/managed/action",
        requestId: requestIds.steer,
        fields: { operation: "steer", text: "Interrupt" },
        error: "capability_unavailable",
      },
      {
        path: "/approve",
        requestId: requestIds.approve,
        fields: { turnId, approvalId: "fixture-approval", decision: "accept" },
        error: "approval_unavailable",
        reason: REMOTE_ERROR_CODES.interactionNoLongerPending,
      },
      {
        path: "/answer",
        requestId: requestIds.answer,
        fields: { turnId, questionId: "fixture-question", answers: { fixture: ["A"] } },
        error: "question_unavailable",
        reason: REMOTE_ERROR_CODES.interactionNoLongerPending,
      },
    ]) {
      expect(await f.http(path, { ...control, requestId, ...fields })).toEqual(
        refusal(error, 409, reason),
      );
      expect(await f.receipt(requestId)).toEqual({
        status: 200,
        body: { found: false, requestId },
      });
    }
    const dispatched = f.calls.filter(
      ({ method, params }) =>
        method === "session.request" &&
        ["steer", "approve", "answer"].includes((params as { operation: string }).operation),
    );
    expect(dispatched).toEqual([]);
    expect(f.runtimeCalls()).toEqual(runtimeCalls);
    expect(await f.live()).toEqual({ status: 200, body: running.body });
    const userQueue = {
      ...control,
      requestId: requestIds.queue,
      operation: "queue-add",
      text: "User queued this",
    };
    const accepted = await f.http("/managed/action", userQueue);
    expect(accepted).toMatchObject({ status: 200, body: { accepted: true } });
    expect(await f.http("/managed/action", userQueue)).toEqual(accepted);
    expect(
      await f.http("/managed/action", { ...userQueue, text: "Different message" }),
    ).toMatchObject({ status: 409, body: { error: "request_id_conflict" } });
    expect(await f.receipt(requestIds.queue)).toMatchObject({
      status: 200,
      body: { found: true, operation: "queue-add", sessionId, status: "accepted" },
    });
    // The Worker uses the same session-control entry as a user's queue action.
    const workerRequest = "10000000-0000-4000-8000-000000000010";
    const workerQueued = (await f.rpc("web.request", {
      sessionId,
      runtimeBootId,
      requestId: workerRequest,
      deviceId: "agentkib-local-owner",
      expectedRevision: 1,
      experimentalEnabled: true,
      operation: "queue-add",
      text: "Worker queued this",
    })) as { queuedSubmission: { id: string } };
    const path = `/managed/queue?sessionId=${sessionId}`;
    const queued = await f.http(path);
    expect(queued).toMatchObject({
      status: 200,
      body: {
        data: [
          { text: "User queued this", status: "pending" },
          { id: workerQueued.queuedSubmission.id, text: "Worker queued this", status: "pending" },
        ],
      },
    });
    const [userItem, workerItem] = queued.body.data as Array<{ id: string }>;
    expect(
      await f.http("/managed/action", {
        ...control,
        requestId: "10000000-0000-4000-8000-000000000011",
        operation: "queue-delete",
        queuedSubmissionId: userItem!.id,
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });
    expect(
      await f.http("/managed/action", {
        ...control,
        requestId: "10000000-0000-4000-8000-000000000012",
        operation: "queue-update",
        queuedSubmissionId: workerItem!.id,
        text: "Edited Worker message",
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });

    f.release();
    await expect
      .poll(() => f.live())
      .toMatchObject({
        status: 200,
        body: { status: "idle", completedTurnId: turnId },
      });
    const { sessions } = (await f.rpc("claude.managed", {
      operation: "schedule-list",
      serialOnly: true,
    })) as {
      sessions: Array<{
        sessionId: string;
        runtimeBootId: string;
        revision: number;
        next: {
          itemId: string;
          requestId: string;
          deviceId: string;
        };
      }>;
    };
    const scheduled = sessions.find((session) => session.sessionId === sessionId)!;
    expect(scheduled.next).toMatchObject({
      itemId: workerItem!.id,
      deviceId: "agentkib-local-owner",
    });
    const identity = {
      sessionId,
      itemId: scheduled.next.itemId,
      requestId: scheduled.next.requestId,
      deviceId: scheduled.next.deviceId,
      runtimeBootId: scheduled.runtimeBootId,
      expectedRevision: scheduled.revision,
    };
    const permit = (await f.rpc("claude.managed", {
      ...identity,
      operation: "schedule-prepare",
    })) as { permitId: string; expectedRevision: number };
    expect(
      await f.rpc("claude.managed", {
        ...identity,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
        expectedRevision: permit.expectedRevision,
      }),
    ).toMatchObject({ accepted: true });
    await expect
      .poll(f.runtimeCalls)
      .toContainEqual(expect.objectContaining({ prompt: "Edited Worker message" }));
    expect(await f.http(path)).toMatchObject({ status: 200, body: { data: [] } });
  });
});
