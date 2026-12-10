import { randomUUID, createHmac } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { Commands } from "./commands";
import { checkpointRows, collectCodexUsage, parseCodexState } from "./usage-codex";
import { collectUsage, type UsageBatch, type UsageEvent } from "./usage-providers";
import { Sql } from "./sql";
import { canonicalize, pathIdentity } from "./paths";

type Workspace = { id: string; canonical_path: string };
const utcNow = () => new Date().toISOString();
const hmac = (salt: string, value: string) =>
  createHmac("sha256", salt).update(value).digest("hex");
const positive = (value: unknown) => Math.max(0, Number(value ?? 0));
const coded = (error: unknown) => (error instanceof Error ? error.message : String(error));
const asUsage = (value: UsageEvent) =>
  value as UsageEvent & { source_id?: string; workspace_id?: string | null };

async function insightSalt(sql: Sql): Promise<string> {
  const prior = sql.one("SELECT value FROM schema_meta WHERE key='insights_salt'");
  if (typeof prior?.value === "string") return prior.value;
  const generated = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  sql.run("INSERT OR IGNORE INTO schema_meta(key,value) VALUES('insights_salt',?)", generated);
  const saved = sql.one("SELECT value FROM schema_meta WHERE key='insights_salt'")?.value;
  if (typeof saved !== "string") throw new Error("Insight identity salt is unavailable");
  return saved;
}

function loadCodexState(sql: Sql) {
  const value = sql.one("SELECT state_json FROM codex_incremental_state WHERE id=1")?.state_json;
  const rows = sql
    .rows("SELECT source_kind,source_id,state_json FROM codex_source_checkpoints")
    .map((row) => ({
      source_kind: String(row.source_kind),
      source_id: String(row.source_id),
      state_json: String(row.state_json),
    }));
  return parseCodexState(typeof value === "string" ? value : null, rows);
}

function workspaceForPath(value: string | null, workspaces: Workspace[]) {
  if (!value) return null;
  let resolved: string;
  try {
    resolved = canonicalize(value);
  } catch {
    resolved = value;
  }
  const identity = pathIdentity(resolved);
  return (
    [...workspaces]
      .sort((a, b) => b.canonical_path.length - a.canonical_path.length)
      .find((workspace) => {
        let root: string;
        try {
          root = pathIdentity(canonicalize(workspace.canonical_path));
        } catch {
          root = pathIdentity(workspace.canonical_path);
        }
        return (
          identity === root ||
          identity.startsWith(
            root.endsWith("/") || root.endsWith("\\")
              ? root
              : `${root}${process.platform === "win32" ? "\\" : "/"}`,
          )
        );
      })?.id ?? null
  );
}

function syncUsage(
  sql: Sql,
  salt: string,
  batches: UsageBatch[],
  workspaceIdsByPath: ReadonlyMap<string, string | null>,
  codexCheckpoints: ReturnType<typeof checkpointRows> | undefined,
) {
  const now = utcNow();
  const changedProviders = new Set<string>();
  const currentWorkspaceIds = new Set(sql.rows("SELECT id FROM workspaces").map(({ id }) => id));
  for (const batch of batches) {
    const provider = batch.agent;
    // An empty first scan can be unchanged before a cursor exists.
    if (
      batch.unchanged &&
      sql.run("UPDATE insight_cursors SET updated_at=? WHERE provider=?", now, provider)
    )
      continue;
    sql.run(
      "INSERT INTO insight_cursors(provider,cursor_json,available,quality,coverage_from,coverage_to,imported_events,error,error_key,error_params,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider) DO UPDATE SET cursor_json=excluded.cursor_json,available=excluded.available,quality=excluded.quality,coverage_from=excluded.coverage_from,coverage_to=excluded.coverage_to,imported_events=excluded.imported_events,error=excluded.error,error_key=excluded.error_key,error_params=excluded.error_params,updated_at=excluded.updated_at",
      provider,
      batch.cursor,
      batch.status.available ? 1 : 0,
      batch.status.quality,
      batch.status.coverage_from,
      batch.status.coverage_to,
      batch.status.imported_events,
      batch.status.error ?? null,
      batch.status.error_key ?? null,
      "{}",
      now,
    );
    if (!batch.status.available) continue;
    if (provider === "codex") {
      sql.run("DELETE FROM usage_events WHERE surface_agent='codex'");
    } else {
      sql.run("DELETE FROM usage_events WHERE surface_agent=?", provider);
    }
    for (const value of batch.events) {
      const event = asUsage(value);
      const sourceKey = hmac(salt, event.source_key);
      const sessionHash = event.session_key ? hmac(salt, event.session_key) : null;
      const workspaceId =
        event.workspace_id ?? workspaceIdsByPath.get(event.workspace_path ?? "") ?? null;
      sql.run(
        "INSERT INTO usage_events(source_key,surface_agent,workspace_id,occurred_at,day,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,total_tokens,session_hash,session_count,date_precision,quality) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        sourceKey,
        provider,
        currentWorkspaceIds.has(workspaceId) ? workspaceId : null,
        event.occurred_at,
        event.day,
        event.model,
        event.input_tokens,
        event.output_tokens,
        event.cache_read_tokens,
        event.cache_write_tokens,
        event.reasoning_tokens,
        event.total_tokens,
        sessionHash,
        event.session_count,
        event.date_precision,
        event.quality,
      );
      if (provider === "codex" && event.source_id)
        sql.run(
          "INSERT INTO insight_source_events(source_id,source_key) VALUES(?,?)",
          event.source_id,
          sourceKey,
        );
    }
    changedProviders.add(provider);
  }
  if (codexCheckpoints) {
    sql.run("DELETE FROM codex_source_checkpoints");
    for (const row of codexCheckpoints)
      sql.run(
        "INSERT INTO codex_source_checkpoints(source_kind,source_id,state_json) VALUES(?,?,?)",
        row.source_kind,
        row.source_id,
        row.state_json,
      );
    sql.run(
      "INSERT INTO codex_incremental_state(id,state_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json",
      JSON.stringify({
        storage_version: 1,
        generation: randomUUID(),
        sources: codexCheckpoints.length,
      }),
    );
  }
  for (const provider of changedProviders) {
    sql.run("DELETE FROM usage_daily WHERE surface_agent=?", provider);
    sql.run(
      "INSERT INTO usage_daily(day,surface_agent,workspace_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,total_tokens,session_count,quality) SELECT day,surface_agent,COALESCE(workspace_id,''),SUM(input_tokens),SUM(output_tokens),SUM(cache_read_tokens),SUM(cache_write_tokens),SUM(reasoning_tokens),SUM(total_tokens),SUM(session_count),CASE MAX(CASE quality WHEN 'incomplete' THEN 2 WHEN 'estimated' THEN 1 ELSE 0 END) WHEN 2 THEN 'incomplete' WHEN 1 THEN 'estimated' ELSE 'exact' END FROM usage_events WHERE day IS NOT NULL AND date_precision!='aggregate' AND surface_agent=? GROUP BY day,surface_agent,COALESCE(workspace_id,'')",
      provider,
    );
  }
}

