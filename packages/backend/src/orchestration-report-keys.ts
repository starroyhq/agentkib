import { isReleasedWorkerTurn } from "./orchestration/released-worker-tasks";
import type { DatabaseSync } from "node:sqlite";
import type { Lane, Lead } from "./orchestration-registry";
import type { LaneReport } from "./orchestration-report-content";
import {
  linkWorkerTurn,
  readWorkerTurnSources,
  workerTurnsByNativeReceipt,
} from "./orchestration-turn-sources";

export const REPORT_KEYS_TABLE = `
  CREATE TABLE IF NOT EXISTS orchestration_report_keys (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    lane_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    PRIMARY KEY (lead_id, lane_id, event_key)
  ) WITHOUT ROWID;
`;

/** Internal evidence for a quota terminal whose hold notice has not been settled yet. */
const QUOTA_TURN_PREFIX = "quota-turn:";
export const workerQuotaTurnKey = (turnId: string) => QUOTA_TURN_PREFIX + turnId;

export const latestWorkerQuotaHoldKey = (turns: readonly string[]) =>
  [...turns].reverse().find((key) => /^limit:(?:unknown:\d+(?::cleared)?|turn:.+)$/.test(key));

export function readWorkerQuotaTurns(database: DatabaseSync, leadId: string, laneId: string) {
  return database
    .prepare(
      `SELECT event_key FROM orchestration_report_keys
       WHERE lead_id=? AND lane_id=? AND event_key >= ? AND event_key < ? LIMIT 64`,
    )
    .all(leadId, laneId, QUOTA_TURN_PREFIX, "quota-turn;")
    .flatMap(({ event_key }) =>
      typeof event_key === "string" ? [event_key.slice(QUOTA_TURN_PREFIX.length)] : [],
    );
}

export function reportKeyWriter(database: DatabaseSync, leadId: string) {
  const exists = database.prepare(
    "SELECT 1 FROM orchestration_report_keys WHERE lead_id=? AND lane_id=? AND event_key=?",
  );
  const insert = database.prepare(
    "INSERT OR IGNORE INTO orchestration_report_keys(lead_id,lane_id,event_key) VALUES(?,?,?)",
  );
  const remove = database.prepare(
    "DELETE FROM orchestration_report_keys WHERE lead_id=? AND lane_id=? AND event_key=?",
  );
  const has = (lane: Lane, key: string | null) =>
    key !== null && (lane.reportedTurns.includes(key) || !!exists.get(leadId, lane.id, key));
  const rememberDurable = (lane: Pick<Lane, "id">, key: string) =>
    insert.run(leadId, lane.id, key).changes;
  const remember = (lane: Lane, key: string) => {
    if (lane.reportedTurns.includes(key) || !rememberDurable(lane, key)) return false;
    lane.reportedTurns.push(key);
    return true;
  };
  return {
    has,
    remember,
    rememberDurable,
    hasQuotaTurn: (lane: Lane, turnIds: readonly string[] | undefined) =>
      turnIds?.some((id) => has(lane, workerQuotaTurnKey(id))) ?? false,
    forgetQuotaTurns(lane: Lane, turnIds: readonly string[] | undefined) {
      for (const id of turnIds ?? []) remove.run(leadId, lane.id, workerQuotaTurnKey(id));
    },
    turnKeys(
      lane: Lane,
      key: string,
      aliases: readonly string[],
      nativePrompt?: string,
      pairedNativeTurnId?: string,
      historyTurnId?: string,
    ) {
      const identities = [
        key,
        ...aliases,
        ...[nativePrompt, historyTurnId].filter((id): id is string => !!id),
      ];
      if (isReleasedWorkerTurn(database, lane.sessionId, identities)) return null;
      if (nativePrompt) {
        const live = workerTurnsByNativeReceipt(database, leadId, lane, [nativePrompt]).get(
          nativePrompt,
        );
        // A receipt can arrive while the report is reading history. Leave this candidate
        // for the next scan, which will report it with the exact turn and the right reply.
        if (live && pairedNativeTurnId && live !== key) return null;
        if (live)
          return linkWorkerTurn(
            database,
            leadId,
            lane.id,
            live,
            [key, nativePrompt, ...aliases],
            (id) => has(lane, id),
          );
      }
      return linkWorkerTurn(database, leadId, lane.id, key, aliases, (id) => has(lane, id));
    },
    coveredByHistory(lane: Lane, report: LaneReport, readyKeys?: ReadonlySet<string>) {
      const pair = report.provisionalNativeTurn;
      if (!pair || (!has(lane, pair.turnId) && !readyKeys?.has(pair.turnId))) return false;
      if (!pair.taskTurnId) return true;
      // Recheck the dispatch receipt here in case it changed after the history read.
      const nativeReceipt = workerTurnsByNativeReceipt(database, leadId, lane, [pair.taskTurnId]);
      const confirmed = nativeReceipt.get(pair.taskTurnId);
      return confirmed === undefined || confirmed === report.key;
    },
    rememberTurn(lane: Lane, keys: readonly string[], taskKeys: readonly string[] = []) {
      const seen = keys.some((key) => has(lane, key)) || taskKeys.some((key) => has(lane, key));
      for (const key of keys) remember(lane, key);
      for (const key of taskKeys) rememberDurable(lane, key);
      return !seen;
    },
    taskSources(lane: Lane, turnId: string) {
      return readWorkerTurnSources(database, leadId, lane.id, turnId);
    },
  };
}

