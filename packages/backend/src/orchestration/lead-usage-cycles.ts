import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../managed-ledger";
import { stageEffectPermission } from "../managed/managed-write-epoch";
import type { EffectClock, EffectSourceCheck } from "../managed/effect-permission";
import { LeadReportNotDispatched } from "../message-lead-reports";
import type { OrchestrationService } from "../orchestration-service";
import {
  needsColdCodexProof,
  recoverCodexLeadQuota,
  type LeadUsageHold,
} from "./codex-quota-recovery";
import { addLeadRecord, type Lead, type LeadRegistry } from "../orchestration-registry";
import { queueHeldReports, type ReportPart } from "../report-delivery";
import { mutateLeadReport } from "./lead-report-commit";
import { readLeadResumeGate, type Gate } from "./lead-report-submit-store";

export type TerminalUsageObservation = {
  paused: boolean;
  recovered: boolean;
  current(clock?: EffectClock): boolean;
};

export type UsageRecovery = {
  gate: Gate;
  runtimeBootId: string;
  source?: TerminalUsageObservation;
};

export type UsageReadiness = {
  recovery: UsageRecovery;
  allowManualUsage: boolean;
};

class SupersededUsageRecovery extends Error {}

function matchesPause(expected: Gate, current: Gate | undefined): boolean {
  return (
    current?.registrationId === expected.registrationId &&
    current.bootId === expected.bootId &&
    current.pauseId === expected.pauseId &&
    current.generation === expected.generation &&
    current.paused &&
    current.reason === "usage-limit"
  );
}

/** A quota cycle, debt, and the authorization to clear it have different lifetimes. */
export class LeadUsageCycles {
  readonly #terminal = new Map<string, TerminalUsageObservation>();
  readonly #ended = new Map<string, UsageRecovery>();
  readonly #ready = new Map<string, UsageReadiness>();

  constructor(private readonly registry: LeadRegistry) {}

