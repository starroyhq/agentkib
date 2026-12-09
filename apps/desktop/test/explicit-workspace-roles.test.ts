// @vitest-environment node
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { RUNTIME_METHODS, SCOPE_CHANGED_NOTIFICATION } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { TypeScriptBackend } from "../../../packages/backend/src";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  BACKEND_INITIALIZE,
  BACKEND_SIDEBAR_WORKSPACES,
} from "../../../packages/backend/src/migration";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { BackendStore } from "../../../packages/backend/src/store";
import { explicitWorkspacePrefillKey } from "../../../packages/backend/src/workspace-store";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(indexLead = true) {
  const dataDir = mkdtempSync(path.join(realpathSync(tmpdir()), "ak-workspace-roles-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const home = path.join(dataDir, "home");
  mkdirSync(home);
  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const address = portProbe.address();
  if (!address || typeof address === "string") throw new Error("Fixture port unavailable");
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  writeFileSync(
    path.join(dataDir, "preferences.json"),
    JSON.stringify({
      mcp_network: { port: address.port, lan_enabled: false, lan_risk_accepted: false },
    }),
  );
  const store = new BackendStore(path.join(dataDir, "agentkib.db"));
  cleanups.push(() => store.close());
  const register = (name: string) => {
    const cwd = path.join(dataDir, name);
    mkdirSync(cwd);
    const plan = store.workspaces.prepareWorkspace("add", cwd, {
      user_home: home,
      agent_homes: [],
      agentkib_home: null,
    });
    store.workspaces.addWorkspace(plan, { summary: null, assets: [], error: null });
    store.sql.run(
      "DELETE FROM workspace_sources WHERE workspace_id=? AND evidence='manual'",
      plan.id,
    );
    return { id: plan.id, name };
  };
  const lead = register("lead");
  const worker = register("worker");
  const unrelated = register("unrelated");
  store.sql.run(
    "INSERT INTO schema_meta(key,value) VALUES (?,'complete')",
    explicitWorkspacePrefillKey,
  );
  if (indexLead)
    store.sql.run(
      "INSERT INTO conversation_sessions(id,workspace_id,agent,availability,last_indexed_at) VALUES ('lead',?,'claude-code','readable','2026-12-10T00:00:00Z')",
      lead.id,
    );
  const orchestration = new OrchestrationService(
    dataDir,
    "boot",
    {
      projectAgentPlatform: "darwin",
      session: (id) => ({
        agent: id === "lead" ? "claude-code" : "codex",
        workspaceId: id === "lead" ? lead.id : worker.id,
        title: null,
      }),
      workspaces: () => [lead, worker, unrelated],
      managed: async () => true,
      control: async () => ({ accepted: true }),
      live: async () => ({ status: "idle", sendEnabled: true }),
      events: async () => [],
    },
    () => true,
  );
  cleanups.push(() => orchestration.close());
  const assign = (beforeRegistration?: () => void) =>
    orchestration.assignWorkers({
      sessionId: "lead",
      deviceId: "agentkib-local-owner",
      workspaceId: lead.id,
      workers: ["worker"],
      beforeRegistration,
    });
  const boot = async (notify?: (method: string) => void) => {
    const runtime = new TypeScriptBackend(
      {
        HOME: home,
        USERPROFILE: home,
        AGENTKIB_HOME: home,
        CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
        CODEX_HOME: path.join(home, ".codex"),
        DSH_HOME: path.join(home, ".dsh"),
      },
      notify,
    );
    const rpc = async (method: string, params = {}) => {
      const result = await runtime.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method,
        params,
      });
      if (result.error) throw new Error(JSON.stringify(result.error));
      return result.result;
    };
    cleanups.push(() => runtime.closeAsync());
    await rpc(BACKEND_INITIALIZE, { dataDir });
    return { runtime, rpc, sidebar: () => rpc(BACKEND_SIDEBAR_WORKSPACES) };
  };
  const manual = () =>
    store.sql.rows("SELECT workspace_id FROM workspace_sources WHERE evidence='manual'");
  const expected = () => new Set([lead.id, worker.id]);
  return { dataDir, store, orchestration, assign, boot, manual, expected, lead, worker };
}

