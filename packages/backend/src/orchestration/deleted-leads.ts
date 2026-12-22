import type { DatabaseSync } from "node:sqlite";

/** Capture the assignment generation before a delete can reach the provider. */
export function leadGenerationAtDelete(database: DatabaseSync, sessionId: string) {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orchestration_leads'")
      .get()
  )
    return;
  const row = database
    .prepare(
      `SELECT CASE WHEN json_valid(record) THEN json_extract(record, '$.createdAt') END AS createdAt
       FROM orchestration_leads WHERE session_id=?`,
    )
    .get(sessionId);
  return typeof row?.createdAt === "string" ? row.createdAt : undefined;
}

type LeadGeneration = { sessionId: string; createdAt: string };

export function markUserTodoSourceDeleted(database: DatabaseSync, sessionId: string): boolean {
  // Compatibility: A host that has not stored any user todos can recover the lead without this table.
  if (
    !database.prepare("SELECT 1 FROM sqlite_schema WHERE name='user_todos' AND type='table'").get()
  )
    return false;
  return !!database
    .prepare(`UPDATE user_todos
      SET record=json_set(record,'$.origin.deleted',json('true'))
      WHERE json_extract(record,'$.origin.leadSessionId')=?
        AND json_extract(record,'$.origin.deleted') IS NULL`)
    .run(sessionId).changes;
}

/** A directory miss alone may be due to indexing, a provider switch or unavailable storage. */
export function resolvedLeadDeletions(database: DatabaseSync, candidates: LeadGeneration[]) {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='managed_commands'")
      .get()
  )
    return new Set<string>();
  // Recovery can pass full lead records. Bind only the fields the receipt check reads.
  const generations = candidates.map(({ sessionId, createdAt }) => ({ sessionId, createdAt }));
  // Compatibility: Older delete receipts have no lead generation and cannot prove which role ended.
  // Compatibility: Successful Codex deletes can omit the control outcome.
  const rows = database
    .prepare(
      `SELECT DISTINCT command.session_id AS sessionId FROM managed_commands command
       JOIN json_each(?) candidate ON command.session_id=json_extract(candidate.value,'$.sessionId')
       WHERE command.phase='resolved'
         AND CASE WHEN json_valid(command.evidence) AND json_valid(command.result) THEN
           json_extract(command.evidence,'$.operation')='delete'
           AND json_extract(command.evidence,'$.projectAgentLeadCreatedAt')
               =json_extract(candidate.value,'$.createdAt')
           AND json_extract(command.result,'$.sessionId')=command.session_id
           AND json_extract(command.result,'$.requestId')=command.request_id
           AND (json_type(command.result,'$.controlOutcome') IS NULL
                OR json_extract(command.result,'$.controlOutcome')='accepted')
           AND json_type(command.result,'$.accepted')='true'
           AND json_type(command.result,'$.completed')='true'
           AND json_type(command.result,'$.deleted')='true'
         END`,
    )
    .all(JSON.stringify(generations)) as Pick<LeadGeneration, "sessionId">[];
  return new Set(rows.map(({ sessionId }) => sessionId));
}
