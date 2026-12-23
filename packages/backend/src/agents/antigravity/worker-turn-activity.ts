import { activityIdentifier, type AntigravityActivityHistory } from "./activity-evidence";
import { textUpdate } from "./antigravity-frame-value";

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
