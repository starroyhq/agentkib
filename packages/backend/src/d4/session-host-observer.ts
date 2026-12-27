import type { AntigravitySessionLifecycle } from "../agents/antigravity/d4-session-observer";

export type AntigravityD4SessionSink = AntigravitySessionLifecycle & {
  sessionId?: string;
  workspaceId?: string;
};

export function createD4SessionObservationBuffer() {
  const events: AntigravityD4SessionSink[] = [];
  return { events, sink: (event: AntigravityD4SessionSink) => events.push(event) };
}
