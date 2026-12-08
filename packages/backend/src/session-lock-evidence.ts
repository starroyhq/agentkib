import { AsyncLocalStorage } from "node:async_hooks";

/** True means the lock check obtained positive evidence for that fact. */
export type SessionLockFacts = {
  currentWriter: boolean;
  localExiting: boolean;
  processAlive: boolean;
  devinProcess: boolean;
  processStartedBeforeLock: boolean;
};

export type SessionLockEvidence =
  | { stage: "eligibility" | "pre-send"; facts: SessionLockFacts }
  | { stage: "native" };

const lockEvidence = new AsyncLocalStorage<{ latest?: SessionLockEvidence }>();

export function withSessionLockEvidence<T>(
  run: (read: () => SessionLockEvidence | undefined) => T,
): T {
  const evidence: { latest?: SessionLockEvidence } = {};
  return lockEvidence.run(evidence, () => run(() => evidence.latest));
}

export function reportSessionLockEvidence(evidence: SessionLockEvidence): void {
  const active = lockEvidence.getStore();
  if (active) active.latest = evidence;
}
