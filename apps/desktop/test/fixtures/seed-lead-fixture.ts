import { DatabaseSync } from "node:sqlite";
import { managedLedgerPath } from "../../../../packages/backend/src/sessions/read-delivery-database";
import type { Lead, LeadRegistry } from "../../../../packages/backend/src/orchestration-registry";

/** Seed a historical record or fault in a test-owned ledger. */
export function seedLeadFixture<T>(
  registry: LeadRegistry,
  id: string,
  mutate: (lead: Lead) => T,
): T {
  const database = new DatabaseSync(managedLedgerPath(registry.dataDir));
  try {
    const row = database
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(id);
    if (typeof row?.record !== "string") throw new Error("Missing Lead fixture");
    const lead = JSON.parse(row.record) as Lead;
    const value = mutate(lead);
    lead.revision++;
    database
      .prepare("UPDATE orchestration_leads SET record=? WHERE session_id=?")
      .run(JSON.stringify(lead), id);
    return value;
  } finally {
    database.close();
  }
}
