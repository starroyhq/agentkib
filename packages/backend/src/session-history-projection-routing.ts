import { isHistoryJump, isHistoryProjection } from "./session-history-projection";
import type { SessionReaders } from "./session-readers";

export function requestHistoryProjection(
  readers: SessionReaders,
  request: Record<string, unknown>,
) {
  if (isHistoryProjection(request.operation)) return readers.historyProjection(request);
  if (request.operation === "history-projection-features" && typeof request.sessionId === "string")
    return readers.projectionFeatures(request.sessionId);
  if (!isHistoryJump(request.cursor)) return;
  if (request.operation === "desktop-events")
    return readers.events(request).then((page) => ({ handled: true, page }));
  if (request.operation === "events") return readers.events(request);
  if (request.operation === "subagent-events") return readers.historyProjectionChildJump(request);
}
