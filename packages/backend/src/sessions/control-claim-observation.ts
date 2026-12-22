import { AsyncLocalStorage } from "node:async_hooks";

const claimObservation = new AsyncLocalStorage<{
  requestId: string;
  prepared(): void;
  authorize?: () => void;
}>();

/** A removed or rolled-back claim must never look like a refusal before registration. */
export function observeControlClaim<T>(
  requestId: string,
  prepared: () => void,
  run: () => T,
  authorize?: () => void,
): T {
  return claimObservation.run({ requestId, prepared, authorize }, run);
}

export function observeControlClaimPreparation(requestId: string): void {
  const scope = claimObservation.getStore();
  if (scope?.requestId === requestId) scope.prepared();
}

/** Provider preflight and the final queue mark authorize different effects. */
export function scheduledControlAuthority(requestId: string): (() => void) | undefined {
  const scope = claimObservation.getStore();
  return scope?.requestId === requestId ? scope.authorize : undefined;
}

export function beforeScheduledControlWrite(authorize: () => void, onRefused: () => void) {
  return () => {
    try {
      authorize();
    } catch (error) {
      onRefused();
      throw error;
    }
  };
}
