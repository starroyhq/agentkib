/**
 * Why a DSH turn ended, in the words reports use for Codex turns: a cancelled turn is DSH's
 * `aborted`, a failed one its `error`; `blocked`, `max-tokens` and `interrupted` (closed after
 * DSH stopped mid-turn) keep DSH's names.
 */
export const dshTurnOutcome = (reason: string | null): string =>
  reason === "aborted"
    ? "cancelled"
    : reason === "error"
      ? "failed"
      : reason && /^[a-z][a-z-]{0,31}$/.test(reason)
        ? reason
        : "ended";
export function dshQuotaFailure(record: { kind: string }) {
  const failure = (record as { failure?: { code?: unknown; message?: unknown } }).failure;
  return failure?.code === "QUOTA" || failure?.code === "ACCOUNT_QUOTA" ? failure : undefined;
}
