import { isHistoryJump, isHistoryProjection } from "./session-history-projection";
import type { SessionReaders } from "./session-readers";

export function requestHistoryProjection(
  readers: SessionReaders,
  request: Record<string, unknown>,
) {
  if (isHistoryProjection(request.operation)) return readers.historyProjection(request);
  if (!isHistoryJump(request.cursor)) return;
  if (request.operation === "desktop-events")
    return readers.events(request).then((page) => ({ handled: true, page }));
  if (request.operation === "events") return readers.events(request);
  if (request.operation === "subagent-events") return readers.historyProjectionChildJump(request);
}

export function withHistoryProjectionFeatures(
  readers: SessionReaders,
  request: Record<string, unknown>,
  action: () => unknown,
) {
  if (request.operation !== "capabilities" || typeof request.sessionId !== "string")
    return action();
  const features = readers.projectionFeatures(request.sessionId);
  if (!features.historyOutline) return action();
  return Promise.resolve(action()).then((reply) => {
    if (!record(reply)) return reply;
    return {
      ...reply,
      features: { ...(record(reply.features) ? reply.features : {}), ...features },
    };
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
