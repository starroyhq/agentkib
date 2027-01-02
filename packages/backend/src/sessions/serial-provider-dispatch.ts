import { runWithAcpWriteAuthority } from "../agents/acp/write-authority";
import { acpDispatchGuard } from "../agents/acp/prompt-dispatch";
import type { AntigravitySessionProvider } from "../agents/antigravity/session-provider";
import type { DevinSessionProvider } from "../agents/devin/session-provider";
import type { DshHostQueue } from "../agents/dsh/dsh-host-queue";
import type { SerialQueueTarget, SerialSessionQueue } from "./serial-session-queue";
import type { SerialQueueScope } from "./serial-queue-requests";

export function dispatchSerialProvider(
  [value, mark, restrictNativePolicy, item, drain, queued]: Parameters<
    ConstructorParameters<typeof SerialSessionQueue>[4]
  >,
  resolve: (sessionId: string) => SerialQueueTarget | undefined,
  providers: {
    antigravity: AntigravitySessionProvider;
    devin: DevinSessionProvider;
    dshAgent: string;
    dsh?: DshHostQueue;
  },
) {
  const target = typeof value.sessionId === "string" ? resolve(value.sessionId) : undefined;
  if (!target || value.operation !== "send") throw new Error("invalid-scheduled-operation");
  if (target.agent === providers.dshAgent) {
    if (!providers.dsh) throw new Error("unsupported-session-provider");
    return providers.dsh.dispatch(value, mark, item, drain);
  }
  if (target.agent !== providers.antigravity.agent && target.agent !== providers.devin.agent)
    throw new Error("unsupported-session-provider");
  if (!drain) throw new Error("schedule-permit-unavailable");
  const guard = acpDispatchGuard(mark, drain);
  return runWithAcpWriteAuthority("send", drain, () =>
    target.agent === providers.antigravity.agent
      ? providers.antigravity.control(value, guard, restrictNativePolicy, queued)
      : providers.devin.control(value, guard, restrictNativePolicy, queued),
  );
}

export function queueInvalidation(
  publish: ((id: string, event: "invalidate", payload: { domains: string[] }) => void) | undefined,
) {
  return (id: string) =>
    publish?.(id, "invalidate", { domains: ["queue", "receipts", "capabilities"] });
}

export function prepareSerialProviderQueueWrite(
  provider: Pick<AntigravitySessionProvider, "agent" | "prepareQueueWrite">,
) {
  return ({ agent, sessionId, workspaceId }: SerialQueueScope) =>
    agent === provider.agent ? provider.prepareQueueWrite(sessionId, workspaceId) : undefined;
}
