import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { withManagedLedgerReader } from "../../managed-ledger";
import type { UsageLimitView } from "../../usage-limit";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { AcpUndispatchedError } from "./antigravity-acp";
import {
  verifiesHistoricalAntigravityQuota,
  type AntigravityQuotaAuthority,
} from "./quota-terminal-ownership";
import type { AntigravityTarget } from "./session-target";

const usageLimitRecord = z.object({
  agent: z.literal("antigravity"),
  version: z.literal(1),
  kind: z.enum(["quota", "credits"]),
  source: z.string().length(64),
  requestId: z.string().min(1),
  rpcId: z.string().regex(/^[1-9][0-9]*$/),
  attachmentGeneration: z.number().int().nonnegative(),
});
type QuotaRecord = z.infer<typeof usageLimitRecord>;
type State = QuotaRecord | "unverified" | null;

export const AGY_QUOTA_REASON = "antigravity-usage-limited";

function targetSource(
  { binding, nativeId, workspaceId }: AntigravityTarget,
  physicalLibrary: string,
) {
  if (!binding || !physicalLibrary) return;
  return createHash("sha256")
    .update(
      JSON.stringify([
        binding.sessionId,
        nativeId,
        workspaceId,
        binding.storageScope,
        binding.hostId,
        binding.slotId,
        binding.createdAt,
        physicalLibrary,
      ]),
    )
    .digest("hex");
}

type QuotaProjection = { verifySource(): boolean; worker?: AntigravityQuotaAuthority | null };

function readQuotaFrom(
  db: DatabaseSync,
  sessionId: string,
  target: AntigravityTarget,
  physicalLibrary: string | null | undefined,
  projection: QuotaProjection | undefined,
): State {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_usage_limits'").get())
    return null;
  const row = db
    .prepare("SELECT record,saved_at FROM managed_usage_limits WHERE session_id=?")
    .get(sessionId);
  if (!row) return null;
  const parsed = usageLimitRecord.safeParse(JSON.parse(String(row.record)));
  const { binding, nativeId, workspaceId } = target;
  if (
    !parsed.success ||
    !binding ||
    binding.sessionId !== sessionId ||
    !physicalLibrary ||
    typeof row.saved_at !== "number" ||
    parsed.data.source !== targetSource(target, physicalLibrary)
  )
    return "unverified";
  const current = readManagedBindingFrom(db, binding);
  if (
    current.status !== "active" ||
    !isDeepStrictEqual(current.binding, binding) ||
    !verifiesHistoricalAntigravityQuota(
      db,
      { binding: current.binding, nativeId, workspaceId, physicalLibrary },
      { ...parsed.data, savedAt: row.saved_at },
    ) ||
    (projection && !projection.verifySource())
  )
    return "unverified";
  if (
    projection?.worker !== undefined &&
    (projection.worker?.requestId !== parsed.data.requestId || !projection.worker.current(db))
  )
    return "unverified";
  return parsed.data;
}

export function recheckAntigravityQueueQuota(
  database: DatabaseSync,
  sessionId: string,
  target: AntigravityTarget,
  library: string | null | undefined,
  verifySource: () => boolean,
  pending: () => boolean,
): "pending" | "held" | null {
  try {
    const quota = readQuotaFrom(database, sessionId, target, library, { verifySource });
    if (quota === "unverified") return "pending";
    if (quota) return "held";
    return pending() ? "pending" : null;
  } catch {
    return "pending";
  }
}

function readQuota(
  dataDir: string,
  sessionId: string,
  target: AntigravityTarget,
  physicalLibrary: string | null | undefined,
  projection?: QuotaProjection,
  database?: DatabaseSync,
): State {
  try {
    if (database) return readQuotaFrom(database, sessionId, target, physicalLibrary, projection);
    return withManagedLedgerReader(
      dataDir,
      (db) => {
        const ownSnapshot = !db.isTransaction;
        if (ownSnapshot) db.exec("BEGIN");
        try {
          return readQuotaFrom(db, sessionId, target, physicalLibrary, projection);
        } finally {
          if (ownSnapshot) db.exec("ROLLBACK");
        }
      },
      "no-wait",
    );
  } catch {
    return "unverified";
  }
}

