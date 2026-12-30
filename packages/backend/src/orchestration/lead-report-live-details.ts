import type { Lead, Lane } from "../orchestration-registry";
import { addLeadRecord } from "../orchestration-registry";
import type { reportKeyWriter } from "../orchestration-report-keys";
import { appendReportPart, canAppendReportPart, type ReportDelivery } from "../report-delivery";
import type { WorkerWatch } from "../orchestration-worker-state";

export function createLiveReportDetailsAppender(
  enabledProvider: (agent: Lane["agent"]) => boolean,
  matchesWorkspace: (lane: Lane) => boolean,
  watchFor: (laneId: string) => WorkerWatch | undefined,
): (lead: Lead, keys: ReturnType<typeof reportKeyWriter>, batch: ReportDelivery) => void {
  return (lead, keys, batch) => {
    for (const lane of lead.lanes) {
      if (!enabledProvider(lane.agent) || !matchesWorkspace(lane)) continue;
      const watch = watchFor(lane.id);
      for (const extra of [...(watch?.longCommands ?? []), watch?.progress?.notice]) {
        if (!extra?.text || !canAppendReportPart(batch, extra.text) || keys.has(lane, extra.key))
          continue;
        if (extra.key !== null && !keys.remember(lane, extra.key)) continue;
        appendReportPart(batch, {
          text: extra.text,
          occurredAt: extra.occurredAt,
          sourceLaneIds: [lane.id],
          meta: extra.meta,
        });
        addLeadRecord(lead, "report", lane.id, batch.reportId, extra.key ?? "notice");
      }
    }
  };
}
