import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, realpath, writeFile, rm } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import {
  acceptanceClaudeSocket,
  withDesktopAcceptanceSequence,
} from "./desktop-acceptance-launch.mjs";
import { verifyDesktopPersistenceInventory } from "./desktop-persistence-inventory.mjs";
import {
  seedOpenCodePersistence,
  verifyOpenCodePersistence,
} from "./desktop-persistence-opencode.mjs";
import { readPairedPersistenceCatalog } from "./desktop-persistence-pairing.mjs";

const model = "claude-haiku-5-5";
const fixtureName = "Persistence terminal lead";
const returnedTitle = "Persistence returned terminal";
const restartLeadTitle = "Persistence restart lead";
const declinedTitle = "Persistence declined terminal";
const options = {
  desktopEnabled: false,
  policy: {
    enabled: false,
    onlyAway: false,
    categories: { approval: true, question: false, completed: false, failed: true },
    quietHours: { start: "22:17", end: "07:43" },
    workerResults: true,
  },
};
const marker = (name) => "roundtrip-report-" + name;
const unique = (items) => [...new Set(items)].sort();
const json = (file) => readFile(file, "utf8").then(JSON.parse);
const readOptional = (file) =>
  readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
const trace = (context) => path.join(context.scratch, "native-stdin.jsonl");
const ledger = (context) => path.join(context.data, "codex-managed", "executions.sqlite");
const fixtureFile = (context, name) => path.join(context.scratch, name);
const turnLog = async (file) =>
  (await readOptional(file)).split("\n").filter(Boolean).map(JSON.parse);