/** Called only in the original prompt terminal's transaction, after checking its claim. */
export function recordAntigravityQuota(
  database: DatabaseSync,
  target: AntigravityTarget,
  physicalLibrary: string,
  requestId: string,
  rpcId: string,
  at: number,
  quota: Pick<QuotaRecord, "kind" | "attachmentGeneration">,
): boolean {
  const source = targetSource(target, physicalLibrary);
  if (!source || !target.binding || !database.isTransaction) return false;
  const record: QuotaRecord = {
    agent: "antigravity",
    version: 1,
    source,
    requestId,
    rpcId,
    ...quota,
  };
  database.exec(`CREATE TABLE IF NOT EXISTS managed_usage_limits(
    session_id TEXT PRIMARY KEY, record TEXT NOT NULL, saved_at INTEGER NOT NULL
  )`);
  // This release does not open retry. A prior hold, including an unreadable
  // one, cannot be superseded by a different request or a late terminal.
  return (
    database
      .prepare(`INSERT INTO managed_usage_limits(session_id,record,saved_at)
    VALUES(?,?,?) ON CONFLICT(session_id) DO NOTHING`)
      .run(target.binding.sessionId, JSON.stringify(record), at).changes === 1
  );
}

export function assertAntigravityQuotaAllowsSend(
  dataDir: string,
  sessionId: string,
  target: AntigravityTarget,
  physicalLibrary: string | null | undefined,
  database?: DatabaseSync,
): void {
  const quota = readQuota(dataDir, sessionId, target, physicalLibrary, undefined, database);
  if (quota)
    throw new AcpUndispatchedError(
      quota === "unverified" ? "control-outcome-unconfirmed" : AGY_QUOTA_REASON,
    );
}

/** Cover the gap between the original prompt dispatch and its terminal commit after owner loss. */
function coldPromptUnsettled(
  dataDir: string,
  sessionId: string,
  target: AntigravityTarget,
): boolean {
  if (target.binding?.storageScope !== "shared-slot") return false;
  try {
    return !!withManagedLedgerReader(
      dataDir,
      (db) =>
        db
          .prepare(`SELECT 1 FROM managed_commands
        WHERE claim_version=1
          AND (session_id=? OR json_extract(CASE WHEN json_valid(evidence) THEN evidence END,'$.agyCreateSessionId')=?)
          AND json_valid(evidence)
          AND json_extract(evidence,'$.operation') IN ('create','send')
          AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
          AND json_extract(evidence,'$.workspaceId')=?
          AND json_extract(evidence,'$.nativeId')=?
          AND (phase='dispatched' OR (phase='resolved' AND (
            settlement_state='withheld' OR
            (json_extract(result,'$.accepted')=1 AND
              json_type(evidence,'$.agyPromptTerminal') IS NULL))))
        LIMIT 1`)
          .get(sessionId, sessionId, target.workspaceId, target.nativeId),
      "no-wait",
    );
  } catch {
    return true;
  }
}

export function projectAntigravityQuota(
  dataDir: string,
  sessionId: string,
  target: AntigravityTarget,
  physicalLibrary: string | null | undefined,
  snapshot: Record<string, unknown>,
  projection: { cold: boolean; verifySource(): boolean; worker?: AntigravityQuotaAuthority | null },
) {
  const quota = readQuota(dataDir, sessionId, target, physicalLibrary, projection);
  if (
    quota === "unverified" ||
    (!quota &&
      (snapshot.usageLimitPending === true ||
        snapshot.usageLimit != null ||
        (projection.cold &&
          snapshot.sendEnabled === true &&
          coldPromptUnsettled(dataDir, sessionId, target))))
  )
    return {
      ...snapshot,
      sendEnabled: false,
      usageLimit: null,
      usageLimitPending: true,
      explicitNewIntentAvailable: false,
      reason:
        snapshot.reason === AGY_QUOTA_REASON
          ? "control-outcome-unconfirmed"
          : (snapshot.reason ?? "control-outcome-unconfirmed"),
    };
  if (!quota) return snapshot;
  return {
    ...snapshot,
    usageLimit: antigravityQuotaNotice(quota.kind),
    usageLimitPending: false,
    sendEnabled: false,
    explicitNewIntentAvailable: false,
    reason:
      snapshot.reason === "control-outcome-unconfirmed" || snapshot.reason == null
        ? AGY_QUOTA_REASON
        : snapshot.reason,
  };
}

export function antigravityQuotaNotice(kind: QuotaRecord["kind"]): UsageLimitView {
  return {
    agent: "antigravity",
    kind,
    resetsAt: null,
    scope: null,
    message:
      "Antigravity reported a usage limit. The previous submission needs verification. Manual recovery is unavailable.",
    continueAt: null,
    manual: "reset-unknown",
    autoContinues: 0,
  };
}
