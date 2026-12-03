export const turnIdOf = (turn: number | null | undefined) =>
  typeof turn === "number" ? `dsh-turn-${turn}` : null;
export const nativeTurn = (turnId: unknown) => {
  if (typeof turnId !== "string" || !/^dsh-turn-[1-9]\d*$/.test(turnId)) return null;
  const number = Number(turnId.slice("dsh-turn-".length));
  return Number.isSafeInteger(number) ? number : null;
};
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
