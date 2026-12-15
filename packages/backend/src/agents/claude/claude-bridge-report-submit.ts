import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readUnknownManagedCommands } from "../../managed-ledger";
import {
  claudeBridgeFeatures,
  LEAD_REPORT_SUBMIT_PERMIT,
  type ClaudeBridgeIdentity,
} from "@agentkib/runtime-protocol";
import {
  LeadReportSubmitLedger,
  type LeadReportSubmitAttempt,
} from "../../orchestration/lead-report-submit-ledger";
import type { ClaudeForegroundProcess } from "./claude-session-owner";
import type { Connection } from "./claude-bridge-connection";
import type { BridgeLead } from "./claude-bridge-lead-tools";
import type { ClaudeBridgeTarget, TerminalBridgeBinding } from "./claude-bridge-files";
import type {
  ClaudeBridgeReportStore,
  NativeTerminalReport,
  QueuedReport,
} from "./claude-bridge-reports";

export const leadReportSubmitPath = "/v1/report-submit";

export type TerminalReportSubmissionAuthority = {
  authorization(
    target: ClaudeBridgeTarget,
    database?: DatabaseSync,
  ): { deviceId: string; revision: string } | null;
  process?(target: ClaudeBridgeTarget): Promise<ClaudeForegroundProcess | undefined>;
  exited?(target: ClaudeBridgeTarget, original: ClaudeForegroundProcess): Promise<boolean>;
  verifiedLegacyOutboxExit?(target: ClaudeBridgeTarget): Promise<boolean>;
  changed?(sessionId: string): void;
};

type ReportLease = Pick<Connection, "identity" | "instanceId" | "leaseId">;

const attemptId = z.uuid();
const messageId = z.uuid();
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("grant"), attemptId }),
  z.object({ action: z.literal("abandoned"), attemptId }),
  z.object({ action: z.literal("started"), attemptId, messageId }),
  z.object({ action: z.literal("delivered"), attemptId, messageId, turnId: z.uuid() }),
]);

function fingerprint(report: QueuedReport): string {
  return createHash("sha256")
    .update(JSON.stringify([report.id, report.mergedIds ?? [], report.text, !!report.independent]))
    .digest("hex");
}

function bindingIdentity({ bindingId, target }: TerminalBridgeBinding) {
  return { bindingId, sessionId: target.sessionId, nativeSessionId: target.nativeId };
}

function belongs(attempt: LeadReportSubmitAttempt, row: TerminalBridgeBinding, lease: ReportLease) {
  return (
    attempt.bindingId === row.bindingId &&
    attempt.sessionId === row.target.sessionId &&
    attempt.nativeSessionId === row.target.nativeId &&
    attempt.workspaceId === row.target.workspaceId &&
    attempt.terminalInstanceId === lease.instanceId
  );
}

export function terminalReportBridgeFeatures(
  lead: BridgeLead | undefined,
  identity: ClaudeBridgeIdentity,
  submission: ClaudeTerminalReportSubmission | undefined,
) {
  const features = claudeBridgeFeatures(!!lead, identity.clientFeatures);
  return submission?.capable(identity) ? [...features, LEAD_REPORT_SUBMIT_PERMIT] : features;
}

export function terminalLeadPauseReason(
  lead: BridgeLead | undefined,
  sessionId: string,
): string | null {
  try {
    return lead?.paused?.(sessionId) ?? null;
  } catch {
    return "authorization-changed";
  }
}

export function reportTerminalHandover(
  dataDir: string,
  row: TerminalBridgeBinding,
  connection: Connection,
) {
  return (
    connection.pending?.command.kind === "handover-exit" ||
    readUnknownManagedCommands(dataDir, row.target.sessionId).some(
      ({ evidence }) => evidence?.operation === "handover-terminal",
    )
  );
}

export class ClaudeTerminalReportSubmission {
  readonly ledger: LeadReportSubmitLedger;
  #taken = new WeakMap<ReportLease, Set<string>>();
  #tracked = new WeakSet<TerminalBridgeBinding>();
  #exitChecks = new Map<string, number>();

  constructor(
    private readonly dataDir: string,
    private readonly hostBootId: string,
    private readonly store: ClaudeBridgeReportStore,
    private readonly authority: TerminalReportSubmissionAuthority,
  ) {
    this.ledger = new LeadReportSubmitLedger(dataDir);
  }

  capable(identity: ClaudeBridgeIdentity): boolean {
    return identity.clientFeatures?.includes(LEAD_REPORT_SUBMIT_PERMIT) === true;
  }

  track(row: TerminalBridgeBinding, previouslyBound: boolean): void {
    try {
      this.ledger.trackOutbox(bindingIdentity(row), previouslyBound);
      this.#tracked.add(row);
    } catch {
      // A store failure leaves automatic reports parked and manual traffic available.
    }
  }

