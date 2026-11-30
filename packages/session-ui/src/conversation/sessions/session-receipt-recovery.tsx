import type { ReactNode } from "react";
import type { InteractionLocale } from "../../interaction-model";
import type { SessionOutcomeControls } from "./session-outcome-action";

export type SessionReceiptRecoveryProps = {
  session: SessionOutcomeControls & {
    locale: InteractionLocale;
    busy: boolean;
  };
  renderContent: (content: ReactNode) => ReactNode;
};

/** U118: No manual verify/continue button is rendered in the session action panel. */
export function SessionReceiptRecovery({ renderContent }: SessionReceiptRecoveryProps) {
  return renderContent(null);
}
