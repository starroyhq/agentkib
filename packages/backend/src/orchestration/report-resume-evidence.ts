import { z } from "zod";
import { stableJson } from "../sessions/control-fingerprint";
import type { ReportDelivery } from "../report-delivery";
import type { ReportDraftState } from "./lead-report-record";
import {
  appendHeldReport,
  appendReportPart,
  awaitsProviderResume,
  canAppendReportPart,
  deliveryOf,
  fitsReportBatch,
  heldReportDelivery,
  mayExtendHeldReport,
  mergeableQuotaRefusal,
  reportPart,
  standaloneUsageReport,
  usageReportTime,
} from "./report-batch";

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
const reportId = z.uuidv4();

export function reportResumeIsBackedBySources(
  before: ReportDraftState,
  after: ReportDraftState,
): boolean {
  const active = before.reportDeliveries;
  const parked = before.providerParkedReports;
  const proposed = after.reportDeliveries;
  const parkedAfter = after.providerParkedReports;
  const originalIds = new Set([...active, ...parked].map(({ reportId }) => reportId));
  if (originalIds.size !== active.length + parked.length) return false;

  if (!same(parked, parkedAfter)) {
    const remaining = new Set(parkedAfter.map(({ reportId }) => reportId));
    const restored = parked.filter(({ reportId }) => !remaining.has(reportId));
    return (
      same(
        parkedAfter,
        parked.filter(({ reportId }) => remaining.has(reportId)),
      ) &&
      restored.every(awaitsProviderResume) &&
      same(proposed, [...restored, ...active]) &&
      same(before.pendingReports, after.pendingReports) &&
      same(before.pendingReportParts, after.pendingReportParts)
    );
  }

  // A release drains the source. A proposed batch cannot keep or consume only part of it.
  if (
    !before.pendingReports.length ||
    before.pendingReportParts.length > before.pendingReports.length ||
    after.pendingReports.length ||
    after.pendingReportParts.length
  )
    return false;
  const held = before.pendingReports.map((text, index) =>
    heldReportDelivery(text, before.pendingReportParts[index], ""),
  );
  const matches = (derived: ReportDelivery, row: ReportDelivery) =>
    derived.reportId
      ? same(derived, row)
      : reportId.safeParse(row.reportId).success &&
        !originalIds.has(row.reportId) &&
        same({ ...derived, reportId: row.reportId }, row);

  return (
    matchesHeldReportRelease(active, held, proposed, matches) ||
    matchesQuotaReassembly(active, held, proposed, matches)
  );
}

type MatchReport = (derived: ReportDelivery, proposed: ReportDelivery) => boolean;

function matchesHeldReportRelease(
  active: readonly ReportDelivery[],
  held: readonly ReportDelivery[],
  proposed: readonly ReportDelivery[],
  matches: MatchReport,
): boolean {
  const prefixSize = Math.max(0, active.length - 1);
  if (!same(active.slice(0, prefixSize), proposed.slice(0, prefixSize))) return false;
  let index = 0;
  for (let output = prefixSize; output < proposed.length; output++) {
    const row = proposed[output]!;
    const tail = output === active.length - 1 ? active[output] : undefined;
    const source = tail ?? held[index++];
    if (!source) return false;
    const derived = { ...source };
    if (matches(derived, row)) continue;
    if (tail && !mayExtendHeldReport(tail)) return false;

    // Appends retain the original order and add one or more complete consecutive held batches.
    while (!matches(derived, row)) {
      const next = held[index++];
      if (!next || !fitsReportBatch(derived.text, next.text)) return false;
      appendHeldReport(derived, next);
    }
  }
  return proposed.length >= active.length && index === held.length;
}

function matchesQuotaReassembly(
  active: readonly ReportDelivery[],
  held: readonly ReportDelivery[],
  proposed: readonly ReportDelivery[],
  matches: MatchReport,
): boolean {
  const standalone = active.filter(standaloneUsageReport);
  if (!same(standalone, proposed.slice(0, standalone.length))) return false;
  const entries = [
    ...active.filter((entry) => !standaloneUsageReport(entry)),
    ...held.flatMap((entry) =>
      entry.parts?.length ? entry.parts.map((part) => deliveryOf(part, "")) : [entry],
    ),
  ].sort((a, b) => usageReportTime(a) - usageReportTime(b));
  const mergeable = (entry: ReportDelivery) => !entry.reportId || mergeableQuotaRefusal(entry);
  let index = 0;
  for (const row of proposed.slice(standalone.length)) {
    const source = entries[index++];
    if (!source) return false;
    const derived = { ...source };
    if (matches(derived, row)) continue;
    if (!mergeable(source)) return false;

    // A newly split held part or an unattempted quota refusal may join the running batch.
    while (!matches(derived, row)) {
      const next = entries[index++];
      if (!next || !mergeable(next) || !canAppendReportPart(derived, next.text)) return false;
      appendReportPart(derived, next.parts?.[0] ?? reportPart(next));
    }
  }
  return index === entries.length;
}
