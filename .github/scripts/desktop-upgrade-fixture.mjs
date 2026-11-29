import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export function seedNativeSessions({ home, root }) {
  const workspaceDir = path.join(root, "fixture-workspace");
  mkdirSync(workspaceDir);
  const workspace = realpathSync(workspaceDir);
  const codexHome = path.join(home, ".codex");
  const transcripts = path.join(codexHome, "sessions");
  const databasePath = path.join(codexHome, "state_5.sqlite");
  assert(!existsSync(databasePath), "The runner's Codex database is not empty");
  mkdirSync(transcripts, { recursive: true, mode: 0o700 });

  const now = Date.now();
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(
      "CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER)",
    );
    const insert = database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, 0, ?)");
    const sessions = [1, 2].map((number) => {
      const id = randomUUID();
      const title = "Upgrade fixture session " + number;
      const prompt = "Upgrade fixture prompt " + number;
      const reply = "Upgrade fixture reply " + number;
      const at = now - number * 60_000;
      const timestamp = new Date(at).toISOString();
      const file = path.join(transcripts, `rollout-${timestamp.replace(/:/g, "-")}-${id}.jsonl`);
      const rows = [
        { type: "session_meta", payload: { id, cwd: workspace, source: "cli", timestamp } },
        { type: "event_msg", payload: { type: "user_message", message: prompt } },
        { type: "event_msg", payload: { type: "agent_message", message: reply } },
      ];
      writeFileSync(
        file,
        rows
          .map((row, offset) =>
            JSON.stringify({
              timestamp: new Date(at + offset).toISOString(),
              ...row,
            }),
          )
          .join("\n") + "\n",
        { flag: "wx", mode: 0o600 },
      );
      insert.run(id, file, workspace, title, "cli", at);
      return { title, prompt, reply };
    });
    return { workspace, sessions };
  } finally {
    database.close();
  }
}

async function waitFor(label, read, duration = 45_000) {
  const deadline = performance.now() + duration;
  while (performance.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(250);
  }
  throw new Error("Timed out waiting for " + label);
}

async function withDeadline(label, work, duration = 15_000) {
  let timer;
  try {
    return await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for " + label)), duration);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function reserveLoopbackPort() {
  return withDeadline(
    "a free loopback port",
    () =>
      new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address();
          server.close((error) => (error ? reject(error) : resolve(port)));
        });
      }),
  );
}

