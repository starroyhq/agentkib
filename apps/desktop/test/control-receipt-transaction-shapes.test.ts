// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import {
  beginManagedLedgerWrite,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  bindLocalControlReceiptInTransaction,
  finishControlReceiptInTransaction,
} from "../../../packages/backend/src/sessions/control-receipts";

const owner = {
  requestId: "1ba566d5-290a-4042-bcc1-0c132d3f37b8",
  sessionId: "session",
  deviceId: "device-a",
  fingerprint: "original-input",
};

const accepted = {
  accepted: true,
  completed: true,
  controlOutcome: "accepted",
  requestId: owner.requestId,
  sessionId: owner.sessionId,
  runtimeBootId: "original-boot",
};
const declined = {
  ...accepted,
  accepted: false,
  completed: false,
  controlOutcome: "not-dispatched",
  reason: "control-outcome-unconfirmed",
};
const waiting = {
  ...accepted,
  completed: false,
  status: "waiting-for-owner",
};
const ordinaryEvidence = { operation: "send", runtimeBootId: "original-boot" };
const scheduledEvidence = { ...ordinaryEvidence, deviceId: owner.deviceId };
const archiveEvidence = {
  operation: "queue-delete",
  executionMode: "antigravity-acp-managed",
  archivedQueueDiscard: { itemId: "kept-archive" },
};
const withdrawalEvidence = {
  operation: "queue-delete",
  executionMode: "antigravity-acp-managed",
  queueProofV1: { kind: "withdraw" },
};
const serialEvidence = { operation: "queue-delete", executionMode: "devin-print" };
const nativeDshEvidence = {
  operation: "queue-delete",
  executionMode: "dsh-follower",
  commandId: "native-command",
  runtimeId: "native-runtime",
  nativeId: "native-session",
  itemId: "native-queue-item",
};

const rows = [
  { row: "absent", phase: undefined, result: null, evidence: ordinaryEvidence, durable: false },
  { row: "prepared", phase: "prepared", result: null, evidence: ordinaryEvidence, durable: false },
  {
    row: "dispatched",
    phase: "dispatched",
    result: null,
    evidence: ordinaryEvidence,
    durable: false,
  },
  {
    row: "refinable result",
    phase: "resolved",
    result: waiting,
    evidence: ordinaryEvidence,
    durable: false,
  },
  {
    row: "archive discard",
    phase: "resolved",
    result: accepted,
    evidence: archiveEvidence,
    durable: true,
  },
  {
    row: "proved withdrawal",
    phase: "resolved",
    result: accepted,
    evidence: withdrawalEvidence,
    durable: true,
  },
  {
    row: "serial withdrawal without private proof",
    phase: "resolved",
    result: accepted,
    evidence: serialEvidence,
    durable: true,
  },
  {
    row: "native DSH snapshot refresh",
    phase: "resolved",
    result: accepted,
    evidence: nativeDshEvidence,
    durable: false,
  },
  {
    row: "DSH-shaped private withdrawal",
    phase: "resolved",
    result: accepted,
    evidence: { ...nativeDshEvidence, queueProofV1: { kind: "withdraw" } },
    durable: true,
  },
] as const;

const payloads = [
  { payload: "identical result", evidence: ordinaryEvidence, requiresQueueEffect: false },
  { payload: "new refusal", evidence: ordinaryEvidence, requiresQueueEffect: false },
  { payload: "archive evidence", evidence: archiveEvidence, requiresQueueEffect: true },
  { payload: "withdrawal evidence", evidence: withdrawalEvidence, requiresQueueEffect: true },
  { payload: "serial acceptance", evidence: serialEvidence, requiresQueueEffect: true },
  {
    payload: "serial contradictory acceptance",
    evidence: { operation: "queue-delete", executionMode: "antigravity-acp-managed" },
    requiresQueueEffect: true,
  },
  {
    payload: "withdrawal missing execution mode",
    evidence: { operation: "queue-delete", runtimeBootId: "old-boot" },
    requiresQueueEffect: true,
  },
  {
    payload: "native Codex acceptance",
    evidence: { operation: "queue-delete", executionMode: "codex-managed" },
    requiresQueueEffect: true,
  },
  {
    payload: "independent Claude acceptance",
    evidence: { operation: "queue-delete", executionMode: "claude-managed" },
    requiresQueueEffect: false,
  },
  {
    payload: "terminal Claude acceptance",
    evidence: { operation: "queue-delete", executionMode: "claude-follower" },
    requiresQueueEffect: false,
  },
  {
    payload: "unknown result",
    evidence: ordinaryEvidence,
    requiresQueueEffect: false,
  },
] as const;