  hasUnsettled(row: TerminalBridgeBinding): boolean {
    try {
      return !this.#tracked.has(row) || this.ledger.hasUnsettledBinding(row.bindingId);
    } catch {
      return true;
    }
  }

  pauseState(row: TerminalBridgeBinding): "checking" | "confirmed" | undefined {
    try {
      const gate = this.ledger.state(row.target.sessionId);
      if (!gate?.pauseId) return;
      if (!this.#tracked.has(row)) return "checking";
      if (
        !gate.priorOutboxVerified &&
        !this.ledger.resolvePriorOutbox(
          gate,
          () => !this.ledger.priorOutboxPending(row.target.nativeId),
        )
      )
        return "checking";
      const result = this.ledger.confirmPause(gate, row.target.nativeId);
      return result === "superseded" ? "checking" : result;
    } catch {
      return "checking";
    }
  }

  /** Inspect live ownership off the SQLite write path. Time only throttles inspection. */
  recheckExit(row: TerminalBridgeBinding, current: () => boolean): void {
    const verify = this.authority.exited;
    const verifyPrior = this.authority.verifiedLegacyOutboxExit;
    if (
      (!verify && !verifyPrior) ||
      !current() ||
      (this.#exitChecks.get(row.bindingId) ?? 0) > Date.now()
    )
      return;
    this.#exitChecks.set(row.bindingId, Infinity);
    void (async () => {
      if (
        verifyPrior &&
        this.ledger.priorOutboxPending(row.target.nativeId) &&
        (await verifyPrior(row.target)) &&
        current()
      )
        this.reconcilePriorExit(row);
      if (!verify) return;
      for (const attempt of this.ledger.grantedForNative(row.target.nativeId)) {
        if (
          !attempt.nativeProcess ||
          !(await verify(row.target, attempt.nativeProcess)) ||
          !current()
        )
          continue;
        if (this.ledger.settle(attempt, { kind: "terminated", process: attempt.nativeProcess }))
          this.authority.changed?.(row.target.sessionId);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        this.#exitChecks.set(row.bindingId, Date.now() + 15_000);
      });
  }

  /** Call after a complete, authoritative no-owner observation and rechecking the binding. */
  reconcilePriorExit(row: TerminalBridgeBinding): void {
    this.ledger.confirmPriorOutboxExit(row.target.nativeId);
    this.authority.changed?.(row.target.sessionId);
  }

  taken(row: TerminalBridgeBinding, lease: ReportLease, attempts?: readonly string[]): void {
    if (!this.capable(lease.identity)) return;
    const taken = this.#taken.get(lease) ?? new Set<string>();
    this.#taken.set(lease, taken);
    try {
      for (const attemptId of attempts ?? []) {
        const stored = this.ledger.attempt(attemptId);
        if (
          stored?.phase === "offered" &&
          belongs(stored.context, row, lease) &&
          stored.context.leaseId === lease.leaseId &&
          stored.context.receiptMode === "taken"
        )
          taken.add(attemptId);
      }
    } catch {
      // A lost intake acknowledgement leaves the original available for the same attempt.
    }
  }

  offer(
    row: TerminalBridgeBinding,
    lease: ReportLease,
    candidates: QueuedReport[],
    durable: boolean,
  ) {
    try {
      return this.#offer(row, lease, candidates, durable);
    } catch {
      // Parking the queue is safe while storage or account evidence is missing.
      return [];
    }
  }

  #offer(
    row: TerminalBridgeBinding,
    lease: ReportLease,
    candidates: QueuedReport[],
    durable: boolean,
  ) {
    if (
      !this.#tracked.has(row) ||
      !this.capable(lease.identity) ||
      this.ledger.priorOutboxPending(row.target.nativeId)
    )
      return [];
    const permission = this.authority.authorization(row.target);
    const gate = this.ledger.state(row.target.sessionId);
    if (!permission || !gate) return [];
    if (
      !gate.priorOutboxVerified &&
      !this.ledger.resolvePriorOutbox(
        gate,
        () => !this.ledger.priorOutboxPending(row.target.nativeId),
      )
    )
      return [];
    return candidates.slice(0, 4).flatMap((report) => {
      const original = this.store.freezeProtected(row.bindingId, report, durable);
      if (!original) return [];
      const persisted = this.store.persistedProtected(row.bindingId, original.id);
      if (!persisted || fingerprint(persisted) !== fingerprint(original)) return [];
      const previous = this.ledger.activeForBinding(row.bindingId, original.id);
      if (previous && previous.context.fingerprint !== fingerprint(persisted)) return [];
      if (previous?.phase === "delivered") {
        this.#retire(row, previous.context, persisted);
        return [];
      }
      if (previous && previous.phase !== "offered") return [];
      if (
        previous &&
        previous.context.leaseId === lease.leaseId &&
        previous.context.generation === gate.generation &&
        previous.context.authorizationRevision === permission.revision &&
        previous.context.deviceId === permission.deviceId
      )
        return this.#taken.get(lease)?.has(previous.context.attemptId)
          ? []
          : [this.#project(original, previous.context.attemptId)];
      if (previous && !this.ledger.sealUnissued(previous.context.attemptId)) return [];
      const attempt = this.ledger.offer(gate, {
        nativeSessionId: row.target.nativeId,
        workspaceId: row.target.workspaceId,
        bindingId: row.bindingId,
        leaseId: lease.leaseId,
        terminalInstanceId: lease.instanceId,
        hostBootId: this.hostBootId,
        deviceId: permission.deviceId,
        authorizationRevision: permission.revision,
        reportId: original.id,
        mergedIds: [...(original.mergedIds ?? [])],
        fingerprint: fingerprint(original),
        independent: !!original.independent,
        receiptMode: durable ? "durable" : "taken",
      });
      return attempt ? [this.#project(original, attempt.attemptId)] : [];
    });
  }

  #project(report: QueuedReport, submitAttemptId: string) {
    return {
      id: report.id,
      text: report.text,
      ...(report.independent && { independent: true }),
      submitAttemptId,
    };
  }

  #retire(row: TerminalBridgeBinding, attempt: LeadReportSubmitAttempt, original: QueuedReport) {
    if (fingerprint(original) !== attempt.fingerprint) return false;
    this.store.retireProtected(row.bindingId, original);
    this.ledger.markDeliveredRetired(attempt.attemptId);
    this.authority.changed?.(row.target.sessionId);
    return true;
  }

  async request(
    row: TerminalBridgeBinding,
    lease: Connection,
    value: unknown,
    current: () => boolean,
    bindMessage: (report: QueuedReport, message: NativeTerminalReport) => void,
  ) {
    const request = requestSchema.parse(value);
    const grant = request.action === "grant";
    const denied = grant ? { allowed: false } : { recorded: false };
    if (!this.capable(lease.identity) || !current()) return denied;
    const stored = this.ledger.attempt(request.attemptId);
    if (!stored) return request.action === "abandoned" ? { recorded: true } : denied;
    if (!belongs(stored.context, row, lease)) return denied;
    const attempt = stored.context;
    if (request.action === "abandoned") {
      const recorded =
        stored.phase === "abandoned" || this.ledger.settle(attempt, { kind: "abandoned" });
      if (recorded) this.authority.changed?.(row.target.sessionId);
      return { recorded };
    }
    const original = this.store.persistedProtected(row.bindingId, attempt.reportId);
    if (!original && request.action === "delivered" && stored.phase === "delivered") {
      const receipt = JSON.parse(stored.evidence!);
      if (receipt.nativeMessageId !== request.messageId) return denied;
      const delivered = this.store.receipts(row.bindingId);
      if (![attempt.reportId, ...attempt.mergedIds].every((id) => delivered.has(id))) return denied;
      if (receipt.retired !== 1) this.ledger.markDeliveredRetired(attempt.attemptId);
      return { recorded: true };
    }
    if (!original || fingerprint(original) !== attempt.fingerprint) return denied;
    if (request.action === "grant") {
      if (attempt.leaseId !== lease.leaseId) return denied;
      const ready = () =>
        current() &&
        lease.leadTools === true &&
        !lease.leadReportsPaused &&
        !lease.returnedReports &&
        !reportTerminalHandover(this.dataDir, row, lease);
      if (!ready()) return denied;
      const nativeProcess = await this.authority.process?.(row.target);
      if ((this.authority.process && !nativeProcess) || !ready()) return denied;
      return {
        allowed: this.ledger.grant(
          attempt,
          this.hostBootId,
          (database) => {
            const authorization = this.authority.authorization(row.target, database);
            return (
              ready() &&
              authorization?.deviceId === attempt.deviceId &&
              authorization.revision === attempt.authorizationRevision
            );
          },
          nativeProcess,
        ),
      };
    }
    if (
      request.action === "delivered" &&
      stored.phase !== "started" &&
      stored.phase !== "delivered"
    )
      return denied;
    const evidence =
      request.action === "started"
        ? { kind: "started" as const, nativeMessageId: request.messageId }
        : {
            kind: "delivered" as const,
            nativeMessageId: request.messageId,
            turnId: request.turnId,
          };
    const recorded = this.ledger.settle(attempt, evidence);
    if (recorded) {
      if (request.action === "started") bindMessage(original, { messageId: request.messageId });
      else this.#retire(row, attempt, original);
      this.authority.changed?.(row.target.sessionId);
    }
    return { recorded };
  }
}