async function webRequest(origin, route, { cookie, csrf, body } = {}) {
  const response = await fetch(origin + "/api/web/v1" + route, {
    method: body ? "POST" : "GET",
    headers: {
      Origin: origin,
      "X-AgentKib-Protocol": "2",
      ...(cookie && { Cookie: cookie }),
      ...(csrf && { "X-CSRF-Token": csrf }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    const code = typeof body?.error === "string" && /^[a-z0-9_-]{1,80}$/.test(body.error)
      ? body.error
      : undefined;
    throw Object.assign(
      new Error(`Local Web ${route} returned HTTP ${response.status}${code ? ` (${code})` : ""}`),
      { status: response.status, code },
    );
  }
  return { json: await response.json(), cookies: response.headers.getSetCookie() };
}

function readOnlyDevice(access) {
  const device = access.device;
  assert(access.status === "approved" && device?.id, "The original pairing is not approved");
  assert(device.send === false && device.approve === false, "The pairing is no longer read-only");
  assert(device.files === true, "The read-only pairing lost file access");
  for (const field of [
    "manage",
    "attachments",
    "advancedControl",
    "organize",
    "settings",
    "extendedApproval",
  ])
    assert(device[field] !== true, "Read-only pairing gained permission " + field);
  return device;
}

function indexedFixtures(catalog, fixture) {
  const workspaces = catalog.workspaces?.filter(({ id }) => id === fixture.workspaceId) ?? [];
  const rows =
    catalog.sessions?.filter(({ workspace_id }) => workspace_id === fixture.workspaceId) ?? [];
  const sessions = fixture.sessions.map(({ title }) =>
    rows.find((row) => row.title === title && row.agent === "codex"),
  );
  if (workspaces.length !== 1 || rows.length !== 2 || sessions.some((row) => !row?.id)) return null;
  assert(
    sessions[0].id !== sessions[1].id,
    "The two fixture histories were indexed as one session",
  );
  return sessions.map(({ id }) => id);
}

async function verifyHistories(fixture) {
  for (const [index, sessionId] of fixture.sessionIds.entries()) {
    const { json } = await webRequest(
      fixture.origin,
      "/events?" + new URLSearchParams({ sessionId, limit: "50" }),
      { cookie: fixture.cookie },
    );
    const history = JSON.stringify(json);
    const { prompt, reply } = fixture.sessions[index];
    assert(
      history.includes(prompt) && history.includes(reply),
      "A synthetic conversation lost its prompt or reply",
    );
  }
}

function ledgerFile(dataDir) {
  return path.join(dataDir, "codex-managed", "executions.sqlite");
}

function legacyLedgerReady(dataDir) {
  const file = ledgerFile(dataDir);
  if (!existsSync(file)) return false;
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return Boolean(
      database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_leads'",
        )
        .get(),
    );
  } finally {
    database.close();
  }
}

function delegationShape(record) {
  return {
    sessionId: record.sessionId,
    deviceId: record.deviceId,
    workspaceIds: record.scope.workspaceIds,
    paused: record.paused,
    reason: record.reason,
    workers: record.lanes.map(({ id, sessionId, workspaceId }) => ({ id, sessionId, workspaceId })),
  };
}

function writeLegacyDelegation(dataDir, fixture) {
  const [sessionId, workerId] = fixture.sessionIds;
  const createdAt = new Date().toISOString();
  const record = {
    version: 1,
    sessionId,
    deviceId: "agentkib-local-owner",
    bootId: fixture.oldBootId,
    createdAt,
    revision: 1,
    paused: true,
    reason: "user-paused",
    scope: {
      workspaceIds: [fixture.workspaceId],
      policies: [],
      maxLanes: 1,
      maxAutoTurns: 25,
    },
    autoTurns: 0,
    lanes: [
      {
        id: randomUUID(),
        name: "Upgrade fixture worker",
        sessionId: workerId,
        agent: "codex",
        workspaceId: fixture.workspaceId,
        policyId: null,
        title: null,
        createdAt,
        reportedTurns: [],
        lastReport: null,
      },
    ],
    records: [],
    pendingReports: [],
  };
  const file = ledgerFile(dataDir);
  assert(existsSync(file), "The old runtime did not open its managed ledger");
  const database = new DatabaseSync(file);
  try {
    database.exec("PRAGMA busy_timeout = 3000");
    database
      .prepare("INSERT INTO orchestration_leads (session_id, record) VALUES (?, ?)")
      .run(sessionId, JSON.stringify(record));
  } finally {
    database.close();
  }
  return delegationShape(record);
}

export async function prepareUpgradeData({ page, fixture, dataDir }) {
  const workspaceId = await withDeadline(
    "workspace registration",
    () =>
      page.evaluate(async (workspace) => {
        const project = await window.agentkibDesktop.workspace.add(workspace);
        await window.agentkibDesktop.workspace.refreshSessions(project.id, true);
        return project.id;
      }, fixture.workspace),
    30_000,
  );
  assert(typeof workspaceId === "string" && workspaceId.length > 0, "Workspace was not registered");
  fixture.workspaceId = workspaceId;

  const port = await reserveLoopbackPort();
  fixture.origin = "http://127.0.0.1:" + port;
  const code = await withDeadline("local pairing code creation", () =>
    page.evaluate(
      async (config) => {
        const web = window.agentkibDesktop.web;
        await web.request({ operation: "configure", ...config });
        return (await web.request({ operation: "generate-code", access: "read" })).code?.value;
      },
      {
        enabled: true,
        externalOrigin: "",
        experimentalEnabled: false,
        allowedWorkspaceIds: [workspaceId],
        port,
      },
    ),
  );
  assert(
    typeof code === "string" && /^\d{8}$/u.test(code),
    "The local app did not generate a pairing code",
  );
  const { json: bootstrap, cookies } = await webRequest(fixture.origin, "/access");
  const cookie = cookies.map((value) => value.split(";", 1)[0]).join("; ");
  assert(cookie && bootstrap.csrfToken, "Local Web did not issue a pairing cookie");
  // The same original cookie stays in memory and must authenticate in the new process.
  fixture.cookie = cookie;
  const paired = await webRequest(fixture.origin, "/pair", {
    cookie,
    csrf: bootstrap.csrfToken,
    body: { code, name: "Upgrade fixture read-only device" },
  });
  fixture.deviceId = readOnlyDevice(paired.json).id;
  const { json: access } = await webRequest(fixture.origin, "/access", { cookie });
  assert(readOnlyDevice(access).id === fixture.deviceId, "Pairing changed before updating");
  assert(typeof access.bootId === "string" && access.bootId, "Old app did not return its boot ID");
  fixture.oldBootId = access.bootId;
  fixture.sessionIds = await waitFor("the two indexed Codex histories", async () => {
    const { json } = await webRequest(fixture.origin, "/catalog", { cookie });
    return indexedFixtures(json, fixture);
  });
  await verifyHistories(fixture);
  await waitFor("the old runtime's delegation table", () => legacyLedgerReady(dataDir), 25_000);
  fixture.delegation = writeLegacyDelegation(dataDir, fixture);
}

export async function verifyUpgradeData({ fixture, dataDir, startup }) {
  const access = await waitFor(
    "the new app's local Web endpoint",
    async () => {
      try {
        const { json } = await webRequest(fixture.origin, "/access", { cookie: fixture.cookie });
        return json.bootId && json.bootId !== fixture.oldBootId ? json : null;
      } catch (error) {
        if (error instanceof TypeError || error?.name === "TimeoutError") return null;
        // The listener can accept requests before the new runtime is ready. Keep
        // the failures in the report and require a successful read with a new boot ID.
        if (error?.status >= 500 && error.status < 600) {
          startup.failures++;
          startup.last = { status: error.status, code: error.code };
          return null;
        }
        throw error;
      }
    },
    90_000,
  );
  assert(
    readOnlyDevice(access).id === fixture.deviceId,
    "The original read-only device identity changed",
  );
  const sessionIds = await waitFor("both upgraded session IDs", async () => {
    const { json } = await webRequest(fixture.origin, "/catalog", { cookie: fixture.cookie });
    return indexedFixtures(json, fixture);
  });
  assert.deepEqual(
    sessionIds,
    fixture.sessionIds,
    "The workspace's session IDs changed on upgrade",
  );
  await verifyHistories(fixture);

  const database = new DatabaseSync(ledgerFile(dataDir), { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 3000");
    const rows = database.prepare("SELECT session_id, record FROM orchestration_leads").all();
    assert(
      rows.length === 1 && rows[0].session_id === fixture.delegation.sessionId,
      "The single delegation record did not survive the update",
    );
    assert.deepEqual(delegationShape(JSON.parse(rows[0].record)), fixture.delegation);
  } finally {
    database.close();
  }
  return { workspaces: 1, sessions: 2, histories: 2, readOnlyPairings: 1, pausedDelegations: 1 };
}
