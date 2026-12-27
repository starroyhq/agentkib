export type AntigravitySessionLifecycle = Readonly<{
  source: "acp-session-response";
  kind: "new" | "resume" | "load";
  transport: "private" | "shared";
  nativeId: string;
  workspace: string;
  slotId?: string;
}>;

export type AntigravitySessionObserver = (event: AntigravitySessionLifecycle) => void;
