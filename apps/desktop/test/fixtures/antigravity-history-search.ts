import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  readHistorySearchSource,
  type HistorySourceInput,
  type HistorySourceRecord,
} from "../../../../packages/backend/src/history-search-source";
import type { BackendStore } from "../../../../packages/backend/src/store";
import { resolveWorkspaceIdentity } from "../../../../packages/backend/src/workspace-identity";

export function antigravityHistorySearchInput(
  store: BackendStore,
  environment: NodeJS.ProcessEnv,
  dataDir: string,
  sessionId: string,
): HistorySourceInput {
  const summary = store.sessions.get(sessionId);
  if (!summary) throw new Error("Missing indexed Antigravity fixture session");
  const catalogScope = environment.AGENTKIB_CATALOG_SCOPE === "owned" ? "owned" : undefined;
  if (
    catalogScope &&
    !store.sessions
      .listCatalog(summary.workspace_id, catalogScope)
      .some(({ id }) => id === sessionId)
  )
    throw new Error("Antigravity fixture outside the search catalog");
  return {
    sessionId,
    summary,
    workspacePath: resolveWorkspaceIdentity(store, summary.workspace_id).project,
    environment,
    catalogScope,
    providerPolicyDataDir: dataDir,
    profiles: [],
    identitySalt: store.sessions.identitySalt(),
  };
}

/** Exercise the same snapshot entry used by the search worker, without a resident owner. */
export async function readAntigravityHistorySearch(
  store: BackendStore,
  environment: NodeJS.ProcessEnv,
  dataDir: string,
  sessionId: string,
) {
  const input = antigravityHistorySearchInput(store, environment, dataDir, sessionId);
  const records: HistorySourceRecord[] = [];
  const snapshot = await readHistorySearchSource(input, (record) => {
    records.push(record);
  });
  return { ...snapshot, records };
}

export function saveAntigravityCliHistory(
  home: string,
  workspace: string,
  id: string,
  steps: [number, string][],
) {
  const root = path.join(home, ".gemini", "antigravity-cli");
  mkdirSync(path.join(root, "conversations"), { recursive: true });
  const summaries = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  try {
    summaries.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)",
    );
    summaries
      .prepare("INSERT INTO conversation_summaries VALUES (?, ?)")
      .run(id, JSON.stringify([pathToFileURL(workspace).href]));
  } finally {
    summaries.close();
  }
  const file = path.join(root, "conversations", id + ".db");
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?)");
    for (const [index, [kind, body]] of steps.entries()) {
      const text = Buffer.from(body);
      if (text.length > 125) throw new Error("Fixture requires one-byte protobuf lengths");
      const payload = Buffer.concat([Buffer.from([10, text.length + 2, 10, text.length]), text]);
      insert.run(index, kind, payload);
    }
  } finally {
    db.close();
  }
  return file;
}
