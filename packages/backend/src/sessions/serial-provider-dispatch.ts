import type { AntigravitySessionProvider } from "../agents/antigravity/session-provider";
import type { DevinSessionProvider } from "../agents/devin/session-provider";
import type { DshHostQueue } from "../agents/dsh/dsh-host-queue";
import type { SerialQueueTarget, SerialSessionQueue } from "./serial-session-queue";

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
  if (target.agent === providers.antigravity.agent)
    return providers.antigravity.control(value, mark, restrictNativePolicy, queued);
  if (target.agent === providers.dshAgent && providers.dsh)
    return providers.dsh.dispatch(value, mark, item, drain);
  return providers.devin.control(value, mark, restrictNativePolicy, queued);
}
