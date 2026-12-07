// Grows one Claude Code Project Agent transcript in a disposable sandbox into
// a large, valid JSONL: compactions, tool results, request blobs, Worker
// reports and alternating CLI / SDK ownership segments, all synthetic. The
// sandbox's real bootstrap turn is attached at the end of the same chain.
//
//   node qa/fixtures/session-shapes/claude-long-lead.mjs <sandbox> [--bytes N]
//
// <sandbox> lies under the temporary directory and holds `sprint-fixture.json`
// ({ leadNativeId, dataDir, realTerminalReady, terminatedAt, initialBytes,
// packageVersion }), `workspace/`, `home/.claude/projects/*/<leadNativeId>.jsonl`
// (under 2 MiB) and `sprint-evidence/`. Writes the shape to
// `sprint-evidence/shape.json`. Defaults to 1 GiB.
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const flag = args.indexOf("--bytes");
const target = flag === -1 ? 1024 ** 3 : Number(args.splice(flag, 2)[1]);
if (args.length !== 1 || !Number.isSafeInteger(target) || target < 2 * 1024 ** 2)
  throw new Error("Usage: claude-long-lead.mjs <sandbox> [--bytes N ≥ 2 MiB]");

const root = realpathSync(args[0]);
const inside = (base, file) => {
  const relative = path.relative(base, file);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
};
const bases = [realpathSync(tmpdir()), ...(process.platform === "darwin" ? [realpathSync("/tmp")] : [])];
if (!bases.some((base) => inside(base, root))) throw new Error("The sandbox must be under the temporary directory");

const seed = JSON.parse(readFileSync(path.join(root, "sprint-fixture.json"), "utf8"));
if (!seed.realTerminalReady || !seed.terminatedAt) throw new Error("Stop the terminal first");
if (!inside(root, realpathSync(seed.dataDir))) throw new Error("dataDir is outside the sandbox");
const evidence = realpathSync(path.join(root, "sprint-evidence"));
if (!inside(root, evidence)) throw new Error("sprint-evidence is outside the sandbox");
const evidenceFile = path.join(evidence, "shape.json");
if (lstatSync(evidenceFile, { throwIfNoEntry: false })?.isSymbolicLink())
  throw new Error("shape.json must not be a symbolic link");
