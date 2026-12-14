import type { ContextUsage } from "../../context-usage";
import type { SessionProviders, SessionQuery } from "../../session-provider";
import type { SessionReaders } from "../../session-readers";
import type {
  antigravityManagedControlSchema,
  ApplyManagedControl,
} from "../../sessions/control-admission";
import type { BackendStore } from "../../store";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";

export type AntigravityExecutor = SessionProviders["antigravity"];

export type AntigravitySessionHost = {
  projectAgentPlatform?: NodeJS.Platform;
  store: BackendStore;
  sessions: SessionReaders;
  dataDir: string;
  environment: NodeJS.ProcessEnv;
  runtimeBootId: string;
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
  queue: NonNullable<AntigravityExecutor["queue"]>;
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
