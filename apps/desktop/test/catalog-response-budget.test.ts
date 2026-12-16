import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { RUNTIME_METHODS, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { recentCatalogRows } from "../../../packages/backend/src/sessions/catalog-window";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebAccessService } from "../electron/main/web/service";

const httpLimit = 4 * 1024 * 1024;
const sourceDatabase = process.env.AGENTKIB_CATALOG_DATABASE;

afterEach(() => vi.restoreAllMocks());

function seed(store: BackendStore, home: string) {
  if (sourceDatabase) {
    // Opt-in replay: only snapshot the catalog index; never open the live store for writes.
    const source = new DatabaseSync(sourceDatabase, { readOnly: true });
    try {
      source.exec("BEGIN");
      store.sql.transaction(() => {
        for (const table of ["workspaces", "conversation_sessions", "conversation_index_status"]) {
          const columns = store.sql.database
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map(({ name }) => String(name))
            .join(",");
          const read = source.prepare(`SELECT ${columns} FROM ${table}`);
          const insert = store.sql.database.prepare(
            `INSERT INTO ${table} (${columns}) VALUES (${read
              .columns()
              .map(() => "?")
              .join(",")})`,
          );
          for (const row of read.iterate()) insert.run(...Object.values(row));
        }
      });
    } finally {
      source.close();
    }
    return;
  }

  const now = Date.now();
  for (let workspace = 0; workspace < 8; workspace++) {
    const id = `workspace-${workspace}`;
    const path = join(home, id);
    mkdirSync(path);
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      id,
      path,
      id,
      "healthy",
      new Date(now).toISOString(),
    );
    store.sessions.sync(
      id,
      "codex",
      Array.from({ length: workspace === 0 ? 3358 : 265 }, (_, index) => {
        const ref = `${id}-${index}`;
        const updated = new Date(now - index * 1000).toISOString();
        return {
          native_ref: ref,
          agent: "codex",
          title: `Codex session ${ref}: ${"目录内容 ".repeat(48)}`,
          origin: index % 10 === 0 ? "interactive" : "auxiliary",
          created_at: updated,
          updated_at: updated,
          message_count: 1,
          git_branch: null,
          archived: false,
          sidechain: false,
          availability: "readable",
        };
      }),
    );
  }
  return {
    newest: store.sessions.id("codex", "workspace-0-0"),
    oldest: store.sessions.id("codex", "workspace-0-3350"),
  };
}

it("serves the catalog below the host JSON limit with bounded recent rows", async () => {
  vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
  vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
  vi.spyOn(HistorySearch.prototype, "refresh").mockImplementation(() => {});
  const data = realpathSync(mkdtempSync(join(tmpdir(), "agentkib-catalog-budget-")));
  const home = join(data, "home");
  mkdirSync(home);
  const environment = {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };
  const backend = new TypeScriptBackend(environment);
  async function rpc(method: string, params: unknown) {
    const reply = await backend.handleAsync({ jsonrpc: "2.0", id: 1, method, params });
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  const service = new WebAccessService({
    dataDir: join(data, "web"),
    staticDir: data,
    desktopOrigin: "app://bundle",
    runtimeRequest: (request) => rpc("web.request", request),
    sessionRequest: (envelope) => rpc(RUNTIME_METHODS.sessionRequest, envelope),
    workspaceRequest: () => rpc(RUNTIME_METHODS.listWorkspaces, {}),
  });

  try {
    const store = new BackendStore(join(data, "agentkib.db"));
    let ids: ReturnType<typeof seed>;
    try {
      ids = seed(store, home);
    } finally {
      store.close();
    }
    await rpc("backend.initialize", { dataDir: data });
    await service.initialize();
    const json = vi.spyOn(service, "json");
    const reply = await service.localRequest("/catalog");
    const payload = json.mock.calls.find(([, status]) => status === 200)?.[2] as {
      sessions: { id: string; workspace_id: string }[];
    };
    expect(payload).toBeDefined();
    const serialized = JSON.stringify(payload);
    if (sourceDatabase) {
      const sizes = payload.sessions
        .map((row) => Buffer.byteLength(JSON.stringify(row)))
        .sort((a, b) => a - b);
      console.info({
        status: reply.status,
        rows: payload.sessions.length,
        rawBytes: Buffer.byteLength(serialized),
        gzipBytes: gzipSync(serialized).length,
        rowP50: sizes[Math.floor(sizes.length * 0.5)],
        rowP95: sizes[Math.floor(sizes.length * 0.95)],
        maxRow: sizes.at(-1),
      });
    }
    expect(reply.body).not.toMatchObject({ error: REMOTE_ERROR_CODES.responseTooLarge });
    expect(reply.status).toBe(200);
    expect(Buffer.byteLength(serialized)).toBeLessThan(httpLimit);
    expect(payload.sessions.length).toBeGreaterThan(0);
    expect(payload.sessions.length).toBeLessThanOrEqual(768);
    const workspaceCounts = new Map<string, number>();
    for (const { workspace_id } of payload.sessions)
      workspaceCounts.set(workspace_id, (workspaceCounts.get(workspace_id) ?? 0) + 1);
    expect(Math.max(...workspaceCounts.values())).toBeLessThanOrEqual(128);
    if (ids) {
      expect(payload.sessions).toHaveLength(768);
      expect(workspaceCounts.get("workspace-0")).toBe(128);
      expect(payload.sessions.some(({ id }) => id === ids.newest)).toBe(true);
      expect(payload.sessions.some(({ id }) => id === ids.oldest)).toBe(false);
      await expect(
        rpc(RUNTIME_METHODS.sessionRequest, {
          host: { request: { operation: "catalog-scope", sessionId: ids.oldest } },
        }),
      ).resolves.toMatchObject({ handled: true, session: { id: ids.oldest } });
      const admission = (await rpc(RUNTIME_METHODS.sessionRequest, {
        host: { request: { operation: "catalog", assignmentScopeCheck: true } },
      })) as typeof payload;
      expect(admission.sessions.some(({ id }) => id === ids.oldest)).toBe(true);
    }
  } finally {
    try {
      await service.dispose();
      await backend.close();
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  }
}, 30_000);

it("leaves space for ordinary rows when history or individual catalog rows are large", () => {
  const workspace_id = "workspace";
  const recent = Array.from({ length: 256 }, (_, i) => ({
    id: `recent-${i}`,
    workspace_id,
    updated_at: new Date(i * 1000).toISOString(),
    indexedSessionIds: i === 255 ? ["ambiguous"] : [],
  }));
  const lead = { id: "lead", workspace_id, orchestration: { role: "lead" } };
  const worker = { id: "worker", workspace_id, orchestration: { role: "worker" } };
  const pinned = { id: "pinned", workspace_id, pinned: true };
  const huge = { id: "huge", workspace_id, pinned: true, title: "界".repeat(1024 * 1024) };
  const earlier = { id: "ambiguous", workspace_id, origin: "auxiliary" };
  const rows = recentCatalogRows([lead, worker, pinned, huge, earlier, ...recent]);
  expect(rows).toHaveLength(128);
  expect(rows.map(({ id }) => id).slice(0, 4)).toEqual(["lead", "worker", "pinned", "recent-131"]);
  expect(rows.at(-1)).toMatchObject({ id: "recent-255" });
  expect(rows.at(-1)).not.toHaveProperty("indexedSessionIds");
});
