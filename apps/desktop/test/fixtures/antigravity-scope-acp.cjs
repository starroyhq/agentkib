const { appendFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { createInterface } = require("node:readline");
const { DatabaseSync } = require("node:sqlite");
const { pathToFileURL } = require("node:url");

const { AK_I1B_ACP_LOG: log, AK_I1B_NATIVE: sessionId, HOME: home } = process.env;
const base = resolve(home, ".gemini", "antigravity-cli");
const configOptions = [
  ["model", "flash"],
  ["thought_level", "high"],
  ["mode", "default"],
].map(([id, value]) => ({
  id,
  type: "select",
  currentValue: value,
  options: [{ value, name: value }],
}));
function observed(method) {
  appendFileSync(log, `${JSON.stringify({ method, pid: process.pid })}\n`);
}
observed("spawn");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  observed(method);
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      respond({
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
        agentCapabilities: { loadSession: true },
      });
      break;
    case "session/new": {
      new DatabaseSync(resolve(base, "conversations", `${sessionId}.db`)).close();
      const db = new DatabaseSync(resolve(base, "conversation_summaries.db"));
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)",
        );
        db.prepare("INSERT INTO conversation_summaries VALUES(?,?)").run(
          sessionId,
          JSON.stringify([pathToFileURL(params.cwd).href]),
        );
      } finally {
        db.close();
      }
      respond({ sessionId, configOptions });
      break;
    }
    case "session/prompt":
      respond({ stopReason: "end_turn" });
      break;
    default:
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unexpected fixture ACP method" } })}\n`,
      );
  }

  function respond(result) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }
});
