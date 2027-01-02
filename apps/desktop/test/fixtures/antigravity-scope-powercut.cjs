const childProcesses = require("node:child_process");
const { writeSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");

// The host runs unchanged. Only its machine-specific launch inputs use the fixture instead
// of inspecting or launching the user's installed Antigravity.
if (process.platform !== "darwin") Object.defineProperty(process, "platform", { value: "darwin" });
const execFile = childProcesses.execFile;
const spawn = childProcesses.spawn;
childProcesses.execFile = function (file, args, ...rest) {
  if (file === "/usr/bin/codesign" && args.at(-1) === process.env.AGENTKIB_ANTIGRAVITY_ACP_BIN)
    return execFile.call(this, "/usr/bin/true", [], ...rest);
  return execFile.call(this, file, args, ...rest);
};
childProcesses.spawn = function (file, args, ...rest) {
  if (
    file === "/bin/ps" &&
    JSON.stringify(args) === JSON.stringify(["-axww", "-o", "pid=", "-o", "ppid=", "-o", "comm="])
  )
    return spawn.call(
      this,
      file,
      ["-p", String(process.pid), "-o", "pid=", "-o", "ppid=", "-o", "comm="],
      ...rest,
    );
  return spawn.call(this, file, args, ...rest);
};

const { AK_I1B_BOUNDARY: boundary, AK_I1B_INDEX: index, AK_I1B_LEDGER: ledger } = process.env;
if (boundary) {
  const realExec = DatabaseSync.prototype.exec;
  const requestId = process.env.AK_I1B_REQUEST;
  const sessionId = process.env.AK_I1B_SESSION;
  const parked = new Int32Array(new SharedArrayBuffer(4));
  let observed = false;

  DatabaseSync.prototype.exec = function (sql) {
    if (observed || sql !== "COMMIT" || !this.isTransaction) return realExec.call(this, sql);
    const db = this.location();
    let state;
    if (
      boundary === "after-ledger-commit" &&
      db === ledger &&
      this.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_session_origins'").get()
    )
      state = this.prepare(`SELECT o.session_id, c.phase, c.settlement_state
        FROM managed_session_origins o JOIN managed_commands c ON c.request_id=o.create_request_id
        WHERE o.create_request_id=? AND o.session_id=? AND o.origin_state='accepted-completed'
          AND c.phase='resolved' AND c.settlement_state='completed'`).get(requestId, sessionId);
    if (boundary !== "after-ledger-commit" && db === index)
      state = this.prepare(`SELECT i.id AS session_id, s.scope, s.evidence, m.registry_generation
        FROM conversation_sessions i JOIN session_scope_registry s ON s.session_id=i.id
        JOIN session_scope_registry_meta m ON m.id=1
        WHERE i.id=? AND s.scope='owned' AND s.evidence='created' AND s.revoked_at IS NULL`).get(
        sessionId,
      );
    if (!state) return realExec.call(this, sql);

    observed = true;
    if (boundary !== "inside-index-transaction") realExec.call(this, sql);
    writeSync(
      2,
      `I1B_BOUNDARY ${JSON.stringify({ boundary, pid: process.pid, inTransaction: this.isTransaction, state })}\n`,
    );
    // Hold the actual transaction window until the parent kills this OS process.
    Atomics.wait(parked, 0, 0);
  };
}
