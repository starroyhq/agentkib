import type { ClaudeHostWork } from "../claude/claude-host-state";

/** A completed cut can stand in for the original admission's queue item ID. */
export function readNativeQueueOrigin({
  dshQueueMigration: migration,
  originRequestId,
}: Pick<ClaudeHostWork, "dshQueueMigration" | "originRequestId">) {
  if (!migration) return;
  return {
    requestId: migration.requestId,
    confirmed:
      typeof migration.requestId === "string" &&
      migration.requestId === originRequestId &&
      migration.cursor !== null &&
      Number.isSafeInteger(migration.cursor) &&
      migration.cursor >= 0,
  };
}
