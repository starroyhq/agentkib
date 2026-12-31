import { activityIdentifier, type AntigravityActivityHistory } from "./activity-evidence";
import { textUpdate } from "./antigravity-frame-value";
import type {
  observeAcpWorkerTaskStart,
  trackAcpWorkerReportPrompt,
} from "../../acp-worker-report-prompt";
import type { QueuedAcpDispatch } from "../../acp-prompt-attachments";
import type { AcpId } from "./antigravity-frame-value";
import type { AntigravityPromptTerminal } from "./prompt-terminal";

export type ReportableSend = {
  queued?: QueuedAcpDispatch;
  requestId: string;
  accepted: Promise<boolean>;
  onNativeUserMessage?: (id: string) => void;
  quotaAssignmentCurrent?: () => boolean;
  onNativeTerminal?: (terminal: AntigravityPromptTerminal) => boolean | void;
};
export type ReportableTurn = ReportableSend & {
  startedAt: number;
  dispatch?: { rpcId: AcpId; generation: number };
  nativeStart: ReturnType<typeof observeAcpWorkerTaskStart>;
  prompt?: ReturnType<typeof trackAcpWorkerReportPrompt>;
  activity?: ReturnType<typeof watchAntigravityTurnActivity>;
};
export type AntigravityTurnObserver = {
  watchActivity?(attemptId: string): (() => void) | undefined;
  started?(requestId: string): void;
  waiting(turnId: string): void;
  ended(id: string, outcome: string, duration: number, reply: string | null, endedAt: number): void;
};

export function fitsCompleteHistory(items: ReadonlyMap<string, Record<string, unknown>>): boolean {
  if (items.size > 4096) return false;
  let bytes = 0;
  for (const item of items.values()) {
    bytes += Buffer.byteLength(JSON.stringify(item), "utf8");
    if (bytes > 1024 * 1024) return false;
  }
  return true;
}

/** This may refresh the Worker view, independent of native task or report receipts. */
export function watchAntigravityTurnActivity(
  accepted: Promise<boolean>,
  current: () => boolean,
  observe?: () => void,
) {
  if (!observe) return;
  const blankReplies = new Set<string>();
  return {
    observe() {
      const deliver = observe;
      observe = undefined;
      blankReplies.clear();
      if (deliver)
        void accepted
          .then((confirmed) => {
            if (confirmed && current()) deliver();
          })
          .catch(() => undefined);
    },
    replyEvidence(
      update: Record<string, unknown>,
      items: ReadonlyMap<string, Record<string, unknown>>,
      history?: AntigravityActivityHistory,
    ): boolean {
      const id = activityIdentifier(update.messageId);
      const text = textUpdate(update);
      if (!observe || !id || text === null || history?.freshness("assistant", id) === "seen")
        return false;
      const item = items.get(id);
      if (
        item &&
        (!blankReplies.has(id) ||
          item.kind !== "agent-message" ||
          typeof item.content !== "string" ||
          item.content.trim())
      )
        return false;
      if (text.trim()) return true;
      // Only a new, live identity observed on this attempt can reserve a blank prefix.
      blankReplies.add(id);
      return false;
    },
  };
}