function seedDirectoryActivity(context, fixture) {
  // Seed only after the first candidate writer has exited. The downgrade stage
  // must be able to read the original record and leave the new private row untouched.
  const index = new DatabaseSync(path.join(context.data, "agentkib.db"), { readOnly: true });
  let salt;
  try {
    salt = index
      .prepare("SELECT value FROM schema_meta WHERE key='conversation_salt'")
      .get()?.value;
  } finally {
    index.close();
  }
  assert.equal(typeof salt, "string");
  const record = {
    id: randomUUID().replaceAll("-", "").repeat(2),
    workspace_id: fixture.workspaceId,
    workspace: fixture.workspace,
    home: path.join(context.home, ".codex"),
    native_id: null,
    title: "Persistence directory activity",
    created_at: "2025-04-05T07:00:00Z",
    released: false,
    adopted: false,
    snapshot: { revision: 0, status: "idle" },
  };
  const activity = Date.parse("2025-04-05T07:15:00Z");
  const digest = (value) => createHmac("sha256", salt).update(JSON.stringify(value)).digest();
  const key = digest([
    "agentkib/activity/v1/owner",
    path.resolve(context.data),
    record.workspace_id,
    "codex",
    record.id,
    JSON.stringify([record.created_at, record.workspace, record.home, null]),
  ]);
  const db = new DatabaseSync(ledger(context));
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS managed_session_activity_v1 (
        owner_key BLOB PRIMARY KEY NOT NULL CHECK(length(owner_key)=32),
        activity_ms INTEGER NOT NULL CHECK(activity_ms>0),
        kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 9),
        fact_digest BLOB NOT NULL CHECK(length(fact_digest)=32),
        source_seq INTEGER CHECK(source_seq>0)
      ) WITHOUT ROWID, STRICT`);
    db.prepare("INSERT INTO managed_sessions VALUES(?,?)").run(record.id, JSON.stringify(record));
    db.prepare("INSERT INTO managed_session_activity_v1 VALUES(?,?,?,?,NULL)").run(
      key,
      activity,
      7,
      digest(["synthetic-terminal", record.id]),
    );
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  fixture.directoryActivity = {
    id: record.id,
    activity,
    createdAt: Date.parse(record.created_at),
    key,
  };
}

async function until(description, signal, probe, timeout = 15_000) {
  const expires = Date.now() + timeout;
  do {
    signal.throwIfAborted();
    const result = await probe();
    if (result) return result;
    await delay(100, undefined, { signal });
  } while (Date.now() < expires);
  throw new Error("Timed out waiting for " + description);
}

function desktopReply(page, route, input) {
  return page.evaluate(({ route, input }) => window.desktopConversation.request(route, input), {
    route,
    input,
  });
}

async function desktop(page, route, input) {
  const reply = await desktopReply(page, route, input);
  assert.equal(
    reply.status ?? reply.statusCode,
    200,
    route.split("?")[0] + " failed: " + reply.body?.error,
  );
  return reply.body;
}
function local(page, sessionId, operation, fields = {}) {
  return page.evaluate((params) => window.agentkibDesktop.claude.request(params), {
    sessionId,
    operation,
    ...fields,
  });
}

async function bridgeRequest(context, endpoint, body, token) {
  const socketPath = acceptanceClaudeSocket(context.data);
  const info = await lstat(socketPath);
  assert(info.isSocket() && info.uid === process.getuid());
  const response = await new Promise((resolve, reject) => {
    const query = request(
      {
        socketPath,
        path: endpoint,
        method: "POST",
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(9_000)]),
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Connection: "close",
          ...(token && { Authorization: "Bearer " + token }),
        },
      },
      resolve,
    );
    query.once("error", reject);
    query.end(JSON.stringify(body));
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  const result = JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(response.statusCode, 200, endpoint + ": " + (result.reason ?? result.error ?? ""));
  return result;
}

async function terminalBridge(context, fixture, page) {
  const hello = {
    protocol: 1,
    nativeId: fixture.leadNativeId,
    cwd: fixture.workspace,
    cliVersion: "2.1.332",
    pluginVersion: "0.5.21",
    instanceId: randomUUID(),
    nativeCapabilities: {
      version: 1,
      available: [
        "session-identity",
        "session-messages",
        "session-usage",
        "credential-store",
        "credential-read",
      ],
    },
  };
  const prior = fixture.binding;
  let connection;
  if (prior) {
    connection = await bridgeRequest(
      context,
      "/v1/reconnect",
      { ...hello, bindingId: prior.id },
      prior.token,
    );
    assert.equal(connection.bindingId, prior.id, "Terminal binding changed after relaunch");
  } else {
    const { challenge } = await local(page, fixture.lead, "bridge-challenge");
    assert.equal(typeof challenge, "string");
    const decoded = JSON.parse(Buffer.from(challenge, "base64url").toString());
    assert.equal(decoded.socketPath, acceptanceClaudeSocket(context.data));
    connection = await bridgeRequest(context, "/v1/pair", { ...hello, ticket: decoded.ticket });
    fixture.binding = { id: connection.bindingId, token: connection.token };
  }
  const post = (endpoint, params) =>
    bridgeRequest(
      context,
      endpoint,
      {
        bindingId: connection.bindingId,
        leaseId: connection.leaseId,
        instanceId: hello.instanceId,
        nativeId: hello.nativeId,
        cwd: hello.cwd,
        ...params,
      },
      fixture.binding.token,
    );
  let seq = 0;
  const event = (event) => post("/v1/events", { events: [{ seq: ++seq, event }] });
  await event({
    type: "snapshot",
    snapshot: {
      ...hello,
      revision: 1,
      currentTurnId: null,
      status: "idle",
      waiting: null,
      messages: [],
      toolItems: [],
      streamText: "",
      usage: null,
      outbox: [],
      capabilities: {
        read: true,
        send: true,
        steer: true,
        queue: true,
        stop: true,
        approve: false,
        answer: false,
      },
    },
  });
  assert((await local(page, fixture.lead, "bridge-status")).connected);
  return {
    async reports(takenReports = []) {
      const result = await post("/v1/commands", {
        afterCommandId: null,
        waitMs: 0,
        takenReports,
        leadTools: true,
      });
      return result.lead?.reports ?? [];
    },
    async call(name, input = {}) {
      const result = await post("/v1/lead-call", { name, input });
      return JSON.parse(result.text);
    },
    close: () => event({ type: "invalidated", reason: "native-session-ended", revision: 2 }),
  };
}

async function terminalTranscript(home, workspace, transcripts, title) {
  const leadNativeId = randomUUID();
  const leadTranscript = path.join(transcripts, leadNativeId + ".jsonl");
  const at = Date.now() - 90_000;
  let parentUuid = null;
  const newRow = (type, fields, offset) => {
    const row = {
      type,
      uuid: randomUUID(),
      parentUuid,
      sessionId: leadNativeId,
      cwd: workspace,
      entrypoint: "cli",
      timestamp: new Date(at + offset).toISOString(),
      isSidechain: false,
      ...fields,
    };
    parentUuid = row.uuid;
    return row;
  };
  const rows = [
    newRow("user", { message: { role: "user", content: title } }, 0),
    newRow(
      "assistant",
      {
        message: {
          id: "msg_" + randomUUID(),
          role: "assistant",
          model,
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Ready to receive fixture reports." }],
        },
      },
      1,
    ),
    newRow("system", { subtype: "turn_duration", durationMs: 3 }, 3),
    newRow("permission-mode", { permissionMode: "default" }, 4),
  ];
  await writeFile(leadTranscript, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", {
    mode: 0o600,
  });
  await appendFile(
    path.join(home, ".claude/history.jsonl"),
    JSON.stringify({
      sessionId: leadNativeId,
      project: workspace,
      display: title,
      timestamp: at,
    }) + "\n",
    { mode: 0o600 },
  );
  return { title, workspace, leadNativeId, leadTranscript };
}

async function prepare(context) {
  const workspace = fixtureFile(context, "workspace");
  const transcripts = path.join(
    context.home,
    ".claude",
    "projects",
    workspace.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(transcripts, { recursive: true, mode: 0o700 });
  await mkdir(path.join(workspace, ".git"), { recursive: true });
  const lead = await terminalTranscript(context.home, workspace, transcripts, fixtureName);
  const returned = await terminalTranscript(context.home, workspace, transcripts, returnedTitle);
  const restartLead = await terminalTranscript(
    context.home,
    workspace,
    transcripts,
    restartLeadTitle,
  );
  const declined = await terminalTranscript(context.home, workspace, transcripts, declinedTitle);
  const fake = await readFile(new URL("./desktop-persistence-claude.cjs", import.meta.url), "utf8");
  const fakePath = fixtureFile(context, "claude.cjs");
  await writeFile(fakePath, fake, { mode: 0o600 });
  await writeFile(
    path.join(context.fixtureBin, "claude"),
    "#!/bin/sh\nexec " +
      [process.execPath, fakePath]
        .map((entry) => "'" + entry.replaceAll("'", "'\\''") + "'")
        .join(" ") +
      ' "$@"\n',
    { mode: 0o700 },
  );
  return {
    ...lead,
    returned,
    restartLead,
    declined,
    transcripts,
    bootIds: [],
    reports: {},
    deliveries: {},
  };
}

async function verifyReturnedTerminal(context, page, fixture, stage, onConnect) {
  const target = fixture.returned;
  if (stage === 0) {
    target.lead = await until(
      "terminal to hand back",
      context.signal,
      async () =>
        (await desktop(page, "/catalog")).sessions.find(({ title }) => title === target.title)?.id,
    );
    const initial = await terminalBridge(context, target, page);
    await initial.close();
    const { bootId } = await desktop(page, "/access");
    const current = await live(page, target.lead);
    const adopted = await desktop(page, "/managed/action", {
      operation: "adopt-terminal",
      agent: "claude-code",
      sessionId: target.lead,
      bootId,
      requestId: randomUUID(),
      expectedRevision: current.revision,
    });
    assert(adopted.accepted, "The old backend could not adopt the synthetic terminal");
    const managed = await live(page, target.lead);
    const released = await desktop(page, "/managed/release", {
      agent: "claude-code",
      sessionId: target.lead,
      bootId,
      requestId: randomUUID(),
      expectedRevision: managed.revision,
    });
    assert(
      released.accepted && released.completed,
      "The old backend could not return the terminal",
    );
  }
  const record = await json(path.join(context.data, "claude-managed", target.lead + ".json"));
  const handoverSecond = Math.floor(Date.parse(record.terminalHandoverAt) / 1_000);
  await until(
    "foreground starts in a later clock second",
    context.signal,
    () => Math.floor(Date.now() / 1_000) > handoverSecond,
    2_000,
  );
  const config = path.join(context.home, ".claude");
  const child = spawn(
    "/usr/bin/sandbox-exec",
    [
      "-f",
      context.sandbox,
      process.execPath,
      fixtureFile(context, "claude.cjs"),
      "fixture-foreground",
      target.leadNativeId,
      target.workspace,
    ],
    {
      env: { HOME: context.home, CLAUDE_CONFIG_DIR: config },
      cwd: target.workspace,
      stdio: ["pipe", "ignore", "ignore"],
      signal: context.signal,
    },
  );
  const stopped = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", () => {
      if (!child.pid) resolve();
    });
  });
  try {
    const registry = path.join(config, "sessions", child.pid + ".json");
    await until(
      "isolated foreground registry",
      context.signal,
      async () => (await readOptional(registry)).length > 0,
      6_000,
    );
    const bridge = await terminalBridge(context, target, page);
    assert.equal((await live(page, target.lead)).execution?.owner, "terminal");
    await onConnect?.();
    await bridge.close();
    return true;
  } finally {
    child.stdin.destroy();
    child.kill();
    await stopped;
  }
}

async function primeRestartHandover(context, page, fixture) {
  const target = fixture.returned;
  const lead = fixture.restartLead;
  lead.lead = (await desktop(page, "/catalog")).sessions.find(
    ({ title }) => title === lead.title,
  )?.id;
  assert(lead.lead, "Restart project Agent is missing from the directory");
  const project = await terminalBridge(context, lead, page);
  await project.reports();
  await verifyReturnedTerminal(context, page, fixture, 1, async () => {
    const assigned = await local(page, lead.lead, "lead-assign-workers", {
      workers: [target.lead],
    });
    target.lane = assigned.lead?.workers?.find(({ sessionId }) => sessionId === target.lead)?.name;
    assert(target.lane, "Candidate could not assign the connected terminal Worker");
    target.preRestartBoot = (await live(page, target.lead)).runtimeBootId;
    assert(target.preRestartBoot);
  });
  await project.close();
  assert(!(await local(page, target.lead, "bridge-status")).connected);
  const record = await json(path.join(context.data, "claude-managed", target.lead + ".json"));
  assert(record.released && record.terminalReturn === "terminal");
  return { stage: "terminal-exit", disconnected: true };
}

async function adoptWorkerAfterRestart(context, page, fixture) {
  const target = fixture.returned;
  const before = await live(page, target.lead);
  assert(before.runtimeBootId && before.runtimeBootId !== target.preRestartBoot);
  assert.notEqual(before.execution?.owner, "agentkib");
  assert(!(await local(page, target.lead, "bridge-status")).connected);
  const opened = "/sessions?sessionId=" + encodeURIComponent(target.lead);
  await page.evaluate((route) => {
    location.hash = route;
  }, opened);
  await until("Worker adopted after open", context.signal, async () => {
    const state = await live(page, target.lead);
    return state.execution?.owner === "agentkib" && state.sendEnabled === true;
  });
  const bridge = await terminalBridge(context, fixture.restartLead, page);
  await bridge.reports();
  const marker = "roundtrip-recovered-terminal-worker";
  const sent = await bridge.call("worker_send", {
    worker: target.lane,
    text: marker,
    title: marker,
  });
  assert(sent.accepted, "Project Agent could not dispatch to the automatically adopted Worker");
  await until("new backend finishes adopted Worker turn", context.signal, async () => {
    const inputs = (await turnLog(trace(context))).filter(({ text }) => text.includes(marker));
    assert(inputs.length <= 1, "Adopted Worker received duplicate native input");
    if (inputs.length !== 1 || (await live(page, target.lead)).status !== "idle") return false;
    const rows = await turnLog(target.leadTranscript);
    assert.equal(
      rows.filter((row) => row.type === "user" && String(row.message?.content).includes(marker))
        .length,
      1,
    );
    return true;
  });
  await bridge.close();
  await page.evaluate(() => {
    location.hash = "/";
  });
  await verifyReturnedTerminal(context, page, fixture, 1);
  const record = await json(path.join(context.data, "claude-managed", target.lead + ".json"));
  assert(record.released && record.terminalReturn === "terminal");
  return { runtimeRestarted: true, automaticAdoption: true, nativeDispatches: 1 };
}

async function verifyDeclinedTerminal(context, page, fixture, stage) {
  const target = fixture.declined;
  if (stage === 0) {
    target.lead = await until(
      "terminal to disconnect",
      context.signal,
      async () =>
        (await desktop(page, "/catalog")).sessions.find(({ title }) => title === target.title)?.id,
    );
    await terminalBridge(context, target, page);
    const response = await local(page, target.lead, "bridge-disconnect");
    assert.equal(response.disconnected, true);
  }
  const status = await local(page, target.lead, "bridge-status");
  assert.equal(status.connected, false);
  assert.equal(status.hasBinding, false);
  assert.equal(status.autoConnect.declined, true);
  return true;
}

async function queueOnDisk(context, bindingId) {
  const queueFile = path.join(context.data, "claude-bridge", "lead-reports", bindingId + ".json");
  const legacy = JSON.parse((await readOptional(queueFile)) || "[]");
  const db = new DatabaseSync(ledger(context), { readOnly: true });
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE name='claude_terminal_report_queues'")
      .get();
    const row =
      hasTable &&
      db
        .prepare("SELECT record FROM claude_terminal_report_queues WHERE binding_id=?")
        .get(bindingId);
    return { legacy, sqlite: row ? JSON.parse(row.record) : [] };
  } finally {
    db.close();
  }
}

function pendingReportBatch(context, fixture) {
  const db = new DatabaseSync(ledger(context), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(fixture.lead);
    return JSON.parse(row.record).reportDeliveries?.find(({ text }) => text.includes(marker("B")));
  } finally {
    db.close();
  }
}

async function sendAndHoldWorker(context, page, fixture, bridge, name) {
  const hold = fixtureFile(context, "hold-" + name);
  await writeFile(hold, "1", { mode: 0o600 });
  try {
    const sent = await bridge.call("worker_send", {
      worker: fixture.lane,
      text: marker(name),
      title: marker(name),
    });
    assert(sent.accepted, "Worker refused the fixture request: " + sent.reason);
    await until("native input for " + name, context.signal, async () =>
      (await turnLog(trace(context))).some(({ text }) => text.includes(marker(name))),
    );
    await bridge.close();
    assert(!(await local(page, fixture.lead, "bridge-status")).connected);
  } finally {
    await rm(hold, { force: true });
  }
  const stored = await until(
    "durable Worker report " + name,
    context.signal,
    async () => {
      if (name === "B") {
        const batch = pendingReportBatch(context, fixture);
        if (!batch) return undefined;
        assert(Number.isFinite(batch.notBefore) && batch.notBefore > Date.now());
        assert(!batch.attempted, "Candidate already attempted to send the report batch");
        fixture.batchDeadline = batch.notBefore;
        return { id: batch.reportId };
      }
      const queues = await queueOnDisk(context, fixture.binding.id);
      const items = [...queues.legacy, ...queues.sqlite].filter(({ text }) =>
        text.includes(marker(name)),
      );
      return items[0];
    },
    35_000,
  );
  fixture.reports[name] = stored.id;
  assert(
    stored.id &&
      unique(Object.values(fixture.reports)).length === Object.keys(fixture.reports).length,
  );
}

async function receive(context, fixture, bridge, names, { before, notBefore } = {}) {
  let offeredAt;
  let observedEmptyBeforeDeadline = false;
  const expected = names.map((name) => fixture.reports[name]).sort();
  const timeout =
    before !== undefined
      ? before - Date.now()
      : notBefore !== undefined
        ? Math.max(0, notBefore - Date.now()) + 15_000
        : undefined;
  const entries = await until(
    "all expected terminal reports",
    context.signal,
    async () => {
      const items = await bridge.reports();
      offeredAt = Date.now();
      if (before !== undefined)
        assert(offeredAt < before, "The old host did not offer the batch before notBefore");
      if (!items.length) {
        if (notBefore !== undefined && offeredAt < notBefore) observedEmptyBeforeDeadline = true;
        return null;
      }
      if (notBefore !== undefined) {
        assert(offeredAt >= notBefore, "The old host offered the batch before notBefore");
        assert(observedEmptyBeforeDeadline, "No empty outbox read completed before notBefore");
      }
      fixture.lastOffers = items.map(({ id, text }) => ({
        id,
        markers: ["A", "B", "C"].filter((name) => text.includes(marker(name))),
        probe: /roundtrip-probe-[0-3]/.test(text),
      }));
      assert.deepEqual(
        unique(items.map(({ id }) => id)),
        expected,
        "Report was duplicated or lost across the version change",
      );
      assert.equal(items.length, expected.length);
      return items;
    },
    timeout,
  );
  for (const item of entries) {
    const name = names.find((name) => fixture.reports[name] === item.id);
    assert.deepEqual(
      ["A", "B", "C"].filter((name) => item.text.includes(marker(name))),
      [name],
    );
    assert.equal(fixture.deliveries[name] ?? 0, 0);
    fixture.deliveries[name] = 1;
    // The mock terminal writes the same native report ID that it acknowledges to the real broker.
    const rows = await turnLog(fixture.leadTranscript);
    const uuid = randomUUID();
    const row = {
      type: "user",
      uuid,
      parentUuid: rows.at(-1).uuid,
      sessionId: fixture.leadNativeId,
      cwd: fixture.workspace,
      entrypoint: "cli",
      timestamp: new Date().toISOString(),
      message: { role: "user", content: item.text + "\n\n[AgentKib report ID: " + item.id + "]" },
    };
    await appendFile(fixture.leadTranscript, JSON.stringify(row) + "\n");
    await appendFile(trace(context), JSON.stringify({ reportId: item.id, text: item.text }) + "\n");
  }
  assert.deepEqual(await bridge.reports(expected), []);
  assert.deepEqual(await bridge.reports(), []);
  return offeredAt;
}

async function live(page, id) {
  return desktop(page, "/live?sessionId=" + encodeURIComponent(id));
}

async function createManaged(page, workspaceId) {
  const { bootId } = await desktop(page, "/access");
  const created = await desktop(page, "/managed/create", {
    workspaceId,
    agent: "claude-code",
    bootId,
    requestId: randomUUID(),
    model,
    permissionMode: "plan",
  });
  assert(
    created.accepted && created.sessionId,
    "Old backend could not create a managed Claude fixture",
  );
  return created.sessionId;
}

async function sendManaged(context, page, id, stage) {
  const message = "roundtrip-probe-" + stage;
  const { bootId } = await desktop(page, "/access");
  const sent = await until(
    "ordinary session send admission at stage " + stage,
    context.signal,
    async () => {
      const current = await live(page, id);
      const reply = await desktopReply(page, "/send", {
        agent: "claude-code",
        sessionId: id,
        requestId: randomUUID(),
        bootId,
        expectedRevision: current.revision,
        text: message,
      });
      const status = reply.status ?? reply.statusCode;
      // The old desktop can hold the shared admission slot while draining restored work.
      // A definite pre-dispatch rejection is safe to try again. An unknown result is not.
      if (
        stage === 2 &&
        status === 409 &&
        reply.body?.error === "operation_busy" &&
        reply.body.controlOutcome === "not-dispatched"
      )
        return undefined;
      assert.equal(status, 200, "/send failed: " + reply.body?.error);
      return reply.body;
    },
    5_000,
  );
  assert(sent.accepted, "Real packaged backend refused a managed send: " + sent.reason);
  const delivered = await until("managed send settled", context.signal, async () => {
    const input = (await turnLog(trace(context))).filter(({ text }) => text === message);
    assert(input.length <= 1, "Managed input was dispatched more than once");
    return input.length === 1 && (await live(page, id)).status === "idle" ? input[0] : null;
  });
  const transcript = path.join(context.prepared.transcripts, delivered.sessionId + ".jsonl");
  assert.equal(
    (await turnLog(transcript)).filter(
      (row) => row.type === "user" && row.message?.content === message,
    ).length,
    1,
  );
  return delivered.sessionId;
}

async function notificationState(page) {
  const { desktopEnabled, policy } = await page.evaluate(() =>
    window.agentkibDesktop.notifications.status(),
  );
  return { desktopEnabled, policy };
}

async function saveNotificationPolicy(page, settings) {
  await page.evaluate(async ({ desktopEnabled, policy }) => {
    await window.agentkibDesktop.notifications.update({ desktopEnabled });
    await window.agentkibDesktop.notifications.update(policy);
  }, settings);
  assert.deepEqual(await notificationState(page), settings);
}

async function setupPairings(context, page, fixture) {
  const port = context.ports.web;
  await page.evaluate(
    ({ port, workspaceId }) =>
      window.agentkibDesktop.web.request({
        operation: "configure",
        enabled: true,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: [workspaceId],
        port,
      }),
    { port, workspaceId: fixture.workspaceId },
  );
  fixture.pairings = [];
  for (const name of ["Persistence read-only phone", "Persistence read-only browser"]) {
    const { code } = await page.evaluate(() =>
      window.agentkibDesktop.web.request({
        operation: "generate-code",
        access: "read",
      }),
    );
    assert.match(code?.value, /^\d{8}$/u);
    const { headers, body } = await pairedRequest(context, "/access");
    const cookie = headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    assert(cookie && body.csrfToken);
    const paired = await pairedRequest(context, "/pair", {
      cookie,
      csrf: body.csrfToken,
      input: { code: code.value, name },
    });
    assertReadOnly(paired.body);
    fixture.pairings.push({ cookie, id: paired.body.device.id });
  }
  assert.equal(unique(fixture.pairings.map(({ id }) => id)).length, 2);
}

async function pairedRequest(context, route, { cookie, csrf, input } = {}) {
  const origin = "http://127.0.0.1:" + context.ports.web;
  const reply = await fetch(origin + "/api/web/v1" + route, {
    method: input ? "POST" : "GET",
    headers: {
      Origin: origin,
      "X-AgentKib-Protocol": "2",
      ...(cookie && { Cookie: cookie }),
      ...(csrf && { "X-CSRF-Token": csrf }),
      ...(input && { "Content-Type": "application/json" }),
    },
    ...(input && { body: JSON.stringify(input) }),
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(6_000)]),
    redirect: "error",
  });
  if (!reply.ok) {
    const body = await reply.json().catch(() => null);
    const code = ["catalog_stale", "access_changed", "stale_boot"].find(
      (known) => known === body?.error,
    );
    const detail = code ? ` (${code})` : "";
    throw Object.assign(new Error(`Paired ${route} returned ${reply.status}${detail}`), {
      status: reply.status,
      code,
    });
  }
  return { headers: reply.headers, body: await reply.json() };
}

function assertReadOnly(access) {
  assert.equal(access.status, "approved");
  const device = access.device;
  assert(device?.id);
  assert.equal(device.send, false);
  assert.equal(device.approve, false);
  assert.notEqual(device.manage, true);
}

async function verifyPairings(context, fixture) {
  for (const { cookie, id } of fixture.pairings) {
    const access = await until("paired Web startup", context.signal, async () => {
      try {
        return (await pairedRequest(context, "/access", { cookie })).body;
      } catch (error) {
        if (error instanceof TypeError || error.status >= 500) return null;
        throw error;
      }
    });
    assertReadOnly(access);
    assert.equal(access.device.id, id);
    const { body } = await readPairedPersistenceCatalog(
      () => pairedRequest(context, "/catalog", { cookie }),
      context.signal,
    );
    assert(body.workspaces.some(({ id }) => id === fixture.workspaceId));
  }
  return fixture.pairings.length;
}

function hostState(context, id, edit) {
  const db = new DatabaseSync(ledger(context), { readOnly: !edit });
  try {
    const row = db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(id);
    assert(row, "Real old backend did not initialize the held session's host state");
    const state = JSON.parse(row.record);
    if (edit) {
      edit(state);
      db.prepare("UPDATE claude_host_states SET record=? WHERE session_id=?").run(
        JSON.stringify(state),
        id,
      );
    }
    return state;
  } finally {
    db.close();
  }
}

// Pin rare states on an old, real session only after its writer has stopped.
async function finishStage({ stage, prepared: fixture, ...context }) {
  if (stage === 1) fixture.openCode = await seedOpenCodePersistence(context.data);
  if (stage >= 2) await verifyOpenCodePersistence(context.data, fixture.openCode);
  if (stage === 2) {
    // The candidate has exited. The older host must read the still-open batch from disk.
    const batch = pendingReportBatch(context, fixture);
    assert.equal(batch?.reportId, fixture.reports.B);
    assert.equal(batch.notBefore, fixture.batchDeadline);
    assert(!batch.attempted && Date.now() < batch.notBefore);
    const { legacy, sqlite } = await queueOnDisk(context, fixture.binding.id);
    assert(!legacy.concat(sqlite).some(({ id }) => id === batch.reportId));
    seedDirectoryActivity(context, fixture);
  }
  if (stage !== 0) return;
  const work = (kind, status) => ({
    kind,
    status,
    id: randomUUID(),
    requestId: randomUUID(),
    deviceId: "agentkib-local-owner",
    originDeviceId: "agentkib-local-owner",
    input: "Synthetic held " + kind,
    createdAt: new Date().toISOString(),
    requiresAttachments: false,
    report: null,
    usage: null,
    ...(status === "unknown" && { outcomeUnconfirmed: true }),
  });
  fixture.limitReset = Date.now() + 6 * 3_600_000;
  hostState(context, fixture.heldSession, (state) => {
    state.paused = true;
    state.reason = "user-paused";
    const held = work("queue", "unknown");
    fixture.heldQueueId = held.id;
    fixture.heldQueueRequestId = held.requestId;
    state.work.push(work("report", "pending"), held);
    state.usageLimit = {
      agent: "claude-code",
      kind: "weekly",
      scope: null,
      message: "Synthetic quota hold",
      resetsAt: fixture.limitReset,
      continueAt: null,
      manual: "off",
      autoContinues: 0,
      bootId: fixture.bootIds[0],
      deviceId: "agentkib-local-owner",
    };
  });
  fixture.quitId = randomUUID();
  await writeFile(
    path.join(context.data, "quit-work.json"),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: fixture.quitId,
          sessionId: fixture.heldSession,
          agent: "claude-code",
          title: "Held round trip fixture",
          turnId: randomUUID(),
          evidence: {},
          phase: "unknown",
          reported: true,
        },
      ],
    }),
    { mode: 0o600 },
  );
}

function heldQueueEvidence(context, fixture) {
  const state = hostState(context, fixture.heldSession);
  const held = state.work.find(({ id }) => id === fixture.heldQueueId);
  return {
    status: held?.status ?? null,
    kind: held?.kind ?? null,
    sameRequest: held?.requestId === fixture.heldQueueRequestId,
    unconfirmed: held?.outcomeUnconfirmed === true,
    resumeRequired: state.queueResumeRequired === true,
    paused: state.paused,
    reason: state.reason,
    clearedInput: held?.input === "",
  };
}

async function verifyHeldState(context, page, fixture, stats) {
  const state = hostState(context, fixture.heldSession);
  const queue = heldQueueEvidence(context, fixture);
  stats.heldQueueEvidence = queue;
  stats.heldQueueNativeWrites = (await turnLog(trace(context))).filter(
    ({ text }) => typeof text === "string" && text.includes("Synthetic held queue"),
  ).length;
  assert.equal(state.paused, true);
  assert.equal(state.reason, "user-paused");
  assert(state.work.some(({ kind, status }) => kind === "report" && status === "pending"));
  assert(queue.kind === "queue" && queue.sameRequest && queue.unconfirmed);
  assert(
    queue.status === "unknown" ||
      (queue.status === "cancelled" && queue.resumeRequired && queue.clearedInput),
  );
  assert.equal(stats.heldQueueNativeWrites, 0);
  assert.equal(state.usageLimit?.resetsAt, fixture.limitReset);
  const entries = await page.evaluate(() => window.agentkibDesktop.home.interruptedQuitWork(true));
  assert(entries.some(({ id, status }) => id === fixture.quitId && status === "unknown"));
  assert.equal((await live(page, fixture.heldSession)).schedule.paused, true);
  return true;
}

async function drive(context, result) {
  const { prepared: fixture, stage: launch } = context;
  const stage = launch > 1 ? launch - 1 : launch;
  const browser = await chromium.connectOverCDP(context.cdpUrl, { timeout: 7_000 });
  try {
    const page = browser
      .contexts()
      .flatMap((item) => item.pages())
      .find((tab) => tab.url().startsWith("app://bundle/index.html"));
    assert(page, "Isolated packaged desktop renderer is missing");
    page.setDefaultTimeout(7_000);
    const runtime = await page.evaluate(() => window.agentkibDesktop.home.runtime());
    assert.equal(runtime.data_dir, context.data);
    const authorizationMarker = path.join(
      context.profile,
      "web",
      "notification-desktop-permission-requested",
    );
    await assert.rejects(lstat(authorizationMarker), { code: "ENOENT" });
    if (launch === 1) {
      const stats = { stage: "terminal-exit", version: runtime.app_version };
      result.stages.push(stats);
      stats.restartHandover = await primeRestartHandover(context, page, fixture);
      return;
    }
    if (stage === 0) {
      fixture.workspaceId = (
        await page.evaluate(
          (workspace) => window.agentkibDesktop.workspace.add(workspace),
          fixture.workspace,
        )
      ).id;
      await page.evaluate(
        (id) => window.agentkibDesktop.workspace.refreshSessions(id, true),
        fixture.workspaceId,
      );
      fixture.lead = await until(
        "indexed terminal Claude fixture",
        context.signal,
        async () =>
          (await desktop(page, "/catalog")).sessions.find((row) => row.title === fixtureName)?.id,
      );
      await setupPairings(context, page, fixture);
      fixture.worker = await createManaged(page, fixture.workspaceId);
      fixture.ordinary = await createManaged(page, fixture.workspaceId);
      fixture.heldSession = await createManaged(page, fixture.workspaceId);
      await sendManaged(context, page, fixture.heldSession, "held-seed");
      await saveNotificationPolicy(page, options);
      fixture.notification = await notificationState(page);
      assert.deepEqual(fixture.notification, options);
    }
    const boot = (await live(page, fixture.worker)).runtimeBootId;
    assert(boot && !fixture.bootIds.includes(boot), "Expected a fresh packaged backend process");
    fixture.bootIds.push(boot);
    const stats = { stage, version: runtime.app_version, managed: false, connected: false };
    result.stages.push(stats);
    if (stage === 2) {
      const downgradeBridge = await terminalBridge(context, fixture, page);
      const stableVersion = /^(\d+)\.(\d+)\.(\d+)$/.exec(runtime.app_version);
      assert(stableVersion, "Expected a stable downgrade version");
      const [major, minor, patch] = stableVersion.slice(1).map(Number);
      const respectsDeadline = major > 0 || minor > 37 || (minor === 37 && patch >= 9);
      fixture.downgradeSupportsDirectoryActivity =
        major > 0 || minor > 40 || (minor === 40 && patch >= 0);
      const planned = fixture.batchDeadline;
      const offeredAt = await receive(
        context,
        fixture,
        downgradeBridge,
        ["B"],
        respectsDeadline ? { notBefore: planned } : { before: planned },
      );
      stats.openBatchDelayMs = offeredAt - planned;
      // The extra Worker only opens B's batch. With two Workers the older host
      // keeps C in memory for its own completion window before persisting it.
      await local(page, fixture.lead, "lead-worker-remove", { worker: fixture.batchPeer });
      const { lead } = await local(page, fixture.lead, "lead-status");
      assert.deepEqual(
        lead?.workers.map(({ sessionId }) => sessionId),
        [fixture.worker],
      );
      await downgradeBridge.close();
      assert(!(await local(page, fixture.lead, "bridge-status")).connected);
      stats.openBatchDelivered = true;
    }
    stats.readOnlyDevices = await verifyPairings(context, fixture);
    assert.deepEqual(await notificationState(page), fixture.notification);
    if (stage === 1) {
      const next = {
        ...options,
        policy: { ...options.policy, quietHours: { start: "21:17", end: "06:43" } },
      };
      await saveNotificationPolicy(page, next);
      fixture.notification = next;
    }
    if (stage > 0) stats.heldState = await verifyHeldState(context, page, fixture, stats);
    if (stage === 1) {
      stats.restartHandover = await adoptWorkerAfterRestart(context, page, fixture);
      stats.returnedTerminal = true;
    } else {
      stats.returnedTerminal = await verifyReturnedTerminal(context, page, fixture, stage);
    }
    stats.declinedTerminal = await verifyDeclinedTerminal(context, page, fixture, stage);
    const catalog = await desktop(page, "/catalog");
    if (stage >= 2 && fixture.directoryActivity) {
      const expected = fixture.directoryActivity;
      const row = catalog.sessions.find(({ id }) => id === expected.id);
      assert(row, "The managed activity fixture disappeared from the catalog");
      assert.equal(
        Date.parse(row.updated_at),
        stage === 2 && fixture.downgradeSupportsDirectoryActivity !== true
          ? expected.createdAt
          : expected.activity,
      );
      const db = new DatabaseSync(ledger(context), { readOnly: true });
      try {
        assert.equal(
          db
            .prepare("SELECT activity_ms FROM managed_session_activity_v1 WHERE owner_key=?")
            .get(expected.key)?.activity_ms,
          expected.activity,
        );
      } finally {
        db.close();
      }
      stats.directoryActivity = true;
    }
    assert(
      [fixture.lead, fixture.worker].every((id) => catalog.sessions.some((row) => row.id === id)),
    );
    assert(
      (await live(page, fixture.worker)).schedule,
      "Managed schedule disappeared during round trip",
    );
    const settings = await desktop(
      page,
      "/managed/settings?agent=claude-code&sessionId=" + encodeURIComponent(fixture.worker),
    );
    assert.equal(settings.selected.permissionMode, "plan");
    await page.evaluate(() => window.agentkibDesktop.home.interruptedQuitWork());
    const ordinaryNativeId = await sendManaged(context, page, fixture.ordinary, stage);
    fixture.ordinaryNativeId ??= ordinaryNativeId;
    assert.equal(ordinaryNativeId, fixture.ordinaryNativeId);
    stats.managed = true;
    const bridge = await terminalBridge(context, fixture, page);
    if (stage === 0) await local(page, fixture.lead, "bridge-auto-connect", { enabled: false });
    assert.equal((await local(page, fixture.lead, "bridge-status")).autoConnect.enabled, false);
    stats.connected = true;
    if (stage === 0) {
      // Newer stable hosts require the terminal to advertise its tools before assignment.
      await bridge.reports();
      const picked = await local(page, fixture.lead, "lead-assign-workers", {
        workers: [fixture.worker],
      });
      fixture.lane = picked.lead?.workers?.find(
        (worker) => worker.sessionId === fixture.worker,
      )?.name;
      assert(fixture.lane, "Old backend did not assign a Claude Worker");
    } else {
      const owner = await local(page, fixture.lead, "lead-status");
      assert(
        owner.lead?.workers?.some(
          ({ sessionId, name }) => sessionId === fixture.worker && name === fixture.lane,
        ),
        "Project Agent assignment was lost across versions",
      );
    }
    if (stage === 1) {
      await receive(context, fixture, bridge, ["A"]);
      fixture.batchPeer = await createManaged(page, fixture.workspaceId);
      const picked = await local(page, fixture.lead, "lead-assign-workers", {
        workers: [fixture.batchPeer],
      });
      assert.deepEqual(
        picked.lead?.workers.map(({ sessionId }) => sessionId).sort(),
        [fixture.worker, fixture.batchPeer].sort(),
      );
    } else if (stage === 2) {
      // The earlier downgrade connection accepted the batch. This lease needs
      // its own tool handshake before it can dispatch the next Worker task.
      assert.deepEqual(await bridge.reports(), [], "Downgrade reconnect reoffered the batch");
    }
    if (stage < 3) {
      const name = "ABC"[stage];
      // Report A must come from the old version. Stage 1 writes B and stage 2 writes C.
      await sendAndHoldWorker(context, page, fixture, bridge, name);
      stats.reportPersisted = name;
    } else {
      try {
        await receive(context, fixture, bridge, ["C"]);
      } finally {
        result.finalOffers = fixture.lastOffers;
      }
      assert.deepEqual(fixture.deliveries, { A: 1, B: 1, C: 1 });
      const rows = await turnLog(fixture.leadTranscript);
      const inputs = await turnLog(trace(context));
      for (const [name, reportId] of Object.entries(fixture.reports)) {
        const acknowledgements = inputs.filter((entry) => entry.reportId === reportId);
        const native = rows.filter((entry) =>
          String(entry.message?.content).includes("[AgentKib report ID: " + reportId + "]"),
        );
        assert.equal(acknowledgements.length, 1);
        assert.equal(native.length, 1);
        for (const text of [acknowledgements[0].text, native[0].message.content])
          assert.deepEqual(
            ["A", "B", "C"].filter((key) => text.includes(marker(key))),
            [name],
          );
        assert.equal(
          inputs.filter((entry) => !entry.reportId && entry.text.includes(marker(name))).length,
          1,
        );
      }
      const ordinary = await turnLog(
        path.join(fixture.transcripts, fixture.ordinaryNativeId + ".jsonl"),
      );
      for (const phase of [0, 1, 2, 3]) {
        const text = "roundtrip-probe-" + phase;
        assert.equal(inputs.filter((entry) => entry.text === text).length, 1);
        assert.equal(
          ordinary.filter((row) => row.type === "user" && row.message?.content === text).length,
          1,
        );
      }
      result.deliveries = fixture.deliveries;
      result.ordinarySends = 4;
    }
  } finally {
    await browser.close();
  }
}

const [previous, candidate, output] = process.argv.slice(2);
assert(
  previous && candidate && output,
  "Usage: node run-desktop-persistence-roundtrip.mjs <stable executable> <candidate executable> <result.json>",
);
assert.notEqual(
  await realpath(previous),
  await realpath(candidate),
  "Expected distinct stable and candidate app paths",
);
const result = { passed: false, stages: [] };
try {
  await withDesktopAcceptanceSequence({
    executables: [previous, candidate, candidate, previous, candidate],
    prepare,
    exercise: (context) => drive(context, result),
    afterStop: async (context) => {
      await finishStage(context);
      result.stages[context.stage].inventory = await verifyDesktopPersistenceInventory({
        dataDir: context.data,
        profileDir: context.profile,
      });
    },
    timeoutMs: 285_000,
  });
  result.passed = true;
} catch (error) {
  // The uploaded evidence keeps only a fixed stage and category: raw messages can carry
  // temporary paths or local debugging endpoints. The thrown error still reaches the job log.
  result.failure = {
    stage: Math.max(0, result.stages.length - 1),
    category: failureCategory(error),
  };
  throw error;
} finally {
  await writeFile(output, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
}

function failureCategory(error) {
  if (error instanceof assert.AssertionError) return "assertion";
  if (error?.status === 409 && error.code === "catalog_stale") return "catalog-stale";
  const message = error instanceof Error ? error.message : "";
  if (/timed out/i.test(message)) return "timeout";
  if (/exited during acceptance/i.test(message)) return "app-exit";
  if (/interrupted/i.test(message)) return "interrupted";
  return "other";
}
