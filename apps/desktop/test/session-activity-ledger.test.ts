// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteManagedSessionRecord,
  openManagedLedger,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import {
  codexActivityOwner,
  writeCodexSnapshotActivity,
} from "../../../packages/backend/src/sessions/activity-identities";
import { BackendStore } from "../../../packages/backend/src/store";
import {
  readManagedActivity,
  recordManagedActivity,
} from "../../../packages/backend/src/sessions/activity-ledger";
import { removeManagedActivity } from "../../../packages/backend/src/sessions/activity-storage";

const salt = "synthetic-activity-salt";
const owner = {
  provider: "antigravity",
  sessionId: "worker",
  workspaceId: "workspace",
  generation: "verified-binding",
} as const;
const directories: string[] = [];
function fixture() {
  const data = mkdtempSync(join(tmpdir(), "ak-activity-ledger-"));
  directories.push(data);
  openManagedLedger(data, true)?.close();
  return data;
}
afterEach(() => {
  for (const data of directories.splice(0)) rmSync(data, { recursive: true, force: true });
});
const opened = (atMs: number) => ({
  event: { kind: "opened", turnId: "native-turn" } as const,
  clock: { atMs, precisionMs: 1, source: "observed" } as const,
});

it("reads a legacy ledger without building the activity table and records only current owners", () => {
  const data = fixture();
  expect(readManagedActivity(data, salt, [owner])).toEqual([undefined]);
  expect(recordManagedActivity(data, salt, owner, opened(1000), () => false)).toBe(false);
  const db = openManagedLedger(data)!;
  try {
    expect(
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_session_activity_v1'").get(),
    ).toBeUndefined();
  } finally {
    db.close();
  }
  expect(recordManagedActivity(data, salt, owner, opened(2000), () => true)).toBe(true);
  expect(
    readManagedActivity(data, salt, [
      owner,
      { ...owner, generation: "new" },
      { ...owner, workspaceId: "other" },
    ]),
  ).toEqual([2000, undefined, undefined]);
  expect(readManagedActivity(data, "rotated-secret", [owner])).toEqual([undefined]);
});

it("persists the latest timestamp and ignores repeats, late positions and untrusted clocks", () => {
  const data = fixture();
  const commit = (fact: Parameters<typeof recordManagedActivity>[3]) =>
    recordManagedActivity(data, salt, owner, fact, () => true);
  expect(commit({ ...opened(2000), sequence: 2 })).toBe(true);
  expect(commit({ ...opened(3000), sequence: 2 })).toBe(false);
  expect(
    commit({ ...opened(3000), event: { kind: "first-input", turnId: "native-turn" }, sequence: 3 }),
  ).toBe(false);
  expect(
    commit({
      ...opened(1500),
      event: { kind: "steer", turnId: "native-turn", inputId: "new" },
      sequence: 4,
    }),
  ).toBe(false);
  expect(
    commit({ ...opened(4000), event: { kind: "completed", turnId: "native-turn" }, sequence: 3 }),
  ).toBe(false);
  expect(
    commit({
      ...opened(Number.MAX_SAFE_INTEGER),
      event: { kind: "completed", turnId: "native-turn" },
    }),
  ).toBe(false);
  expect(commit({ ...opened(5000), event: { kind: "completed", turnId: "native-turn" } })).toBe(
    true,
  );
  expect(readManagedActivity(data, salt, [owner])).toEqual([5000]);
});

it("clears only the retired generation and ignores an unrecognized table schema", () => {
  const data = fixture();
  const next = { ...owner, generation: "replacement" };
  expect(recordManagedActivity(data, salt, owner, opened(1000), () => true)).toBe(true);
  expect(recordManagedActivity(data, salt, next, opened(2000), () => true)).toBe(true);
  const db = openManagedLedger(data)!;
  try {
    removeManagedActivity(db, data, salt, owner);
    expect(readManagedActivity(data, salt, [owner, next])).toEqual([undefined, 2000]);
    db.exec("ALTER TABLE managed_session_activity_v1 ADD COLUMN unexpected TEXT");
    expect(recordManagedActivity(data, salt, next, opened(3000), () => true)).toBe(false);
    expect(readManagedActivity(data, salt, [next])).toEqual([undefined]);
    expect(db.prepare("SELECT activity_ms FROM managed_session_activity_v1").get()).toMatchObject({
      activity_ms: 2000,
    });
  } finally {
    db.close();
  }
});