export class InsightRefresh {
  constructor(
    readonly sql: Sql,
    readonly commands: Commands,
    readonly environment: NodeJS.ProcessEnv,
    readonly refreshAchievements: () => unknown,
  ) {}
  async refresh(checkpoint: () => void) {
    checkpoint();
    const queued = utcNow(),
      started = utcNow();
    const salt = await insightSalt(this.sql);
    const workspaces = this.sql.rows(
      "SELECT id,canonical_path FROM workspaces ORDER BY COALESCE(last_active_at,last_scanned_at) DESC,name ASC",
    ) as unknown as Workspace[];
    const codexHome =
      this.environment.CODEX_HOME ?? path.join(this.environment.HOME ?? homedir(), ".codex");
    let codex: Awaited<ReturnType<typeof collectCodexUsage>> | null = null;
    let codexError: UsageBatch | null = null;
    try {
      const saved = this.sql.one(
        "SELECT state_json FROM codex_incremental_state WHERE id=1",
      )?.state_json;
      codex = await collectCodexUsage({
        home: codexHome,
        state: loadCodexState(this.sql),
        salt,
        workspaces,
        checkpoint,
      });
      if (typeof saved !== "string" && !codex.initial_complete)
        throw new Error(
          "Codex initial usage scan was incomplete; existing statistics were retained",
        );
    } catch (error) {
      checkpoint();
      codexError = {
        agent: "codex",
        events: [],
        cursor: null,
        unchanged: false,
        status: {
          available: false,
          quality: "incomplete",
          coverage_from: null,
          coverage_to: null,
          imported_events: 0,
          error_key: "errors.providerUnavailable",
          error: coded(error),
        },
      };
    }
    const cursors = new Map(
      this.sql
        .rows(
          "SELECT provider,cursor_json FROM insight_cursors WHERE provider NOT LIKE 'git:%' AND cursor_json IS NOT NULL",
        )
        .map((row) => [String(row.provider), String(row.cursor_json)]),
    );
    const others = await collectUsage(cursors, {
      home: this.environment.HOME ?? homedir(),
      environment: this.environment,
      commands: this.commands,
    });
    const codexBatch = codex?.batch ?? codexError!;
    const batches = [...others, codexBatch];
    const codexCheckpoints =
      codex && !codexBatch.unchanged ? checkpointRows(codex.state) : undefined;
    // Filesystem resolution and checkpoint serialization must finish before taking the writer lock.
    const workspaceIdsByPath = new Map<string, string | null>();
    for (const batch of batches)
      for (const event of batch.events)
        if (
          !batch.unchanged &&
          event.workspace_path &&
          !workspaceIdsByPath.has(event.workspace_path)
        )
          workspaceIdsByPath.set(
            event.workspace_path,
            workspaceForPath(event.workspace_path, workspaces),
          );
    checkpoint();
    this.sql.transaction(() => {
      checkpoint();
      syncUsage(this.sql, salt, batches, workspaceIdsByPath, codexCheckpoints);
      this.sql.run(
        "INSERT INTO audit_events(id,project_id,action,detail,created_at) VALUES(?,NULL,'insights.refresh',?,?)",
        randomUUID(),
        `${batches.length} providers`,
        utcNow(),
      );
    });
    this.refreshAchievements();
    const finished = utcNow();
    const requestId = `${Date.now()}-typescript`;
    return {
      kind: "insights",
      disposition: "queued",
      request_id: requestId,
      status: {
        kind: "insights",
        state: "succeeded",
        request_id: requestId,
        queued_at: queued,
        started_at: started,
        finished_at: finished,
        progress_current: 1,
        progress_total: 1,
        error: null,
        next_allowed_at: null,
      },
    };
  }
}
