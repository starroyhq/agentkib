import { z } from "zod";
import {
  serialQueueExecutionModes,
  type SerialQueueScope,
  type SerialQueueTarget,
} from "./serial-queue-requests";

type State = Record<string, unknown>;

export const structuredQueueOptions: Partial<
  Record<SerialQueueTarget["agent"], { busy: string; nativeQueueEmpty: (live: State) => boolean }>
> = {
  "deepseek-harness": {
    busy: "dsh-idle-prompt-busy",
    nativeQueueEmpty: (live) => live.queuedCount === 0,
  },
};
export const uploadSupport = z.object({
  attachments: z.object({
    available: z.literal(true),
    attachmentKinds: z.object({ image: z.boolean(), files: z.boolean() }),
  }),
});
export const nativeQueueEmpty = (scope: SerialQueueScope, live: State) =>
  structuredQueueOptions[scope.agent]?.nativeQueueEmpty(live) ?? true;

export function serialProviderQuota(mode: string, live: State): "pending" | "held" | null {
  if (mode !== serialQueueExecutionModes.antigravity) return null;
  if (live.usageLimitPending === true || (live.usageLimit && live.status === "outcome-unknown"))
    return "pending";
  return live.usageLimit ? "held" : null;
}