it.each(["activity_ms", "source_seq"])("isolates an unsafe SQLite integer in %s", (column) => {
  const data = fixture();
  const other = { ...owner, sessionId: "another-worker" };
  expect(recordManagedActivity(data, salt, owner, opened(1000), () => true)).toBe(true);
  expect(recordManagedActivity(data, salt, other, opened(2000), () => true)).toBe(true);
  const db = openManagedLedger(data)!;
  try {
    db.prepare(`UPDATE managed_session_activity_v1 SET ${column}=? WHERE activity_ms=1000`).run(
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
    );
  } finally {
    db.close();
  }
  expect(readManagedActivity(data, salt, [owner, other])).toEqual([undefined, 2000]);
  expect(
    recordManagedActivity(
      data,
      salt,
      other,
      { ...opened(3000), event: { kind: "completed", turnId: "native-turn" } },
      () => true,
    ),
  ).toBe(true);
  expect(readManagedActivity(data, salt, [owner, other])).toEqual([undefined, 3000]);
});

it("preserves a verified activity row across rollback without trusting a newly seen future row", () => {
  const time = vi.spyOn(Date, "now").mockReturnValue(10000);
  try {
    const data = fixture();
    const unseen = { ...owner, sessionId: "not-yet-projected" };
    const healthy = { ...owner, sessionId: "other-healthy" };
    expect(recordManagedActivity(data, salt, owner, opened(9000), () => true)).toBe(true);
    expect(recordManagedActivity(data, salt, unseen, opened(8500), () => true)).toBe(true);
    expect(recordManagedActivity(data, salt, healthy, opened(5000), () => true)).toBe(true);
    expect(readManagedActivity(data, salt, [owner, healthy])).toEqual([9000, 5000]);

    time.mockReturnValue(8000);
    expect(readManagedActivity(data, salt, [owner, unseen, healthy])).toEqual([
      9000,
      undefined,
      5000,
    ]);
    expect(recordManagedActivity(data, salt, owner, opened(9500), () => true)).toBe(false);
    const db = openManagedLedger(data)!;
    try {
      db.exec(
        "UPDATE managed_session_activity_v1 SET fact_digest=zeroblob(32) WHERE activity_ms=9000",
      );
    } finally {
      db.close();
    }
    expect(readManagedActivity(data, salt, [owner, unseen, healthy])).toEqual([
      undefined,
      undefined,
      5000,
    ]);
  } finally {
    time.mockRestore();
  }
});

it.each(["generated-column", "non-strict-rowid", "modified-constraints", "extra-index"])(
  "keeps an unrecognized activity schema (%s) unchanged on lookup, write, and retirement",
  (variant) => {
    const data = fixture();
    expect(recordManagedActivity(data, salt, owner, opened(1000), () => true)).toBe(true);
    const db = openManagedLedger(data)!;
    try {
      if (variant === "generated-column") {
        db.exec(
          "ALTER TABLE managed_session_activity_v1 ADD COLUMN extra INTEGER AS (activity_ms + 1) VIRTUAL",
        );
      } else if (variant === "extra-index") {
        db.exec("CREATE INDEX unexpected_activity ON managed_session_activity_v1(activity_ms)");
      } else {
        db.exec(`ALTER TABLE managed_session_activity_v1 RENAME TO prior_activity;
          CREATE TABLE managed_session_activity_v1 (
            owner_key BLOB PRIMARY KEY NOT NULL, activity_ms INTEGER NOT NULL,
            kind INTEGER NOT NULL, fact_digest BLOB NOT NULL, source_seq INTEGER
          ) ${variant === "modified-constraints" ? "WITHOUT ROWID, STRICT" : ""};
          INSERT INTO managed_session_activity_v1 SELECT * FROM prior_activity;
          DROP TABLE prior_activity;`);
      }
      const schema = () =>
        db
          .prepare(
            "SELECT name,sql FROM sqlite_schema WHERE tbl_name='managed_session_activity_v1'",
          )
          .all();
      const before = schema();
      expect(readManagedActivity(data, salt, [owner])).toEqual([undefined]);
      expect(
        recordManagedActivity(
          data,
          salt,
          owner,
          { ...opened(2000), event: { kind: "completed", turnId: "native-turn" } },
          () => true,
        ),
      ).toBe(false);
      expect(() => removeManagedActivity(db, data, salt, owner)).toThrow(
        "unsupported-managed-activity-schema",
      );

      const store = new BackendStore(join(data, "agentkib.db"));
      try {
        store.sessions.identitySalt();
        const record = {
          id: "managed",
          workspace_id: "workspace",
          workspace: "/synthetic/workspace",
          home: "/synthetic/home",
          created_at: "2026-10-19T00:00:00Z",
          released: false,
        };
        saveManagedRecord(data, record);
        saveManagedRecord(data, { ...record, released: true });
        expect(
          db
            .prepare("SELECT json_extract(record,'$.released') AS released FROM managed_sessions")
            .get(),
        ).toMatchObject({
          released: 1,
        });
      } finally {
        store.close();
      }
      expect(schema()).toEqual(before);
      expect(db.prepare("SELECT activity_ms FROM managed_session_activity_v1").get()).toMatchObject(
        {
          activity_ms: 1000,
        },
      );
    } finally {
      db.close();
    }
  },
);

