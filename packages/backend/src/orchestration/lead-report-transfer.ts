import { REMOTE_ERROR_CODES, type ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import { readLeadTransferReplay, type LeadTransferContext } from "./lead-transfer";
import { prepareLeadTransferHandoff, type LeadTransferHandoff } from "./lead-transfer-handoff";
import type { LeadReportPumps } from "./lead-report-pumps";
import { prependLeadTransferBriefing, type BriefingEvidence } from "./lead-transfer-briefing";
import {
  awaitsProviderResume,
  openReportBatch,
  queueHeldReports,
  sealReportBatch,
} from "../report-delivery";
import { hasHeldReportAttempt, sameReportVersion } from "./report-sources";
import type { DatabaseSync } from "node:sqlite";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import type { ReportDelivery } from "../report-delivery";
import { transferWorkerReportViews } from "../worker-report-ledger";
import { leadReportRequestId } from "./lead-report-identities";
import {
  authorizeReportDraftEffect,
  commitLeadReportEffect,
  mutateLeadReport,
} from "./lead-report-commit";
import {
  leadReportBatchMatches,
  type LeadReportBatch,
  type LeadReportTarget,
  type LeadReportTransferAdapter,
  type LeadReportTransferState,
} from "./lead-report-transfer-types";
import { reportTransitionFacts } from "./report-transition-authority";
import { stableJson } from "../sessions/control-fingerprint";

function members(batch: LeadReportBatch): string[] {
  return [batch.id, ...(batch.mergedIds ?? [])];
}

function reportBatch(report: ReportDelivery): LeadReportBatch {
  return {
    id: report.reportId,
    text: report.text,
    mergedIds: report.verifyTarget?.reportIds?.slice(1),
    ...(report.kind === "lead-briefing" && { independent: true }),
  };
}

type PlannedBatch = {
  batch: LeadReportBatch;
  target: LeadReportTarget;
  state: LeadReportTransferState;
  verify?: VerifyReportSource;
};
type VerifyReportSource = (database: DatabaseSync) => boolean;

type Plan = {
  batches: PlannedBatch[];
  attempted: Map<string, Pick<PlannedBatch, "state" | "verify">>;
  antigravity: boolean;
};

const unconfirmed = { phase: "confirmation", code: "control-outcome-unconfirmed" } as const;
const held = { phase: "confirmation", code: "legacy-outcome-unknown" } as const;

function canCheckReport(report: ReportDelivery, antigravity: boolean): boolean {
  return (
    awaitsProviderResume(report) && (!antigravity || report.failure?.code !== "outcome-unknown")
  );
}

export class LeadReportTransfers {
  #rechecking = new Set<string>();

  constructor(
    private readonly registry: LeadRegistry,
    private readonly adapter: LeadReportTransferAdapter,
    private readonly ready: (leadId: string) => void,
  ) {}

  async handoff(
    pumps: LeadReportPumps,
    request: ProjectAgentLeadTransferInput,
    options: LeadTransferHandoff,
    evidence: BriefingEvidence,
    enabled: (
      lead: Readonly<Lead>,
      entry: Parameters<Parameters<typeof queueHeldReports>[1]>[0],
    ) => boolean,
  ) {
    const prepared = await prepareLeadTransferHandoff(request, {
      ...options,
      currentLead: () => this.registry.get(request.sessionId),
      transferredReceipt: () =>
        readLeadTransferReplay(this.registry.dataDir, request, options.authority.deviceId),
    });
    if ("replay" in prepared) return { result: prepared.replay, replayed: true };
    const result = await this.transfer(
      pumps,
      request,
      prepared.context,
      { ...evidence, cutoffAt: prepared.cutoffAt },
      enabled,
    );
    return { result, replayed: false };
  }

  async transfer(
    pumps: LeadReportPumps,
    request: ProjectAgentLeadTransferInput,
    context: LeadTransferContext,
    evidence: BriefingEvidence,
    enabled: (
      lead: Readonly<Lead>,
      entry: Parameters<Parameters<typeof queueHeldReports>[1]>[0],
    ) => boolean,
  ) {
    const { sessionId, targetSessionId, requestId } = request;
    return pumps.quiesce(sessionId, targetSessionId, async (assertWithinDeadline) => {
      const assertCurrent = () => {
        assertWithinDeadline();
        context.assertCurrent();
        assertWithinDeadline();
      };
      const guarded = { ...context, assertCurrent };
      assertCurrent();
      const source = this.registry.get(sessionId);
      if (source?.createdAt !== request.expectedLeadCreatedAt)
        return this.registry.transfer(request, guarded);
      if (source.revision !== request.expectedRevision)
        throw new Error(REMOTE_ERROR_CODES.staleState);
      const plan = await this.plan(source, assertWithinDeadline);
      assertCurrent();
      const afterProbe = this.registry.get(sessionId);
      if (afterProbe?.createdAt !== source.createdAt || afterProbe.revision !== source.revision)
        throw new Error(REMOTE_ERROR_CODES.staleState);
      return this.registry.transfer(request, guarded, (previous, next, database, todos) => {
        this.prepare(plan, previous, next, database);
        if (!next.paused)
          mutateLeadReport(next, "resume", () =>
            queueHeldReports(next, (entry) => enabled(next, entry)),
          );
        prependLeadTransferBriefing(
          next,
          requestId,
          previous,
          evidence,
          database,
          todos,
          context.authorizedWorkspaceIds,
        );
      });
    });
  }

  async plan(source: Lead, assertWithinDeadline: () => void): Promise<Plan> {
    const antigravity = this.adapter.isAntigravity?.(source.sessionId) === true;
    const queued = await this.adapter.queued(source.sessionId);
    assertWithinDeadline();
    const batches: PlannedBatch[] = [];
    const attempted: Plan["attempted"] = new Map();
    const observe = async (target: LeadReportTarget, batch: LeadReportBatch) => {
      let verify: VerifyReportSource | undefined;
      const state = await this.adapter.check(
        target,
        batch.id,
        source.deviceId,
        false,
        batch,
        undefined,
        (guard) => {
          verify = guard;
        },
      );
      assertWithinDeadline();
      return { state, verify };
    };
    const retained = new Set<string>();
    for (const report of source.reportDeliveries ?? [])
      if (!canCheckReport(report, antigravity))
        for (const id of members(reportBatch(report))) retained.add(id);
    for (const batch of queued) {
      if (members(batch).some((id) => retained.has(id)))
        throw new Error("control-outcome-unconfirmed");
      const target = {
        sessionId: source.sessionId,
        requestId: leadReportRequestId(batch.id, source),
      };
      batches.push({ batch, target, ...(await observe(target, batch)) });
    }
    for (const report of source.reportDeliveries ?? []) {
      if (!report.attempted || report.verifyTarget) continue;
      if (!canCheckReport(report, antigravity)) {
        attempted.set(report.reportId, { state: "unknown" });
        continue;
      }
      const target = {
        sessionId: source.sessionId,
        requestId: leadReportRequestId(report.reportId, source),
      };
      attempted.set(report.reportId, await observe(target, reportBatch(report)));
    }
    return { batches, attempted, antigravity };
  }

  prepare(plan: Plan, source: Readonly<Lead>, next: Lead, database: DatabaseSync): void {
    if (plan.antigravity !== (this.adapter.isAntigravity?.(source.sessionId) === true))
      throw new Error("control-outcome-unconfirmed");
    const original = next.reportDeliveries ?? [];
    const idsInBatch = new Set(plan.batches.flatMap(({ batch }) => members(batch)));
    if (original.some((report) => report.verifyTarget && idsInBatch.has(report.reportId)))
      throw new Error("control-outcome-unconfirmed");
    const views: { report: ReportDelivery; ids: readonly string[] }[] = [];
    const preserve = (report: ReportDelivery, ids: readonly string[]) => {
      views.push({ report, ids });
      return report;
    };
    const deliveries = [
      ...original.flatMap((report) => {
        if (report.verifyTarget)
          return preserve(report, report.verifyTarget.reportIds ?? [report.reportId]);
        if (idsInBatch.has(report.reportId)) return [];
        if (!report.attempted) return preserve(report, [report.reportId]);
        const outcome = plan.attempted.get(report.reportId);
        const sourceVerified = outcome?.verify?.(database);
        if (plan.antigravity && outcome?.state === "withdrawable")
          throw new Error("control-outcome-unconfirmed");
        const state =
          sourceVerified === false || (plan.antigravity && sourceVerified !== true)
            ? "unknown"
            : outcome?.state;
        const stillOwned = this.registry.ownsReportVersion(source, report, database, true);
        if (state === "delivered" && stillOwned) return [];
        if (state === "clear" && stillOwned) {
          const clear = { ...report };
          delete clear.attempted;
          return preserve(clear, [report.reportId]);
        }
        return preserve(
          {
            ...report,
            verifyTarget: {
              sessionId: source.sessionId,
              requestId: leadReportRequestId(report.reportId, source),
            },
            failure: plan.antigravity
              ? held
              : awaitsProviderResume(report)
                ? unconfirmed
                : report.failure,
          },
          [report.reportId],
        );
      }),
      ...plan.batches.flatMap(({ batch, target, state, verify }) => {
        if (hasHeldReportAttempt(database, target, batch))
          throw new Error("control-outcome-unconfirmed");
        const sourceVerified = verify?.(database);
        if (plan.antigravity && (state === "withdrawable" || state === "unknown"))
          throw new Error("control-outcome-unconfirmed");
        if (sourceVerified === false || (plan.antigravity && sourceVerified !== true))
          state = "unknown";
        if (state === "delivered") return [];
        const ids = members(batch);
        const previous = original.filter((report) => ids.includes(report.reportId));
        const sourceLaneIds = [
          ...new Set(previous.flatMap((report) => report.sourceLaneIds ?? [])),
        ];
        const report: ReportDelivery = {
          reportId: batch.id,
          ...(sourceLaneIds.length && { sourceLaneIds }),
          text: batch.text,
          ...(ids.length > 1 && { attempted: true as const }),
          ...(batch.independent && { kind: "lead-briefing" as const }),
          ...(state !== "clear" && {
            verifyTarget: { ...target, ...(ids.length > 1 && { reportIds: ids }) },
            failure: plan.antigravity ? held : unconfirmed,
          }),
        };
        return preserve(report, ids);
      }),
    ];
    const previous = source.reportDeliveries ?? [];
    const sourceBatch = openReportBatch(source);
    const expected = previous.map((report) => {
      if (report !== sourceBatch) return report;
      const sealed = { ...report };
      sealReportBatch(sealed);
      return sealed;
    });
    const writes = [
      "report:transfer:replace-deliveries",
      ...(views.length ? ["report:transfer:copy-views"] : []),
    ];
    const objectId = stableJson([
      source.sessionId,
      source.createdAt,
      source.revision,
      source.deviceId,
      next.sessionId,
      next.createdAt,
      next.revision,
      next.deviceId,
      original,
      deliveries,
      views,
    ]);
    const permit = authorizeReportDraftEffect(
      database,
      next,
      {
        action: "transfer",
        identity:
          expected.length === original.length &&
          original.every((report, index) => sameReportVersion(report, expected[index]!))
            ? "match"
            : "identity-changed",
        source:
          database.isTransaction && next.previousLeadSessionId === source.sessionId
            ? "independent"
            : "missing",
        attempted: false,
        hasTarget: false,
        objectId,
        writeSet: writes,
      },
      { reportDeliveries: deliveries },
    );
    if (!permit) throw new Error("control-outcome-unconfirmed");
    commitLeadReportEffect(next, "transfer", permit, () => {
      for (const { report, ids } of views) {
        transferWorkerReportViews(
          database,
          source.sessionId,
          next.sessionId,
          report,
          ids,
          leadReportRequestId(report.reportId, next),
        );
      }
      next.reportDeliveries = deliveries;
    });
  }

  /** The bridge removes its old copy after this returns. Keep the new copy fenced until then. */
  acceptsReturned(oldSessionId: string, reports: readonly LeadReportBatch[]): boolean {
    if (!reports.length || this.adapter.isAntigravity?.(oldSessionId)) return false;
    const entries = this.registry.list().flatMap(({ reportDeliveries }) => reportDeliveries ?? []);
    return reports.every((batch) =>
      entries.some(
        (report) =>
          report.verifyTarget?.sessionId === oldSessionId &&
          leadReportBatchMatches(reportBatch(report), batch),
      ),
    );
  }

  async recheck(lead: Readonly<Lead> | null): Promise<void> {
    if (!lead) return;
    const { sessionId } = lead;
    if (
      this.#rechecking.has(sessionId) ||
      !lead.reportDeliveries?.some(({ verifyTarget }) => verifyTarget)
    )
      return;
    this.#rechecking.add(sessionId);
    try {
      for (const report of lead.reportDeliveries) {
        const { reportId, verifyTarget: target } = report;
        if (!target) continue;
        const antigravity = this.adapter.isAntigravity?.(target.sessionId) === true;
        if (
          !canCheckReport(report, antigravity) ||
          !this.registry.ownsReportVersion(lead, report, undefined, true)
        )
          continue;
        const expected = reportBatch(report);
        let verify: ((database: DatabaseSync) => boolean) | undefined;
        const witness = (guard: NonNullable<typeof verify>) => {
          verify = guard;
        };
        let state = await this.adapter.check(
          target,
          reportId,
          lead.deviceId,
          false,
          expected,
          undefined,
          witness,
        );
        if (state === "withdrawable") {
          if (antigravity || this.adapter.isAntigravity?.(target.sessionId)) continue;
          if (!this.registry.ownsReportVersion(lead, report, undefined, true)) continue;
          verify = undefined;
          state = await this.adapter.check(
            target,
            reportId,
            lead.deviceId,
            true,
            expected,
            (database) =>
              this.registry.ownsReportVersion(lead, report, database, true) &&
              (!database || !hasHeldReportAttempt(database, target, expected)),
            witness,
          );
        }
        if (state !== "clear" && state !== "delivered") continue;
        const changed = this.registry.updateMatchingReport(
          lead,
          report,
          (current, index, database) => {
            const sourceVerified = verify?.(database);
            const reports = current.reportDeliveries!;
            const currentReport = reports[index]!;
            if (
              !canCheckReport(currentReport, antigravity) ||
              hasHeldReportAttempt(database, target, expected) ||
              sourceVerified === false ||
              (antigravity && sourceVerified !== true) ||
              (!antigravity && this.adapter.isAntigravity?.(target.sessionId))
            )
              return;
            const writes =
              state === "delivered" ? ["report:delivery:remove"] : ["report:verification:clear"];
            const facts = reportTransitionFacts({
              action: "settle",
              currentGeneration: current.createdAt,
              report: currentReport,
              expectedReportId: reportId,
              expectedText: expected.text,
              expectedReportIds: members(expected),
              expectedRequestId: target.requestId,
              expectedSessionId: target.sessionId,
              expectedGeneration: current.createdAt,
              hasIndependentSource: true,
              outcome: state === "delivered" ? "accepted" : "not-dispatched",
              scope: [current.sessionId, current.deviceId, current.createdAt, current.revision],
              writes,
            });
            const planned = { ...currentReport };
            delete planned.verifyTarget;
            if (!expected.mergedIds?.length) delete planned.attempted;
            delete planned.retryAt;
            delete planned.failure;
            const permit = authorizeReportDraftEffect(database, current, facts, {
              reportDeliveries:
                state === "delivered"
                  ? reports.filter((_, candidate) => candidate !== index)
                  : reports.map((item, candidate) => (candidate === index ? planned : item)),
            });
            if (!permit) return;
            commitLeadReportEffect(current, "settle", permit, () => {
              if (state === "delivered") reports.splice(index, 1);
              else {
                const report = reports[index]!;
                delete report.verifyTarget;
                if (!expected.mergedIds?.length) delete report.attempted;
                delete report.retryAt;
                delete report.failure;
              }
            });
            return true;
          },
          true,
        );
        if (changed) this.ready(sessionId);
      }
    } finally {
      this.#rechecking.delete(sessionId);
    }
  }
}
