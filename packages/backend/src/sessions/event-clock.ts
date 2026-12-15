/** Evidence for one verified fact. Position, delivery deadlines and elapsed time
 * have separate owners. These values are never serialized as report fields. */
export type EventClock = {
  atMs: number;
  precisionMs: 1 | 1000;
  source: "native" | "observed";
};

export type TerminalClock = EventClock & { turnId: string; outcome: string };

export function validEventClock(value: EventClock, now: number): boolean {
  return (
    (value.source === "native" || value.source === "observed") &&
    (value.precisionMs === 1 || value.precisionMs === 1000) &&
    Number.isSafeInteger(value.atMs) &&
    value.atMs > 0 &&
    value.atMs <= now &&
    Number.isFinite(new Date(value.atMs).getTime())
  );
}

/** Call only after matching both event identity and clock meaning. */
export function resolveEventClock(
  prior: EventClock | undefined,
  next: EventClock | null | undefined,
  now: number,
  verifiedCorrection = false,
): EventClock | undefined {
  if (!next || !validEventClock(next, now)) return prior;
  if (!prior || (next.source === "native" && (prior.source === "observed" || verifiedCorrection)))
    return next;
  return prior;
}

export function nativeEndClock(
  turnId: string,
  outcome: string,
  value: unknown,
  start: unknown,
  unit: "seconds" | "milliseconds",
  now = Date.now(),
): TerminalClock | undefined {
  if (
    !turnId ||
    !outcome ||
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (unit !== "seconds" && unit !== "milliseconds")
  )
    return;
  const precisionMs = unit === "seconds" ? 1000 : 1;
  const atMs = Math.round(value * precisionMs);
  const clock: TerminalClock = { turnId, outcome, atMs, precisionMs, source: "native" };
  if (!validEventClock(clock, now)) return;
  if (
    start != null &&
    (typeof start !== "number" ||
      !Number.isFinite(start) ||
      start < 0 ||
      Math.floor(value) < Math.floor(start))
  )
    return;
  return clock;
}

type EndFrame = {
  turnId: string;
  outcome: string;
  startedAt: string | null;
  endedAt: string | null;
};

/** Compare terminal frames within one source read. An outcome conflict wins
 * over a clock conflict regardless of the order in which frames arrived. */
export function terminalConflicts(turns: readonly EndFrame[]) {
  const first = new Map<string, EndFrame>();
  const conflicts = new Map<string, "outcome" | "clock">();
  for (const turn of turns) {
    const id = turn.turnId;
    const prior = first.get(id);
    if (!prior) first.set(id, turn);
    else if (prior.outcome !== turn.outcome) conflicts.set(id, "outcome");
    else if (
      !conflicts.has(id) &&
      (prior.startedAt !== turn.startedAt || prior.endedAt !== turn.endedAt)
    )
      conflicts.set(id, "clock");
  }
  return conflicts;
}

export function terminalOwnerKey(
  owner:
    | {
        lead: { sessionId: string; createdAt: string };
        lane: { id: string; createdAt: string };
      }
    | null
    | undefined,
) {
  if (owner)
    return JSON.stringify([
      owner.lead.sessionId,
      owner.lead.createdAt,
      owner.lane.id,
      owner.lane.createdAt,
    ]);
}
