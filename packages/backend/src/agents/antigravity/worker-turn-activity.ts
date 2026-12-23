import { activityIdentifier, type AntigravityActivityHistory } from "./activity-evidence";
import { textUpdate } from "./antigravity-frame-value";

/** This may refresh the Worker view, independent of native task or report receipts. */
export function watchAntigravityTurnActivity(
  accepted: Promise<boolean>,
  current: () => boolean,
  observe?: () => void,
): (() => void) | undefined {
  if (!observe) return;
  return () => {
    const deliver = observe;
    observe = undefined;
    if (deliver)
      void accepted
        .then((confirmed) => {
          if (confirmed && current()) deliver();
        })
        .catch(() => undefined);
  };
}

/** Match only live payloads that the current prompt has not inherited from history. */
export function isFreshAntigravityReply(
  update: Record<string, unknown>,
  items: ReadonlyMap<string, unknown>,
  history?: AntigravityActivityHistory,
): boolean {
  const id = activityIdentifier(update.messageId);
  return (
    !!id &&
    !!textUpdate(update)?.trim() &&
    !items.has(id) &&
    history?.freshness("assistant", id) !== "seen"
  );
}
