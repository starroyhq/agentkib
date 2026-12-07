import { withManagedLedgerReader } from "../../managed-ledger";
import { activeWorkStatuses, scheduleRecheckReasons } from "./claude-schedule-recovery";

/** A read-only shortlist. The session owner still validates the row and its live state. */
export function claudeScheduleCandidateIds(dataDir: string): string[] {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
        return [];
      const limit = 20_000;
      // Serial providers share the table with colon-delimited keys, which cannot name a
      // managed Claude record. Malformed JSON must not suppress unrelated work.
      const rows = database
        .prepare(`
          SELECT session_id
          FROM claude_host_states
          WHERE instr(session_id, ':') = 0
            AND CASE WHEN json_valid(record) THEN
              json_extract(record, '$.version') = 1 AND (
                json_extract(record, '$.goal.status') = 'active'
                OR (json_extract(record, '$.paused') = 1 AND (
                  json_extract(record, '$.reason') IN (${[...scheduleRecheckReasons].map(() => "?").join(",")})
                  OR (json_extract(record, '$.reason') = 'usage-limit'
                    AND json_type(record, '$.usageLimit.continueAt') IN ('integer', 'real')
                    AND json_type(record, '$.usageLimit.manual') = 'null')
                ))
                OR EXISTS (
                  SELECT 1 FROM json_each(record, '$.work') AS item
                  WHERE CASE WHEN item.type = 'object'
                    THEN json_extract(item.value, '$.status') IN (${activeWorkStatuses.map(() => "?").join(",")})
                  END
                )
              )
            END
          ORDER BY session_id
          LIMIT ?
        `)
        .all(...scheduleRecheckReasons, ...activeWorkStatuses, limit + 1);
      if (rows.length > limit) throw new Error("Claude managed schedule exceeds limit");
      return rows.flatMap(({ session_id }) => (typeof session_id === "string" ? [session_id] : []));
    }) ?? []
  );
}