  observe(id: string, source: TerminalUsageObservation): void {
    if (this.#terminal.get(id) === source) return;
    this.#terminal.set(id, source);
    this.invalidate(id);
  }

  hasTerminal(id: string): boolean {
    return this.#terminal.has(id);
  }

  end(id: string, source?: TerminalUsageObservation) {
    if (source !== this.#terminal.get(id) || (source && (!source.recovered || !source.current())))
      return;
    const recovery = this.capture(id, source);
    if (recovery) this.#ended.set(id, recovery);
    return recovery;
  }

  async scanEnded(
    id: string,
    source: TerminalUsageObservation | undefined,
    scan: () => Promise<void>,
  ): Promise<void> {
    const pending = this.end(id, source);
    if (!pending) return;
    await scan();
    // A scan already in progress may have captured the previous observation.
    // Retry this exact observation, never the replacement found by session ID.
    if (this.peekEnded(id) === pending && this.valid(pending)) await scan();
  }

  async checkRecovery(
    lead: Lead | null,
    proof: UsageRecovery | undefined,
    host: OrchestrationService,
    holds: Map<string, LeadUsageHold>,
    readLive: () => Promise<Record<string, unknown> | null>,
    release: (proof: UsageRecovery, manual?: boolean) => boolean,
  ): Promise<void> {
    if (!lead || lead.reason !== "usage-limit") return;
    const id = lead.sessionId;
    if (!proof || !this.valid(proof)) {
      if (proof?.source || this.hasTerminal(id)) return;
      // Cold provider recovery starts with a new live read. The preceding scan may
      // have updated the boot recorded on a restored Lead.
      proof = this.capture(id);
      if (!proof) return;
    }
    const hold = holds.get(id);
    if (!needsColdCodexProof(host.lanes, id, hold) && this.peekEnded(id) === proof) {
      if (release(proof) && this.peekEnded(id) === proof) this.#ended.delete(id);
      return;
    }
    // Only this connection's positive recovery observation can reopen a terminal hold.
    if (this.hasTerminal(id)) return;
    const live = await readLive();
    if (holds.get(id) !== hold || !this.valid(proof)) return;
    if (live?.executionMode === "dsh-follower") {
      const ready = live.sendEnabled === true || live.queueEnabled === true;
      if (
        ready &&
        live.status !== "unsupported" &&
        live.status !== "outcome-unknown" &&
        (live.usageLimit === null || hold?.resumeWhen === "native-ready")
      )
        release(proof, hold?.resumeWhen === "native-ready");
      return;
    }
    if (
      live?.executionMode === "claude-follower" &&
      live.terminalSend === true &&
      live.leadReportsPaused === false &&
      live.status !== "unsupported" &&
      live.status !== "outcome-unknown"
    ) {
      release(proof);
      return;
    }
    if (
      (await recoverCodexLeadQuota(host, lead, live, holds)) &&
      this.valid(proof) &&
      !host.leadLimited(id)
    )
      release(proof);
  }

  peekEnded(id: string) {
    return this.#ended.get(id);
  }

  capture(id: string, source?: TerminalUsageObservation): UsageRecovery | undefined {
    if (source !== this.#terminal.get(id)) return;
    const gate = this.#gate(id);
    if (!gate?.pauseId || !gate.paused || gate.reason !== "usage-limit") return;
    // The persisted pause may survive a host restart. Only newly sampled evidence belongs
    // to the new runtime, and it must still refer to that same persisted registration.
    return { gate, runtimeBootId: this.registry.bootId, source };
  }

  #gate(id: string, database?: DatabaseSync) {
    if (database) return readLeadResumeGate(database, id);
    try {
      return withManagedLedgerReader(
        this.registry.dataDir,
        (db) => readLeadResumeGate(db, id),
        "no-wait",
      );
    } catch {
      return;
    }
  }

  valid(recovery: UsageRecovery, database?: DatabaseSync): boolean {
    const { gate, source } = recovery;
    return (
      this.registry.bootId === recovery.runtimeBootId &&
      this.#terminal.get(gate.sessionId) === source &&
      matchesPause(gate, this.#gate(gate.sessionId, database) ?? undefined) &&
      (!source || source.current())
    );
  }

  #sourceCurrent(recovery: UsageRecovery, clock?: EffectClock): boolean {
    const { gate, source } = recovery;
    return (
      this.registry.bootId === recovery.runtimeBootId &&
      this.#terminal.get(gate.sessionId) === source &&
      (!source || source.current(clock))
    );
  }

  deliverySource(ready: UsageReadiness): EffectSourceCheck {
    return (clock) => {
      if (
        this.#ready.get(ready.recovery.gate.sessionId) !== ready ||
        !this.#sourceCurrent(ready.recovery, clock)
      )
        throw new LeadReportNotDispatched("report-authorization-changed");
    };
  }

  #write(recovery: UsageRecovery, effect: (lead: Lead) => void): boolean {
    try {
      this.registry.updateReports(recovery.gate.sessionId, (lead, _keys, database) => {
        if (!this.valid(recovery, database)) throw new SupersededUsageRecovery();
        stageEffectPermission(database, (clock) => {
          if (!this.#sourceCurrent(recovery, clock)) throw new SupersededUsageRecovery();
        });
        effect(lead);
      });
      return true;
    } catch (error) {
      if (error instanceof SupersededUsageRecovery) return false;
      throw error;
    }
  }

  allow(
    recovery: UsageRecovery,
    allowManualUsage: boolean,
    sort: (lead: Lead) => void,
  ): UsageReadiness | undefined {
    const id = recovery.gate.sessionId;
    const ready = this.ready(id);
    if (
      ready &&
      ready.recovery.source === recovery.source &&
      matchesPause(recovery.gate, ready.recovery.gate)
    )
      return ready;
    if (!this.#write(recovery, sort)) return;
    const next = { recovery, allowManualUsage };
    this.#ready.set(id, next);
    return next;
  }

  ready(id: string, database?: DatabaseSync): UsageReadiness | undefined {
    const ready = this.#ready.get(id);
    if (ready && this.valid(ready.recovery, database)) return ready;
  }

  finish(
    id: string,
    expected: UsageReadiness | undefined,
    enabled: (lead: Lead, delivery: ReportPart) => boolean,
  ): boolean {
    if (!expected || this.#ready.get(id) !== expected) return false;
    const committed = this.#write(expected.recovery, (lead) => {
      lead.paused = false;
      lead.reason = null;
      mutateLeadReport(lead, "resume", () =>
        queueHeldReports(lead, (entry) => enabled(lead, entry)),
      );
      addLeadRecord(lead, "resume", null, null, "usage-limit-reset");
    });
    if (committed) this.forgetReady(id, expected);
    return committed;
  }

  forgetReady(id: string, expected: UsageReadiness | undefined): void {
    if (this.#ready.get(id) === expected) this.#ready.delete(id);
  }

  invalidate(id: string): void {
    this.#ready.delete(id);
    this.#ended.delete(id);
  }

  remove(id: string): void {
    this.invalidate(id);
    this.#terminal.delete(id);
  }

  clear(): void {
    this.#terminal.clear();
    this.#ended.clear();
    this.#ready.clear();
  }
}
