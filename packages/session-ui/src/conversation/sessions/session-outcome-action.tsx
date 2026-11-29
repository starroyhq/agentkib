import type { ReactNode } from "react";
import type { InteractionLocale } from "../../interaction-model";
import type { PendingControl } from "./pending-controls";

export type SessionOutcomeControls = {
  selectedOutcomes?: readonly PendingControl[];
  blocksOutcome?(kind: PendingControl["kind"]): boolean;
  canContinueOutcome?(entry: PendingControl): boolean;
  continueOutcome?(requestId: string): void;
};

/**
 * U118: Outcome recovery is automatic in the host; the UI renders no manual
 * continue/unlock button and keeps the standard control in place.
 */
export function SessionOutcomeAction({
  fallback,
}: {
  session: SessionOutcomeControls & { locale: InteractionLocale; busy: boolean };
  actions: readonly PendingControl["kind"][];
  fallback?: ReactNode;
}) {
  return fallback ?? null;
}
