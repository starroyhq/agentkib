import { controlReceiptFingerprint } from "../../sessions/control-receipts";
import { readManagedCommandReplay, withManagedLedgerReader } from "../../managed-ledger";
import { receiptObject, scheduleReceipt } from "./claude-schedule-recovery";
import { claudeNativeControlFingerprint } from "./claude-send-admission";
import type { ClaudeSendHistory } from "./claude-send-history";
import { recordClaudeControlPreflightRefusal } from "./claude-receipt-scope";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import { traceClaudeAdmissionRefusal } from "./claude-control-trace";
import { isClaudeWorkerControl } from "./claude-host-control-input";

type Claim = { sequence: number; requestId: string; deviceId: string; personal: boolean };
type ClaimTimeline = { sequence: number; claims: Claim[] };
type SendWait = {
  checkReceipt?: boolean;
  pending?: Promise<void>;
  reconciling?: boolean;
  observe?: () => Record<string, unknown> | undefined;
};

/** Process-local admission cursors expire with the authenticated runtime boot. */
export class ClaudeSendClaims {
  #timelines = new Map<string, ClaimTimeline>();
  #sequence = 0;

  constructor(
    private readonly dataDir: string,
    private readonly limit: number,
  ) {}

  snapshot(sessionId: string) {
    return this.#timelines.get(sessionId)?.sequence ?? 0;
  }

  claimed(sessionId: string, requestId: string, deviceId: string, personal: boolean) {
    const timeline = this.#timelines.get(sessionId) ?? { sequence: 0, claims: [] };
    const sequence = ++this.#sequence;
    timeline.sequence = sequence;
    timeline.claims.push({ sequence, requestId, deviceId, personal });
    this.#timelines.set(sessionId, timeline);
    // Keep the predecessor so a preflight whose successor is retained remains verifiable.
    if (timeline.claims.length > this.limit + 1) timeline.claims.shift();
  }

  changed(sessionId: string, input: Record<string, unknown>): boolean {
    return (
      input.sendClaimSequence !== undefined && input.sendClaimSequence !== this.snapshot(sessionId)
    );
  }

  async preflight(
    sessionId: string,
    bootId: string,
    input: Record<string, unknown>,
    history: ClaudeSendHistory,
    wait: SendWait = {},
  ) {
    if (input.runtimeBootId !== bootId) return;
    const changed = this.changed(sessionId, input);
    const observe =
      input.sendAdmission === undefined && !input.schedulePermitId && !isClaudeWorkerControl(input)
        ? wait.observe
        : undefined;
    const observed = observe?.();
    if (
      !wait.checkReceipt &&
      !changed &&
      !wait.reconciling &&
      !(observed && history.settling(sessionId, observed, String(input.deviceId)))
    )
      return;
    try {
      if (typeof input.requestId === "string") {
        const replay = readManagedCommandReplay(
          this.dataDir,
          input.requestId,
          controlReceiptFingerprint(claudeNativeControlFingerprint(input)),
        );
        // The serialized read observes the original send after it has a chance to finish.
        if (replay) return replay.settled ? replay.result : undefined;
      }
      if (changed) await history.waitForClaims(sessionId, input, this);
      if (
        (changed || wait.reconciling) &&
        !(await history.waitForReconciliation(input, wait.pending))
      )
        throw new ClaudeUndispatchedError("send-admission-unsettled");
      if (observe) await history.waitForTurn(sessionId, input, observe);
    } catch (error) {
      if (!(error instanceof ClaudeUndispatchedError)) throw error;
      const refusal = recordClaudeControlPreflightRefusal(
        this.dataDir,
        bootId,
        sessionId,
        input,
        error.message,
      );
      if (refusal) return refusal;
      throw error;
    }
  }

  pending(sessionId: string, input: Record<string, unknown>): boolean {
    const before = input.sendClaimSequence;
    if (before === undefined) return false;
    const timeline = this.#timelines.get(sessionId);
    if (before === (timeline?.sequence ?? 0)) return false;
    const claims = timeline?.claims ?? [];
    const index =
      before === 0 && claims.length <= this.limit
        ? -1
        : claims.findIndex(({ sequence }) => sequence === before);
    if (
      (index < 0 && before !== 0) ||
      !claims.length ||
      (before === 0 && claims.length > this.limit)
    ) {
      traceClaudeAdmissionRefusal(input, "claim-predecessor-missing");
      throw new ClaudeUndispatchedError("send-admission-revision-unavailable");
    }
    const later = claims.slice(index + 1).filter(({ requestId }) => requestId !== input.requestId);
    if (later.some(({ deviceId, personal }) => !personal || deviceId !== input.deviceId))
      throw new ClaudeUndispatchedError("turn-interleaved");

    if (!later.length) return false;
    try {
      return (
        withManagedLedgerReader(this.dataDir, (database) => {
          let unknown = false;
          for (const claim of later) {
            const row = scheduleReceipt(database, claim.requestId);
            const evidence = receiptObject(row?.evidence ?? null);
            if (
              row?.session_id !== sessionId ||
              row.device_id !== claim.deviceId ||
              evidence?.operation !== "send" ||
              evidence.executionMode !== "claude-managed"
            ) {
              unknown = true;
              continue;
            }
            // Committed rows leave the turn check to live history. A repeated request ID
            // uses its original receipt, including unknown, before reaching this check.
            if (row.phase !== "dispatched" && row.phase !== "resolved") unknown = true;
          }
          return unknown;
        }) ?? true
      );
    } catch (error) {
      if (error instanceof ClaudeUndispatchedError) throw error;
      return true;
    }
  }
}
