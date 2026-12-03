import type { DatabaseSync } from "node:sqlite";
import type { ProviderDisableImpact } from "@agentkib/runtime-protocol";
import type { ClaudeHostState } from "../agents/claude/claude-host-state";
import { active } from "../agents/claude/claude-schedule-recovery";
import type { Lead } from "../orchestration-registry";
import { takeHeldReports, type ReportDelivery } from "../report-delivery";
import type { UsageLimit } from "../usage-limit";
import { switchableProviders, type SwitchableProvider } from "./provider-policy";

import { SERIAL_QUEUE_PREFIX } from "./serial-session-queue";

type StoredSession = { agent: string; title: string | null; workspace_id: string };
type SessionSummary = (id: string) => StoredSession | null | undefined;
type StoredRow = { session_id: string; record: string };

function hasTable(db: DatabaseSync, name: string) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function leads(db?: DatabaseSync) {
  if (!db || !hasTable(db, "orchestration_leads")) return [];
  return (db.prepare("SELECT record FROM orchestration_leads").all() as { record: string }[]).map(
    ({ record }) => JSON.parse(record) as Lead,
  );
}

export function captureProviderWork(
  db: DatabaseSync | undefined,
  agent: SwitchableProvider,
  session: SessionSummary,
  activeTurns: Iterable<readonly [string, string]>,
) {
  const entries: Array<ProviderDisableImpact["objects"][number] & { binding: string }> = [];
  for (const lead of leads(db)) {
    const indexed = session(lead.sessionId);
    const identity = [lead.sessionId, lead.deviceId, lead.createdAt, indexed?.workspace_id];
    if (indexed?.agent === agent)
      entries.push({
        kind: "lead",
        id: lead.sessionId,
        title: indexed.title ?? lead.sessionId,
        binding: JSON.stringify([identity, lead.scope]),
      });
    for (const lane of lead.lanes) {
      if (lane.agent !== agent) continue;
      const worker = session(lane.sessionId);
      entries.push({
        kind: "worker",
        id: lane.sessionId,
        title: worker?.title ?? lane.name,
        binding: JSON.stringify([
          identity,
          lane.id,
          lane.workspaceId,
          lane.createdAt,
          worker?.workspace_id,
        ]),
      });
    }
  }
  for (const [id, turnId] of activeTurns) {
    const indexed = session(id);
    entries.push({
      kind: "running",
      id,
      title: indexed?.title ?? id,
      binding: JSON.stringify([indexed?.workspace_id, turnId]),
    });
  }
  return entries;
}

const providerReportNames = { antigravity: "Antigravity", devin: "Devin" };

function matchesGeneratedReport(text: string, agent: SwitchableProvider): boolean {
  const pattern = new RegExp(
    `^\\[AgentKib report\\] Worker ".*" \\(${providerReportNames[agent]}\\) ·`,
    "m",
  );
  return pattern.test(text);
}

/** Matches structured attribution, with the old generated envelope as a conservative fallback. */
function belongsToProvider(
  report: ReportDelivery,
  lanes: ReadonlySet<string>,
  agent: SwitchableProvider,
) {
  return (
    (report.quitLaneId !== undefined && lanes.has(report.quitLaneId)) ||
    report.sourceLaneIds?.some((id) => lanes.has(id)) ||
    report.parts?.some(({ meta }) => meta?.agent === agent) ||
    (!report.sourceLaneIds?.length && matchesGeneratedReport(report.text, agent))
  );
}

export function restoreParkedProviderReports(
  lead: Lead,
  enabled: (agent: SwitchableProvider) => boolean,
): void {
  if (!lead.providerParkedReports?.length) return;
  const disabled = switchableProviders
    .filter((agent) => !enabled(agent))
    .map((agent) => ({
      agent,
      lanes: new Set(lead.lanes.filter((lane) => lane.agent === agent).map(({ id }) => id)),
    }));
  const parked: ReportDelivery[] = [];
  const ready: ReportDelivery[] = [];
  for (const report of lead.providerParkedReports) {
    const target = disabled.some(({ agent, lanes }) => belongsToProvider(report, lanes, agent))
      ? parked
      : ready;
    target.push(report);
  }
  (lead.reportDeliveries ??= []).unshift(...ready);
  if (parked.length) lead.providerParkedReports = parked;
  else delete lead.providerParkedReports;
}

