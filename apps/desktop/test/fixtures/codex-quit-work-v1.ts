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

// Captured from the v0.42.3 backend at 61a1590fa after creating and sending to the
// offline Codex fixture, then calling quitWorkPrepare and shutdown with resume:false.
export const legacyManualQuitWork = {
  id: "bb7e5d3d-c37c-4791-928c-09d8cf805f6b",
  sessionId: "ac5106c1062c8882fc0e734ca715f1c615c80d244ce6f81ec185c9fbf9629a5b",
  title: "Quit fixture",
  agent: "codex",
  turnId: "test-turn-1",
  evidence: {
    turnId: "test-turn-1",
    nativeId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    workspaceId: "workspace",
    createdAt: "2026-12-31T14:47:53.465Z",
    settings: "ec80882a24885c97f842a99739467027f1b9db65913ab00930b59b46193cd429",
    history: "16777234:1090483673:876:1798728473564.659:1798728473564.659",
  },
  phase: "manual",
  reported: false,
} satisfies Entry;

/** Old Codex reader and quit routing with a still-verifiable original record. */
export function codexQuitActionV1(entry: Entry) {
  const evidence = codexEvidenceV1.parse(entry.evidence);
  if (entry.phase === "pending" && evidence.manualOnly !== true) return "dispatch";
  if (entry.phase === "manual") return evidence.manualOnly ? "open-session" : "continue";
}
