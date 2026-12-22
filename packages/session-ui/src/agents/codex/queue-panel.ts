import type { QueuePanelDescriptor } from "../session-queue";
import { REMOTE_ERROR_CODES } from "@agentkib/web-client";

export const codexQueuePanel = {
  connection: "native-app",
  surface: "operations",
  inlineExecutionMode: "codex-managed",
  serial: false,
  structuredInput: true,
  pendingWithoutStatus: true,
  legacyRead: "approved",
  runningSteer: true,
  // Codex starts queued messages automatically. The old host still advertises queue-start.
  automatic: true,
  preferInlineQueue: true,
  partialReads: true,
  readBindingRefusals: [
    REMOTE_ERROR_CODES.codexHomeChanged,
    REMOTE_ERROR_CODES.codexHomeUnavailable,
    REMOTE_ERROR_CODES.followerOperationUnverified,
  ],
  itemStatusReasons: [REMOTE_ERROR_CODES.codexWaitingForOwner, "codex-owner-wait-paused"],
} as const satisfies QueuePanelDescriptor;
