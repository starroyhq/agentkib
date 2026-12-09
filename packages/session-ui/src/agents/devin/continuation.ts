import type { SessionContinuationRegistration } from "../session-continuation";

export const devinContinuation: SessionContinuationRegistration = {
  busyActor: "Devin",
  refreshOccupancy: false,
  forkEntry: false,
  continuationPlaceholder: false,
  resumeCommandScope: "desktop-local",
  loadResumeCommand: (client, sessionId, signal) => client.managedResumeCommand(sessionId, signal),
};
