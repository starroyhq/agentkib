import { isRecord } from "./antigravity-frame-value";
import type { ContextUsage } from "../../context-usage";
import type { SessionProviders, SessionQuery } from "../../session-provider";
import type { SessionReaders } from "../../session-readers";
import type {
  antigravityManagedControlSchema,
  ApplyManagedControl,
} from "../../sessions/control-admission";
import type { BackendStore } from "../../store";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";
import type { WorkerReadHost } from "./worker-read-snapshot";
import type { AntigravitySessionLifecycle } from "./d4-session-observer";
import type { AntigravityD4WriteObserver } from "./d4-write-observer";
import type { AntigravityD4RootObserver } from "./d4-root-observer";

export type AntigravitySessionHost = WorkerReadHost & {
  projectAgentPlatform?: NodeJS.Platform;
  store: BackendStore;
  sessions: SessionReaders;
  environment: NodeJS.ProcessEnv;
  activityChanged?(sessionId: string): void;
  observeD4Session?(
    event: AntigravitySessionLifecycle & { sessionId?: string; workspaceId?: string },
  ): void;
  observeD4Write?: AntigravityD4WriteObserver;
  observeD4Root?: AntigravityD4RootObserver;
  publishConversationEvent?: (
    sessionId: string,
    type: "snapshot" | "state" | "text-delta" | "item-upsert" | "invalidate",
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
  ) => void;
  launchRevision?(): number | undefined;
  forgetSession(id: string): void;
  queueHasWork(id: string): boolean;
  observeTurn(
    sessionId: string,
  ): NonNullable<Parameters<typeof AntigravityManagedRunner.connect>[7]>;
  admitControl(
    value: Record<string, unknown>,
    execute: ApplyManagedControl<AntigravityControl>,
  ): Promise<unknown>;
  queue: NonNullable<SessionProviders["antigravity"]["queue"]>;
  readSession(value: Record<string, unknown>): Promise<unknown>;
  querySession(value: SessionQuery): Promise<unknown>;
  settingsState(value: Record<string, unknown>): Promise<unknown>;
  controlSession(value: Record<string, unknown>): Promise<unknown>;
  personControlled?(sessionId: string, operation: string, nativeDispatched?: boolean): void;
  normalizeContextUsage(snapshot: { usage?: unknown; reason?: unknown }): ContextUsage;
  compactingRejection(
    request: { requestId: string; sessionId?: string },
    runtimeBootId: string,
  ): Record<string, unknown>;
};

export type AntigravityControl = import("zod").infer<typeof antigravityManagedControlSchema>;

export function antigravityNativePublisher(
  host: AntigravitySessionHost,
  target: () => string | null,
  workspaceId: string,
): NonNullable<Parameters<typeof AntigravityManagedRunner.connect>[4]> {
  return (type, payload, live) => {
    const sessionId = target();
    if (!sessionId) return;
    const current = { ...live, sessionId, runtimeBootId: host.runtimeBootId, workspaceId };
    const event = isRecord(payload.live) ? { ...payload, live: current } : payload;
    host.publishConversationEvent?.(sessionId, type, event, current);
  };
}
