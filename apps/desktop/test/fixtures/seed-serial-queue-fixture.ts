import { DatabaseSync } from "node:sqlite";
import type {
  ClaudeHostState,
  ClaudeHostStateStore,
} from "../../../../packages/backend/src/agents/claude/claude-host-state";
import { managedLedgerPath } from "../../../../packages/backend/src/sessions/read-delivery-database";

/** Inject historical or damaged state outside product transitions, into an isolated test ledger. */
export function seedSerialQueueFixture<T>(
  store: ClaudeHostStateStore,
  key: string,
  seed: (state: ClaudeHostState, database: DatabaseSync) => T,
): T {
  if (!store.peek(key)) store.update(key, () => {});
  const database = new DatabaseSync(managedLedgerPath(store.dataDir));
  try {
    database.exec("BEGIN IMMEDIATE");
    const row = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(key);
    if (typeof row?.record !== "string") throw new Error("missing isolated queue fixture");
    const state = JSON.parse(row.record) as ClaudeHostState;
    const result = seed(state, database);
    state.revision++;
    database
      .prepare("UPDATE claude_host_states SET record=? WHERE session_id=?")
      .run(JSON.stringify(state), key);
    database.exec("COMMIT");
    store.publishQueueChange(key);
    return result;
  } finally {
    database.close();
  }
}
