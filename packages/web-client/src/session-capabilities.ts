import type {
  ClaudeCommandEntry,
  REMOTE_CAPABILITIES,
  SessionCommandMenu,
  SessionExecution,
  SessionFeedback,
  SessionProviderDeclaration,
  SessionSchedule,
} from "@agentkib/runtime-protocol";
import type { SessionAction } from "./index";

export interface SessionCapabilities {
  sessionId: string;
  /** Opt-in provider tier projected by the host. */
  supportTier?: "shallow";
  /** Backend incarnation that supplied these grants. */
  runtimeBootId?: string;
  /** The current provider mode can report a native turn plan. */
  planProgress?: { live: true };
  /** This managed session was explicitly adopted from the original Claude terminal. */
  returnToTerminal?: true;
  provider?: SessionProviderDeclaration;
  execution?: SessionExecution;
  commandMenu?: SessionCommandMenu;
  feedback?: readonly SessionFeedback[];
  executionMode: string;
  codexDesktopVersion?: string;
  status: string;
  reason?: string;
  /** Use with the projected reconcile and queue-resume capabilities. */
  schedule?: SessionSchedule;
  /** Compatibility: Older hosts omit the stop-pauses-queue feature. */
  features: Partial<
    Record<
      | SessionAction
      | "reconcile"
      | "end-process"
      | "recovery-fork"
      | "writer-cleanup-restart"
      | "release"
      | "settings-state"
      | "goal"
      | "goal-draft"
      | "queue-list"
      | "attachments"
      | "context"
      | "resources"
      | "send"
      | "stop"
      | typeof REMOTE_CAPABILITIES.session.stopPausesQueue
      | "files"
      | "usage",
      { available: boolean; reason?: string; attachmentKinds?: { image: boolean; files: boolean } }
    >
  >;
  /**
   * The agent's slash-command catalog: Claude Code's as its last worker reported it (empty before
   * any worker has run in the session), or the one a running DeepSeek Harness reports. Absent
   * for devices that cannot send.
   */
  commands?: ClaudeCommandEntry[];
}
