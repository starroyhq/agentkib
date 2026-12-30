import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { activityFactKey, type ActivityEvent, type EventClock } from "./activity-facts";

export type ManagedActivityOwner = Readonly<{
  provider: "codex" | "antigravity";
  sessionId: string;
  workspaceId: string;
  generation: string;
}>;

export type ManagedActivityFact = Readonly<{
  event: ActivityEvent;
  clock: EventClock;
  sequence?: number;
}>;

const table = "managed_session_activity_v1";
export function hasManagedActivity(database: DatabaseSync) {
  return database.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table) !== undefined;
}

export function readActivitySalt(dataDir: string): string | undefined {
  const database = new DatabaseSync(path.join(dataDir, "agentkib.db"), { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout=0");
    const salt = database
      .prepare("SELECT value FROM schema_meta WHERE key='conversation_salt'")
      .get()?.value;
    return typeof salt === "string" ? salt : undefined;
  } finally {
    database.close();
  }
}
const kinds = {
  created: 1,
  opened: 2,
  "first-input": 2,
  steer: 3,
  approval: 4,
  question: 5,
  blocker: 6,
  completed: 7,
  failed: 8,
  stopped: 9,
} satisfies Record<ActivityEvent["kind"], number>;
// This private version has one DDL producer. Exact normalized DDL also covers CHECKs,
// STRICT, WITHOUT ROWID and generated columns that column metadata alone misses.
const schema = `CREATE TABLE managed_session_activity_v1 (
  owner_key BLOB PRIMARY KEY NOT NULL CHECK(length(owner_key)=32),
  activity_ms INTEGER NOT NULL CHECK(activity_ms>0),
  kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 9),
  fact_digest BLOB NOT NULL CHECK(length(fact_digest)=32),
  source_seq INTEGER CHECK(source_seq>0)
) WITHOUT ROWID, STRICT`;
const normalizedSchema = schema.replace(/\s+/g, " ");

export function validActivityTime(value: unknown, now = Date.now()): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= now;
}

function digest(salt: string, value: readonly unknown[]) {
  return createHmac("sha256", salt).update(JSON.stringify(value)).digest();
}

function ownerKey(dataDir: string, salt: string, owner: ManagedActivityOwner) {
  return digest(salt, [
    "agentkib/activity/v1/owner",
    path.resolve(dataDir),
    owner.workspaceId,
    owner.provider,
    owner.sessionId,
    owner.generation,
  ]);
}

function ready(database: DatabaseSync, create = false): boolean {
  const objects = database
    .prepare("SELECT name,type,sql FROM main.sqlite_schema WHERE tbl_name=? OR name=?")
    .all(table, table);
  if (!objects.length) {
    // Compatibility: Empty and older ledgers may lack directory activity.
    if (!create) return false;
    database.exec(schema);
    return true;
  }
  const [object] = objects;
  if (
    objects.length !== 1 ||
    object?.name !== table ||
    object.type !== "table" ||
    typeof object.sql !== "string" ||
    object.sql.replace(/\s+/g, " ").trim() !== normalizedSchema
  )
    throw new Error("unsupported-managed-activity-schema");
  return true;
}

function validSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const maxSafeInteger = BigInt(Number.MAX_SAFE_INTEGER);
function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === "bigint" && value > 0n && value <= maxSafeInteger
    ? Number(value)
    : undefined;
}

function readActivityRow(row: Record<string, unknown>) {
  const atMs = readPositiveInteger(row.activity_ms);
  const kind = readPositiveInteger(row.kind);
  const sequence = row.source_seq === null ? null : readPositiveInteger(row.source_seq);
  const digest = row.fact_digest;
  if (
    atMs === undefined ||
    kind === undefined ||
    kind > 9 ||
    sequence === undefined ||
    !(digest instanceof Uint8Array) ||
    digest.length !== 32
  )
    return;
  return { atMs, kind, sequence, digest };
}

type ActivityRow = NonNullable<ReturnType<typeof readActivityRow>>;

// A same-owner value already verified in a read survives wall-clock rollback. A new
// future value, a new event digest or a new identity cannot borrow that evidence.
const verified = new Map<string, string>();
const verifiedLimit = 32_768;
const verifiedSignature = ({ atMs, kind, digest }: ActivityRow) =>
  `${atMs}:${kind}:${Buffer.from(digest).toString("hex")}`;
function verifiedTime(key: string, row: ActivityRow, now: number): boolean {
  const signature = verifiedSignature(row);
  if (!validActivityTime(row.atMs, now) && verified.get(key) !== signature) return false;
  verified.delete(key);
  verified.set(key, signature);
  if (verified.size > verifiedLimit) verified.delete(verified.keys().next().value!);
  return true;
}

