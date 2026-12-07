import { createHash } from "node:crypto";
import type { WorkerRole } from "@agentkib/runtime-protocol";

const ROLE_REFRESH_MS = 24 * 60 * 60_000;
const ROLE_REFRESH_DISPATCHES = 20;

export type WorkerEvidenceEvent = { id?: unknown; kind?: unknown; turn_id?: unknown };

export type WorkerRoleDelivery = {
  digest: string;
  generation: string;
  anchor: string;
  requestId: string;
  fullAt: number;
  dispatches: number;
  confirmed?: true;
};

export function workerRoleGeneration(live: Record<string, unknown>): string | null {
  const { runtimeBootId, workerRoleContextGeneration, executionMode, executionLocation } = live;
  if (
    typeof runtimeBootId !== "string" ||
    typeof workerRoleContextGeneration !== "string" ||
    workerRoleContextGeneration === runtimeBootId ||
    !executionLocation ||
    live.activity === "compacting"
  )
    return null;
  return JSON.stringify([executionMode, runtimeBootId, workerRoleContextGeneration]);
}

export function workerRoleDelivery(
  previous: WorkerRoleDelivery | undefined,
  role: WorkerRole | undefined,
  generation: string | null,
  events: readonly WorkerEvidenceEvent[],
  requestId: string,
  canOmit: boolean,
  now = Date.now(),
): { includeDescription: boolean; delivery?: WorkerRoleDelivery } {
  const anchor = events.at(-1)?.id;
  if (!role || !generation || typeof anchor !== "string") return { includeDescription: true };
  const digest = createHash("sha256")
    .update(JSON.stringify([role.label, role.description, role.updatedAt]))
    .digest("hex");
  const previousAnchor = events.findIndex(({ id }) => id === previous?.anchor);
  const includeDescription = !(
    canOmit &&
    previous?.confirmed === true &&
    previous.digest === digest &&
    previous.generation === generation &&
    now >= previous.fullAt &&
    now - previous.fullAt < ROLE_REFRESH_MS &&
    previous.dispatches + 1 < ROLE_REFRESH_DISPATCHES &&
    previousAnchor >= 0 &&
    events.slice(previousAnchor + 1).every(({ kind }) => kind !== "compaction-boundary")
  );
  return {
    includeDescription,
    delivery: {
      digest,
      generation,
      anchor,
      requestId,
      fullAt: includeDescription ? now : previous.fullAt,
      dispatches: includeDescription ? 0 : previous.dispatches + 1,
    },
  };
}
