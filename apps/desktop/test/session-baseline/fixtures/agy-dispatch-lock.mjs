import { linkSync, renameSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";

const [file, requestId, fault, target, previous] = process.argv.slice(2);
const database = new DatabaseSync(file);
let witness;
try {
  database.exec("BEGIN IMMEDIATE");
  const readPrepared = database.prepare(
    "SELECT phase, ledger_row_state FROM managed_commands WHERE request_id=?",
  );
  const phases = [readPrepared.get(requestId)];
  process.send({ locked: true });

  // The test thread can now enter SQLite's synchronous wait for this writer.
  await setTimeout(180);
  if (fault === "missing source") database.exec("DROP TABLE managed_session_origins");
  else if (fault === "disappears" || fault === "aliases") {
    renameSync(previous, previous + ".offline");
    if (fault === "aliases") linkSync(target, previous);
  }
  const changeAt = Date.now();
  let sameFile = null;
  if (fault === "intact" || fault === "aliases") {
    const left = statSync(previous, { bigint: true });
    const right = statSync(target, { bigint: true });
    sameFile = left.dev === right.dev && left.ino === right.ino;
  }
  phases.push(readPrepared.get(requestId));
  await setTimeout(160);
  phases.push(readPrepared.get(requestId));
  database.exec("COMMIT");
  witness = { phases, changeAt, sameFile };
} finally {
  database.close();
}
process.send({ witness }, () => process.disconnect());