it("makes assigned workspaces visible only after the lane is committed", async () => {
  const f = await fixture();
  const observed: string[] = [];
  const { sidebar } = await f.boot((method) => {
    if (method !== SCOPE_CHANGED_NOTIFICATION || !f.manual().length) return;
    const ledger = openManagedLedger(f.dataDir, false, 0)!;
    try {
      ledger.exec("BEGIN IMMEDIATE");
      const row = ledger
        .prepare(
          "SELECT json_extract(record, '$.lanes[0].sessionId') AS worker FROM orchestration_leads WHERE session_id=?",
        )
        .get("lead");
      observed.push(row?.worker === "worker" ? "committed" : "missing");
    } catch {
      observed.push("ledger-locked");
    } finally {
      if (ledger.isTransaction) ledger.exec("ROLLBACK");
      ledger.close();
    }
  });
  await expect(sidebar()).resolves.toEqual({ workspaces: [] });
  await expect(
    f.assign(() => {
      expect(f.manual()).toEqual([]);
    }),
  ).resolves.toEqual({ designated: true });
  expect(f.orchestration.registry.get("lead")?.lanes[0]?.sessionId).toBe("worker");
  expect(new Set(f.manual().map(({ workspace_id }) => workspace_id))).toEqual(f.expected());
  expect(new Set(observed)).toEqual(new Set(["committed"]));
  await expect(sidebar()).resolves.toMatchObject({
    workspaces: expect.arrayContaining([
      expect.objectContaining({ id: f.lead.id }),
      expect.objectContaining({ id: f.worker.id }),
    ]),
  });
});

it("preserves a workspace in use when the old workspace page tries to exclude it", async () => {
  const f = await fixture();
  const { rpc } = await f.boot();
  await f.assign();
  await expect(rpc(RUNTIME_METHODS.excludeWorkspace, { id: f.worker.id })).rejects.toThrow(
    "session-busy",
  );
  expect(new Set(f.manual().map(({ workspace_id }) => workspace_id))).toEqual(f.expected());
});

it("preserves an assignment when manual projection fails and repairs it before the next first sidebar read", async () => {
  const f = await fixture();
  const first = await f.boot();
  f.store.sql.database.exec(`
    CREATE TRIGGER refuse_manual_projection BEFORE INSERT ON workspace_sources
    WHEN new.evidence='manual'
    BEGIN SELECT RAISE(ABORT,'fixture refused manual projection'); END;
  `);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(f.assign()).resolves.toEqual({ designated: true });
    expect(warning).toHaveBeenCalledWith(
      "AgentKib could not project committed workspace use into the sidebar",
    );
  } finally {
    warning.mockRestore();
  }
  expect(f.manual()).toEqual([]);
  expect(f.orchestration.registry.get("lead")?.lanes[0]?.sessionId).toBe("worker");
  f.store.sql.database.exec("DROP TRIGGER refuse_manual_projection");
  await first.runtime.closeAsync();

  const { sidebar } = await f.boot();
  await expect(sidebar()).resolves.toMatchObject({
    workspaces: expect.arrayContaining([expect.objectContaining({ id: f.worker.id })]),
  });
  expect(new Set(f.manual().map(({ workspace_id }) => workspace_id))).toEqual(f.expected());
});

it("skips the entire startup reconciliation if a saved active lead cannot be resolved", async () => {
  const f = await fixture(false);
  await expect(f.assign()).resolves.toEqual({ designated: true });
  const { sidebar } = await f.boot();
  await expect(sidebar()).resolves.toEqual({ workspaces: [] });
  expect(f.manual()).toEqual([]);
});
