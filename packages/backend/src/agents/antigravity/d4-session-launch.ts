import { observeSessionSafely, type AntigravitySessionObserver } from "./d4-session-observer";

export type AntigravitySessionObservation = Parameters<AntigravitySessionObserver>[0];

export function observePrivateSession(
  observer: ((event: AntigravitySessionObservation) => void) | undefined,
  kind: "new" | "resume" | "load",
  nativeId: string,
  workspace: string,
) {
  observeSessionSafely(observer, {
    source: "acp-session-response",
    kind,
    transport: "private",
    nativeId,
    workspace,
  });
}

export function observeSharedSession(
  observer: ((event: AntigravitySessionObservation) => void) | undefined,
  kind: "new" | "resume",
  nativeId: string,
  workspace: string,
  slotId: string,
  leaseEpoch: number,
) {
  observeSessionSafely(observer, {
    source: "acp-session-response",
    kind,
    transport: "shared",
    nativeId,
    workspace,
    slotId,
    leaseEpoch,
  });
}
