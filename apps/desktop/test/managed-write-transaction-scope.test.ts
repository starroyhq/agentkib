// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  bindLocalControlReceiptInTransaction,
  finishControlReceiptInTransaction,
} from "../../../packages/backend/src/sessions/control-receipts";

const owner = {
  requestId: "1afd6797-91d9-42f4-b62a-44ce14b73aa8",
  sessionId: "session",
  deviceId: "device",
  fingerprint: "original",
};
const peer = {
  ...owner,
  requestId: "de04320d-0d14-43f1-8031-c0c61e966abb",
  sessionId: "other-session",
};
const itemId = "556ce9b1-52d8-48b3-b3cc-73e539a5f681";
const evidence = {
  operation: "queue-add",
  executionMode: "devin-print",
  runtimeBootId: "boot",
  workspaceId: "workspace",
};
const outcome = {
  accepted: true,
  completed: true,
  controlOutcome: "accepted",
  runtimeBootId: "boot",
};
const facts = { evidence, result: { ...owner, ...outcome } };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ak-managed-scope-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return () => openManagedLedger(root, true)!;
}

function writePeer(database: DatabaseSync, reference: string) {
  finishControlReceiptInTransaction(database, {
    ...peer,
    evidence,
    result: {
      ...peer,
      ...outcome,
      queuedSubmission: { id: itemId, requestId: reference },
    },
  });
}

const steps = {
  split(database: DatabaseSync) {
    database.exec("SELECT 1");
    database.exec("SAVEPOINT child");
    database.exec("RELEASE child");
  },
  batch(database: DatabaseSync) {
    database.exec("SELECT 1; SAVEPOINT child; RELEASE child");
  },
  nested(database: DatabaseSync) {
    database.exec(
      "SELECT 1; SAVEPOINT child; SAVEPOINT inner_child; ROLLBACK TO inner_child; RELEASE child",
    );
  },
  "failed BEGIN"(database: DatabaseSync) {
    expect(() => database.exec("BEGIN")).toThrow();
  },
  "failed COMMIT"(database: DatabaseSync) {
    database.exec("INSERT INTO dependent VALUES (1)");
    expect(() => database.prepare("COMMIT").run()).toThrow("FOREIGN KEY");
    database.exec("INSERT INTO reference VALUES (1)");
  },
  "outer RELEASE with Unicode names"(database: DatabaseSync) {
    database.exec("SAVEPOINT 乙层");
  },
  "outer RELEASE after a byte-order mark"(database: DatabaseSync) {
    database.exec('SAVEPOINT "\uFEFFouter_tx"');
  },
  "outer RELEASE with shadowed names"(database: DatabaseSync) {
    database.exec("SAVEPOINT outer_tx; RELEASE outer_tx");
  },
} satisfies Record<string, (database: DatabaseSync) => void>;

it.each(
  Object.entries(steps).flatMap(([boundary, step]) =>
    (["conflict", "rolled back conflict", "unrelated"] as const).map((relation) => ({
      boundary,
      step,
      relation,
    })),
  ),
)(
  "checks surviving receipt effects at $boundary with $relation",
  ({ boundary, step, relation }) => {
    const open = fixture();
    const database = open();
    try {
      database.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE reference(id INTEGER PRIMARY KEY);
      CREATE TABLE dependent(id INTEGER REFERENCES reference(id) DEFERRABLE INITIALLY DEFERRED);
    `);
      const unicode = boundary === "outer RELEASE with Unicode names";
      const release = boundary.startsWith("outer RELEASE");
      if (release) database.exec(`SAVEPOINT ${unicode ? "甲层" : "outer_tx"}`);
      else beginManagedLedgerWrite(database);
      finishControlReceiptInTransaction(database, { ...owner, ...facts });
      step(database);
      expect(database.isTransaction).toBe(true);
      if (relation === "rolled back conflict") database.exec("SAVEPOINT temporary_peer");
      writePeer(database, relation === "unrelated" ? itemId : owner.requestId);
      if (relation === "rolled back conflict")
        database.exec("ROLLBACK TO temporary_peer; RELEASE temporary_peer");
      const commit = () =>
        database
          .prepare(
            unicode
              ? "RELEASE 甲层"
              : boundary === "outer RELEASE after a byte-order mark"
                ? "\uFEFFRELEASE \uFEFFouter_tx"
                : release
                  ? "RELEASE outer_tx"
                  : "COMMIT",
          )
          .run();
      if (relation === "conflict") {
        expect(commit).toThrow("request-id-reused-with-different-input");
        expect(database.isTransaction).toBe(true);
        database.exec("ROLLBACK");
      } else {
        commit();
        expect(database.isTransaction).toBe(false);
      }
    } finally {
      database.close();
    }
    const read = open();
    try {
      const receipts = read
        .prepare("SELECT request_id FROM managed_commands ORDER BY request_id")
        .all()
        .map(({ request_id }) => request_id);
      const expected =
        relation === "conflict"
          ? []
          : relation === "unrelated"
            ? [owner.requestId, peer.requestId].sort()
            : [owner.requestId];
      expect(receipts).toEqual(expected);
    } finally {
      read.close();
    }
  },
);

it.each(["release", "rollback"] as const)(
  "binds a draft to the real savepoint lifetime through %s",
  (boundary) => {
    const open = fixture();
    const database = open();
    try {
      beginManagedLedgerWrite(database);
      database.exec("SAVEPOINT local_draft");
      const draft = bindLocalControlReceiptInTransaction(database, owner, "boot");
      expect(draft.refusal).toBeUndefined();
      database.exec("SELECT 1; SAVEPOINT child; RELEASE child");
      if (boundary === "rollback") database.exec("ROLLBACK TO local_draft");
      database.exec("RELEASE local_draft");
      if (boundary === "rollback") {
        expect(() => draft.finish!(facts)).toThrow("control-outcome-unconfirmed");
        const retry = bindLocalControlReceiptInTransaction(database, owner, "boot");
        retry.finish!(facts);
      } else {
        draft.finish!(facts);
      }
      database.exec("COMMIT");
    } finally {
      database.close();
    }
    const read = open();
    try {
      expect(
        read.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(owner.requestId),
      ).toEqual({ result: JSON.stringify(facts.result) });
    } finally {
      read.close();
    }
  },
);

it("drops a post-write verification obligation when its effect rolls back", () => {
  const open = fixture();
  const database = open();
  try {
    beginManagedLedgerWrite(database);
    database.exec("SAVEPOINT applied");
    finishControlReceiptInTransaction(database, { ...owner, ...facts });
    database.exec("ROLLBACK TO applied; RELEASE applied");
    writePeer(database, owner.requestId);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  const read = open();
  try {
    expect(read.prepare("SELECT request_id FROM managed_commands").all()).toEqual([
      { request_id: peer.requestId },
    ]);
  } finally {
    read.close();
  }
});
