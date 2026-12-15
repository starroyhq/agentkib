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
const shape = [
  ["owner_key", "BLOB", 1, 1],
  ["activity_ms", "INTEGER", 1, 0],
  ["kind", "INTEGER", 1, 0],
  ["fact_digest", "BLOB", 1, 0],
  ["source_seq", "INTEGER", 0, 0],
];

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
  const columns = () => database.prepare(`PRAGMA table_info(${table})`).all();
  let observed = columns();
  if (!observed.length) {
    // Compatibility: Empty and older ledgers may lack directory activity.
    if (!create) return false;
    database.exec(`CREATE TABLE ${table} (
      owner_key BLOB PRIMARY KEY NOT NULL CHECK(length(owner_key)=32),
      activity_ms INTEGER NOT NULL CHECK(activity_ms>0),
      kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 9),
      fact_digest BLOB NOT NULL CHECK(length(fact_digest)=32),
      source_seq INTEGER CHECK(source_seq>0)
    ) WITHOUT ROWID, STRICT`);
    observed = columns();
  }
  if (
    observed.length !== shape.length ||
    observed.some(({ name, type, notnull, pk }, index) =>
      [name, type, notnull, pk].some((value, part) => value !== shape[index]?.[part]),
    )
  )
    throw new Error("unsupported-managed-activity-schema");
  return true;
}

function validSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validRow(row: Record<string, unknown>, now = Date.now()) {
  return (
    validActivityTime(row.activity_ms, now) &&
    validSequence(row.kind) &&
    row.kind <= 9 &&
    row.fact_digest instanceof Uint8Array &&
    row.fact_digest.length === 32 &&
    (row.source_seq === null || validSequence(row.source_seq))
  );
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
  for (const row of database
    .prepare(`SELECT lower(hex(owner_key)) AS key,activity_ms,kind,fact_digest,source_seq FROM ${table}
      WHERE owner_key IN (SELECT unhex(value) FROM json_each(?))`)
    .iterate(JSON.stringify(keys))) {
    if (validRow(row, now)) entries.set(String(row.key), Number(row.activity_ms));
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
  const prior = database
    .prepare(`SELECT activity_ms,kind,fact_digest,source_seq FROM ${table} WHERE owner_key=?`)
    .get(identity);
  if (prior && !validRow(prior)) throw new Error("invalid-managed-activity-row");
  const previousSequence = prior?.source_seq;
  if (
    sequence !== undefined &&
    typeof previousSequence === "number" &&
    sequence <= previousSequence
  )
    return false;
  const advance =
    !prior ||
    (atMs > Number(prior.activity_ms) && !witness.equals(prior.fact_digest as Uint8Array));
  if (!advance) {
    if (sequence !== undefined)
      database
        .prepare(`UPDATE ${table} SET source_seq=? WHERE owner_key=?`)
        .run(sequence, identity);
    return false;
  }
  database
    .prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?) ON CONFLICT(owner_key) DO UPDATE SET
      activity_ms=excluded.activity_ms,kind=excluded.kind,fact_digest=excluded.fact_digest,
      source_seq=COALESCE(excluded.source_seq,source_seq)`)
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

export function removeManagedActivity(
  database: DatabaseSync,
  dataDir: string,
  salt: string,
  owner: ManagedActivityOwner,
): void {
  if (ready(database))
    database.prepare(`DELETE FROM ${table} WHERE owner_key=?`).run(ownerKey(dataDir, salt, owner));
}
