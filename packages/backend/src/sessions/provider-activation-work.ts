import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state";
import type { Lead } from "../orchestration-registry";
import type { ReportDelivery } from "../report-delivery";

export const activationWorkTable =
  "CREATE TABLE IF NOT EXISTS provider_activation_work (kind TEXT, owner TEXT, item TEXT, PRIMARY KEY(kind,owner,item)) WITHOUT ROWID";

export function hasActivationWork(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name='provider_activation_work'").get();
}

export function knowsActivationWork(db: DatabaseSync, kind: string, owner: string, item: string) {
  return (
    db
      .prepare("SELECT 1 FROM provider_activation_work WHERE kind=? AND owner=? AND item=?")
      .get(kind, owner, item) !== undefined
  );
}

export function recordActivationWork(db: DatabaseSync, kind: string, owner: string, item: string) {
  db.prepare("INSERT OR IGNORE INTO provider_activation_work VALUES (?,?,?)").run(
    kind,
    owner,
    item,
  );
}

export function activationQueueKey(
  item: Pick<ClaudeHostWork, "id" | "originRequestId" | "requestId">,
) {
  // Edits set a different origin request even if the queue item and its native ID are reused.
  return JSON.stringify([item.id, item.originRequestId ?? item.requestId]);
}

const activationQueueProviders: Readonly<Record<string, boolean>> = { antigravity: true };

export function recordActivationQueueItem(
  db: DatabaseSync,
  scope: { agent: string; key: string },
  item: ClaudeHostWork,
) {
  if (activationQueueProviders[scope.agent] && hasActivationWork(db))
    recordActivationWork(db, "queue", scope.key, activationQueueKey(item));
}

export function activationReportKey(report: ReportDelivery) {
  return createHash("sha256")
    .update(JSON.stringify([report.reportId, report.text, report.attempted, report.attempts]))
    .digest("hex");
}

export function activationReportKeys(lead: Lead) {
  return (lead.reportDeliveries ?? []).map(activationReportKey);
}

export function recordActivationReports(db: DatabaseSync, lead: Lead, previous?: string[]) {
  const current = activationReportKeys(lead);
  if (
    previous &&
    previous.length === current.length &&
    previous.every((key, i) => key === current[i])
  )
    return;
  if (!hasActivationWork(db)) return;
  if (!previous) recordActivationWork(db, "lead", lead.sessionId, lead.createdAt);
  db.prepare("DELETE FROM provider_activation_work WHERE kind='report' AND owner=?").run(
    lead.sessionId,
  );
  for (const key of current) recordActivationWork(db, "report", lead.sessionId, key);
}
