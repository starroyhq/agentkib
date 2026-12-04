import type { DshBridgeCommand } from "@agentkib/runtime-protocol";
import { z } from "zod";
import type { DshQueueMigrationConnection } from "./dsh-queue-migration";

type MigrationCommand = Extract<DshBridgeCommand, { type: `queue-migration-${string}` }>;
type CommandInput<Command extends MigrationCommand = MigrationCommand> =
  Command extends MigrationCommand ? Omit<Command, "commandId" | "sessionId"> : never;
const requestIdsSchema = z.array(z.string().min(1).max(256)).max(4096);

export function queueMigrationWire(
  generation: string,
  ask: (command: CommandInput) => Promise<unknown>,
): DshQueueMigrationConnection {
  return {
    pendingRequests: async () => {
      const parsed = requestIdsSchema.safeParse(await ask({ type: "queue-migration-requests" }));
      return parsed.success ? parsed.data : null;
    },
    copy: (requestIds) => ask({ type: "queue-migration-read", requestIds }),
    cut: ({ id, requestId, signature }) =>
      ask({ type: "queue-migration-cut", generation, item: { id, requestId, signature } }),
    presence: (requestId, cursor) => ask({ type: "queue-migration-check", requestId, cursor }),
  };
}
