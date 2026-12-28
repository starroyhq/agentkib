import type { AntigravitySessionLifecycle } from "../agents/antigravity/d4-session-observer";
import type { AntigravityD4WriteEvent } from "../agents/antigravity/d4-write-observer";
import type { AntigravityD4RootObserver } from "../agents/antigravity/d4-root-observer";

export type AntigravityD4SessionSink = AntigravitySessionLifecycle & {
  sessionId?: string;
  workspaceId?: string;
};

export function createD4SessionObservationBuffer() {
  const events: AntigravityD4SessionSink[] = [];
  const writeEvents: AntigravityD4WriteEvent[] = [];
  const rootEvents: Parameters<AntigravityD4RootObserver>[0][] = [];
  return {
    events,
    sink: (event: AntigravityD4SessionSink) => events.push(event),
    writeEvents,
    writeSink: (event: AntigravityD4WriteEvent) => writeEvents.push(event),
    rootEvents,
    rootSink: (event: Parameters<AntigravityD4RootObserver>[0]) => rootEvents.push(event),
  };
}
