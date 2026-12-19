import { createContext } from "react";

export const InlineQueueRecoveryContext = createContext<
  ((sessionId: string | undefined) => void) | undefined
>(undefined);
