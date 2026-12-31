// The V1 journal and Codex evidence readers in v0.42.3 and ee2f339b2.
// Keep these independent of the current readers so the replay also runs in shallow CI.
import { z } from "zod";
import { parseRemoteErrorCode } from "@agentkib/runtime-protocol";

const checkpointV1 = z.object({
  sessionId: z.string().min(1).max(256),
  title: z.string().max(512),
  agent: z.string().max(64),
  id: z.uuid(),
  turnId: z.string().min(1).max(256),
  assignment: z.object({ leadId: z.string(), laneId: z.string() }).optional(),
  evidence: z.record(z.string(), z.unknown()),
  phase: z.enum(["pending", "manual", "claimed", "continued", "skipped", "unknown"]),
  reported: z.boolean(),
  upgrade: z.literal(true).optional(),
  reason: z
    .unknown()
    .transform((reason) =>
      reason === "model-unverified" ? undefined : parseRemoteErrorCode(reason),
    )
    .optional(),
  nativeQueueCount: z.number().int().positive().optional(),
});

export const quitWorkJournalV1 = z.object({
  version: z.literal(1),
  entries: z.array(checkpointV1).max(50),
});

const codexEvidenceV1 = z.strictObject({
  turnId: z.string().min(1).max(256),
  nativeId: z.uuid(),
  workspaceId: z.string().min(1).max(256),
  createdAt: z.string().max(128),
  settings: z.string().length(64),
  history: z.string().max(256).nullable(),
  manualOnly: z.literal(true).optional(),
});

type Entry = z.infer<typeof checkpointV1>;

/** Old Codex reader and quit routing with a still-verifiable original record. */
export function codexQuitActionV1(entry: Entry) {
  const evidence = codexEvidenceV1.parse(entry.evidence);
  if (entry.phase === "pending" && evidence.manualOnly !== true) return "dispatch";
  if (entry.phase === "manual") return evidence.manualOnly ? "open-session" : "continue";
}
