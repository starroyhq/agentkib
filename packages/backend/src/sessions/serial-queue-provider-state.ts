import type { DatabaseSync } from "node:sqlite";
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

type ProviderQuota = "pending" | "held" | null;
const quotaRechecks = new WeakMap<State, (database: DatabaseSync) => ProviderQuota>();

/** The provider can recheck the sampled quota in the transaction that changes the queue. */
export function bindSerialProviderQuota(
  live: State,
  recheck: (database: DatabaseSync) => ProviderQuota,
) {
  quotaRechecks.set(live, recheck);
}

export function serialProviderQuota(
  mode: string,
  live: State,
  database?: DatabaseSync,
): ProviderQuota {
  if (mode !== serialQueueExecutionModes.antigravity) return null;
  if (live.usageLimitPending === true || (live.usageLimit && live.status === "outcome-unknown"))
    return "pending";
  if (database) {
    const recheck = quotaRechecks.get(live);
    if (recheck) return recheck(database);
  }
  return live.usageLimit ? "held" : null;
}
