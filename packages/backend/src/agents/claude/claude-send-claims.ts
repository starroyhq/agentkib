import { admitControlReceipt as admit } from "../../sessions/control-receipts";
import { withManagedLedgerReader } from "../../managed-ledger";
import { receiptObject, scheduleReceipt } from "./claude-schedule-recovery";
import { claudeNativeControlFingerprint } from "./claude-send-admission";
import type { ClaudeSendHistory } from "./claude-send-history";
import { recordClaudeControlPreflightRefusal } from "./claude-receipt-scope";
import { ClaudeUndispatchedError } from "./claude-runner-errors";

type Claim = { sequence: number; requestId: string; deviceId: string };
type ClaimTimeline = { sequence: number; claims: Claim[] };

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

  claimed(sessionId: string, requestId: string, deviceId: string) {
    const timeline = this.#timelines.get(sessionId) ?? { sequence: 0, claims: [] };
    const sequence = ++this.#sequence;
    timeline.sequence = sequence;
    timeline.claims.push({ sequence, requestId, deviceId });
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
  ) {
    try {
      if (typeof input.requestId === "string") {
        const replay = admit(
          this.dataDir,
          input.requestId,
          claudeNativeControlFingerprint(input),
        ).previous;
        if (replay) return replay;
      }
      await history.waitForClaims(sessionId, input, this);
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
    )
      throw new ClaudeUndispatchedError("send-admission-revision-unavailable");
    const later = claims.slice(index + 1).filter(({ requestId }) => requestId !== input.requestId);
    if (later.some(({ deviceId }) => deviceId !== input.deviceId))
      throw new ClaudeUndispatchedError("turn-interleaved");

    if (!later.length) return false;
    try {
      return (
        withManagedLedgerReader(this.dataDir, (database) => {
          let unknown = false;
          for (const claim of later) {
            const row = scheduleReceipt(database, claim.requestId);
            const evidence = receiptObject(row?.evidence ?? null);
            const ack = receiptObject(row?.result ?? null);
            if (
              row?.session_id !== sessionId ||
              row.device_id !== claim.deviceId ||
              evidence?.operation !== "send" ||
              evidence.executionMode !== "claude-managed"
            ) {
              unknown = true;
              continue;
            }
            if (
              row.phase === "dispatched" ||
              (row.phase === "resolved" &&
                ack?.accepted === true &&
                (ack.controlOutcome === undefined || ack.controlOutcome === "accepted"))
            )
              throw new ClaudeUndispatchedError("turn-interleaved");
            if (
              row.phase !== "resolved" ||
              ack?.controlOutcome !== "not-dispatched" ||
              ack.accepted !== false
            )
              unknown = true;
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
