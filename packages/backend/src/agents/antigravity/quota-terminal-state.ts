import { z } from "zod";

type Receipt = Record<string, unknown>;

export type QuotaLedgerState = {
  phase?: unknown;
  ledger_row_state?: unknown;
  preservation_state?: unknown;
  settlement_state?: unknown;
};

const onlineStates = {
  create: ["resolved", "not-applicable", "completed"],
  direct: ["resolved", "unknown-unproven", "withheld"],
  queued: ["dispatched", "not-applicable", "pending"],
} as const;

export const antigravityQuotaTerminal = z.object({
  outcome: z.literal("usage-limit"),
  rpcId: z.string().regex(/^[1-9][0-9]*$/),
  at: z.number().int().nonnegative(),
  quota: z.object({
    kind: z.enum(["quota", "credits"]),
    attachmentGeneration: z.number().int().nonnegative(),
  }),
});

/** Verify the exact producer prestate before replacing the original receipt. */
export function canRetainAntigravityQuotaTerminal(
  row: QuotaLedgerState,
  receipt: Receipt,
  path: keyof typeof onlineStates,
) {
  const [ledger, preservation, settlement] = onlineStates[path];
  const create = path === "create";
  return (
    row.phase === "resolved" &&
    row.ledger_row_state === ledger &&
    row.preservation_state === preservation &&
    row.settlement_state === settlement &&
    receipt.accepted === true &&
    receipt.completed === create &&
    receipt.completionObserved === (create ? true : undefined) &&
    (receipt.controlOutcome === "accepted" || (!create && receipt.controlOutcome === undefined)) &&
    receipt.outcome === undefined &&
    // A status-only refusal blocks quota confirmation. With a coherent ACK and ledger
    // prestate, the terminal may still add the existing failed audit.
    (receipt.status === undefined ||
      receipt.status === "accepted" ||
      receipt.status === "not-dispatched")
  );
}

export function isRetainedAntigravityQuotaTerminal(row: QuotaLedgerState, receipt: Receipt) {
  return (
    row.phase === "resolved" &&
    row.ledger_row_state === "resolved" &&
    (row.preservation_state === "unknown-unproven" ||
      row.preservation_state === "unknown-fenced") &&
    row.settlement_state === "withheld" &&
    typeof receipt.accepted === "boolean" &&
    receipt.completed === false &&
    receipt.completionObserved === false &&
    receipt.controlOutcome === "unknown" &&
    (receipt.outcome === undefined || receipt.outcome === "unknown") &&
    (receipt.status === undefined || receipt.status === "unknown" || receipt.status === "accepted")
  );
}
