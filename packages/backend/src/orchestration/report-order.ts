import { createHash } from "node:crypto";
import type { LaneReport } from "../orchestration-report-content";
import type { Lead } from "../orchestration-registry";
import { workerTurnReportId } from "../orchestration-turn-sources";
import { MAX_REPORT_BYTES, type ReportDelivery, type ReportPart } from "../report-delivery";
import { terminalOwnerKey, validEventClock, type TerminalClock } from "../sessions/event-clock";
import { workerTurnCompleted } from "../worker-turn-reply";

/** The control clock still governs quota, failure handling and the late-turn scan. */
export function observedEnd(
  turnId: string,
  outcome: string,
  now: number,
  controlTime?: number,
  native?: TerminalClock,
): TerminalClock | undefined {
  if (!workerTurnCompleted(outcome)) return;
  if (native) {
    if (native.turnId === turnId && native.outcome === outcome && validEventClock(native, now))
      return native;
    return;
  }
  if (controlTime === undefined)
    return { turnId, outcome, atMs: now, precisionMs: 1, source: "observed" };
}

export function displayTerminalTime(
  report: LaneReport,
  owner: { lead: Lead; lane: Lead["lanes"][number] },
): LaneReport {
  const clock = report.clock;
  if (!clock) return report;
  const joined = Date.parse(owner.lane.createdAt);
  if (
    report.clockOwner !== terminalOwnerKey(owner) ||
    report.meta?.kind !== "turn-ended" ||
    report.meta.outcome !== clock.outcome ||
    report.turnKeys?.[0] !== clock.turnId ||
    !Number.isFinite(joined) ||
    Math.floor(clock.atMs / clock.precisionMs) < Math.floor(joined / clock.precisionMs)
  )
    return { ...report, clock: undefined };
  return {
    ...report,
    clock,
    meta: { ...report.meta, occurredAt: new Date(clock.atMs).toISOString() },
  };
}

type Proof = { key: string; content: string; clock: TerminalClock };
const digest = (part: ReportPart) =>
  createHash("sha256").update(JSON.stringify(part)).digest("hex");

function identity(lead: Lead, reportId: string, part: ReportPart) {
  const meta = part.meta,
    sources = part.sourceLaneIds;
  if (!meta?.eventId || !meta.workerTurnId || sources?.length !== 1) return;
  const lane = lead.lanes.find((l) => l.id === sources[0] && l.sessionId === meta.workerSessionId);
  if (!lane || workerTurnReportId(lane.id, meta.workerTurnId, meta.kind) !== meta.eventId) return;
  return JSON.stringify([
    lead.sessionId,
    lead.createdAt,
    lane.id,
    lane.createdAt,
    lane.sessionId,
    reportId,
  ]);
}

/** Proofs belong to this process only. Eviction, restart and transfer leave the
 * original delivery untouched. No clock or text is reconstructed from the ledger. */
export class ReportOrder {
  #events = new Map<string, Proof>();

  observe(
    lead: Lead,
    parts: readonly ReportPart[],
    batches: readonly (string | null)[],
    clocks: readonly (TerminalClock | undefined)[],
  ) {
    for (const [i, part] of parts.entries()) {
      const batch = batches[i],
        meta = part.meta,
        clock = clocks[i];
      if (
        !batch ||
        !meta?.eventId ||
        !clock ||
        clock.turnId !== meta.workerTurnId ||
        clock.outcome !== meta.outcome ||
        !validEventClock(clock, Date.now()) ||
        new Date(clock.atMs).toISOString() !== meta.occurredAt
      )
        continue;
      const key = identity(lead, batch, part);
      if (!key) continue;
      this.#events.set(meta.eventId, { key, content: digest(part), clock });
      if (this.#events.size > 4096) this.#events.delete(this.#events.keys().next().value!);
    }
  }

  ordered(lead: Lead, report: ReportDelivery): ReportDelivery | undefined {
    const { parts, text } = report;
    if (
      !parts ||
      parts.length < 2 ||
      report.attempted ||
      report.verifyTarget ||
      report.quitLaneId ||
      report.kind ||
      report.notBefore !== undefined ||
      report.failure ||
      report.attempts ||
      Buffer.byteLength(text) > MAX_REPORT_BYTES ||
      parts.map((p) => p.text).join("\n\n") !== text
    )
      return;
    const seen = new Set<string>(),
      lanes = new Set<string>();
    let precision = 1;
    const rows: { part: ReportPart; lane: string; at: number; index: number }[] = [];
    for (const [index, part] of parts.entries()) {
      const meta = part.meta;
      if (
        !meta?.eventId ||
        seen.has(meta.eventId) ||
        meta.requiresUser ||
        part.urgent ||
        meta.meta?.reviewExchange ||
        meta.kind !== "turn-ended" ||
        !workerTurnCompleted(meta.outcome) ||
        meta.replyTruncated
      )
        return;
      const proof = this.#events.get(meta.eventId);
      if (
        !proof ||
        proof.key !== identity(lead, report.reportId, part) ||
        proof.content !== digest(part)
      )
        return;
      const lane = part.sourceLaneIds![0]!;
      seen.add(meta.eventId);
      lanes.add(lane);
      precision = Math.max(precision, proof.clock.precisionMs);
      rows.push({ part, lane, at: proof.clock.atMs, index });
    }
    if (
      lanes.size < 2 ||
      !report.sourceLaneIds ||
      report.sourceLaneIds.length !== lanes.size ||
      new Set(report.sourceLaneIds).size !== lanes.size ||
      !report.sourceLaneIds.every((id) => lanes.has(id))
    )
      return;
    // Use one comparison scale for the entire batch. Equal buckets retain input order.
    rows.sort((a, b) => Math.floor(a.at / precision) - Math.floor(b.at / precision));
    const previous = new Map<string, number>();
    for (const [i, row] of rows.entries()) {
      if ((previous.get(row.lane) ?? -1) >= row.index || (i > 0 && rows[i - 1]!.at > row.at))
        return;
      previous.set(row.lane, row.index);
    }
    if (rows.every((row, i) => row.index === i)) return;
    const ordered = rows.map((row) => row.part);
    return { ...report, parts: ordered, text: ordered.map((part) => part.text).join("\n\n") };
  }
}
