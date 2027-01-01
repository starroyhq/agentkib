import type { ManagedAgent, SessionResumeCommand, WebClient } from "@agentkib/web-client";
import { claudeContinuation } from "./claude-code/continuation";
import { codexContinuation } from "./codex/continuation";
import { devinContinuation } from "./devin/continuation";

export type ResumeCommandScope = "workspace" | "desktop-local";

export interface SessionContinuationRegistration {
  busyActor: string;
  refreshOccupancy: boolean;
  forkEntry: boolean;
  continuationPlaceholder?: boolean;
  resumeCommandScope?: ResumeCommandScope;
  loadResumeCommand?: (
    client: WebClient,
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<SessionResumeCommand>;
}

const continuations: Partial<Record<ManagedAgent, SessionContinuationRegistration>> = {
  codex: codexContinuation,
  "claude-code": claudeContinuation,
  devin: devinContinuation,
};

export function sessionContinuationRegistration(agent: string | undefined) {
  return agent && Object.hasOwn(continuations, agent)
    ? continuations[agent as ManagedAgent]
    : undefined;
}

const occupancyReasons = new Set([
  "codex-owner-busy",
  "claude-owner-busy",
  "claude-background-session-running",
  "owner-opened-elsewhere",
]);

export function tracksContinuationOccupancy(reason: string | undefined) {
  return reason !== undefined && occupancyReasons.has(reason);
}

export function sessionResumeCommandLoader(
  agent: string | undefined,
  { local }: { local: boolean },
) {
  const registration = sessionContinuationRegistration(agent);
  if (!registration?.loadResumeCommand) return undefined;
  if (registration.resumeCommandScope === "desktop-local" && !local) return undefined;
  return registration.loadResumeCommand;
}
