import { lstatSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { readEventDocument, type DocumentSource } from "../../session-document-providers";
import type { ConversationEventPage } from "../../session-events";
import { AntigravityLocalStore } from "./antigravity-local-store";
import { antigravitySharedSlotPath } from "./shared-slot-path";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_TEXT = 2 * 1024 * 1024;

function varint(bytes: Buffer, offset: { value: number }): bigint {
  let result = 0n;
  for (let shift = 0n; shift < 70n; shift += 7n) {
    if (offset.value >= bytes.length) throw new Error("session-history-invalid");
    const byte = bytes[offset.value++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return result;
  }
  throw new Error("session-history-invalid");
}

function printable(value: Buffer): string | null {
  if (!value.length || value.length > MAX_TEXT) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true })
      .decode(value)
      .replace(/^[\u0000-\u001f]+/u, "")
      .trim();
    if (text.length < 2 || text.includes("\u0000")) return null;
    const printableCount = [...text].filter((char) => {
      const code = char.codePointAt(0)!;
      return code === 9 || code === 10 || code === 13 || code >= 32;
    }).length;
    return printableCount / text.length >= 0.92 ? text : null;
  } catch {
    return null;
  }
}

function protobufTexts(bytes: Buffer, depth = 0): string[] {
  if (depth > 8 || bytes.length > MAX_TEXT) return [];
  const values: string[] = [];
  const offset = { value: 0 };
  try {
    while (offset.value < bytes.length) {
      const tag = varint(bytes, offset);
      const wire = Number(tag & 7n);
      if (!Number(tag >> 3n) || wire === 4) return [];
      if (wire === 0) {
        varint(bytes, offset);
      } else if (wire === 1) {
        offset.value += 8;
      } else if (wire === 2) {
        const length = Number(varint(bytes, offset));
        if (!Number.isSafeInteger(length) || length < 0 || offset.value + length > bytes.length)
          return [];
        const value = bytes.subarray(offset.value, offset.value + length);
        offset.value += length;
        const text = printable(value);
        if (text) values.push(text);
        else values.push(...protobufTexts(value, depth + 1));
      } else if (wire === 5) {
        offset.value += 4;
      } else {
        return [];
      }
      if (offset.value > bytes.length) return [];
    }
  } catch {
    return [];
  }
  return values;
}

function safeTrajectoryFile(slot: string, id: string): string {
  if (!UUID.test(id)) throw new Error("session-unavailable");
  const root = lstatSync(slot);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("session-unavailable");
  const file = `${slot}/conversations/${id.toLowerCase()}.db`;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024 * 1024)
    throw new Error("session-unavailable");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      const sidecar = lstatSync(`${file}${suffix}`);
      if (sidecar.isSymbolicLink() || !sidecar.isFile()) throw new Error("session-unavailable");
      // A settled shared slot must have a stable, closed trajectory. Reading a live WAL
      // would require SQLite to create or mutate a shared-memory sidecar.
      throw new Error("session-history-source-changing");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return file;
}

