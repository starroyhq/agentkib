// @vitest-environment node
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { InsightRefreshWorker } from "../../../packages/backend/src/insight-refresh-worker";
import { Insights } from "../../../packages/backend/src/insights";
import { BackendStore } from "../../../packages/backend/src/store";

it("coalesces concurrent requests and publishes incremental usage from the bundled worker", async () => {
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), "ak-insight-worker-"));
  const home = path.join(directory, "home");
  const codex = path.join(home, ".codex");
  const folder = path.join(codex, "sessions");
  const filename = path.join(folder, "rollout.jsonl");
  const database = path.join(directory, "agentkib.db");
  const worker = new InsightRefreshWorker(
    database,
    {
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: codex,
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      PATH: path.join(home, "bin"),
    },
    path.resolve("dist-electron/backend-insights.cjs"),
  );
  const store = new BackendStore(database);
  const day = "2026-11-28T12:00:00Z";
  const usage = (tokens: number) => ({
    type: "event_msg",
    timestamp: day,
    payload: { type: "token_count", info: { last_token_usage: { total_tokens: tokens } } },
  });
  const append = (...records: object[]) =>
    appendFile(filename, records.map((record) => JSON.stringify(record) + "\n").join(""));
  const totals = () =>
    store.sql.rows(
      "SELECT total_tokens,session_count FROM usage_events WHERE surface_agent='codex'",
    );
  const providerStatus = (name: string) =>
    new Insights(store.sql).status().providers.find(({ agent }) => agent === name);
  const auditCount = () =>
    store.sql.one("SELECT COUNT(*) AS value FROM audit_events WHERE action='insights.refresh'")
      ?.value;
  const storedGit = () => ({
    commits: store.sql.rows("SELECT * FROM git_commits"),
    attributions: store.sql.rows("SELECT * FROM commit_attributions"),
    identities: store.sql.rows("SELECT * FROM git_identities"),
    unlocks: store.sql.rows("SELECT * FROM achievement_unlocks WHERE code LIKE 'commit-%'"),
    cursors: store.sql.rows("SELECT * FROM insight_cursors WHERE provider LIKE 'git:%'"),
    schema: store.sql.one("SELECT value FROM schema_meta WHERE key='schema_version'"),
  });
  try {
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,repository_group_id,status,last_discovered_at) VALUES(?,?,?,?,?,?)",
      "workspace",
      directory,
      "Fixture",
      "repo",
      "active",
      day,
    );
    store.sql.run(
      "INSERT INTO git_commits(repository_group_id,commit_hash,authored_at,day,author_identity_hash,is_mine) VALUES(?,?,?,?,?,1)",
      "repo",
      "old-commit",
      day,
      "2026-11-28",
      "identity",
    );
    store.sql.run(
      "INSERT INTO commit_attributions(repository_group_id,commit_hash,agent,confidence,method) VALUES(?,?,?,?,?)",
      "repo",
      "old-commit",
      "codex",
      "estimated",
      "time-correlation",
    );
    store.sql.run(
      "INSERT INTO git_identities(id,identity_hash,source,label,enabled,created_at) VALUES(?,?,?,?,0,?)",
      "author",
      "identity",
      "manual",
      "Fixture identity",
      day,
    );
    store.sql.run(
      "INSERT INTO insight_cursors(provider,cursor_json,available,quality,imported_events,updated_at) VALUES(?,?,1,'exact',1,?)",
      "git:repo",
      "old-fingerprint",
      day,
    );
    store.sql.run(
      "INSERT INTO achievement_unlocks(code,unlocked_at,rule_version) VALUES('commit-1',?,0)",
      day,
    );
    const before = storedGit();
    expect(before.schema?.value).toBe("15");

    expect(providerStatus("codex")?.refreshed_at).toBeNull();
    expect(providerStatus("antigravity")?.refreshed_at).toBeUndefined();
    await mkdir(folder, { recursive: true });
    await expect(worker.refresh()).resolves.toMatchObject({ status: { state: "succeeded" } });
    expect(providerStatus("codex")).toMatchObject({
      imported_events: 0,
      refreshed_at: expect.any(String),
    });
    for (const agent of ["claude-code", "open-claw", "hermes", "deepseek-harness", "devin"]) {
      expect(providerStatus(agent)).toMatchObject({
        available: false,
        imported_events: 0,
        refreshed_at: expect.any(String),
        error: null,
      });
    }

    const claude = path.join(home, ".claude");
    await mkdir(claude);
    await writeFile(path.join(claude, "stats-cache.json"), "invalid JSON");
    await append({ type: "session_meta", payload: { cwd: directory } }, usage(17));
    const [first, same] = await Promise.all([worker.refresh(), worker.refresh()]);
    expect(first.status.state).toBe("succeeded");
    expect(first).toEqual(same);
    expect(totals()).toEqual([{ total_tokens: 17n, session_count: 1n }]);
    expect(auditCount()).toBe(2n);
    expect(providerStatus("claude-code")?.error).toEqual(expect.any(String));

    await writeFile(path.join(claude, "stats-cache.json"), "{}");
    store.sql.run("UPDATE insight_cursors SET updated_at=? WHERE provider='codex'", day);
    const beforeRescan = providerStatus("codex");
    expect(beforeRescan?.refreshed_at).toBe(day);
    await expect(worker.refresh()).resolves.toMatchObject({ status: { state: "succeeded" } });
    const afterRescan = providerStatus("codex");
    expect(Date.parse(afterRescan?.refreshed_at ?? "")).toBeGreaterThan(Date.parse(day));
    expect(afterRescan).toEqual({ ...beforeRescan, refreshed_at: afterRescan?.refreshed_at });
    expect(providerStatus("claude-code")).toMatchObject({ available: false, error: null });
    expect(totals()).toEqual([{ total_tokens: 17n, session_count: 1n }]);

    await append(usage(23));
    await expect(worker.refresh()).resolves.toMatchObject({ status: { state: "succeeded" } });
    expect(totals()).toEqual([{ total_tokens: 40n, session_count: 1n }]);
    expect(auditCount()).toBe(4n);
    expect(storedGit()).toEqual(before);
  } finally {
    await worker.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