export function reportAllowedWithoutProviderControl(
  lead: Lead,
  {
    text,
    quitLaneId,
    sourceLaneIds,
  }: Pick<ReportDelivery, "text" | "quitLaneId" | "sourceLaneIds">,
  agent: SwitchableProvider,
): boolean {
  return !(
    lead.lanes.some(
      (lane) =>
        lane.agent === agent && (quitLaneId === lane.id || sourceLaneIds?.includes(lane.id)),
    ) || matchesGeneratedReport(text, agent)
  );
}

/** Called under the policy write lock. Changes only owned state, never the native session. */
export function parkProviderWork(
  db: DatabaseSync,
  agent: SwitchableProvider,
  session: SessionSummary,
) {
  const assigned = new Set<string>();
  for (const lead of leads(db)) {
    const owner = session(lead.sessionId)?.agent === agent;
    const lanes = new Set(
      lead.lanes
        .filter((lane) => lane.agent === agent)
        .map((lane) => {
          assigned.add(lane.sessionId);
          return lane.id;
        }),
    );
    if (owner) assigned.add(lead.sessionId);
    const needsPause =
      owner &&
      lead.reason !== "authorization-changed" &&
      (!lead.paused || lead.reason !== "user-paused" || lead.resumeOnMessage === true);
    if (needsPause) {
      lead.paused = true;
      lead.reason = "user-paused";
      delete lead.resumeOnMessage;
    }
    const deliveryBelongs = (report: ReportDelivery) => belongsToProvider(report, lanes, agent);
    const pending = takeHeldReports(lead);
    const parked = [...(lead.reportDeliveries ?? []), ...pending].filter(deliveryBelongs);
    if (!needsPause && !parked.length) continue;
    if (parked.length) (lead.providerParkedReports ??= []).push(...parked);
    lead.reportDeliveries = (lead.reportDeliveries ?? []).filter(
      (report) => !deliveryBelongs(report),
    );
    for (const report of pending) {
      if (deliveryBelongs(report)) continue;
      lead.pendingReports.push(report.text);
      (lead.pendingReportParts ??= []).push(report.parts ?? null);
    }
    lead.revision++;
    db.prepare("UPDATE orchestration_leads SET record=? WHERE session_id=?").run(
      JSON.stringify(lead),
      lead.sessionId,
    );
  }
  const matches = (id: string) => assigned.has(id) || session(id)?.agent === agent;
  if (hasTable(db, "claude_host_states")) {
    const rows = db
      .prepare(
        "SELECT session_id,record FROM claude_host_states WHERE session_id>=? AND session_id<?",
      )
      .all(SERIAL_QUEUE_PREFIX, `${SERIAL_QUEUE_PREFIX}\uffff`) as StoredRow[];
    const update = db.prepare("UPDATE claude_host_states SET record=? WHERE session_id=?");
    for (const { session_id, record } of rows) {
      const id = session_id.slice(SERIAL_QUEUE_PREFIX.length, session_id.lastIndexOf(":"));
      if (!matches(id)) continue;
      const queue = JSON.parse(record) as ClaudeHostState;
      if (!queue.work.some(active)) continue;
      const needsPause = !queue.paused || queue.reason === "usage-limit";
      if (!needsPause && !queue.work.some(({ status }) => status === "claimed")) continue;
      if (needsPause) {
        queue.paused = true;
        queue.reason = "user-paused";
      }
      // A native dispatch already recorded in the ledger must still settle on its own receipt.
      for (const item of queue.work) if (item.status === "claimed") item.status = "pending";
      queue.revision++;
      update.run(JSON.stringify(queue), session_id);
    }
  }
  if (hasTable(db, "managed_usage_limits")) {
    const rows = db
      .prepare("SELECT session_id,record FROM managed_usage_limits")
      .all() as StoredRow[];
    const update = db.prepare("UPDATE managed_usage_limits SET record=? WHERE session_id=?");
    for (const { session_id, record } of rows) {
      if (!matches(session_id)) continue;
      const hold = JSON.parse(record) as UsageLimit;
      if (hold.continueAt === null) continue;
      update.run(JSON.stringify({ ...hold, continueAt: null, manual: "cancelled" }), session_id);
    }
  }
}