it.each(["activity-and-release", "delete-after-old-release"])(
  "clears only the proven prior release generations (%s)",
  (settlement) => {
    const data = fixture();
    const store = new BackendStore(join(data, "agentkib.db"));
    const activitySalt = store.sessions.identitySalt();
    const record = {
      id: "managed",
      workspace_id: "workspace",
      workspace: "/synthetic/workspace",
      home: "/synthetic/home",
      created_at: "2026-10-19T00:00:00Z",
      released: false,
    };
    saveManagedRecord(data, record);
    const db = openManagedLedger(data)!;
    try {
      const initial = codexActivityOwner(record)!;
      const first = codexActivityOwner(record, "first-release")!;
      const second = codexActivityOwner(record, "second-release")!;
      const wrongReceipt = codexActivityOwner(record, "wrong-workspace")!;
      const peer = { ...initial, sessionId: "different-session" };
      const commit = (candidate: typeof initial, at: number) =>
        recordManagedActivity(data, activitySalt, candidate, opened(at), () => true);
      const insertReceipt = db.prepare(`INSERT INTO managed_commands(
      request_id,session_id,fingerprint,phase,evidence,result
    ) VALUES(?,?,?,'resolved',?,?)`);
      const oldReleaseAndReattach = (requestId: string, evidence: Record<string, unknown>) => {
        const update = db.prepare("UPDATE managed_sessions SET record=? WHERE id=?");
        update.run(JSON.stringify({ ...record, released: true }), record.id);
        insertReceipt.run(
          requestId,
          record.id,
          "fixture",
          JSON.stringify({ operation: "release", ...evidence }),
          JSON.stringify({ accepted: true, released: true, requestId, sessionId: record.id }),
        );
        update.run(JSON.stringify(record), record.id);
      };

      expect(commit(initial, 1000)).toBe(true);
      expect(commit(peer, 2000)).toBe(true);
      oldReleaseAndReattach("first-release", {});
      expect(commit(first, 3000)).toBe(true);
      oldReleaseAndReattach("second-release", {
        workspaceId: record.workspace_id,
        executionMode: "codex-managed",
      });
      insertReceipt.run(
        "wrong-workspace",
        record.id,
        "fixture",
        JSON.stringify({ operation: "release", workspaceId: "another-workspace" }),
        JSON.stringify({ accepted: true, released: true }),
      );
      expect(commit(wrongReceipt, 4000)).toBe(true);
      const unknownReceipt = codexActivityOwner(record, "unknown-release")!;
      insertReceipt.run(
        "unknown-release",
        record.id,
        "fixture",
        JSON.stringify({ operation: "release" }),
        JSON.stringify({ accepted: true, released: true, controlOutcome: "unknown" }),
      );
      expect(commit(unknownReceipt, 4100)).toBe(true);

      if (settlement === "activity-and-release") {
        expect(
          writeCodexSnapshotActivity(
            db,
            data,
            record,
            { salt: activitySalt, fact: opened(5000) },
            undefined,
          ),
        ).toBe(true);
        expect(
          readManagedActivity(data, activitySalt, [
            initial,
            first,
            second,
            wrongReceipt,
            unknownReceipt,
            peer,
          ]),
        ).toEqual([undefined, undefined, 5000, 4000, 4100, 2000]);
        saveManagedRecord(data, { ...record, released: true });
      } else {
        expect(commit(second, 5000)).toBe(true);
        db.prepare("UPDATE managed_sessions SET record=? WHERE id=?").run(
          JSON.stringify({ ...record, released: true }),
          record.id,
        );
      }
      deleteManagedSessionRecord(data, record.id);
      expect(
        readManagedActivity(data, activitySalt, [
          initial,
          first,
          second,
          wrongReceipt,
          unknownReceipt,
          peer,
        ]),
      ).toEqual([undefined, undefined, undefined, 4000, 4100, 2000]);
    } finally {
      db.close();
      store.close();
    }
  },
);
