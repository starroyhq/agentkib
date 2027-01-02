import type { LeadToolRegistration } from "../../orchestration-endpoint";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";
import type { AntigravitySharedProcess } from "./shared-process";
import type { AntigravitySessionObservation } from "./d4-session-launch";
import type { AntigravityD4WriteObserver } from "./d4-write-observer";

export type AntigravityAttachOptions = {
  observeD4Write?: AntigravityD4WriteObserver;
  /** Pure D4 observation of the native session response. It cannot affect control. */
  observeSession?(event: AntigravitySessionObservation): void;
  launchRevision?(): number | undefined;
  beforeNativeStart?(): void;
  beforeAttach?(): Promise<void>;
  beforeConfigure?(sessionId: string): Promise<void>;
  onSharedCreateAcknowledged?(): void;
  stageSharedRepair?(runner: AntigravityManagedRunner): void;
  deferAttachmentEvents?: boolean;
  verifyManagedWrite?(operation: "attach" | "settings"): void;
  lease?: { transfer(): void; release(): void };
  shared?: { owner: AntigravitySharedProcess; slotId?: string };
  beforeSharedStart?(): void;
  /** The Project Agent MCP tools registered for this session, if any. */
  leadTools?: LeadToolRegistration;
  /** Start a new session with `session/new` instead of resuming one. */
  create?: boolean;
  /** ACP option values the session should run with, set before its next turn. */
  config?: Record<string, string>;
  confirmSettings?: boolean;
  onResumeRefused?(): boolean;
  onIdle?(): void;
  onNativeMode?(mode: string): void;
  canRetireForLogin?(runner: AntigravityManagedRunner): boolean;
};