export function loadManagedActivity(
  database: DatabaseSync,
  dataDir: string,
  salt: string,
  owners: readonly ManagedActivityOwner[],
): (number | undefined)[] {
  if (!owners.length || !ready(database)) return owners.map(() => undefined);
  const keys = owners.map((owner) => ownerKey(dataDir, salt, owner).toString("hex"));
  const entries = new Map<string, number>();
  const now = Date.now();
  const select = database.prepare(
    "SELECT lower(hex(owner_key)) AS key,activity_ms,kind,fact_digest,source_seq FROM managed_session_activity_v1 WHERE owner_key IN (SELECT unhex(value) FROM json_each(?))",
  );
  select.setReadBigInts(true);
  for (const value of select.iterate(JSON.stringify(keys))) {
    const key = String(value.key);
    const row = readActivityRow(value);
    if (row && verifiedTime(key, row, now)) entries.set(key, row.atMs);
    else reportActivityFailure("row");
  }
  return keys.map((key) => entries.get(key));
}

export function saveManagedActivity(
  database: DatabaseSync,
  dataDir: string,
  salt: string,
  owner: ManagedActivityOwner,
  fact: ManagedActivityFact,
): boolean {
  const key = activityFactKey(fact.event);
  const { atMs, precisionMs, source } = fact.clock;
  const sequence = fact.sequence;
  if (
    !key ||
    !salt ||
    !owner.workspaceId ||
    !owner.sessionId ||
    !owner.generation ||
    !validActivityTime(atMs) ||
    (source !== "native" && source !== "observed") ||
    (precisionMs !== 1 && precisionMs !== 1000) ||
    (sequence !== undefined && !validSequence(sequence))
  )
    return false;
  ready(database, true);
  const identity = ownerKey(dataDir, salt, owner);
  const witness = digest(salt, ["agentkib/activity/v1/fact", identity.toString("hex"), key]);
  const select = database.prepare(
    "SELECT activity_ms,kind,fact_digest,source_seq FROM managed_session_activity_v1 WHERE owner_key=?",
  );
  select.setReadBigInts(true);
  const stored = select.get(identity);
  const prior = stored && readActivityRow(stored);
  if (
    stored &&
    (!prior ||
      (!validActivityTime(prior.atMs) &&
        verified.get(identity.toString("hex")) !== verifiedSignature(prior)))
  )
    throw new Error("invalid-managed-activity-row");
  if (sequence !== undefined && typeof prior?.sequence === "number" && sequence <= prior.sequence)
    return false;
  const advance = !prior || (atMs > prior.atMs && !witness.equals(prior.digest));
  if (!advance) {
    if (sequence !== undefined)
      database
        .prepare("UPDATE managed_session_activity_v1 SET source_seq=? WHERE owner_key=?")
        .run(sequence, identity);
    return false;
  }
  database
    .prepare(
      "INSERT INTO managed_session_activity_v1 VALUES(?,?,?,?,?) ON CONFLICT(owner_key) DO UPDATE SET activity_ms=excluded.activity_ms,kind=excluded.kind,fact_digest=excluded.fact_digest,source_seq=COALESCE(excluded.source_seq,source_seq)",
    )
    .run(identity, atMs, kinds[fact.event.kind], witness, sequence ?? null);
  return true;
}

const reported = new Set<"read" | "write" | "retire" | "row">();
export function reportActivityFailure(reason: "read" | "write" | "retire" | "row") {
  if (reported.has(reason)) return;
  reported.add(reason);
  console.warn(`Managed directory activity unavailable (${reason})`);
}

/** Isolate an optional activity write from the caller's record/receipt transaction. */
export function optionalActivityWrite(database: DatabaseSync, run: () => boolean): boolean {
  const nested = database.isTransaction;
  database.exec("SAVEPOINT managed_directory_activity");
  try {
    const changed = run();
    database.exec("RELEASE managed_directory_activity");
    return changed;
  } catch (error) {
    if (database.isTransaction) {
      database.exec("ROLLBACK TO managed_directory_activity");
      database.exec("RELEASE managed_directory_activity");
    } else if (nested) throw error;
    reportActivityFailure("write");
    return false;
  }
}

export function removeManagedActivityOwners(
  database: DatabaseSync,
  dataDir: string,
  salt: string,
  owners: readonly ManagedActivityOwner[],
): void {
  if (!owners.length || !ready(database)) return;
  const keys = owners.map((owner) => ownerKey(dataDir, salt, owner).toString("hex"));
  database
    .prepare(
      "DELETE FROM managed_session_activity_v1 WHERE owner_key IN (SELECT unhex(value) FROM json_each(?))",
    )
    .run(JSON.stringify(keys));
}

export function removeManagedActivity(
  database: DatabaseSync,
  dataDir: string,
  salt: string,
  owner: ManagedActivityOwner,
): void {
  if (ready(database))
    database
      .prepare("DELETE FROM managed_session_activity_v1 WHERE owner_key=?")
      .run(ownerKey(dataDir, salt, owner));
}