type ReadPhysicalSnapshot = {
  trajectory: string;
  slot: string;
  summary: string;
  sidecars: string[];
};
function physicalSnapshot(slot: string, id: string): ReadPhysicalSnapshot {
  const trajectory = safeTrajectoryFile(slot, id);
  const names = ["conversation_summaries.db", `${id.toLowerCase()}.db`];
  const stat = (file: string) => {
    const value = lstatSync(file, { bigint: true });
    return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
  };
  const sidecars: string[] = [];
  for (const base of [path.join(slot, names[0]!), trajectory]) {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        sidecars.push(`${base}${suffix}:${stat(`${base}${suffix}`)}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return { trajectory, slot: stat(slot), summary: stat(`${slot}/${names[0]}`), sidecars };
}

function readTrajectory(
  file: string,
  id: string,
  cursor: string | null,
  limit: number,
  expectedFileId?: string,
  slot?: string,
  expectedSlotId?: string,
  expectedSnapshot?: ReadPhysicalSnapshot,
): ConversationEventPage {
  const before = lstatSync(file, { bigint: true });
  const fileId = `${before.dev}:${before.ino}`;
  if (expectedFileId && fileId !== expectedFileId)
    throw new Error("session-history-source-changed");
  if (slot && expectedSlotId) {
    const currentSlot = lstatSync(slot, { bigint: true });
    if (`${currentSlot.dev}:${currentSlot.ino}` !== expectedSlotId)
      throw new Error("session-history-source-changed");
  }
  if (expectedSnapshot) {
    const current = physicalSnapshot(slot!, id);
    if (
      current.slot !== expectedSnapshot.slot ||
      current.summary !== expectedSnapshot.summary ||
      current.trajectory !== expectedSnapshot.trajectory ||
      current.sidecars.join("|") !== expectedSnapshot.sidecars.join("|")
    )
      throw new Error("session-history-source-changed");
  }
  const db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, {
    readOnly: true,
    timeout: 100,
  });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN DEFERRED");
    const tables = new Set(
      db
        .prepare("SELECT name FROM pragma_table_list WHERE schema='main'")
        .all()
        .map((row) => row.name),
    );
    if (!tables.has("steps")) throw new Error("session-history-invalid");
    const start = cursor === null ? -1 : Number(cursor);
    if (!Number.isSafeInteger(start) || start < -1) throw new Error("session-history-invalid");
    const rows = db
      .prepare("SELECT idx,step_type,step_payload FROM steps WHERE idx>? ORDER BY idx LIMIT ?")
      .all(start, limit + 1);
    const events = rows.slice(0, limit).flatMap((row) => {
      const index = Number(row.idx);
      const payload = row.step_payload instanceof Uint8Array ? Buffer.from(row.step_payload) : null;
      if (!Number.isSafeInteger(index) || index < 0 || !payload) return [];
      const text = protobufTexts(payload).find((value) => value.length > 2);
      if (!text) return [];
      const stepType = Number(row.step_type);
      return [
        {
          id: `antigravity-shared-${id}-${index}`,
          kind: stepType === 14 ? ("user-message" as const) : ("agent-message" as const),
          timestamp: null,
          content: text,
          tool_name: null,
          tool_status: null,
          duration_ms: null,
          attachment_count: 0,
          truncated: false,
        },
      ];
    });
    const next = rows.length > limit ? String(Number(rows[limit - 1]!.idx)) : null;
    const after = lstatSync(file, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs
    )
      throw new Error("session-history-source-changed");
    if (slot && expectedSlotId) {
      const currentSlot = lstatSync(slot, { bigint: true });
      if (`${currentSlot.dev}:${currentSlot.ino}` !== expectedSlotId)
        throw new Error("session-history-source-changed");
    }
    if (expectedSnapshot) {
      const current = physicalSnapshot(slot!, id);
      if (
        current.slot !== expectedSnapshot.slot ||
        current.summary !== expectedSnapshot.summary ||
        current.trajectory !== expectedSnapshot.trajectory ||
        current.sidecars.join("|") !== expectedSnapshot.sidecars.join("|")
      )
        throw new Error("session-history-source-changed");
    }
    return {
      events,
      next_cursor: next,
      warnings: [],
      block_source_scope: `antigravity-shared:${before.dev}:${before.ino}`,
    };
  } finally {
    db.close();
  }
}

/**
 * Read a shared-slot trajectory without creating an ACP owner or sending a control frame.
 * The caller must prove the binding, lease retirement and physical identity before using it.
 */
export class AntigravitySharedLocalHistory {
  readonly #local: AntigravityLocalStore;
  readonly #slot: string;

  constructor(environment: NodeJS.ProcessEnv, dataDir: string, slotId: string) {
    this.#slot = antigravitySharedSlotPath(dataDir, slotId);
    this.#local = new AntigravityLocalStore(environment, undefined, {
      sharedSlot: this.#slot,
    });
  }

  /** Legacy test/old-slot files may only contain the summary/FTS projection. */
  supports(nativeId: string): boolean {
    try {
      const file = safeTrajectoryFile(this.#slot, nativeId);
      const db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, {
        readOnly: true,
        timeout: 100,
      });
      try {
        return Boolean(
          db
            .prepare(
              "SELECT 1 FROM pragma_table_list WHERE schema='main' AND name='steps' AND type='table'",
            )
            .get(),
        );
      } finally {
        db.close();
      }
    } catch {
      return false;
    }
  }

  events(
    nativeId: string,
    cursor: string | null,
    limit: number,
    workspace: string,
  ): ConversationEventPage {
    const initialSnapshot = physicalSnapshot(this.#slot, nativeId);
    const version = this.#local.proveSharedWorkspace(nativeId, workspace);
    const provenSnapshot = physicalSnapshot(this.#slot, nativeId);
    if (
      provenSnapshot.slot !== initialSnapshot.slot ||
      provenSnapshot.summary !== initialSnapshot.summary ||
      provenSnapshot.trajectory !== initialSnapshot.trajectory ||
      provenSnapshot.sidecars.join("|") !== initialSnapshot.sidecars.join("|")
    )
      throw new Error("session-history-source-changed");
    const slotStat = lstatSync(this.#slot, { bigint: true });
    const snapshot = initialSnapshot;
    return readTrajectory(
      safeTrajectoryFile(this.#slot, nativeId),
      nativeId,
      cursor,
      limit,
      version.cliDatabaseIdentity ?? undefined,
      this.#slot,
      `${slotStat.dev}:${slotStat.ino}`,
      snapshot,
    );
  }

  async document(nativeId: string, source: DocumentSource, workspace: string) {
    const initialSnapshot = physicalSnapshot(this.#slot, nativeId);
    const version = this.#local.proveSharedWorkspace(nativeId, workspace);
    const provenSnapshot = physicalSnapshot(this.#slot, nativeId);
    if (
      provenSnapshot.slot !== initialSnapshot.slot ||
      provenSnapshot.summary !== initialSnapshot.summary ||
      provenSnapshot.trajectory !== initialSnapshot.trajectory ||
      provenSnapshot.sidecars.join("|") !== initialSnapshot.sidecars.join("|")
    )
      throw new Error("session-history-source-changed");
    const slotStat = lstatSync(this.#slot, { bigint: true });
    const snapshot = initialSnapshot;
    return readEventDocument(source, async (cursor, count) =>
      readTrajectory(
        safeTrajectoryFile(this.#slot, nativeId),
        nativeId,
        cursor,
        count,
        version.cliDatabaseIdentity ?? undefined,
        this.#slot,
        `${slotStat.dev}:${slotStat.ino}`,
        snapshot,
      ),
    );
  }
}