/** Index independent history candidates that can report in this flush. */
export function readyReportKeysByLane(reports: readonly LaneReport[]): Map<string, Set<string>> {
  const byLane = new Map<string, Set<string>>();
  for (const { laneId, key, text, missingTerminalTask, provisionalNativeTurn } of reports) {
    if (key === null || text === null || missingTerminalTask || provisionalNativeTurn) continue;
    const keys = byLane.get(laneId) ?? new Set<string>();
    keys.add(key);
    byLane.set(laneId, keys);
  }
  return byLane;
}

export function readReportKeys(
  database: DatabaseSync,
  lead: Lead,
  lane: Lane,
  candidates: readonly string[],
): Set<string> {
  const pending = new Set(candidates);
  const known = new Set<string>();
  const include = (key: string) => {
    if (pending.delete(key)) known.add(key);
  };
  lane.reportedTurns.forEach(include);
  if (!lead.reportKeysImported) for (const key of priorReportKeys(lead, lane)) include(key);
  if (!pending.size) return known;
  for (const { event_key: key } of database
    .prepare(
      `SELECT event_key FROM orchestration_report_keys
       WHERE lead_id=? AND lane_id=? AND event_key IN (SELECT value FROM json_each(?))`,
    )
    .iterate(lead.sessionId, lane.id, JSON.stringify([...pending])))
    if (typeof key === "string") known.add(key);
  return known;
}

function* priorReportKeys(lead: Lead, lane: Lane) {
  for (const record of lead.records) {
    if (record.kind !== "report" || record.laneId !== lane.id || record.outcome === "notice")
      continue;
    yield record.outcome;
    // A reported quit replaces the ordinary report of that same turn.
    if (record.outcome.startsWith("quit:")) yield record.outcome.slice("quit:".length);
  }
}

/** Import legacy report keys before the same transaction can trim either history. */
export function importReportKeys(database: DatabaseSync, lead: Lead): void {
  if (lead.reportKeysImported) return;
  const insert = database.prepare(
    "INSERT OR IGNORE INTO orchestration_report_keys(lead_id,lane_id,event_key) VALUES(?,?,?)",
  );
  for (const lane of lead.lanes) {
    for (const key of new Set([...lane.reportedTurns, ...priorReportKeys(lead, lane)]))
      insert.run(lead.sessionId, lane.id, key);
  }
  lead.reportKeysImported = true;
}
