import { sessionAgentCopy } from "../../conversation/sessions/session-agent-copy";
import type { QueuePanelDescriptor } from "../session-queue";

export const claudeCodeQueuePanel = {
  connection: "terminal-bridge",
  surface: "operations",
  inlineExecutionMode: "claude-managed",
  serial: false,
  structuredInput: true,
  pendingWithoutStatus: false,
  strictItemActions: true,
  hideDispatchedInline: true,
  legacyRead: "features",
  runningSteer: true,
  title: (locale) => sessionAgentCopy[locale].queue,
} as const satisfies QueuePanelDescriptor;
