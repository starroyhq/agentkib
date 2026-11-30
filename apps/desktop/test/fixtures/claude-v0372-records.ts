// Frozen v0.37.2 disk readers and Claude adoption constructor (e026ccc4840ee6984d4ceb01ac35df19e275d8ec).
// Kept independent of current validators and worktree history so downgrade tests run in shallow CI.
import path from "node:path";
import { z } from "zod";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const uuid = z.string().uuid();
const targetSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    nativeId: uuid,
    workspaceId: z.string().min(1),
    workspace: z.string().min(1),
    registeredWorkspace: z.string().min(1),
  })
  .strict();
const bindingSchema = z
  .object({
    version: z.literal(1),
    bindingId: uuid,
    target: targetSchema,
    token: z.string().regex(/^[a-f0-9]{64}$/),
    revoked: z.boolean(),
    cliVersion: z.string().max(64).optional(),
    inflight: z
      .object({ requestId: uuid, commandId: uuid, turnId: uuid.nullable() })
      .strict()
      .nullable(),
  })
  .strict();
export const bridgeRegistryV0372Schema = z
  .object({ version: z.literal(1), bindings: z.array(bindingSchema).max(64) })
  .strict();

type ClaudeReconcileFailure = {
  revision: number;
  turnId: string | null;
  status: string;
  reason: "outcome-unknown" | "writer-unconfirmed" | "state-unknown";
};

function validClaudeReconcileFailure(value: unknown): value is ClaudeReconcileFailure {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<ClaudeReconcileFailure>;
  return (
    Number.isSafeInteger(row.revision) &&
    (row.turnId === null || typeof row.turnId === "string") &&
    typeof row.status === "string" &&
    (row.reason === "outcome-unknown" ||
      row.reason === "writer-unconfirmed" ||
      row.reason === "state-unknown")
  );
}

export type ClaudeRecord = {
  version: 1;
  id: string;
  workspaceId: string;
  workspace: string;
  registeredWorkspace: string | null;
  home: string;
  nativeId: string;
  title: string;
  createdAt: string;
  adopted: boolean;
  terminalHandover?: true;
  terminalHandoverLeaseId?: string;
  terminalHandoverInstanceId?: string;
  terminalHandoverAt?: string;
  terminalHandoverTranscript?: string;
  terminalAutoAdoptedAt?: string;
  released: boolean;
  fresh: boolean;
  fingerprint: string | null;
  snapshot: Record<string, unknown>;
  reconcileFailure?: ClaudeReconcileFailure;
  completedRequests: string[];
  forkSourceNativeId?: string;
  forkCutoff?: string;
  nativeTitle?: string;
};

export type ClaudeAdoptionTarget = Pick<
  ClaudeRecord,
  "workspaceId" | "workspace" | "nativeId" | "fingerprint" | "terminalHandoverTranscript"
>;

export function claudeAdoptedRecord(
  id: string,
  existing: ClaudeRecord | null,
  target: ClaudeAdoptionTarget,
  revision: number,
  source: {
    registeredWorkspace: () => string;
    home: () => string;
    nativeTitle: () => string | null | undefined;
  },
): ClaudeRecord {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("stale-Claude-revision");
  const namedCreate = existing && !existing.adopted && existing.title !== "Claude Code";
  return {
    version: 1,
    id,
    workspaceId: target.workspaceId,
    workspace: target.workspace,
    nativeId: target.nativeId,
    fingerprint: target.fingerprint,
    registeredWorkspace: source.registeredWorkspace(),
    home: source.home(),
    title:
      existing && (existing.forkSourceNativeId || namedCreate)
        ? existing.title
        : (source.nativeTitle() ?? existing?.title ?? "Claude Code"),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    adopted: existing?.adopted ?? true,
    released: false,
    fresh: existing?.fresh ?? false,
    ...(existing?.terminalHandover ? { terminalHandover: true } : {}),
    terminalHandoverLeaseId: existing?.terminalHandoverLeaseId,
    terminalHandoverInstanceId: existing?.terminalHandoverInstanceId,
    terminalHandoverAt: existing?.terminalHandoverAt,
    terminalHandoverTranscript: target.terminalHandoverTranscript,
    ...(existing?.terminalAutoAdoptedAt
      ? { terminalAutoAdoptedAt: existing.terminalAutoAdoptedAt }
      : {}),
    ...(existing?.forkSourceNativeId
      ? { forkSourceNativeId: existing.forkSourceNativeId, forkCutoff: existing.forkCutoff }
      : {}),
    completedRequests: existing?.completedRequests ?? [],
    snapshot: {
      ...existing?.snapshot,
      status: "idle",
      revision,
      turnId: null,
      sendEnabled: true,
      stopEnabled: false,
      approvals: [],
      questions: [],
      streamText: "",
    },
  };
}

export function parseClaudeRecord(value: unknown, id: string): ClaudeRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid-Claude-metadata");
  const row = value as Record<string, unknown>;
  if (
    row.version !== 1 ||
    row.id !== id ||
    typeof row.workspaceId !== "string" ||
    typeof row.workspace !== "string" ||
    typeof row.home !== "string" ||
    typeof row.nativeId !== "string" ||
    !uuidPattern.test(row.nativeId) ||
    ((row.forkSourceNativeId !== undefined || row.forkCutoff !== undefined) &&
      (typeof row.forkSourceNativeId !== "string" ||
        !uuidPattern.test(row.forkSourceNativeId) ||
        row.forkSourceNativeId === row.nativeId ||
        typeof row.forkCutoff !== "string" ||
        !uuidPattern.test(row.forkCutoff))) ||
    typeof row.title !== "string" ||
    typeof row.createdAt !== "string" ||
    typeof row.adopted !== "boolean" ||
    (row.terminalHandover !== undefined && row.terminalHandover !== true) ||
    (row.terminalHandoverLeaseId !== undefined &&
      (typeof row.terminalHandoverLeaseId !== "string" ||
        !uuidPattern.test(row.terminalHandoverLeaseId))) ||
    (row.terminalHandoverInstanceId !== undefined &&
      (typeof row.terminalHandoverInstanceId !== "string" ||
        !uuidPattern.test(row.terminalHandoverInstanceId))) ||
    (row.terminalHandoverTranscript !== undefined &&
      (typeof row.terminalHandoverTranscript !== "string" ||
        !path.isAbsolute(row.terminalHandoverTranscript))) ||
    (row.terminalHandoverAt !== undefined &&
      (typeof row.terminalHandoverAt !== "string" ||
        !Number.isFinite(Date.parse(row.terminalHandoverAt)))) ||
    (row.terminalAutoAdoptedAt !== undefined &&
      (typeof row.terminalAutoAdoptedAt !== "string" ||
        !Number.isFinite(Date.parse(row.terminalAutoAdoptedAt)))) ||
    typeof row.released !== "boolean" ||
    typeof row.fresh !== "boolean" ||
    row.snapshot === null ||
    typeof row.snapshot !== "object" ||
    Array.isArray(row.snapshot) ||
    !Array.isArray(row.completedRequests) ||
    (row.reconcileFailure !== undefined && !validClaudeReconcileFailure(row.reconcileFailure))
  )
    throw new Error("invalid-Claude-metadata");
  return value as ClaudeRecord;
}
