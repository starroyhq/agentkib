import type { SessionContinuationRegistration } from "../session-continuation";

export const devinContinuation: SessionContinuationRegistration = {
  busyActor: "Devin",
  refreshOccupancy: false,
  forkEntry: false,
  continuationPlaceholder: false,
  resumeCommandScope: "desktop-local",
  loadResumeCommand: (client, sessionId, signal) => client.managedResumeCommand(sessionId, signal),
};

/** The hosted Devin quota can clear through quota evidence or a personal FIFO attempt. */
export function providerHandlesQuotaRecovery(live?: { executionMode?: string }): boolean {
  return live?.executionMode === "devin-print";
}