const routes = ["direct", "prebound", "scheduled refusal"] as const;
const ownership = [
  { identity: "matching", fields: {} },
  { identity: "other device", fields: { deviceId: "device-b" } },
  { identity: "other session", fields: { sessionId: "other-session" } },
  { identity: "other input", fields: { fingerprint: "other-input" } },
] as const;

function loadReceipt(database: DatabaseSync) {
  return database.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(owner.requestId);
}

function observedWrites(database: DatabaseSync) {
  return database.prepare("SELECT count(*) AS count FROM receipt_matrix_writes").get()?.count;
}

async function fixture(row: (typeof rows)[number]) {
  const directory = await mkdtemp(join(tmpdir(), "ak-control-receipt-shape-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const open = () => openManagedLedger(directory, true)!;
  const database = open();
  try {
    if (row.phase)
      database
        .prepare(
          "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,?,?,?,?,1)",
        )
        .run(
          owner.requestId,
          owner.sessionId,
          owner.fingerprint,
          row.phase,
          row.result ? JSON.stringify(row.result) : null,
          owner.deviceId,
          JSON.stringify(row.evidence),
        );
    database.exec(`
      CREATE TABLE receipt_matrix_writes(sequence INTEGER PRIMARY KEY);
      CREATE TRIGGER observe_receipt_insert AFTER INSERT ON managed_commands
        BEGIN INSERT INTO receipt_matrix_writes VALUES(NULL); END;
      CREATE TRIGGER observe_receipt_update AFTER UPDATE OF result ON managed_commands
        BEGIN INSERT INTO receipt_matrix_writes VALUES(NULL); END;
    `);
    return { directory, open, before: loadReceipt(database) };
  } finally {
    database.close();
  }
}

const localEdges = rows.flatMap((row) =>
  payloads.flatMap((payload) =>
    routes.flatMap((route) =>
      ownership.map((identity) => ({ ...row, ...payload, ...identity, route })),
    ),
  ),
);

// Receipt-only APIs carry no independently sourced current boot. The original boot
// remains in the proposed and persisted results, and the queue-effect path checks it.
it.each(localEdges)(
  "receipt edge $route / $row / $payload / $identity",
  async ({
    row,
    phase,
    result,
    durable,
    route,
    evidence,
    payload,
    requiresQueueEffect,
    identity,
    fields,
  }) => {
    // The expected disposition is calculated from named axes, independently of the writer.
    const { open, before } = await fixture(rows.find((state) => state.row === row)!);
    const proposed =
      payload === "identical result"
        ? Object.fromEntries(Object.entries(result ?? accepted).reverse())
        : payload === "new refusal"
          ? declined
          : payload === "unknown result"
            ? { ...declined, controlOutcome: "unknown" }
            : {
                ...accepted,
                ...(payload === "serial contradictory acceptance" && {
                  accepted: false,
                  completed: false,
                }),
                auditSequence: 2,
              };
    const boundOwner = { ...owner, ...fields };
    const proposedEvidence =
      route === "scheduled refusal" ? { ...evidence, deviceId: boundOwner.deviceId } : evidence;
    const failed =
      requiresQueueEffect ||
      (route === "scheduled refusal" &&
        (phase !== undefined || payload !== "new refusal" || identity === "other session"))
        ? "control-outcome-unconfirmed"
        : phase && identity !== "matching"
          ? "request-id-reused-with-different-input"
          : durable && payload !== "identical result"
            ? "control-outcome-unconfirmed"
            : undefined;
    const writes = failed || durable ? 0 : 1;

    const database = open();
    try {
      beginManagedLedgerWrite(database);
      database.exec("SAVEPOINT receipt_attempt");
      const finish = () => {
        if (route === "prebound") {
          const binding = bindLocalControlReceiptInTransaction(
            database,
            boundOwner,
            "different-boot",
          );
          expect(binding.refusal).toBeUndefined();
          binding.finish!({ result: proposed, evidence });
        } else {
          finishControlReceiptInTransaction(
            database,
            { ...boundOwner, result: proposed, evidence: proposedEvidence },
            route === "scheduled refusal" ? "scheduled-refusal" : "command",
          );
        }
      };
      if (failed) expect(finish).toThrow(failed);
      else expect(finish).not.toThrow();
      expect(observedWrites(database)).toBe(writes);
      database.exec("RELEASE receipt_attempt");
      database.exec("COMMIT");
    } finally {
      database.close();
    }

    const reopened = open();
    try {
      const after = loadReceipt(reopened);
      expect(observedWrites(reopened)).toBe(writes);
      if (!writes) expect(after).toEqual(before);
      else {
        expect(after).toMatchObject({
          session_id: boundOwner.sessionId,
          device_id: boundOwner.deviceId,
          fingerprint: boundOwner.fingerprint,
          phase: "resolved",
          result: JSON.stringify(proposed),
          evidence: before?.evidence ?? JSON.stringify(proposedEvidence),
        });
      }
    } finally {
      reopened.close();
    }
  },
);

it.each(rows.flatMap((row) => [false, true].map((same) => ({ ...row, same }))))(
  "ledger finish $row / identical=$same",
  async ({ row, phase, durable, result, same }) => {
    const { directory, open, before } = await fixture(rows.find((state) => state.row === row)!);
    const proposed = same
      ? Object.fromEntries(Object.entries(result ?? accepted).reverse())
      : declined;
    const finish = () => finishManagedCommand(directory, owner.requestId, proposed);
    if (durable && !same) expect(finish).toThrow("control-outcome-unconfirmed");
    else expect(finish).not.toThrow();
    const reopened = open();
    try {
      if (!phase || durable) {
        expect(loadReceipt(reopened)).toEqual(before);
        expect(observedWrites(reopened)).toBe(0);
      } else {
        expect(loadReceipt(reopened)).toMatchObject({
          phase: "resolved",
          result: JSON.stringify(proposed),
          evidence: before?.evidence,
        });
        expect(observedWrites(reopened)).toBe(1);
      }
    } finally {
      reopened.close();
    }
  },
);

it.each(["prepared", "dispatched"] as const)(
  "native Codex completes its own %s withdrawal and later generic callbacks cannot rewrite it",
  async (phase) => {
    const row = {
      row: phase,
      phase,
      result: null,
      evidence: { operation: "queue-delete", executionMode: "codex-managed" } as const,
      durable: false,
    };
    const { directory, open } = await fixture(row);
    expect(() => finishManagedCommand(directory, owner.requestId, accepted)).not.toThrow();
    expect(() => finishManagedCommand(directory, owner.requestId, declined)).toThrow(
      "control-outcome-unconfirmed",
    );
    expect(() =>
      finishManagedCommand(
        directory,
        owner.requestId,
        Object.fromEntries(Object.entries(accepted).reverse()),
      ),
    ).not.toThrow();
    const reopened = open();
    try {
      expect(loadReceipt(reopened)).toMatchObject({
        phase: "resolved",
        evidence: JSON.stringify(row.evidence),
        result: JSON.stringify(accepted),
      });
      expect(observedWrites(reopened)).toBe(1);
    } finally {
      reopened.close();
    }
  },
);

it("native DSH publishes a new snapshot after a legitimate queue completion", async () => {
  const row = { ...rows[1], evidence: nativeDshEvidence };
  const { directory, open } = await fixture(row);
  expect(() => finishManagedCommand(directory, owner.requestId, accepted)).not.toThrow();
  const published = { ...accepted, live: { revision: 2, status: "idle" } };
  expect(() => finishManagedCommand(directory, owner.requestId, published)).not.toThrow();
  const reopened = open();
  try {
    expect(loadReceipt(reopened)).toMatchObject({
      phase: "resolved",
      evidence: JSON.stringify(nativeDshEvidence),
      result: JSON.stringify(published),
    });
    expect(observedWrites(reopened)).toBe(2);
  } finally {
    reopened.close();
  }
});

it.each(routes.flatMap((route) => [false, true].map((rollback) => ({ route, rollback }))))(
  "late $route completion after the receipt first appears in the same transaction (rollback=$rollback)",
  async ({ route, rollback }) => {
    const { open } = await fixture(rows[0]);
    const database = open();
    try {
      beginManagedLedgerWrite(database);
      // Bind while the request is absent. The durable classification is sampled at finish.
      const bound = bindLocalControlReceiptInTransaction(database, owner, "original-boot");
      database.exec("SAVEPOINT first_effect");
      database
        .prepare(
          "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,'resolved',?,?,?,1)",
        )
        .run(
          owner.requestId,
          owner.sessionId,
          owner.fingerprint,
          JSON.stringify(accepted),
          owner.deviceId,
          JSON.stringify(archiveEvidence),
        );
      const committedPair = loadReceipt(database);
      const finish = (result: typeof accepted | typeof declined) => {
        if (route === "prebound") bound.finish!({ result, evidence: ordinaryEvidence });
        else
          finishControlReceiptInTransaction(
            database,
            {
              ...owner,
              result,
              evidence: route === "scheduled refusal" ? scheduledEvidence : ordinaryEvidence,
            },
            route === "scheduled refusal" ? "scheduled-refusal" : "command",
          );
      };
      database.exec("SAVEPOINT late_completion");
      expect(() => finish(declined)).toThrow("control-outcome-unconfirmed");
      if (route === "scheduled refusal")
        expect(() => finish(accepted)).toThrow("control-outcome-unconfirmed");
      else expect(() => finish(accepted)).not.toThrow();
      expect(loadReceipt(database)).toEqual(committedPair);
      expect(observedWrites(database)).toBe(1);
      database.exec("RELEASE late_completion");
      if (rollback) database.exec("ROLLBACK TO first_effect");
      database.exec("RELEASE first_effect");
      database.exec("COMMIT");
      const reopened = open();
      try {
        expect(loadReceipt(reopened)).toEqual(rollback ? undefined : committedPair);
        expect(observedWrites(reopened)).toBe(rollback ? 0 : 1);
      } finally {
        reopened.close();
      }
    } finally {
      database.close();
    }
  },
);

it.each(
  (["absent", "prepared"] as const).flatMap((row) =>
    (["ignore", "rewrite"] as const).flatMap((fault) =>
      routes
        .filter((route) => row === "absent" || route !== "scheduled refusal")
        .map((route) => ({ row, fault, route })),
    ),
  ),
)("receipt effect must survive SQLite $fault / $row / $route", async ({ row, fault, route }) => {
  const { open, before } = await fixture(rows.find((state) => state.row === row)!);
  const database = open();
  try {
    const sql =
      fault === "ignore"
        ? "SELECT RAISE(IGNORE)"
        : "UPDATE managed_commands SET result='{}' WHERE request_id=NEW.request_id";
    const timing = fault === "ignore" ? "BEFORE" : "AFTER";
    // UPDATE is needed for conflicts that have already entered the ledger.
    database.exec(`
        CREATE TEMP TRIGGER injected_receipt_insert ${timing} INSERT ON main.managed_commands
          BEGIN ${sql}; END;
        CREATE TEMP TRIGGER injected_receipt_update ${timing} UPDATE OF result ON main.managed_commands
          BEGIN ${sql}; END;
      `);
    const finish = () => {
      const facts =
        route === "scheduled refusal"
          ? { evidence: scheduledEvidence, result: declined }
          : { evidence: ordinaryEvidence, result: accepted };
      if (route === "prebound")
        bindLocalControlReceiptInTransaction(database, owner, "original-boot").finish!(facts);
      else
        finishControlReceiptInTransaction(
          database,
          { ...owner, ...facts },
          route === "scheduled refusal" ? "scheduled-refusal" : "command",
        );
    };
    beginManagedLedgerWrite(database);
    expect(finish).toThrow("control-outcome-unconfirmed");
    database.exec("ROLLBACK");
    expect(loadReceipt(database)).toEqual(before);
    expect(observedWrites(database)).toBe(0);
    database.exec("DROP TRIGGER injected_receipt_insert; DROP TRIGGER injected_receipt_update");
    beginManagedLedgerWrite(database);
    expect(finish).not.toThrow();
    database.exec("COMMIT");
    const reopened = open();
    try {
      expect(JSON.parse(String(loadReceipt(reopened)?.result))).toEqual(
        route === "scheduled refusal" ? declined : accepted,
      );
      expect(observedWrites(reopened)).toBe(1);
    } finally {
      reopened.close();
    }
  } finally {
    database.close();
  }
});

it.each(
  (["absent", "prepared"] as const).flatMap((row) =>
    routes
      .filter((route) => row === "absent" || route !== "scheduled refusal")
      .map((route) => ({ row, route })),
  ),
)(
  "rolls back a rewritten receipt when the caller commits anyway / $row / $route",
  async ({ row, route }) => {
    const { open, before } = await fixture(rows.find((state) => state.row === row)!);
    const database = open();
    try {
      const comparison =
        route === "scheduled refusal"
          ? { evidence: scheduledEvidence, result: declined }
          : { evidence: ordinaryEvidence, result: accepted };
      const event = row === "absent" ? "INSERT" : "UPDATE OF result";
      database.exec(`
      CREATE TABLE receipt_matrix_unrelated(timing TEXT PRIMARY KEY);
      CREATE TEMP TRIGGER injected_rewrite AFTER ${event} ON main.managed_commands
        BEGIN UPDATE managed_commands SET result='{}' WHERE request_id=NEW.request_id; END;
    `);

      const finish = () => {
        if (route === "prebound")
          bindLocalControlReceiptInTransaction(database, owner, "original-boot").finish!(
            comparison,
          );
        else
          finishControlReceiptInTransaction(
            database,
            { ...owner, ...comparison },
            route === "scheduled refusal" ? "scheduled-refusal" : "command",
          );
      };
      beginManagedLedgerWrite(database);
      database.exec("INSERT INTO receipt_matrix_unrelated VALUES('before')");
      expect(finish).toThrow("control-outcome-unconfirmed");
      expect(database.isTransaction).toBe(true);
      database.exec("INSERT INTO receipt_matrix_unrelated VALUES('after'); COMMIT");
      const reopened = open();
      try {
        expect(loadReceipt(reopened)).toEqual(before);
        expect(observedWrites(reopened)).toBe(0);
        expect(
          reopened.prepare("SELECT timing FROM receipt_matrix_unrelated ORDER BY rowid").all(),
        ).toEqual([{ timing: "before" }, { timing: "after" }]);
      } finally {
        reopened.close();
      }

      database.exec("DROP TRIGGER injected_rewrite");
      beginManagedLedgerWrite(database);
      expect(finish).not.toThrow();
      database.exec("COMMIT");
      expect(loadReceipt(database)?.result).toBe(JSON.stringify(comparison.result));
      expect(observedWrites(database)).toBe(1);
    } finally {
      database.close();
    }
  },
);
