import type { LaneEndedTurn, LaneTurnEnd } from "../orchestration-service";

export function sameNativeReportTurn(history: LaneTurnEnd, observed: LaneTurnEnd): boolean {
  return (
    history.turnId === observed.turnId ||
    (!!history.historyTurnId && history.historyTurnId === observed.historyTurnId)
  );
}

/** Match one native end to one observed end, preferring explicit IDs and then the closest end. */
export function pairNativeReportTurns(
  history: readonly LaneTurnEnd[],
  observed: readonly LaneEndedTurn[],
): Map<number, LaneEndedTurn> {
  const pairs: Array<{ native: number; bridge: number; exact: boolean; distance: number }> = [];
  for (const [native, turn] of history.entries()) {
    const nativeEnd = Date.parse(turn.endedAt ?? "");
    const nativeStart = Date.parse(turn.startedAt ?? "");
    for (const [bridge, live] of observed.entries()) {
      const liveEnd = Date.parse(live.endedAt ?? "");
      const exact = sameNativeReportTurn(turn, live);
      const distance = Math.abs(nativeEnd - liveEnd);
      if (
        exact ||
        distance <= 2_000 ||
        (Date.parse(live.startedAt ?? "") < nativeEnd && nativeStart < liveEnd)
      )
        pairs.push({ native, bridge, exact, distance });
    }
  }
  pairs.sort((a, b) => Number(b.exact) - Number(a.exact) || a.distance - b.distance);
  const paired = new Map<number, LaneEndedTurn>();
  const used = new Set<number>();
  for (const { native, bridge } of pairs) {
    if (paired.has(native) || used.has(bridge)) continue;
    paired.set(native, observed[bridge]!);
    used.add(bridge);
  }
  return paired;
}

/** Reassign a time pair when a receipt reserved either side for a different completion. */
export function preferNativeReceiptPairs(
  turns: LaneEndedTurn[],
  receipts: ReadonlyMap<string, string>,
): LaneEndedTurn[] {
  const reserved = new Set(receipts.values());
  if (
    !turns.some(({ turnId, pairedNativeTurn }) => {
      if (!pairedNativeTurn) return false;
      const exact = receipts.get(pairedNativeTurn.taskTurnId ?? "");
      return exact ? exact !== turnId : reserved.has(turnId);
    })
  )
    return turns;

  const observed: LaneEndedTurn[] = [];
  const history: LaneTurnEnd[] = [];
  const unmatched: LaneEndedTurn[] = [];
  for (const candidate of turns) {
    if (candidate.exactNativeTurn) {
      unmatched.push(candidate);
      continue;
    }
    const { pairedNativeTurn, ...turn } = candidate;
    if (pairedNativeTurn) {
      observed.push(turn);
      history.push(pairedNativeTurn);
    } else if (turn.taskTurnId || turn.turnId.startsWith("claude-history:")) {
      history.push(turn);
    } else observed.push(turn);
  }
  const provisional = history.filter((turn) => !receipts.has(turn.taskTurnId ?? ""));
  const byTime = pairNativeReportTurns(
    provisional,
    observed.filter((turn) => !reserved.has(turn.turnId)),
  );
  const liveById = new Map(observed.map((turn) => [turn.turnId, turn]));
  for (const turn of history) {
    const exact = receipts.get(turn.taskTurnId ?? "");
    if (!exact) continue;
    const live = liveById.get(exact);
    if (live && !live.pairedNativeTurn) live.pairedNativeTurn = turn;
    else unmatched.push(turn);
  }
  for (const [index, turn] of provisional.entries()) {
    const live = byTime.get(index);
    if (live) live.pairedNativeTurn = turn;
    else unmatched.push(turn);
  }
  return [...observed, ...unmatched];
}
