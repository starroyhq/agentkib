import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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

const model = "claude-haiku-5-5";
const fixtureName = "Persistence terminal lead";
const returnedTitle = "Persistence returned terminal";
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

async function desktop(page, route, input) {
  const reply = await page.evaluate(
    ({ route, input }) => window.desktopConversation.request(route, input),
    { route, input },
  );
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
    declined,
    transcripts,
    bootIds: [],
    reports: {},
    deliveries: {},
  };
}

async function verifyReturnedTerminal(context, page, fixture, stage) {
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
  assert.equal(record.released, true);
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
    await bridge.close();
    return true;
  } finally {
    child.stdin.destroy();
    child.kill();
    await stopped;
  }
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

async function receive(context, fixture, bridge, names) {
  const expected = names.map((name) => fixture.reports[name]).sort();
  const entries = await until("all expected terminal reports", context.signal, async () => {
    const items = await bridge.reports();
    if (!items.length) return null;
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
  });
  for (const item of entries) {
    const name = names.find((name) => fixture.reports[name] === item.id);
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
  const current = await live(page, id);
  const sent = await desktop(page, "/send", {
    agent: "claude-code",
    sessionId: id,
    requestId: randomUUID(),
    bootId,
    expectedRevision: current.revision,
    text: message,
  });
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
  if (!reply.ok)
    throw Object.assign(new Error("Paired " + route + " returned " + reply.status), {
      status: reply.status,
    });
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
    const { body } = await pairedRequest(context, "/catalog", { cookie });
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
    state.work.push(work("report", "pending"), work("queue", "unknown"));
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

async function verifyHeldState(context, page, fixture) {
  const state = hostState(context, fixture.heldSession);
  assert.equal(state.paused, true);
  assert.equal(state.reason, "user-paused");
  assert(state.work.some(({ kind, status }) => kind === "report" && status === "pending"));
  assert(state.work.some(({ kind, status }) => kind === "queue" && status === "unknown"));
  assert.equal(state.usageLimit?.resetsAt, fixture.limitReset);
  const entries = await page.evaluate(() => window.agentkibDesktop.home.interruptedQuitWork(true));
  assert(entries.some(({ id, status }) => id === fixture.quitId && status === "unknown"));
  assert.equal((await live(page, fixture.heldSession)).schedule.paused, true);
  return true;
}

async function drive(context, result) {
  const { prepared: fixture, stage } = context;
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
    if (stage > 0) stats.heldState = await verifyHeldState(context, page, fixture);
    stats.returnedTerminal = await verifyReturnedTerminal(context, page, fixture, stage);
    stats.declinedTerminal = await verifyDeclinedTerminal(context, page, fixture, stage);
    const catalog = await desktop(page, "/catalog");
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
    await sendManaged(context, page, fixture.ordinary, stage);
    stats.managed = true;
    const bridge = await terminalBridge(context, fixture, page);
    if (stage === 0) await local(page, fixture.lead, "bridge-auto-connect", { enabled: false });
    assert.equal((await local(page, fixture.lead, "bridge-status")).autoConnect.enabled, false);
    assert(
      !(await bridge.reports()).some(({ id }) => id === fixture.reports.A) || stage === 1,
      "A was offered again after the terminal acknowledged it",
    );
    stats.connected = true;
    if (stage === 0) {
      const picked = await local(page, fixture.lead, "lead-assign-workers", {
        workers: [fixture.worker],
      });
      fixture.lane = picked.lead?.workers?.find(
        (worker) => worker.sessionId === fixture.worker,
      )?.name;
      assert(fixture.lane, "Old backend did not assign a Claude Worker");
      await bridge.reports();
    } else {
      const owner = await local(page, fixture.lead, "lead-status");
      assert(
        owner.lead?.workers?.some(
          ({ sessionId, name }) => sessionId === fixture.worker && name === fixture.lane,
        ),
        "Project Agent assignment was lost across versions",
      );
    }
    if (stage === 1) await receive(context, fixture, bridge, ["A"]);
    if (stage < 3) {
      const name = "ABC"[stage];
      // Report A must come from the old version. Stage 1 writes B and stage 2 writes C.
      await sendAndHoldWorker(context, page, fixture, bridge, name);
      stats.reportPersisted = name;
    } else {
      try {
        await receive(context, fixture, bridge, ["B", "C"]);
      } finally {
        result.finalOffers = fixture.lastOffers;
      }
      assert.deepEqual(fixture.deliveries, { A: 1, B: 1, C: 1 });
      const rows = await turnLog(fixture.leadTranscript);
      const inputs = await turnLog(trace(context));
      for (const [name, reportId] of Object.entries(fixture.reports)) {
        assert.equal(inputs.filter((entry) => entry.reportId === reportId).length, 1);
        assert.equal(
          rows.filter((entry) =>
            String(entry.message?.content).includes("[AgentKib report ID: " + reportId + "]"),
          ).length,
          1,
        );
        assert.equal(
          inputs.filter((entry) => !entry.reportId && entry.text.includes(marker(name))).length,
          1,
        );
      }
      result.deliveries = fixture.deliveries;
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
    executables: [previous, candidate, previous, candidate],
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
  const message = error instanceof Error ? error.message : "";
  if (/timed out/i.test(message)) return "timeout";
  if (/exited during acceptance/i.test(message)) return "app-exit";
  if (/interrupted/i.test(message)) return "interrupted";
  return "other";
}