if (!/^[a-f0-9-]{36}$/.test(seed.leadNativeId)) throw new Error("Invalid leadNativeId");
const nativeId = seed.leadNativeId;
const workspace = path.join(root, "workspace");
const projects = path.join(root, "home/.claude/projects");
const matches = readdirSync(projects)
  .map((project) => path.join(projects, project, `${nativeId}.jsonl`))
  .filter((file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
if (matches.length !== 1) throw new Error(`Expected one ${nativeId}.jsonl`);
const filename = realpathSync(matches[0]);
if (!inside(root, filename) || statSync(filename).size >= 2 * 1024 ** 2)
  throw new Error("The bootstrap transcript must be in the sandbox and under 2 MiB; do not grow it twice");
const bootstrap = readFileSync(filename, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
if (!bootstrap.length || bootstrap.some((row) => row.sessionId && row.sessionId !== nativeId))
  throw new Error("The bootstrap transcript belongs to another session");

const temporary = `${filename.slice(0, -".jsonl".length)}.synthetic-tmp`;
const out = openSync(temporary, "wx");
const shape = { bytes: 0, maxLineBytes: 0, compactions: 0, toolResults: 0, historicalReports: 0, historicalOwnershipSwitches: 0 };
const pending = [];
let buffered = 0;
const flush = () => {
  if (pending.length) writeSync(out, Buffer.concat(pending));
  pending.length = 0;
  buffered = 0;
};
const put = (row) => {
  const body = Buffer.from(`${JSON.stringify(row)}\n`);
  shape.maxLineBytes = Math.max(shape.maxLineBytes, body.length);
  shape.bytes += body.length;
  shape[row.type] = (shape[row.type] ?? 0) + 1;
  pending.push(body);
  buffered += body.length;
  if (buffered >= 2 * 1024 ** 2) flush();
};

let stamp = Date.parse("2025-10-19T08:00:00Z");
let parent = null;
const repeat = (line) => line.repeat(Math.ceil(65536 / line.length)).slice(0, 65536);
const toolOutput = repeat("synthetic compiler output: unit tests, harmless sample diagnostics, no real project data\n");
const requestBlob = repeat("synthetic API request block, stable shape followed by an idle execution boundary\n");
const chained = (type, entrypoint, fields) => {
  const uuid = randomUUID();
  put({ type, uuid, parentUuid: parent, timestamp: new Date(stamp).toISOString(), sessionId: nativeId, cwd: workspace, isSidechain: false, entrypoint, version: "2.1.332", ...fields });
  parent = uuid;
  return uuid;
};
const user = (content, entrypoint, extra = {}) => chained("user", entrypoint, { message: { role: "user", content }, ...extra });
const assistant = (content, entrypoint, stop = "end_turn") =>
  chained("assistant", entrypoint, {
    message: { id: `msg_${randomUUID().replaceAll("-", "")}`, model: "claude-haiku-5-5", role: "assistant", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 64, output_tokens: 12 } },
  });
const text = (value) => [{ type: "text", text: value }];
const compact = (entrypoint, trigger, label) => {
  const leaf = parent;
  chained("system", entrypoint, { subtype: "compact_boundary", parentUuid: null, logicalParentUuid: leaf, content: "Conversation compacted", compactMetadata: { trigger, preTokens: 141000 } });
  user(`Synthetic retained context ${label}`, entrypoint, { isCompactSummary: true, isVisibleInTranscriptOnly: true });
  shape.compactions++;
};

try {
  // Alternating CLI / SDK segments stand for earlier handovers.
  for (let i = 0; shape.bytes < target; i++) {
    const entrypoint = Math.floor(i / 480) % 2 === 0 ? "cli" : "sdk-cli";
    stamp += 75_000;
    if (i && i % 480 === 0) {
      compact(entrypoint, i % 960 === 0 ? "manual" : "auto", String(i));
      shape.historicalOwnershipSwitches++;
    }
    if (i % 73 === 0) {
      const worker = `worker-${(i % 3) + 1}`;
      user(`[AgentKib report] Worker ${worker}\nSynthetic completed task ${i}.`, entrypoint);
      assistant(text(`Synthetic acknowledgement of ${worker}`), entrypoint);
      shape.historicalReports++;
      continue;
    }
    user(`Synthetic lead task ${i}`, entrypoint);
    const tool = `toolu_${randomUUID().replaceAll("-", "")}`;
    assistant([{ type: "tool_use", id: tool, name: "Bash", input: { command: `printf fixture-${i}` } }], entrypoint, "tool_use");
    user([{ type: "tool_result", tool_use_id: tool, content: toolOutput }], entrypoint);
    put({ type: "api-request-blob", sessionId: nativeId, hash: `qa-fixture-${i}`, data: requestBlob });
    assistant(text(`Synthetic tool result interpreted for item ${i}`), entrypoint);
    shape.toolResults++;
  }
  compact("cli", "manual", "latest retained context");
  user("[AgentKib report] Worker worker-2\nSynthetic final completion report.", "cli");
  assistant(text("SPRINT-LONG-TAIL-VISIBLE"), "cli");
  shape.historicalReports++;
  // The real bootstrap turn continues the synthetic history instead of starting a second root.
  let attached = false;
  for (const row of bootstrap) {
    if (!attached && (row.type === "user" || row.type === "assistant") && row.uuid && !row.parentUuid) {
      row.parentUuid = parent;
      attached = true;
    }
    put(row);
  }
  put({ type: "permission-mode", sessionId: nativeId, cwd: workspace, timestamp: new Date().toISOString(), permissionMode: "default" });
  if (!attached) throw new Error("The bootstrap transcript has no root turn to attach");
  flush();
} finally {
  closeSync(out);
}
renameSync(temporary, filename);
writeFileSync(
  evidenceFile,
  `${JSON.stringify({ ...shape, beforeBytes: Number(seed.initialBytes), afterBytes: statSync(filename).size, bootstrapRows: bootstrap.length }, null, 2)}\n`,
  { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW },
);
console.log(`${filename}: ${statSync(filename).size} bytes, ${shape.compactions} compactions, ${shape.toolResults} tool results`);
