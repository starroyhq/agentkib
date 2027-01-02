// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import {
  cliHistorySource,
  readCliEvents,
} from "../../../packages/backend/src/agents/antigravity/shared-local-history";
import { antigravitySharedSlotPath } from "../../../packages/backend/src/agents/antigravity/shared-slot-path";

const id = "12345678-1234-1234-1234-123456789abc";
const varint = (value: number) => {
  const bytes: number[] = [];
  let current = value;
  do {
    const byte = current & 0x7f;
    current >>>= 7;
    bytes.push(current ? byte | 0x80 : byte);
  } while (current);
  return Buffer.from(bytes);
};
const field = (number: number, value: Buffer | string) => {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
};

describe("shared slot local history", () => {
  let root: string;
  afterEach(() => root && rmSync(root, { recursive: true, force: true }));

  it("reads the persisted steps database without FTS or an ACP owner", () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-shared-local-history-")));
    const workspace = path.join(root, "workspace");
    const slot = antigravitySharedSlotPath(root, "slot-local-history");
    mkdirSync(workspace);
    mkdirSync(path.join(slot, "conversations"), { recursive: true });
    const summaries = new DatabaseSync(path.join(slot, "conversation_summaries.db"));
    summaries.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,last_modified_time TEXT,raw_summary BLOB)",
    );
    summaries
      .prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,NULL)")
      .run(id, "smoke", JSON.stringify([pathToFileURL(workspace).href]), "2026-12-28T00:00:00Z");
    summaries.close();

    const trajectory = new DatabaseSync(path.join(slot, "conversations", `${id}.db`));
    trajectory.exec(
      "CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)",
    );
    trajectory
      .prepare("INSERT INTO steps VALUES(?,?,?)")
      .run(0, 14, field(1, field(1, "persisted user")));
    trajectory
      .prepare("INSERT INTO steps VALUES(?,?,?)")
      .run(1, 15, field(1, field(1, "persisted assistant")));
    trajectory.close();

    const local = new AntigravityLocalStore({ HOME: root }, undefined, { sharedSlot: slot });
    const history = cliHistorySource(
      local,
      id,
      local.proveHistoryWorkspace(id, workspace),
      workspace,
    );
    expect(readCliEvents(history, null, 10).events).toEqual([
      expect.objectContaining({ kind: "user-message", content: "persisted user" }),
      expect.objectContaining({ kind: "agent-message", content: "persisted assistant" }),
    ]);
  });

  it.each(["missing steps table", "changing WAL sidecar"] as const)(
    "fails closed for a shared source with %s",
    (variant) => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-shared-local-history-")));
      const workspace = path.join(root, "workspace");
      const slot = antigravitySharedSlotPath(root, "slot-fail-closed");
      mkdirSync(workspace);
      mkdirSync(path.join(slot, "conversations"), { recursive: true });
      const summaries = new DatabaseSync(path.join(slot, "conversation_summaries.db"));
      summaries.exec(
        "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,last_modified_time TEXT,raw_summary BLOB)",
      );
      summaries
        .prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,NULL)")
        .run(id, "smoke", JSON.stringify([pathToFileURL(workspace).href]), "2026-12-28T00:00:00Z");
      summaries.close();
      const trajectory = path.join(slot, "conversations", `${id}.db`);
      const db = new DatabaseSync(trajectory);
      if (variant === "changing WAL sidecar")
        db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)");
      else db.exec("CREATE TABLE legacy_projection(id INTEGER)");
      db.close();
      if (variant === "changing WAL sidecar") writeFileSync(`${trajectory}-wal`, "unstable");
      const local = new AntigravityLocalStore({ HOME: root }, undefined, { sharedSlot: slot });
      const version = local.proveHistoryWorkspace(id, workspace);
      expect(() =>
        readCliEvents(cliHistorySource(local, id, version, workspace), null, 10),
      ).toThrow(variant === "changing WAL sidecar" ? "operation_busy" : "TRANSCRIPT_UNREADABLE");
    },
  );
});
