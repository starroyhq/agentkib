export type DelegationAttempt =
  | { phase: "in-flight"; id: number }
  | { phase: "rejected"; after: number; key: string; retrySame: boolean }
  | { phase: "applied" | "unknown"; after: number; pauseId: string };

export type DelegationDisplayRead = { readId: number; key: string; pauseId: string };

export function acceptsDelegationClick(
  currentVisit: boolean,
  sameIntent: boolean,
  sameDisplayedProof: boolean,
  supported: boolean,
  available: boolean,
): boolean {
  return currentVisit && sameIntent && sameDisplayedProof && supported && available;
}

export function mayAttemptDelegation(
  previous: DelegationAttempt | undefined,
  displayed: DelegationDisplayRead,
): boolean {
  if (!displayed.key || !displayed.pauseId || displayed.readId <= 0) return false;
  if (!previous) return true;
  if (previous.phase === "in-flight" || displayed.readId <= previous.after) return false;
  if (previous.phase === "rejected") return previous.retrySame || displayed.key !== previous.key;
  return displayed.pauseId !== previous.pauseId;
}

type Target = {
  previous?: DelegationAttempt;
  listeners: Set<() => void>;
};

const attempts = new WeakMap<object, Map<string, Target>>();

export function delegationAttemptTarget(client: object, sessionId: string): Target {
  let sessions = attempts.get(client);
  if (!sessions) {
    sessions = new Map();
    attempts.set(client, sessions);
  }
  let target = sessions.get(sessionId);
  if (!target) {
    target = { listeners: new Set() };
    sessions.set(sessionId, target);
  }
  return target;
}

export function publishDelegationAttempt(target: Target, next?: DelegationAttempt): void {
  target.previous = next;
  for (const listener of target.listeners) listener();
}
