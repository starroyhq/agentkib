// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { beginManagedLedgerWrite } from "../../../packages/backend/src/managed-ledger";
import {
  beginQueueWriteAction,
  completeQueueWriteAction,
  withQueueWriteAction,
} from "../../../packages/backend/src/sessions/queue-write-action";

const queue = "test-queue";
const request = "test-request";

it.each([
  "explicit commit",
  "outer release",
  "wrong submitter",
  "no row written",
  "released action",
  "rolled back action",
] as const)("fences an unpaired queue action at %s", (boundary) => {
  const database = new DatabaseSync(":memory:");
  onTestFinished(() => database.close());
  database.exec("CREATE TABLE changes(value TEXT)");
  if (boundary === "outer release") {
    beginManagedLedgerWrite(database);
    database.exec("ROLLBACK; SAVEPOINT outer_transaction");
  } else beginManagedLedgerWrite(database);

  const values = () => database.prepare("SELECT value FROM changes ORDER BY rowid").all();
  const snapshot = [{ value: "parent" }];
  database.exec("INSERT INTO changes VALUES('parent')");
  const savepoint = vi.spyOn(database, "exec");
  beginQueueWriteAction(database, queue, request);
  const actionName = savepoint.mock.calls
    .map(([sql]) => /^SAVEPOINT (managed_queue_action_[a-f0-9]+)$/u.exec(sql)?.[1])
    .find(Boolean);
  savepoint.mockRestore();
  expect(actionName).toBeDefined();
  database.exec("INSERT INTO changes VALUES('early receipt')");

  if (boundary === "wrong submitter" || boundary === "no row written") {
    const submitted = vi.fn(() => false);
    const wrong = boundary === "wrong submitter";
    expect(() =>
      completeQueueWriteAction(database, queue, wrong ? "another-request" : request, submitted),
    ).toThrow("control-outcome-unconfirmed");
    expect(submitted).toHaveBeenCalledTimes(wrong ? 0 : 1);
    database.exec("COMMIT");
    expect(values()).toEqual(snapshot);
    return;
  }

  if (boundary === "rolled back action") {
    database.exec(`ROLLBACK TO ${actionName}; RELEASE ${actionName}`);
    database.exec("COMMIT");
    expect(values()).toEqual(snapshot);
    return;
  }

  if (boundary === "released action") database.exec(`RELEASE ${actionName}`);
  const commit = () =>
    database.exec(boundary === "outer release" ? "RELEASE outer_transaction" : "COMMIT");
  expect(commit).toThrow("control-outcome-unconfirmed");
  expect(database.isTransaction).toBe(true);
  database.exec("ROLLBACK");
  expect(values()).toEqual([]);
});

it("rolls back a synchronous queue action that attempts its own parent commit", () => {
  const database = new DatabaseSync(":memory:");
  onTestFinished(() => database.close());
  database.exec("CREATE TABLE changes(value TEXT)");
  beginManagedLedgerWrite(database);
  database.exec("INSERT INTO changes VALUES('parent')");
  expect(() =>
    withQueueWriteAction(database, () => {
      database.exec("INSERT INTO changes VALUES('partial')");
      database.exec("COMMIT");
    }),
  ).toThrow("control-outcome-unconfirmed");
  expect(database.isTransaction).toBe(true);
  database.exec("COMMIT");
  expect(database.prepare("SELECT value FROM changes ORDER BY rowid").all()).toEqual([
    { value: "parent" },
  ]);
});
