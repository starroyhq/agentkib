// @vitest-environment node
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  homeSessionGroups,
  homeTaskGroups,
  workStoppedByQuit,
  type HomeSession,
} from "@agentkib/session-catalog";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { devinAcpProcess } from "../../../packages/backend/src/agents/devin/devin-acp-processes";
import { DevinManagedRunner } from "../../../packages/backend/src/agents/devin/devin-managed-runner";
import { DevinQuotaRecovery } from "../../../packages/backend/src/agents/devin/devin-quota-recovery";
import { DevinRoleLogin } from "../../../packages/backend/src/agents/devin/devin-role-login";
import { DEVIN_USAGE_TIMEOUT_MS } from "../../../packages/backend/src/agents/devin/devin-usage";
import * as devinUsage from "../../../packages/backend/src/agents/devin/devin-usage";
import { DevinWorkspaceTrust } from "../../../packages/backend/src/agents/devin/devin-workspace-trust";
import type { DevinSessionProvider } from "../../../packages/backend/src/agents/devin/session-provider";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import { ACP_INLINE_ATTACHMENT_LIMIT } from "../../../packages/backend/src/acp-prompt-attachments";
import { Commands } from "../../../packages/backend/src/commands";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { ConversationReadStates } from "../../../packages/backend/src/conversation-read-state";
import * as runtimeDiagnostics from "../../../packages/backend/src/local-runtime-activity";
import type { LocalRuntimeTraceEvent } from "../../../packages/backend/src/local-runtime-trace";
import {
  acknowledgeDispatchedManagedCommand,
  claimManagedCommand,
  dispatchManagedCommand,
  managedSessionHasUnknownCommands,
  observeManagedCommandResolutions,
  readManagedUsageLimit,
  readUnknownManagedCommands,
} from "../../../packages/backend/src/managed-ledger";
import {
  leadReportReceiptReader,
  LeadReportNotDispatched,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { queuedLeadReportAuthority } from "../../../packages/backend/src/orchestration/queued-lead-report";
import {
  reportFailure,
  type QueuedReportRouting,
} from "../../../packages/backend/src/report-delivery";
import { pendingWorkerRestartLeases } from "../../../packages/backend/src/orchestration-worker-restart-recovery";
import {
  OrchestrationService,
  type LaneHost,
  type WorkerRestartRequest,
} from "../../../packages/backend/src/orchestration-service";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { ConversationEvent } from "../../../packages/backend/src/session-events";
import { SessionSentAttachments } from "../../../packages/backend/src/session-sent-attachments";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";
import { AUTO_CONTINUE_TEXT } from "../../../packages/backend/src/usage-limit";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import {
  readWorkerReportMessageIds,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";
import { reserveColdWorkerRestart } from "./fixtures/worker-restart-lease";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Event = { sessionId: string; type: string; payload: Record<string, unknown> };

// What Devin's service answers when a quota runs out, as `devin -p` prints it (3000.12.59).
const DAILY_QUOTA =
  "Your daily usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.";
const WEEKLY_QUOTA =
  "Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.";

/** A whole minute, as `/usage` prints times; `ms` from now at the least. */
const minuteAfter = (ms: number) => Math.ceil((Date.now() + ms) / 60_000) * 60_000;
/** `/usage`'s line for a window, the time in UTC as Devin prints it (`%b %-d, %-I:%M %p`). */
function usageLine(label: string, used: number, resetsAt: number) {
  const at = new Date(resetsAt);
  const month = at.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const hour = at.getUTCHours() % 12 || 12;
  const minute = String(at.getUTCMinutes()).padStart(2, "0");
  const meridiem = at.getUTCHours() < 12 ? "AM" : "PM";
  return ` ${label}  ■■■■■■■■  ${used}% used  · resets ${month} ${at.getUTCDate()}, ${hour}:${minute} ${meridiem} (UTC+0)\n`;
}

/**
 * A Devin session in a registered workspace, run by a stand-in `devin` on PATH: its ACP turn
 * waits, answers or fails as the files beside it say and logs its prompt, the session it loads
 * and the model and permission mode set on it (as AgentKib names the mode); its interactive REPL
 * answers `/usage` with the panel in `usage-panel`, or says it has no data.
 */
function fixture(
  userDelegationPaused?: (sessionId: string) => boolean,
  {
    sessionGone,
    catalogChanged,
    observeEvent,
    serialLeadReports,
    usageLeadAuthority,
  }: {
    sessionGone?: (sessionId: string) => Promise<void>;
    catalogChanged?: () => void;
    observeEvent?: (event: Event) => void;
    serialLeadReports?: () => OrchestrationService["serialLeadReports"] | undefined;
    usageLeadAuthority?: OrchestrationService["usageLeadAuthority"];
  } = {},
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-devin-web-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"),
    bin = path.join(root, "bin");
  mkdirSync(workspace);
  mkdirSync(bin);
  const executable = path.join(bin, "devin");
  writeFileSync(
    executable,
    `#!/bin/sh
dir="\${0%/*}"
if [ "$1" = "--version" ]; then
  echo probe >> "$dir/version.log"
  if [ -f "$dir/version" ]; then cat "$dir/version"; else echo "devin 3000.14.30833 (a165b2eb0a68)"; fi
  if [ -f "$dir/version-warning" ]; then cat "$dir/version-warning" >&2; fi
  exit 0
fi
if [ "$1" = "auth" ]; then
  echo probe >> "$dir/auth.log"
  if [ -f "$dir/logged-out" ]; then echo "Not logged in."; exit 1; fi
  if [ -f "$dir/account-name" ]; then printf 'Logged in as %s\n' "$(cat "$dir/account-name")"
  else echo "Logged in as tester"; fi
  exit 0
fi
if [ "$1" = "models" ]; then echo probe >> "$dir/catalog.log"; cat "$dir/models.json"; exit; fi
if [ "$1" = "acp" ]; then
  if [ "$2" = "--help" ]; then echo "--process-model in-process"; exit 0; fi
  echo "$*" >> "$dir/acp-argv.log"
  exec "${process.execPath}" "$dir/acp.cjs"
fi
if [ $# -eq 0 ]; then echo start >> "$dir/usage.log"; exec "${process.execPath}" "$dir/repl.mjs"; fi
while [ $# -gt 0 ]; do
  if [ "$1" = "--prompt-file" ]; then cat "$2" >> "$dir/prompts.log"; echo >> "$dir/prompts.log"; shift; fi
  if [ "$1" = "--model" ]; then echo "$2" >> "$dir/models.log"; shift; fi
  if [ "$1" = "--permission-mode" ]; then echo "$2" >> "$dir/permissions.log"; shift; fi
  if [ "$1" = "-r" ]; then echo "$2" >> "$dir/resume.log"; shift; fi
  shift
done
attempt=0
while [ -f "$dir/hold-turn" ]; do
  [ "$attempt" -lt 1200 ] && kill -0 "$PPID" 2>/dev/null || exit 124
  sleep 0.05
  attempt=$((attempt + 1))
done
[ -f "$dir/turn-sleep" ] && sleep "$(cat "$dir/turn-sleep")"
[ -f "$dir/turn-stderr" ] && cat "$dir/turn-stderr" >&2
exit "$(cat "$dir/turn-code" 2>/dev/null || echo 0)"
`,
  );
  chmodSync(executable, 0o755);
  writeFileSync(
    path.join(bin, "acp.cjs"),
    `const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const dir = ${JSON.stringify(bin)};
const file = (name) => path.join(dir, name);
const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8") : null);
const append = (name, line) => fs.appendFileSync(file(name), line + "\\n");
// Devin keeps a session's options between processes.
const saved = () => JSON.parse(read("acp-sessions.json") ?? "{}");
const names = { ask: "auto", bypass: "dangerous" };
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let pending = null;
const options = (id) => {
  const declared = JSON.parse(read("declared-options") ?? "null");
  const value = { mode: "accept-edits", model: "swe-2-high", ...(declared ? { thought_level: "high" } : {}), ...saved()[id] };
  return Object.entries(value).map(([key, currentValue]) => ({ id: key, type: "select", currentValue, options: (declared?.[key] ?? []).map(value => ({ value, name: value })) }));
};
function finish(result) {
  if (!pending) return;
  const id = pending; pending = null;
  send({ jsonrpc: "2.0", id, ...result });
}
async function turn() {
  const requestId = pending;
  while (pending === requestId && fs.existsSync(file("hold-turn")))
    await delay(50, undefined, { ref: false });
  const wait = Number(read("turn-sleep") ?? 0);
  if (wait) await delay(wait * 1000, undefined, { ref: false });
  if (pending !== requestId) return;
  const stderr = read("turn-stderr") ?? "", code = Number(read("turn-code") ?? 0);
  if (stderr || code) finish({ error: { code: -32603, message: stderr || "failed" } });
  else finish({ result: { stopReason: "end_turn" } });
}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === undefined) return id === "devin-approval" ? void turn() : undefined;
  if (method === "initialize") {
    append("initialize.log", "initialize");
    const promptCapabilities = JSON.parse(read("prompt-capabilities") ?? "null");
    return send({ jsonrpc: "2.0", id, result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, ...(promptCapabilities && { promptCapabilities }),
        ...(read("delete-capability") && { sessionCapabilities: { delete: {} } }) },
    } });
  }
  if (method === "session/delete" || method === "_cognition.ai/session/rename") {
    append("management.log", JSON.stringify({ method, params }));
    const mode = read("management-result");
    if (mode === "unsupported" || mode === "locked") return send({ jsonrpc: "2.0", id, error: {
      code: mode === "unsupported" ? -32601 : -32603,
      message: mode === "unsupported" ? "Method not found" : "This session is open in another client; close it there first",
    } });
    if (mode === "lost-before-write") return process.exit(0);
    if (mode === "wait" || mode === "wait-after-reply") {
      const gate = require("node:net").connect(Number(read("management-gate")), "127.0.0.1");
      gate.once("end", () => process.exit(0));
      if (mode === "wait-after-reply") {
        gate.once("connect", () => gate.write(String(process.pid)));
        gate.once("data", () => send({ jsonrpc: "2.0", id, result: {} }));
      }
      gate.resume();
      return;
    }
    const db = new (require("node:sqlite").DatabaseSync)(path.join(process.env.DEVIN_SESSIONS_DIR, "cli", "sessions.db"));
    if (method === "session/delete") db.prepare("DELETE FROM sessions WHERE id=?").run(params.sessionId);
    else db.prepare("UPDATE sessions SET title=? WHERE id=?").run(params.title, params.sessionId);
    db.close();
    if (mode === "lost-response") return process.exit(0);
    if (mode === "reply-error") return send({ jsonrpc: "2.0", id, error: { code: -32603, message: "failed to wrap response" } });
    return send({ jsonrpc: "2.0", id, result: {} });
  }
  if ((method === "session/new" || method === "session/load") && read("refuse-attach")) {
    return send({ jsonrpc: "2.0", id, error: { code: -32603, message: read("refuse-attach") } });
  }
  if (method === "session/new") return send({ jsonrpc: "2.0", id, result: { sessionId: read("new-session-id") ?? "new-otter", configOptions: options("") } });
  if (method === "session/load") { append("resume.log", params.sessionId); return send({ jsonrpc: "2.0", id, result: { configOptions: options(params.sessionId) } }); }
  if (method === "session/set_config_option") {
    const confirmation = read("mode-confirmation");
    if (params.configId === "model" && confirmation === "stale") {
      const all = saved();
      all[params.sessionId] = { model: params.value, mode: "bypass" };
      fs.writeFileSync(file("acp-sessions.json"), JSON.stringify(all));
      return send({ jsonrpc: "2.0", id, result: {} });
    }
    if (params.configId === "mode") {
      if (confirmation === "missing" || confirmation === "stale")
        return send({ jsonrpc: "2.0", id, result: {} });
      if (confirmation === "mismatch")
        return send({ jsonrpc: "2.0", id, result: { configOptions: options(params.sessionId) } });
      if (confirmation === "rejected")
        return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } });
    }
    const choices = options(params.sessionId).find(option => option.id === params.configId)?.options;
    if (choices?.length && !choices.some(choice => choice.value === params.value))
      return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } });
    const all = saved(); all[params.sessionId] = { ...all[params.sessionId], [params.configId]: params.value };
    fs.writeFileSync(file("acp-sessions.json"), JSON.stringify(all));
    if (params.configId === "model") append("models.log", params.value);
    if (params.configId === "thought_level") append("efforts.log", params.value);
    if (params.configId === "mode") append("permissions.log", names[params.value] ?? params.value);
    return send({ jsonrpc: "2.0", id, result: { configOptions: options(params.sessionId) } });
  }
  if (method === "session/cancel") return finish({ result: { stopReason: "cancelled" } });
  if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((block) => block.text ?? "").join("");
    append("prompt-blocks.log", JSON.stringify(params.prompt));
    append("prompts.log", text);
    if (read("echo-user-prompts")) {
      const messageId = require("node:crypto").randomUUID();
      append("echoed-prompts.log", JSON.stringify({ messageId, text }));
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: params.sessionId, update: {
          sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text },
        },
      } });
    }
    pending = id;
    if (read("turn-approval")) return send({ jsonrpc: "2.0", id: "devin-approval", method: "session/request_permission", params: {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: "read-notes", title: "Read notes", kind: "read",
        rawInput: { path: path.join(${JSON.stringify(workspace)}, "notes.md") },
      },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    } });
    return void turn();
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
`,
  );
  writeFileSync(
    path.join(bin, "repl.mjs"),
    `import { existsSync, readFileSync, watchFile, unwatchFile } from "node:fs";
import { createInterface } from "node:readline";
const panel = ${JSON.stringify(path.join(bin, "usage-panel"))};
const hold = ${JSON.stringify(path.join(bin, "hold-usage"))};
const answer = () =>
  process.stdout.write(existsSync(panel) ? readFileSync(panel, "utf8") : " No quota data available.\\n");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write("\\u001b]7501;state=idle:app=devin\\u001b\\\\");
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (command) => {
  if (command !== "/usage") return;
  if (!existsSync(hold)) return answer();
  watchFile(hold, { interval: 25 }, (stat) => {
    if (stat.nlink) return;
    unwatchFile(hold);
    answer();
  });
});
process.on("SIGHUP", () => process.exit(0));
`,
  );
  const turn = ({ sleep = 0, stderr = "", code = 0, hold = false } = {}) => {
    writeFileSync(path.join(bin, "turn-sleep"), String(sleep));
    writeFileSync(path.join(bin, "turn-stderr"), stderr);
    writeFileSync(path.join(bin, "turn-code"), String(code));
    if (hold) writeFileSync(path.join(bin, "hold-turn"), "");
    else rmSync(path.join(bin, "hold-turn"), { force: true });
  };
  const usage = (...lines: string[]) =>
    writeFileSync(path.join(bin, "usage-panel"), ` Usage\n${lines.join("")}\n`);
  const models = (families: unknown[]) =>
    writeFileSync(path.join(bin, "models.json"), JSON.stringify({ families }));
  const log = (name: string) =>
    existsSync(path.join(bin, name)) ? readFileSync(path.join(bin, name), "utf8") : "";
  const store = new BackendStore(path.join(root, "agentkib.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Fixture",
    "healthy",
    "2026-11-16T00:00:00Z",
  );
  const native: NativeSession = {
    native_ref: "brisk-otter",
    agent: "devin",
    title: "Fix the build",
    origin: "interactive",
    created_at: "2026-11-16T00:00:00.000Z",
    updated_at: "2026-11-16T00:00:00.000Z",
    message_count: null,
    git_branch: null,
    archived: false,
    sidechain: false,
    availability: "readable",
  };
  store.sessions.sync("workspace", "devin", [native]);
  const id = store.sessions.id("devin", native.native_ref);
  const environment = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: path.join(root, "codex"),
    DEVIN_SESSIONS_DIR: path.join(root, "devin"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    PATH: `${bin}:/usr/bin:/bin`,
  };
  const commands = new Commands();
  cleanups.push(() => commands.close());
  const readers = new SessionReaders(store.sessions, commands, environment, { profiles: () => [] });
  cleanups.push(() => readers.close());
  vi.spyOn(readers, "resolve").mockResolvedValue({
    summary: store.sessions.get(id)!,
    native,
    workspace,
  });
  // What Devin stored for the session: the prompt, and the answer that ended its turn.
  const history: ConversationEvent[] = [
    { id: "devin-m1", kind: "user-message", turn_id: "devin-m1", content: "Hello" },
    {
      id: "devin-m2",
      kind: "agent-message",
      turn_id: "devin-m1",
      message_phase: "final_answer",
      content: "Done.",
    },
  ].map((event) => ({
    timestamp: null,
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    attachment_count: 0,
    truncated: false,
    ...(event as Partial<ConversationEvent>),
  })) as ConversationEvent[];
  vi.spyOn(readers, "eventsForNative").mockResolvedValue({
    events: history,
    next_cursor: null,
    warnings: [],
  });
  const events: Event[] = [];
  const open = () => {
    const web = new WebReadRequests(
      store,
      readers,
      root,
      () => 0n,
      environment,
      (sessionId, type, payload) => {
        const event = { sessionId, type, payload };
        events.push(event);
        observeEvent?.(event);
      },
      undefined,
      undefined,
      catalogChanged,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        checkDeferredCodexSend: () => "revoked",
        deferredCodexSendResult: () => undefined,
        userDelegationPaused,
        serialLeadReports,
        usageLeadAuthority,
      },
      undefined,
      undefined,
      sessionGone,
    );
    cleanups.push(() => web.closeAsync());
    return web;
  };
  const f = {
    root,
    id,
    workspace,
    environment,
    store,
    readers,
    history,
    events,
    turn,
    trustMarker: path.join(environment.XDG_DATA_HOME, "devin", "cli", "trusted_workspaces.json"),
    version: (value: string) => {
      writeFileSync(path.join(bin, "version"), value);
      // A changed installed build invalidates the version proof.
      chmodSync(executable, 0o711);
    },
    requireApproval: () => writeFileSync(path.join(bin, "turn-approval"), "1"),
    echoUserPrompts: () => writeFileSync(path.join(bin, "echo-user-prompts"), "1"),
    holdUsage: () => writeFileSync(path.join(bin, "hold-usage"), ""),
    releaseUsage: () => rmSync(path.join(bin, "hold-usage"), { force: true }),
    accountName: (name: string) => writeFileSync(path.join(bin, "account-name"), name),
    usage,
    models,
    log,
    promptCapabilities: (value: Record<string, boolean> | null) =>
      writeFileSync(path.join(bin, "prompt-capabilities"), JSON.stringify(value)),
    attachment: (name: string, mime: string, bytes: Buffer) => {
      const dir = path.join(root, "attachments");
      const id = randomUUID();
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, id), bytes);
      return {
        type: "acpAttachment",
        id,
        name,
        mime,
        size: bytes.length,
        version: createHash("sha256").update(bytes).digest("hex"),
      };
    },
    web: open(),
    /** AgentKib quits and starts again on the same data. */
    async restart() {
      await f.web.closeAsync();
      f.web = open();
    },
    live: () =>
      f.web.request({ operation: "live", sessionId: id, experimentalEnabled: true }) as Promise<
        Record<string, unknown> & { usageLimit?: Record<string, unknown> | null }
      >,
    async row() {
      return (
        (await f.web.request({ operation: "catalog" })) as {
          sessions: Array<HomeSession & { continuation?: Record<string, unknown> }>;
        }
      ).sessions.find((session) => session.id === id)!;
    },
    async control(operation: string, extra: Record<string, unknown> = {}) {
      const state = await f.live();
      return f.web.managedControl({
        operation,
        sessionId: id,
        requestId: randomUUID(),
        deviceId: "phone",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        ...extra,
      }) as Promise<Record<string, unknown>>;
    },
    send: (text: string) => f.control("send", { text }),
    async features() {
      return (
        (await f.web.managedQuery({
          operation: "capabilities",
          sessionId: id,
          experimentalEnabled: true,
        })) as { features: Record<string, { available: boolean; reason?: string }> }
      ).features;
    },
    async ended() {
      for (let attempt = 0; attempt < 200; attempt++) {
        const state = await f.live();
        if (state.sendEnabled === true) return state;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("the turn did not end");
    },
  };
  return f;
}

function managementFixture(
  sessionGone?: (sessionId: string) => Promise<void>,
  catalogChanged?: () => void,
) {
  const f = fixture(undefined, { sessionGone, catalogChanged });
  f.version("devin 3000.16.11");
  const sessionHome = path.join(f.environment.DEVIN_SESSIONS_DIR, "cli");
  mkdirSync(sessionHome, { recursive: true });
  const db = new DatabaseSync(path.join(sessionHome, "sessions.db"));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, title TEXT,
    created_at TEXT, last_activity_at TEXT, hidden INTEGER, main_chain_id INTEGER);
    CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, parent_node_id INTEGER, chat_message TEXT, metadata TEXT);`);
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, 0, 1)").run(
    "brisk-otter",
    f.workspace,
    "Fix the build",
    "2026-11-16T00:00:00Z",
    "2026-11-16T00:00:00Z",
  );
  db.close();
  const mode = (name: string, value: string) =>
    writeFileSync(path.join(f.root, "bin", name), value);
  const holdManagement = async (result = "wait") => {
    const server = createServer();
    const dispatched = once(server, "connection").then(([socket]) => socket as Socket);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    mode("management-gate", String((server.address() as { port: number }).port));
    mode("management-result", result);
    return { dispatched, close: () => server.close() };
  };
  return { ...f, mode, holdManagement };
}

describe.runIf(process.platform !== "win32")("Devin native session management", () => {
  it("disables management for an explicitly selected file store even if SQLite still exists", async () => {
    const f = managementFixture();
    Object.assign(f.environment, { DEVIN_SESSION_STORE: "files" });
    expect((await f.features()).rename).toEqual({
      available: false,
      reason: "session-unavailable",
    });
    expect(await f.control("rename", { name: "Do not target the old store" })).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "session-unavailable",
    });
    expect(f.log("management.log")).toBe("");
  });

  it("returns a local resume command without starting ACP or probing login", async () => {
    const f = fixture();
    expect(await f.web.request({ operation: "resume-command", sessionId: f.id })).toMatchObject({
      available: true,
      shell: "posix",
      runOn: "host",
      command: expect.stringContaining("--resume 'brisk-otter'"),
    });
    for (const log of ["acp-argv.log", "version.log", "auth.log"]) expect(f.log(log)).toBe("");
  });
  it("declares rename per session, requires native delete capability, and caches method-not-found", async () => {
    const f = managementFixture();
    expect(await f.features()).toMatchObject({
      rename: { available: true },
      delete: { available: false, reason: "unsupported-operation" },
    });
    f.mode("management-result", "unsupported");
    expect(await f.control("rename", { name: "Renamed" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-operation",
    });
    expect((await f.features()).rename).toEqual({
      available: false,
      reason: "unsupported-operation",
    });
    expect(f.log("management.log").trim().split("\n")).toHaveLength(1);
    expect(f.log("resume.log")).toBe("");
  });

  it("reconciles a lost native reply by reading the session store without sending again", async () => {
    const f = managementFixture();
    f.mode("delete-capability", "1");
    f.mode("management-result", "lost-response");
    expect((await f.features()).delete).toEqual({ available: true });
    expect(await f.control("rename", { name: "Renamed" })).toMatchObject({
      accepted: true,
      completed: true,
    });
    expect(f.store.sessions.get(f.id)?.title).toBe("Renamed");
    const live = await f.live();
    f.store.sql.run("INSERT INTO conversation_pins(session_id) VALUES(?)", f.id);
    const deleteRequest = {
      operation: "delete",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "phone",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
    };
    const deleted = await f.web.managedDelete(deleteRequest);
    expect(deleted).toMatchObject({ accepted: true, completed: true, deleted: true });
    expect(await f.web.managedDelete(deleteRequest)).toEqual(deleted);
    expect(f.store.sessions.get(f.id)).toBeNull();
    expect(
      f.store.sql.rows("SELECT session_id FROM conversation_pins WHERE session_id=?", f.id),
    ).toEqual([]);
    expect(
      f
        .log("management.log")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        method: "_cognition.ai/session/rename",
        params: { sessionId: "brisk-otter", title: "Renamed" },
      },
      { method: "session/delete", params: { sessionId: "brisk-otter" } },
    ]);
    expect(f.log("resume.log")).toBe("");
  });

  it("gives a definitive refusal when ACP sees a competing owner", async () => {
    const f = managementFixture();
    f.mode("management-result", "locked");
    expect(await f.control("rename", { name: "Renamed" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-open-elsewhere",
    });
    expect(f.store.sessions.get(f.id)?.title).toBe("Fix the build");
  });

  it("reconciles a late delete from the original store and cleans up the original assignment", async () => {
    const sessionGone = vi.fn(async (_id: string) => {});
    const f = managementFixture(sessionGone);
    f.mode("delete-capability", "1");
    f.mode("management-result", "lost-response");
    const { runtimeBootId, revision } = await f.live();
    const request = {
      operation: "delete",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "phone",
      runtimeBootId,
      expectedRevision: revision,
      experimentalEnabled: true,
    };
    f.store.sql.run("INSERT INTO conversation_pins(session_id) VALUES(?)", f.id);
    const read = f.readers.devinManagementSnapshot.bind(f.readers);
    let readAfterDeletion = 0;
    vi.spyOn(f.readers, "devinManagementSnapshot").mockImplementation(async (...args) => {
      const snapshot = await read(...args);
      if (snapshot?.state !== "absent") return snapshot;
      readAfterDeletion++;
      if (readAfterDeletion === 1) return null;
      if (readAfterDeletion === 2) return { ...snapshot, source: "replacement-store" };
      return snapshot;
    });
    const receipt = (deviceId = request.deviceId) => {
      const recorded = readControlReceipt(f.root, { requestId: request.requestId, deviceId });
      return f.web.sessionProviders.reconcileReceipt(recorded, deviceId);
    };
    expect(await f.web.managedDelete(request)).toMatchObject({ controlOutcome: "unknown" });
    expect(await receipt("other-phone")).toMatchObject({ found: false });
    expect(await receipt()).toMatchObject({ status: "unknown" });
    const replacementWorkspace = path.join(f.root, "replacement-workspace");
    mkdirSync(replacementWorkspace);
    f.store.sql.run(
      "UPDATE workspaces SET canonical_path=? WHERE id='workspace'",
      replacementWorkspace,
    );
    expect(await receipt()).toMatchObject({ status: "unknown" });
    f.store.sql.run("UPDATE workspaces SET canonical_path=? WHERE id='workspace'", f.workspace);
    expect(sessionGone).not.toHaveBeenCalled();
    expect(f.store.sessions.get(f.id)).not.toBeNull();
    const reconciled = await receipt();
    expect(reconciled).toMatchObject({
      status: "accepted",
      completionObserved: true,
      ack: { accepted: true, completed: true, deleted: true },
    });
    expect(await receipt()).toEqual(reconciled);
    expect(sessionGone).toHaveBeenCalledExactlyOnceWith(f.id);
    expect(f.store.sessions.get(f.id)).toBeNull();
    expect(
      f.store.sql.rows("SELECT session_id FROM conversation_pins WHERE session_id=?", f.id),
    ).toEqual([]);
    expect(f.log("management.log").trim().split("\n")).toHaveLength(1);
  });

  it("checks the native store when ACP reports an error that can follow a write", async () => {
    const f = managementFixture();
    f.mode("management-result", "reply-error");
    expect(await f.control("rename", { name: "Stored before the error" })).toMatchObject({
      accepted: true,
      completed: true,
    });
    expect(f.store.sessions.get(f.id)?.title).toBe("Stored before the error");
  });

  it("releases a delete whose writer exited and whose original session is still present", async () => {
    const sessionGone = vi.fn(async (_id: string) => {});
    const f = managementFixture(sessionGone);
    f.mode("delete-capability", "1");
    f.mode("management-result", "lost-before-write");
    const live = await f.live();
    const request = {
      operation: "delete",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "phone",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
    };
    expect(await f.web.managedDelete(request)).toMatchObject({ controlOutcome: "unknown" });
    expect(managedSessionHasUnknownCommands(f.root, f.id)).toBe(false);
    expect(
      readControlReceipt(f.root, { requestId: request.requestId, deviceId: request.deviceId }),
    ).toMatchObject({
      status: "unknown",
      ack: { controlOutcome: "unknown", reason: "control-outcome-unconfirmed" },
    });
    expect(await f.web.managedDelete(request)).toMatchObject({ controlOutcome: "unknown" });
    expect(f.log("management.log").trim().split("\n")).toHaveLength(1);
    expect(sessionGone).not.toHaveBeenCalled();
    expect(f.store.sessions.get(f.id)?.title).toBe("Fix the build");
    expect(await f.send("New message after uncertain deletion")).toMatchObject({ accepted: true });
    const next = await f.ended();
    f.mode("management-result", "lost-response");
    expect(
      await f.web.managedDelete({
        ...request,
        requestId: randomUUID(),
        expectedRevision: next.revision,
      }),
    ).toMatchObject({ accepted: true, deleted: true });
    expect(f.log("management.log").trim().split("\n")).toHaveLength(2);
  });

  it("releases an unconfirmed rename and refreshes the catalog when the original title remains", async () => {
    const catalogChanged = vi.fn();
    const f = managementFixture(undefined, catalogChanged);
    f.mode("management-result", "lost-before-write");
    const requestId = randomUUID();
    expect(await f.control("rename", { requestId, name: "Not written" })).toMatchObject({
      controlOutcome: "unknown",
    });
    expect(managedSessionHasUnknownCommands(f.root, f.id)).toBe(false);
    expect(f.store.sessions.get(f.id)?.title).toBe("Fix the build");
    expect(catalogChanged).toHaveBeenCalledTimes(1);
    expect(readControlReceipt(f.root, { requestId, deviceId: "phone" })).toMatchObject({
      status: "unknown",
      ack: { controlOutcome: "unknown" },
    });
  });

  it("keeps the durable fence until its writer actually exits, then releases it without a receipt read", async () => {
    const f = managementFixture();
    const gate = await f.holdManagement("wait-after-reply");
    const shutdown = AntigravityAcp.prototype.shutdown;
    let pid: number | undefined;
    vi.spyOn(AntigravityAcp.prototype, "shutdown").mockImplementation(
      function (this: AntigravityAcp) {
        if (pid === undefined || this.childPid !== pid) shutdown.call(this);
      },
    );
    const requestId = randomUUID();
    const rename = f.control("rename", { requestId, name: "Observed after exit" });
    const connection = await Promise.race([
      gate.dispatched,
      rename.then(() => {
        throw new Error("Management settled before dispatch");
      }),
    ]);
    const [writer] = await once(connection, "data");
    pid = Number(writer);
    const child = devinAcpProcess(pid)!;
    const wait = vi.spyOn(child, "waitForExit").mockResolvedValue(false);
    const released = Promise.withResolvers<void>();
    const unsubscribe = observeManagedCommandResolutions(f.root, (id) => {
      if (id === requestId) released.resolve();
    });
    try {
      connection.write("reply");
      expect(await rename).toMatchObject({ controlOutcome: "unknown" });
      expect(child.isAlive()).toBe(true);
      expect(managedSessionHasUnknownCommands(f.root, f.id)).toBe(true);
      await expect(f.send("Blocked by the writer")).rejects.toThrow("control-outcome-unconfirmed");
      await expect(f.control("rename", { name: "Also blocked" })).resolves.toMatchObject({
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
      expect(f.log("prompts.log")).not.toContain("Blocked by the writer");
      wait.mockRestore();
      connection.end();
      await released.promise;
      expect(managedSessionHasUnknownCommands(f.root, f.id)).toBe(false);
      expect((await f.features()).rename).toEqual({ available: true });
      expect(f.log("management.log").trim().split("\n")).toHaveLength(1);
    } finally {
      unsubscribe();
      wait.mockRestore();
      connection.end();
      gate.close();
    }
  });

  it("can settle an unreadable result on the next control without the original device checking", async () => {
    const f = managementFixture();
    f.mode("management-result", "lost-before-write");
    const read = f.readers.devinManagementSnapshot.bind(f.readers);
    let reads = 0;
    vi.spyOn(f.readers, "devinManagementSnapshot").mockImplementation((...args) =>
      ++reads === 3 ? Promise.resolve(null) : read(...args),
    );
    expect(await f.control("rename", { name: "Not written" })).toMatchObject({
      controlOutcome: "unknown",
    });
    expect(managedSessionHasUnknownCommands(f.root, f.id)).toBe(true);
    expect(await f.control("settings", { deviceId: "other-phone", model: "opus" })).toMatchObject({
      accepted: true,
    });
    expect(managedSessionHasUnknownCommands(f.root, f.id)).toBe(false);
    expect(f.log("management.log").trim().split("\n")).toHaveLength(1);
  });

  it("releases only prior-boot Devin management, send and settings fences on initialization", async () => {
    const f = fixture();
    const { runtimeBootId } = await f.live();
    const pending = [
      ["rename", "devin-print", true],
      ["delete", "devin-print", true],
      ["send", "devin-print", true],
      ["settings", "devin-print", true],
      ["worker-restart", "devin-print", false],
      ["send", "codex-managed", false],
      ["delete", "claude-managed", false],
    ] as const;
    const deviceId = "phone";
    const seeded = pending.map(([operation, executionMode, recovered]) => {
      const requestId = randomUUID();
      const sessionId = recovered ? f.id : randomUUID();
      claimManagedCommand(f.root, requestId, sessionId, requestId, deviceId, {
        operation,
        executionMode,
        runtimeBootId,
        workspaceId: "workspace",
      });
      dispatchManagedCommand(f.root, requestId);
      return { requestId, sessionId, recovered };
    });
    await f.restart();
    expect((await f.live()).runtimeBootId).not.toBe(runtimeBootId);
    for (const { requestId, sessionId, recovered } of seeded) {
      expect(managedSessionHasUnknownCommands(f.root, sessionId)).toBe(!recovered);
      expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
        status: "unknown",
        ack: recovered
          ? { controlOutcome: "unknown", reason: "control-outcome-unconfirmed" }
          : null,
      });
    }
    expect(f.log("management.log")).toBe("");
    expect(f.log("prompts.log")).toBe("");
    expect(await f.send("New message after provider restart")).toMatchObject({ accepted: true });
  });

  it("disables both management operations while queue work is pending", async () => {
    const f = managementFixture();
    f.mode("delete-capability", "1");
    await f.control("queue-pause");
    await f.control("queue-add", { text: "This is queued" });
    expect(await f.features()).toMatchObject({
      rename: { available: false, reason: "session-busy" },
      delete: { available: false, reason: "session-busy" },
    });
    expect(await f.control("rename", { name: "Blocked" })).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "session-busy",
    });
    expect(f.log("management.log")).toBe("");
  });

  it("does not start management during a send", async () => {
    const f = managementFixture();
    f.requireApproval();
    await f.send("Keep this turn running");
    await expect(f.control("rename", { name: "Blocked" })).resolves.toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "session-busy",
    });
    expect(f.log("management.log")).toBe("");
  });

  it("does not start a send during management", async () => {
    const f = managementFixture();
    const gate = await f.holdManagement();
    const rename = f.control("rename", { name: "Waiting" });
    try {
      const connection = await Promise.race([
        gate.dispatched,
        rename.then(() => {
          throw new Error("Management settled before its dispatch signal");
        }),
      ]);
      try {
        expect(await f.send("Do not start this turn")).toMatchObject({
          controlOutcome: "not-dispatched",
          reason: "session-busy",
        });
        expect(f.log("prompts.log")).not.toContain("Do not start this turn");
      } finally {
        connection.end();
      }
      expect(await rename).toMatchObject({ controlOutcome: "unknown" });
    } finally {
      gate.close();
    }
  });
});

it("blocks disabled Devin at registered runtime and scheduler entry points", async () => {
  const f = fixture();
  f.environment.AGENTKIB_DISABLED_SESSION_PROVIDERS = "devin";
  await f.restart();
  await expect(f.live()).rejects.toThrow("unsupported-session-provider");
  await expect(f.web.managedControl({ operation: "send", sessionId: f.id })).rejects.toThrow(
    "unsupported-session-provider",
  );
  await expect(f.web.serialScheduleList()).resolves.toEqual([]);
  await expect(
    Promise.resolve(f.web.devinSessionProvider().projectAgentRefusal(f.id)),
  ).resolves.toBe("session-unavailable");
  expect(f.log("auth.log")).toBe("");
  expect(f.log("initialize.log")).toBe("");
  expect(f.log("prompts.log")).toBe("");
});

it.runIf(process.platform !== "win32")(
  "reports an indexed but logged-out Devin session without spawning ACP",
  async () => {
    const f = fixture();
    writeFileSync(path.join(f.root, "bin", "logged-out"), "");
    const provider = f.web.devinSessionProvider() as DevinSessionProvider;
    await expect(
      Promise.all([provider.projectAgentRefusal(f.id), provider.projectAgentRefusal(f.id)]),
    ).resolves.toEqual(["devin-login-required", "devin-login-required"]);
    expect(readFileSync(path.join(f.root, "bin", "auth.log"), "utf8")).toBe("probe\n");
    expect(existsSync(path.join(f.root, "bin", "initialize.log"))).toBe(false);
  },
);

async function runTurn(f: ReturnType<typeof fixture>, send: () => Promise<unknown>) {
  const ended = Promise.withResolvers<void>();
  f.web.observeLanes({ waiting: () => {}, turnEnded: () => ended.resolve() });
  expect(await send()).toMatchObject({ accepted: true });
  await ended.promise;
}

function offerSwe21(f: ReturnType<typeof fixture>, extra = "swe-2-1-priority") {
  f.models([
    {
      slug: "swe-2.1",
      family_uid: "swe-2-1",
      variants: [extra, "swe-2-1-medium", "swe-2-1-max"].map((model_uid) => ({ model_uid })),
    },
  ]);
  writeFileSync(
    path.join(f.root, "bin", "declared-options"),
    JSON.stringify({
      model: ["swe-2-high", extra, "swe-2-1-medium"],
      thought_level: ["medium", "high", "max"],
    }),
  );
}

describe.runIf(process.platform !== "win32")("Devin sessions run by AgentKib", () => {
  it("keeps the running turn visible when a cold live read resolves after dispatch", async () => {
    const f = fixture();
    const session = await f.readers.resolve(f.id);
    const delayed = Promise.withResolvers<typeof session>();
    vi.mocked(f.readers.resolve).mockReturnValueOnce(delayed.promise);
    const lateRead = f.live();
    f.turn({ hold: true });
    try {
      expect(await f.send("Start the turn")).toMatchObject({ accepted: true });
      const running = await f.live();
      expect(running).toMatchObject({ status: "running", turnId: expect.any(String) });
      delayed.resolve(session);
      const expected = { status: "running", turnId: running.turnId, revision: running.revision };
      expect(await lateRead).toMatchObject(expected);
      expect(await f.live()).toMatchObject(expected);
    } finally {
      delayed.resolve(session);
      f.turn();
    }
  });

  it("does not launch or dispatch a Devin build that is too old for ACP login", async () => {
    const f = fixture();
    f.version("devin 3000.12.59 (aabbcc)");
    const refusal = () => f.web.devinSessionProvider().projectAgentRefusal(f.id);
    await expect(refusal()).resolves.toBe("devin-cli-update-required");
    expect(await f.send("Do not send")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "devin-cli-update-required",
    });
    expect(f.log("version.log")).toBe("probe\n");
    expect(f.log("auth.log")).toBe("");
    expect(f.log("acp-argv.log")).toBe("");
    expect(f.log("prompts.log")).toBe("");
  });

  it.each(["authorization", "external lock"] as const)(
    "settles a Devin report refused at %s without native input",
    async (refusal) => {
      const f = fixture();
      const send = DevinManagedRunner.prototype.send;
      let authorized = true;
      if (refusal === "authorization")
        vi.spyOn(DevinManagedRunner.prototype, "send").mockImplementationOnce(function (
          this: DevinManagedRunner,
          ...args
        ) {
          authorized = false;
          return send.apply(this, args);
        });
      let releaseWriter: (() => Promise<void>) | undefined;
      if (refusal === "external lock") {
        const fake = path.join(f.root, "desktop", "Devin");
        mkdirSync(path.dirname(fake));
        copyFileSync("/bin/sleep", fake);
        chmodSync(fake, 0o755);
        const writer = spawn(fake, ["30"], { stdio: "ignore" });
        const exited = once(writer, "exit");
        releaseWriter = async () => {
          if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
          await exited;
        };
        await once(writer, "spawn");
        const locks = path.join(f.environment.DEVIN_SESSIONS_DIR, "cli", "session_locks");
        mkdirSync(locks, { recursive: true });
        writeFileSync(path.join(locks, "brisk-otter.lock"), String(writer.pid));
      }
      try {
        const reports = new MessageLeadReports({
          live: f.live,
          queue: async () => ({ data: [] }),
          receipt: leadReportReceiptReader(() => f.root),
          control: (value, report?: { beforeDispatch(): void }) =>
            f.web.managedControl(value, false, { report }) as Promise<Record<string, unknown>>,
        });
        const reportId = randomUUID();
        const deviceId = "lead-device";
        const error = await reports
          .send(f.id, deviceId, "Report", () => authorized, reportId)
          .catch((failure: unknown) => failure);
        expect(f.log("prompts.log")).toBe("");
        expect(error).toBeInstanceOf(LeadReportNotDispatched);
        expect(reportFailure(error)).toMatchObject({
          code:
            refusal === "authorization" ? "report-authorization-changed" : "session-open-elsewhere",
        });
        expect(readControlReceipt(f.root, { requestId: reportId, deviceId })).toMatchObject({
          status: "not-dispatched",
          ack: {
            reason: refusal === "authorization" ? "access_changed" : "session-open-elsewhere",
          },
        });
      } finally {
        await releaseWriter?.();
      }
    },
  );

  it.each(["direct", "queued", "merged", "retried", "edited"] as const)(
    "projects the verified Devin report card after %s delivery",
    async (delivery) => {
      const deviceId = "lead-device";
      const createdAt = "2026-12-11T00:00:00.000Z";
      const authority = queuedLeadReportAuthority({
        registry: () => registry,
        enabled: () => true,
        ready: () => true,
        wake: () => {},
      });
      const f = fixture(undefined, { serialLeadReports: () => authority });
      const registry = new LeadRegistry(f.root, "boot");
      registry.create({
        sessionId: f.id,
        deviceId,
        createdAt,
        paused: false,
        reason: null,
        scope: defaultLeadScope(["workspace"]),
      });
      const queue = () =>
        f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }) as Promise<{
          data: Array<{ id: string; text: string; clientUserMessageId: string }>;
        }>;
      const reports = new MessageLeadReports({
        dataDir: () => f.root,
        live: f.live,
        queue,
        receipt: leadReportReceiptReader(() => f.root),
        control: (value, report) =>
          f.web.managedControl(value, false, { report }) as Promise<Record<string, unknown>>,
      });
      const onTurnEnd = () => {
        const ended = Promise.withResolvers<void>();
        f.web.observeLanes({ waiting: () => {}, turnEnded: () => ended.resolve() });
        return ended.promise;
      };
      f.echoUserPrompts();
      const runningEnded = delivery === "direct" ? undefined : onTurnEnd();
      if (runningEnded) {
        f.turn({ hold: true });
        expect(await f.send("Already running")).toMatchObject({ accepted: true });
      }
      const deliveries = (delivery === "merged" ? ["First", "Second"] : ["First"]).map((name) => {
        const reply = `${name} result`;
        const text = `[AgentKib report] ${reply}`;
        return {
          reportId: randomUUID(),
          text,
          parts: [
            {
              text,
              meta: {
                workerSessionId: `worker-${name}`,
                workerName: name,
                agent: "codex" as const,
                kind: "turn-ended" as const,
                outcome: "completed" as const,
                occurredAt: createdAt,
                requiresUser: false,
                reply,
              },
            },
          ],
        };
      });
      const directEnded = delivery === "direct" ? onTurnEnd() : undefined;
      for (const [index, report] of deliveries.entries()) {
        rememberWorkerReport(f.root, f.id, report);
        await expect(
          reports.send(f.id, deviceId, report.text, () => true, report.reportId),
        ).resolves.toBe(index > 0);
        expect(readControlReceipt(f.root, { requestId: report.reportId, deviceId })).toMatchObject({
          status: "accepted",
          operation: runningEnded ? (index ? "queue-update" : "queue-add") : "send",
        });
      }
      let text = deliveries.map((report) => report.text).join("\n\n");
      if (runningEnded) {
        const { data } = await queue();
        expect(data).toEqual([
          expect.objectContaining({
            text,
            clientUserMessageId: deliveries.at(-1)!.reportId,
          }),
        ]);
        if (delivery === "edited") {
          text += "\nEdited by the user.";
          expect(
            await f.control("queue-update", { deviceId, queuedSubmissionId: data[0]!.id, text }),
          ).toMatchObject({ accepted: true });
        }
        f.turn();
        await runningEnded;
        const dispatch = async () => {
          const [session] = await f.web.serialScheduleList();
          const next = session!.next!;
          expect(next.itemId).toBe(data[0]!.id);
          expect(deliveries.map(({ reportId }) => reportId)).not.toContain(next.requestId);
          const attempt = {
            sessionId: f.id,
            deviceId,
            runtimeBootId: session!.runtimeBootId,
            expectedRevision: session!.revision,
            itemId: next.itemId,
            requestId: next.requestId,
          };
          const prepared = await f.web.serialSchedule({
            operation: "schedule-prepare",
            ...attempt,
          });
          const result = await f.web.serialSchedule({
            ...attempt,
            operation: "schedule-dispatch",
            permitId: prepared.permitId,
          });
          return { requestId: next.requestId, result };
        };
        let refusedId: string | undefined;
        if (delivery === "retried") {
          vi.spyOn(DevinManagedRunner.prototype, "send").mockRejectedValueOnce(
            new Error("session-busy"),
          );
          const refused = await dispatch();
          expect(refused.result).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
          });
          refusedId = refused.requestId;
          expect(readWorkerReportMessageIds(f.root, f.id, refusedId, text)).toBeUndefined();
        }
        const ended = onTurnEnd();
        const sent = await dispatch();
        expect(sent.result).toMatchObject({ accepted: true, scheduleNative: true });
        expect(sent.requestId).not.toBe(refusedId);
        if (delivery === "merged")
          expect(
            readWorkerReportMessageIds(f.root, f.id, sent.requestId, deliveries[0]!.text),
          ).toBeUndefined();
        expect(await queue()).toMatchObject({ data: [] });
        await ended;
      } else {
        await directEnded;
      }
      const echoed = f.log("echoed-prompts.log").trim().split("\n");
      expect(echoed).toHaveLength(runningEnded ? 2 : 1);
      const native = JSON.parse(echoed.at(-1)!);
      expect(native).toMatchObject({ text, messageId: expect.any(String) });
      const nativeId = `devin-${native.messageId}`;
      const reportMessage = { ...f.history[0]!, id: nativeId, turn_id: nativeId, content: text };
      const sameText = {
        ...reportMessage,
        id: "devin-unrelated-user-message",
        turn_id: "devin-unrelated-user-message",
      };
      f.history.push(reportMessage, sameText);
      vi.spyOn(f.readers, "events").mockResolvedValue({
        events: f.history,
        next_cursor: null,
        warnings: [],
      });
      const request = { operation: "events", sessionId: f.id, limit: 20 };
      const page = await f.web.request(request);
      const web = await new SessionSentAttachments(f.root, f.environment).response(request, page);
      const desktop = snapshotHistoryFromPage(page, f.root, f.id);
      const view = {
        reportId: deliveries[0]!.reportId,
        parts: deliveries.flatMap(({ parts }) => parts.map(({ meta }) => meta)),
      };
      const expected =
        delivery === "edited" ? reportMessage : { ...reportMessage, worker_reports: view };
      expect(web).toEqual({ ...page, events: [...f.history.slice(0, -2), expected, sameText] });
      expect(desktop.items.slice(-2)).toEqual([expected, sameText]);
    },
  );

  it.each(["same owner", "released", "paused", "different device"] as const)(
    "checks the Lead again at the Devin prompt boundary after queue acceptance (%s)",
    async (scenario) => {
      let orchestration: OrchestrationService | undefined;
      const f = fixture(undefined, { serialLeadReports: () => orchestration?.serialLeadReports });
      const deviceId = "lead-device";
      const returned = Promise.withResolvers<string>();
      const reports = new MessageLeadReports({
        dataDir: () => f.root,
        live: f.live,
        queue: async () => ({ data: [] }),
        receipt: leadReportReceiptReader(() => f.root),
        control: (value, report) =>
          f.web.managedControl(value, false, { report }) as Promise<Record<string, unknown>>,
      });
      const service = new OrchestrationService(
        f.root,
        "boot",
        {
          control: (value) => f.web.managedControl(value),
          live: f.live,
          events: async () => [],
          session: () => ({ agent: "devin", workspaceId: "workspace" }),
          managed: async () => true,
          workspaces: () => [{ id: "workspace", name: "Fixture" }],
        },
        (id) => id === f.id,
        async (id, device, text, guard, reportId, _timing, options) => {
          const merged = await reports.send(id, device, text, guard, reportId, options);
          returned.resolve(device);
          return merged;
        },
      );
      orchestration = service;
      cleanups.push(() => service.close());
      const registry = service.registry;
      registry.create({
        sessionId: f.id,
        deviceId,
        createdAt: "2026-12-07T00:00:00.000Z",
        paused: false,
        reason: null,
        scope: defaultLeadScope(["workspace"]),
      });
      const initialEnded = Promise.withResolvers<string>();
      const reportEnded = Promise.withResolvers<string>();
      f.web.observeLanes({
        waiting: () => {},
        turnEnded: (_, turnId) => {
          if (turnId) initialEnded.resolve(turnId);
        },
      });
      f.turn({ hold: true });
      await expect(f.send("Already running")).resolves.toMatchObject({ accepted: true });
      const reportId = randomUUID();
      await expect(
        reports.send(f.id, deviceId, "Queued report", () => true, reportId),
      ).resolves.toBe(false);
      expect(readControlReceipt(f.root, { requestId: reportId, deviceId })).toMatchObject({
        status: "accepted",
        operation: "queue-add",
      });
      f.turn();
      const initialTurnId = await initialEnded.promise;
      const [session] = await f.web.serialScheduleList();
      const next = session!.next!;
      const attempt = {
        sessionId: f.id,
        runtimeBootId: session!.runtimeBootId,
        expectedRevision: session!.revision,
        itemId: next.itemId,
        requestId: next.requestId,
        deviceId,
      };
      const prepared = await f.web.serialSchedule({ operation: "schedule-prepare", ...attempt });
      f.web.observeLanes({
        waiting: () => {},
        turnEnded: (_, turnId) => {
          if (turnId && turnId !== initialTurnId) reportEnded.resolve(turnId);
        },
      });
      if (scenario === "released") registry.remove(f.id);
      if (scenario === "paused") service.pause(f.id, "user-paused");
      if (scenario === "different device") service.resume(f.id, "new-device");
      const result = await f.web.serialSchedule({
        ...attempt,
        operation: "schedule-dispatch",
        permitId: prepared.permitId,
      });
      if (scenario !== "same owner") {
        expect(result).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "access_changed",
        });
        expect(readControlReceipt(f.root, { requestId: next.requestId, deviceId })).toMatchObject({
          status: "not-dispatched",
        });
        if (scenario === "released") {
          expect(f.log("prompts.log")).toBe("Already running\n");
          return;
        }
        if (scenario === "paused") {
          expect(f.log("prompts.log")).toBe("Already running\n");
          expect(registry.get(f.id)?.reportDeliveries).toMatchObject([{ text: "Queued report" }]);
          service.resume(f.id, deviceId);
        }
        expect(await returned.promise).toBe(scenario === "paused" ? deviceId : "new-device");
      } else {
        expect(result).toMatchObject({ accepted: true });
      }
      await reportEnded.promise;
      expect(f.log("prompts.log")).toBe("Already running\nQueued report\n");
    },
  );

  it("keeps a direct Devin Provider dispatch refusal in the receipt", async () => {
    const f = fixture();
    const state = await f.live();
    const identity = { requestId: randomUUID(), deviceId: "lead-device" };
    const request = {
      operation: "send",
      sessionId: f.id,
      ...identity,
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      text: "Report",
    };
    const refused = { accepted: false, controlOutcome: "not-dispatched", reason: "access_changed" };
    const provider = f.web.devinSessionProvider();
    await expect(
      provider.control(request, () => {
        throw new Error("access_changed");
      }),
    ).resolves.toMatchObject(refused);
    expect(readControlReceipt(f.root, identity)).toMatchObject({
      status: "not-dispatched",
      ack: refused,
    });
    await expect(provider.control(request)).resolves.toMatchObject(refused);
    expect(f.log("prompts.log")).toBe("");
  });

  it("reports an unrecognized CLI version before attempting login", async () => {
    const f = fixture();
    f.version("unexpected build identifier\ndevin 3001.0.11");
    await expect(f.web.devinSessionProvider().projectAgentRefusal(f.id)).resolves.toBe(
      "devin-cli-unavailable",
    );
    expect(f.log("auth.log")).toBe("");
  });

  it("uses an owned in-process ACP and scopes trust evidence to an unchanged native store", async () => {
    const f = fixture();
    f.version("devin v3001.0.11 (75828d707425)\nBuild notes");
    writeFileSync(path.join(f.root, "bin", "version-warning"), "Update warning\n");
    mkdirSync(path.dirname(f.trustMarker), { recursive: true });
    writeFileSync(f.trustMarker, "opaque synthetic vendor state");
    const refusal = () => f.web.devinSessionProvider().projectAgentRefusal(f.id);
    await expect(refusal()).resolves.toBe("devin-workspace-trust-unverified");
    expect(f.log("acp-argv.log")).toBe("");
    const ended = Promise.withResolvers<void>();
    f.web.observeLanes({ waiting: () => {}, turnEnded: () => ended.resolve() });
    expect(await f.send("Explicit send")).toMatchObject({ accepted: true });
    await ended.promise;
    await expect(refusal()).resolves.toBeUndefined();
    expect(f.log("acp-argv.log")).toBe("acp --process-model in-process\n");
    expect(readFileSync(f.trustMarker, "utf8")).toBe("opaque synthetic vendor state");
    writeFileSync(f.trustMarker, "changed opaque state");
    await expect(refusal()).resolves.toBe("devin-workspace-trust-unverified");

    writeFileSync(path.join(f.root, "bin", "logged-out"), "");
    expect(await f.send("Fresh account check")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "devin-login-required",
    });
    expect(f.log("prompts.log")).toBe("Explicit send\n");
    expect(f.log("acp-argv.log")).toBe("acp --process-model in-process\n");
  });

  it("lets native workspace trust or a lock acquired at load refuse before dispatch", async () => {
    const f = fixture();
    for (const [text, reason] of [
      ["Error: this workspace is untrusted", "devin-workspace-untrusted"],
      ["Error: session is locked", "session-open-elsewhere"],
    ]) {
      writeFileSync(path.join(f.root, "bin", "refuse-attach"), text!);
      expect(await f.send("Do not send")).toMatchObject({
        accepted: false,
        reason,
        controlOutcome: "not-dispatched",
      });
    }
    expect(f.log("prompts.log")).toBe("");
  });

  it.each(["person", "delegated"] as const)(
    "only pauses the Devin host queue for a person at native stop dispatch (%s)",
    async (source) => {
      const f = fixture();
      const ended = Promise.withResolvers<string>();
      f.web.observeLanes({
        waiting: () => {},
        turnEnded: (_id, _turn, result) => ended.resolve(result),
      });
      f.turn({ hold: true });
      expect(await f.send("Already running")).toMatchObject({ accepted: true });
      expect(await f.control("queue-add", { text: "Keep pending" })).toMatchObject({
        accepted: true,
      });
      const queue = () => f.web.managedQueueList({ operation: "queue-list", sessionId: f.id });
      expect(await queue()).toMatchObject({ paused: false });

      const live = await f.live();
      const stop = {
        operation: "stop" as const,
        sessionId: f.id,
        requestId: randomUUID(),
        deviceId: "phone",
        turnId: String(live.turnId),
        runtimeBootId: String(live.runtimeBootId),
        expectedRevision: Number(live.revision),
        experimentalEnabled: true,
      };
      if (source === "person") {
        expect(await f.web.devinSessionProvider().request(stop)).toMatchObject({
          operation: "stop",
          result: { accepted: true },
        });
      } else {
        expect(await f.web.managedControl(stop, false, { delegated: true })).toMatchObject({
          accepted: true,
        });
      }
      await expect(ended.promise).resolves.toBe("cancelled");
      expect(await queue()).toMatchObject({
        paused: source === "person",
        reason: source === "person" ? "cancelled" : null,
        data: [{ text: "Keep pending", status: "pending" }],
      });
    },
  );

  it("finishes the resident Devin turn after disabling and holds the queue after reopening", async () => {
    const f = fixture();
    const policy = f.web.providerSettings;
    const ended = Promise.withResolvers<unknown[]>();
    f.web.observeLanes({ waiting: () => {}, turnEnded: (...args) => ended.resolve(args) });
    expect(policy.request({ action: "disable-impact", agent: "devin" })).toMatchObject({
      status: "ok",
      impact: { total: 0 },
    });
    expect(f.log("initialize.log")).toBe("");
    f.turn({ hold: true });
    expect(await f.send("Already running")).toMatchObject({ accepted: true });
    expect(await f.control("queue-add", { text: "Keep pending" })).toMatchObject({
      accepted: true,
    });
    const disable = {
      action: "change",
      agent: "devin",
      enabled: false,
      expectedRevision: 0,
    } as const;
    const blocked = policy.request(disable);
    expect(blocked).toMatchObject({
      status: "confirmation-required",
      impact: { total: 1, objects: [{ id: f.id, kind: "running" }] },
    });
    if (blocked.status !== "confirmation-required") throw new Error("missing confirmation");
    expect(
      policy.request({ ...disable, confirmationToken: blocked.impact.confirmationToken }).status,
    ).toBe("ok");
    await expect(f.live()).rejects.toThrow("unsupported-session-provider");
    await expect(f.web.serialScheduleList()).resolves.toEqual([]);
    f.turn();
    const [id, , outcome, , , , , resident] = await ended.promise;
    expect([id, outcome, resident]).toEqual([f.id, "completed", true]);
    await f.restart();
    await expect(f.live()).rejects.toThrow("unsupported-session-provider");
    expect(
      f.web.providerSettings.request({ ...disable, enabled: true, expectedRevision: 1 }).status,
    ).toBe("ok");
    expect(
      await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
    ).toMatchObject({
      paused: true,
      data: [{ status: "pending", text: "Keep pending" }],
    });
    expect(f.log("prompts.log").trim().split("\n")).toEqual(["Already running"]);
    expect(await f.control("queue-resume")).toMatchObject({ accepted: true });
  }, 15_000);

  it.each(["idle backlog", "paused queue", "running turn"])(
    "queues a negotiated Devin send once with its original receipt (%s)",
    async (state) => {
      const f = fixture();
      if (state === "running turn") {
        f.turn({ hold: true });
        expect(await f.control("send", { text: "Active", allowQueue: true })).toMatchObject({
          accepted: true,
        });
      } else if (state === "paused queue") {
        await f.control("queue-pause");
      } else {
        await f.control("queue-add", { text: "Earlier" });
      }
      const requestId = randomUUID();
      const expectedRevision = (await f.live()).revision;
      const fields = { text: "Later", requestId, expectedRevision, allowQueue: true };
      const ack = await f.control("send", fields);
      expect(ack).toMatchObject({ status: "queued", queuedSubmission: { id: requestId } });
      expect(await f.control("send", { text: fields.text, requestId, expectedRevision })).toEqual(
        ack,
      );
      expect(readControlReceipt(f.root, { requestId, deviceId: "phone" })).toMatchObject({
        operation: "send",
        status: "accepted",
        ack: { status: "queued" },
      });
      expect(
        await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
      ).toMatchObject({
        paused: state === "paused queue",
        data: (state === "idle backlog" ? ["Earlier", "Later"] : ["Later"]).map((text) => ({
          text,
        })),
      });
      expect(f.log("prompts.log")).not.toContain("Later");
      if (state === "running turn") {
        f.turn();
        await f.ended();
      }
      if (state === "idle backlog") {
        for (const text of ["Earlier", "Later"]) {
          const [session] = await f.web.serialScheduleList();
          const item = session!.next!;
          const attempt = {
            sessionId: f.id,
            expectedRevision: session!.revision,
            runtimeBootId: session!.runtimeBootId,
            itemId: item.itemId,
            deviceId: item.deviceId,
            requestId: item.requestId,
          };
          const permit = await f.web.serialSchedule({ ...attempt, operation: "schedule-prepare" });
          expect(
            await f.web.serialSchedule({
              ...attempt,
              operation: "schedule-dispatch",
              permitId: permit.permitId,
            }),
          ).toMatchObject({ accepted: true });
          await f.ended();
          expect(f.log("prompts.log").trim().split("\n").at(-1)).toBe(text);
        }
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({ data: [] });
        expect(await f.control("send", fields)).toEqual(ack);
        expect(f.log("prompts.log")).toBe("Earlier\nLater\n");
      }
    },
  );

  it("fences a direct Worker report when an older message is already waiting", async () => {
    const f = fixture();
    await f.control("queue-add", { text: "Earlier" });
    const live = await f.live();
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId: f.id,
          requestId: randomUUID(),
          deviceId: "phone",
          experimentalEnabled: true,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          text: "New report",
        },
        false,
        { report: { beforeDispatch() {} } },
      ),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-busy",
    });
    expect(f.log("prompts.log")).toBe("");
  });

  it("exposes the host's reorder operation while native queue steer remains unavailable", async () => {
    const f = fixture();
    const features = await f.features();
    expect(features["queue-reorder"]).toMatchObject({ available: true });
    expect(features["queue-steer"]).toMatchObject({ available: false });

    await f.control("queue-add", { text: "First" });
    await f.control("queue-add", { text: "Second" });
    const queue = () =>
      f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }) as Promise<{
        data: { id: string; text: string }[];
      }>;
    const [first, second] = (await queue()).data;
    expect(
      await f.control("queue-reorder", { queuedSubmissionIds: [second!.id, first!.id] }),
    ).toMatchObject({ accepted: true, completed: true });
    expect((await queue()).data.map(({ text }) => text)).toEqual(["Second", "First"]);
    expect(f.log("prompts.log")).toBe("");
  });

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c9esAAAAASUVORK5CYII=",
    "base64",
  );

  it("uses the negotiated prompt capability before enabling ACP attachments", async () => {
    const f = fixture();
    f.promptCapabilities({ image: true, embeddedContext: true });
    const probes = await Promise.all([f.features(), f.features()]);
    for (const features of probes) {
      expect(features.attachments).toMatchObject({
        available: true,
        attachmentKinds: { image: true, files: true },
      });
    }
    expect(f.log("initialize.log")).toBe("initialize\n");
    expect(f.log("resume.log")).toBe("");

    const input = [
      f.attachment("screenshot.png", "image/png", png),
      f.attachment("notes.txt", "text/plain", Buffer.from("Offline attachment")),
    ];
    f.turn({ hold: true });
    expect(await f.control("send", { input })).toMatchObject({ accepted: true });
    await expect.poll(() => f.log("prompt-blocks.log").trim()).not.toBe("");
    const blocks = JSON.parse(f.log("prompt-blocks.log"));
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "image",
          mimeType: "image/png",
          data: png.toString("base64"),
        }),
        expect.objectContaining({ type: "text", text: expect.stringContaining("[notes.txt](") }),
      ]),
    );
    expect((await f.features()).attachments).toMatchObject({ available: false });
    f.turn();
    await f.ended();
  });

  it("sends an image as a Markdown file link when Devin accepts files only", async () => {
    const f = fixture();
    f.promptCapabilities({ image: false, resourceLink: true });
    expect((await f.features()).attachments).toMatchObject({
      available: true,
      attachmentKinds: { image: false, files: true },
    });

    const input = [f.attachment("screenshot.png", "image/png", png)];
    expect(await f.control("send", { input })).toMatchObject({ accepted: true });
    await f.ended();

    const blocks = JSON.parse(f.log("prompt-blocks.log"));
    expect(blocks).not.toContainEqual(expect.objectContaining({ type: "image" }));
    expect(blocks).toContainEqual(
      expect.objectContaining({ type: "text", text: expect.stringContaining("[screenshot.png](") }),
    );
  });

  it("links a picture above the native inline budget when the negotiated file link is available", async () => {
    const f = fixture();
    f.promptCapabilities({ image: true });
    const large = Buffer.alloc(ACP_INLINE_ATTACHMENT_LIMIT + 1);
    png.copy(large);
    const input = [f.attachment("screenshot.png", "image/png", large)];

    expect(await f.control("send", { input })).toMatchObject({ accepted: true });
    await f.ended();
    const blocks = JSON.parse(f.log("prompt-blocks.log"));
    expect(blocks).toMatchObject([
      { type: "resource_link", name: "screenshot.png", mimeType: "image/png" },
      { type: "text", text: expect.stringContaining("[screenshot.png](") },
    ]);
  });

  it("refuses an over-budget native picture before Devin loads or prompts the session", async () => {
    const f = fixture();
    f.promptCapabilities({ image: true, resourceLink: false });
    const large = Buffer.alloc(ACP_INLINE_ATTACHMENT_LIMIT + 1);
    png.copy(large);
    const input = [f.attachment("screenshot.png", "image/png", large)];

    expect(await f.control("send", { input })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "attachments_too_large",
    });
    expect(f.log("resume.log")).toBe("");
    expect(f.log("prompt-blocks.log")).toBe("");
  });

  it("leaves attachments unavailable when ACP omits prompt capabilities", async () => {
    const f = fixture();
    expect((await f.features()).attachments).toMatchObject({ available: false });

    const input = [f.attachment("screenshot.png", "image/png", png)];
    expect(await f.control("send", { input })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.log("resume.log")).toBe("");
    expect(f.log("prompt-blocks.log")).toBe("");
  });

  it("rechecks attachment support in the actual turn before loading or sending", async () => {
    const f = fixture();
    f.promptCapabilities({ image: true, embeddedContext: true });
    expect((await f.features()).attachments).toMatchObject({ available: true });

    f.promptCapabilities(null);
    const input = [f.attachment("screenshot.png", "image/png", png)];
    expect(await f.control("send", { input })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.log("initialize.log")).toBe("initialize\ninitialize\n");
    expect(f.log("resume.log")).toBe("");
    expect(f.log("prompt-blocks.log")).toBe("");
    expect((await f.features()).attachments).toMatchObject({ available: false });
  });

  it("retries a failed model catalog after backoff and shares concurrent refreshes", async () => {
    const f = fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const options = () => f.web.devinOptions();
    expect(await options()).toMatchObject({ models: [] });
    f.models([{ slug: "swe-2.1", variants: [{ model_uid: "swe-2-1-max" }] }]);
    clock.mockReturnValue(now + 4_999);
    expect(await options()).toMatchObject({ models: [] });
    clock.mockReturnValue(now + 5_000);
    const expected = { models: [{ id: "swe-2.1", efforts: ["max"] }] };
    for (const result of await Promise.all([options(), options()]))
      expect(result).toMatchObject(expected);
    expect(f.log("catalog.log")).toBe("probe\nprobe\n");

    f.models([]);
    clock.mockReturnValue(now + 5_000 + 599_999);
    expect(await options()).toMatchObject(expected);
    clock.mockReturnValue(now + 5_000 + 600_001);
    expect(await options()).toMatchObject({ models: [] });
    clock.mockReturnValue(now + 5_000 + 610_000);
    expect(await options()).toMatchObject({ models: [] });
    expect(f.log("catalog.log")).toBe("probe\nprobe\nprobe\n");
  });

  it("offers a thought level declared by ACP even without a matching CLI variant", async () => {
    const f = fixture();
    f.models([{ slug: "swe-2", variants: [{ model_uid: "swe-2-high" }] }]);
    vi.spyOn(f.readers, "devinSessionModel").mockReturnValue("swe-2-high");
    writeFileSync(
      path.join(f.root, "bin", "declared-options"),
      JSON.stringify({
        model: ["swe-2-high"],
        thought_level: ["high", "max"],
      }),
    );
    expect(await f.send("Read native options")).toMatchObject({ accepted: true });
    await f.ended();
    expect(
      await f.web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.id }),
    ).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({ id: "swe-2", efforts: ["high", "max"] }),
      ]),
    });
    expect(await f.control("settings", { effort: "max" })).toMatchObject({ accepted: true });
    expect(await f.send("Use native maximum")).toMatchObject({ accepted: true });
    await f.ended();
    expect(f.log("models.log")).toBe("");
    expect(f.log("efforts.log")).toBe("max\n");
  });

  it.each(["usage display", "staged setting", "completed turn", "workspace replacement"] as const)(
    "validates Devin settings observed before a %s",
    async (change) => {
      const f = fixture();
      const nativeModel = "swe-2-high";
      f.models([
        { slug: "swe-2", variants: [{ model_uid: nativeModel, max_context_tokens: 10_000 }] },
      ]);
      vi.spyOn(f.readers, "devinSessionModel").mockReturnValue(nativeModel);
      const usage = vi.spyOn(f.readers, "devinLastContextInput").mockReturnValue({
        usedTokens: 100,
        updatedAt: "2026-11-16T00:00:00Z",
      });
      const read = () =>
        f.web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.id });
      const observed = (await read()) as { revision: number };
      const submit = () =>
        f.control("settings", {
          permissionMode: "smart",
          expectedRevision: observed.revision,
        });
      if (change === "usage display") {
        usage.mockReturnValue({ usedTokens: 200, updatedAt: "2026-11-16T00:01:00Z" });
        expect(await read()).toMatchObject({ historicalUsage: { usedTokens: 200 } });
        expect(await submit()).toMatchObject({ accepted: true });
        expect(await read()).toMatchObject({ selected: { permissionMode: "smart" } });
        return;
      }
      if (change === "staged setting") {
        expect(await f.control("settings", { permissionMode: "auto" })).toMatchObject({
          accepted: true,
        });
      } else if (change === "completed turn") {
        expect(await f.send("A newer fixture turn")).toMatchObject({ accepted: true });
        await f.ended();
      } else {
        const replacement = path.join(f.root, "replacement-workspace");
        mkdirSync(replacement);
        f.store.sql.run(
          "UPDATE workspaces SET canonical_path=? WHERE id=?",
          replacement,
          "workspace",
        );
      }
      if (change === "workspace replacement")
        await expect(submit()).resolves.toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "stale-or-disabled-control",
        });
      else await expect(submit()).rejects.toThrow("stale-or-disabled-control");
      expect(await read()).not.toMatchObject({ selected: { permissionMode: "smart" } });
    },
  );

  it.each([
    { extra: "swe-2-1-priority", accepted: true },
    { extra: "swe-2-1-high", accepted: false },
  ])(
    "switches families only with one standard ACP model alongside $extra",
    async ({ extra, accepted }) => {
      const f = fixture();
      offerSwe21(f, extra);
      expect(await f.control("settings", { model: "swe-2.1", effort: "max" })).toMatchObject({
        accepted: true,
      });
      const send = () => f.send("Resume after model switch");
      if (accepted) {
        await runTurn(f, send);
        expect(f.log("models.log")).toBe("swe-2-1-medium\n");
        expect(f.log("efforts.log")).toBe("max\n");
        expect(f.log("prompts.log")).toBe("Resume after model switch\n");
      } else {
        expect(await send()).toMatchObject({
          accepted: false,
          reason: "unsupported-model",
          controlOutcome: "not-dispatched",
        });
        expect(f.log("models.log")).toBe("");
        expect(f.log("prompts.log")).toBe("");
      }
    },
  );

  it.each(["new settings", "legacy file"])(
    "uses the separate ACP thought level from %s",
    async (source) => {
      const f = fixture();
      f.models([
        { slug: "swe-2", variants: [{ model_uid: "swe-2-high" }, { model_uid: "swe-2-max" }] },
      ]);
      vi.spyOn(f.readers, "devinSessionModel").mockReturnValue("swe-2-high");
      writeFileSync(
        path.join(f.root, "bin", "declared-options"),
        JSON.stringify({
          model: ["swe-2-high"],
          thought_level: ["high", "max"],
        }),
      );
      const settingsFile = path.join(f.root, "devin-session-settings.json");
      if (source === "legacy file") {
        writeFileSync(settingsFile, JSON.stringify({ "brisk-otter": { model: "swe-2-max" } }));
      } else {
        expect(await f.control("settings", { effort: "max" })).toMatchObject({ accepted: true });
        expect(JSON.parse(readFileSync(settingsFile, "utf8"))["brisk-otter"]).toMatchObject({
          model: "swe-2",
          effort: "max",
        });
      }
      await f.restart();
      expect(
        await f.web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.id }),
      ).toMatchObject({
        selected: { model: "swe-2", effort: "max" },
      });
      expect(await f.send("Use maximum effort")).toMatchObject({ accepted: true });
      await f.ended();
      expect(f.log("models.log")).toBe("");
      expect(f.log("efforts.log")).toBe("max\n");
      expect(f.log("prompts.log")).toBe("Use maximum effort\n");
    },
  );

  it("browses its verified workspace without launching Devin or enabling native resource references", async () => {
    const f = fixture();
    const run = vi.spyOn(Commands.prototype, "run");
    expect(await f.features()).toMatchObject({
      resources: { available: true },
      files: { available: true },
      context: { available: false },
    });
    expect(await f.web.request({ operation: "resources", sessionId: f.id })).toMatchObject({
      available: true,
      executionMode: "devin-print",
      contextReferences: { supportedTypes: [] },
    });
    expect(run).not.toHaveBeenCalled();
    await expect(
      f.control("send", {
        text: "synthetic blocked ref",
        resourceRefs: [{ kind: "file", relativePath: "readme.md" }],
      }),
    ).rejects.toThrow("attachments-unsupported");
    expect(run).not.toHaveBeenCalled();
  });

  const family = "claude-opus-5.5";
  const variant = (suffix: string, tokens = 1_000_000) => ({
    model_uid: `claude-opus-5-5-${suffix}`,
    label: `Claude Opus 5.5 ${suffix}`,
    max_context_tokens: tokens,
  });

  it("uses the advertised Devin variant on the next turn and keeps unsupported choices out", async () => {
    const f = fixture();
    f.models([
      {
        slug: family,
        family_label: "Claude Opus 5.5",
        variants: [variant("low"), variant("high"), variant("high-fast")],
      },
      {
        slug: "claude-opus-4.6",
        family_label: "Claude Opus 4.6",
        variants: [
          { model_uid: "claude-opus-4-6", max_context_tokens: 200_000 },
          {
            model_uid: "claude-opus-4-6-thinking-1m",
            label: "Claude Opus 4.6 Thinking 1M",
            max_context_tokens: 1_000_000,
          },
        ],
      },
    ]);
    vi.spyOn(f.readers, "devinSessionModel").mockReturnValue(variant("high").model_uid);
    const context = vi.spyOn(f.readers, "devinLastContextInput").mockReturnValue({
      usedTokens: 45_600,
      updatedAt: "2026-11-16T00:00:00Z",
    });
    await expect(f.web.sessionProviderOptions("devin", { workspaceId: "" })).rejects.toThrow();
    const options = await f.web.sessionProviderOptions("devin", { workspaceId: "workspace" });
    expect(options).toMatchObject({
      provider: {
        create: { mode: "with-first-message", attachments: false },
        models: { selection: "variants" },
        contextUsage: "last-request",
      },
      serviceTiers: [{ id: "fast", name: "Fast" }],
      models: expect.arrayContaining([
        {
          id: family,
          name: "Claude Opus 5.5",
          efforts: ["low", "high"],
          serviceTierIds: ["fast"],
          maxContextTokens: 1_000_000,
          variants: expect.any(Array),
        },
        expect.objectContaining({ id: "claude-opus-4-6-thinking-1m", maxContextTokens: 1_000_000 }),
      ]),
    });
    expect(
      (options.models as { id: string }[]).find((model) => model.id === "claude-opus-4.6"),
    ).not.toHaveProperty("maxContextTokens");
    const state = () =>
      f.web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.id });
    expect(await state()).toMatchObject({
      provider: options.provider,
      current: { model: family, effort: "high", maxContextTokens: 1_000_000 },
      historicalUsage: {
        available: true,
        state: "stale",
        historical: true,
        reason: "devin-last-model-request",
        usedTokens: 45_600,
        contextWindow: 1_000_000,
      },
      writable: { effort: { available: true }, serviceTier: { available: true } },
    });
    expect(context).toHaveBeenCalledWith("brisk-otter", f.workspace, variant("high").model_uid);
    const usage = () => f.web.request({ operation: "usage", sessionId: f.id });
    expect(await usage()).toEqual({
      available: true,
      state: "stale",
      historical: true,
      reason: "devin-last-model-request",
      usedTokens: 45_600,
      contextWindow: 1_000_000,
      updatedAt: "2026-11-16T00:00:00Z",
    });
    context.mockReturnValueOnce({ usedTokens: 1_000_001, updatedAt: "2026-11-16T00:00:00Z" });
    expect(await usage()).toEqual({ available: false, state: "unavailable" });
    await expect(
      f.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.id,
        agent: "codex",
      }),
    ).rejects.toThrow();
    expect(await f.control("settings", { model: family })).toMatchObject({ accepted: true });
    expect(await state()).toMatchObject({ current: { model: family, effort: "high" } });
    expect(await f.control("settings", { serviceTier: "fast" })).toMatchObject({ accepted: true });
    const fast = await state();
    expect(fast).toMatchObject({
      current: {
        model: family,
        effort: "high",
        serviceTier: "fast",
        variantId: variant("high-fast").model_uid,
      },
    });
    expect(fast).not.toHaveProperty("historicalUsage");
    expect(await usage()).toEqual({ available: false, state: "unavailable" });
    expect(await f.control("settings", { effort: "low" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-effort",
    });
    await f.restart();
    expect(await state()).toMatchObject({ current: { effort: "high", serviceTier: "fast" } });
    expect(f.log("prompts.log")).toBe("");
    expect(f.log("resume.log")).toBe("");
    f.turn();
    expect(await f.send("Hello")).toMatchObject({ accepted: true });
    await f.ended();
    expect(f.log("models.log")).toBe(`${variant("high-fast").model_uid}\n`);
    expect(f.log("resume.log")).toBe("brisk-otter\n");
    expect(await f.control("settings", { serviceTier: null })).toMatchObject({ accepted: true });
    const normal = await state();
    expect(normal).toMatchObject({
      current: { model: family, effort: "high", variantId: variant("high").model_uid },
    });
    expect(normal.current).not.toHaveProperty("serviceTier");
    expect(normal).not.toHaveProperty("usage");
    expect(await f.control("settings", { resetDefaults: true })).toMatchObject({ accepted: true });
    await f.send("Hello");
    await f.ended();
    expect(f.log("models.log")).toBe(`${variant("high-fast").model_uid}\n`);
  });

  it("saves model, effort, and permissions during a turn for the next process only", async () => {
    const f = fixture();
    f.models([{ slug: family, variants: [variant("low"), variant("high")] }]);
    const state = () =>
      f.web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.id });

    await f.control("settings", { model: family, effort: "high", permissionMode: "auto" });
    f.turn({ hold: true });
    expect(await f.send("First turn")).toMatchObject({ accepted: true });
    const running = await f.live();
    expect(running).toMatchObject({ status: "running", sendEnabled: false });
    expect(await f.features()).toMatchObject({
      send: { available: false },
      settings: { available: true },
    });
    expect(await state()).toMatchObject({
      writable: {
        model: { available: true },
        effort: { available: true },
        permissionMode: { available: true },
      },
    });

    const update = {
      requestId: randomUUID(),
      expectedRevision: running.revision,
      model: family,
      effort: "low",
      permissionMode: "accept-edits",
    };
    const receipt = await f.control("settings", update);
    expect(receipt).toMatchObject({ accepted: true, completed: true, appliesTo: "next-turn" });
    expect(await f.control("settings", update)).toEqual(receipt);
    await expect(f.control("settings", { ...update, requestId: randomUUID() })).rejects.toThrow(
      "stale-or-disabled-control",
    );
    expect(await f.live()).toMatchObject({ status: "running", turnId: running.turnId });
    expect(await state()).toMatchObject({
      current: { model: family, effort: "high", permissionMode: "auto" },
      selected: { model: family, effort: "low", permissionMode: "accept-edits" },
    });

    f.turn();
    await f.ended();
    expect(f.log("models.log")).toBe(`${variant("high").model_uid}\n`);
    expect(f.log("permissions.log")).toBe("auto\n");
    expect(await f.send("Second turn")).toMatchObject({ accepted: true });
    await f.ended();
    expect(f.log("models.log")).toBe(`${variant("high").model_uid}\n${variant("low").model_uid}\n`);
    expect(f.log("permissions.log")).toBe("auto\naccept-edits\n");
  });

  it("starts Devin with the concrete model selected by effort and tier", async () => {
    const f = fixture();
    f.models([
      { slug: family, variants: [variant("high"), variant("high-fast"), variant("max-fast")] },
    ]);
    const { native } = await f.readers.resolve(f.id);
    const created = { ...native, native_ref: "new-otter", created_at: new Date().toISOString() };
    vi.spyOn(f.readers, "list").mockImplementation(async () => ({
      sessions: f.log("prompts.log") ? [native, created] : [native],
      incomplete: false,
    }));
    f.turn();
    const request = {
      operation: "devin-create",
      requestId: randomUUID(),
      deviceId: "phone",
      workspaceId: "workspace",
      prompt: "Hello",
      model: family,
      effort: "high",
      serviceTier: "fast",
    };
    await expect(f.web.devinCreate({ ...request, operation: "create" })).rejects.toThrow();
    expect(await f.web.devinCreate({ ...request, effort: "low" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-effort",
    });
    expect(
      await f.web.devinCreate({ ...request, requestId: randomUUID(), effort: undefined }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-service-tier",
    });
    expect(f.log("prompts.log")).toBe("");
    const { operation, ...fields } = request;
    const create = { ...fields, requestId: randomUUID() };
    const createdResult = await f.web.sessionProviderCreate("devin", create);
    expect(createdResult).toMatchObject({
      accepted: true,
      sessionId: f.store.sessions.id("devin", created.native_ref),
    });
    expect(await f.web.devinCreate({ ...create, operation })).toEqual(createdResult);
    await expect(
      f.web.sessionProviderCreate("devin", { ...create, prompt: "Changed" }),
    ).rejects.toThrow("request-id-reused-with-different-input");
    expect(f.log("models.log")).toBe(`${variant("high-fast").model_uid}\n`);
  });

  it.each(["missing", "mismatch", "rejected", "stale", "confirmed", "already-active"] as const)(
    "requires native confirmation before the first Devin message (%s)",
    async (confirmation) => {
      const f = fixture();
      writeFileSync(path.join(f.root, "bin", "mode-confirmation"), confirmation);
      const { native } = await f.readers.resolve(f.id);
      const created = { ...native, native_ref: "new-otter" };
      vi.spyOn(f.readers, "list").mockImplementation(async () => ({
        sessions: f.log("prompts.log") ? [native, created] : [native],
        incomplete: false,
      }));
      const request = {
        requestId: randomUUID(),
        deviceId: "phone",
        workspaceId: "workspace",
        prompt: "Only send with confirmed permissions",
        permissionMode:
          confirmation === "already-active" || confirmation === "stale"
            ? "accept-edits"
            : "dangerous",
        ...(confirmation === "stale" ? { model: "opus" } : {}),
      };
      const create = () => f.web.sessionProviderCreate("devin", request);
      const result = await create();
      if (confirmation === "confirmed" || confirmation === "already-active") {
        expect(result).toMatchObject({
          accepted: true,
          sessionId: f.store.sessions.id("devin", created.native_ref),
        });
        await vi.waitFor(() => expect(f.log("prompts.log")).toBe(`${request.prompt}\n`));
        expect(f.log("permissions.log")).toBe(confirmation === "confirmed" ? "dangerous\n" : "");
      } else {
        expect(result).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "create-permission-unconfirmed",
        });
        expect(
          readControlReceipt(f.root, { requestId: request.requestId, deviceId: request.deviceId }),
        ).toMatchObject({ status: "not-dispatched" });
        expect(f.log("prompts.log")).toBe("");
      }
      expect(await create()).toEqual(result);
    },
  );

  it("names the session's workspace in its live state and in what it publishes", async () => {
    const f = fixture();
    expect(await f.live()).toMatchObject({
      executionMode: "devin-print",
      status: "idle",
      workspaceId: "workspace",
    });
    f.turn();
    expect(await f.send("Hello")).toMatchObject({ accepted: true });
    await f.ended();
    const states = f.events.filter((event) => event.type === "state");
    expect(states.length).toBeGreaterThan(0);
    for (const state of states) {
      expect(state.sessionId).toBe(f.id);
      // Clients merge a state event into the live state: its fields are at the top.
      expect(state.payload).toMatchObject({
        executionMode: "devin-print",
        workspaceId: "workspace",
      });
      expect(state.payload).not.toHaveProperty("live");
    }
    expect(states.map((state) => state.payload.status)).toContain("running");
    expect(states.at(-1)!.payload).toMatchObject({ status: "idle", sendEnabled: true });
  });

  it("lists a running turn in the catalog, so the home and the quit confirmation count it", async () => {
    const f = fixture();
    // Before AgentKib holds a runner the row says nothing about a turn.
    expect((await f.row()).continuation).toBeUndefined();
    f.turn({ sleep: 2 });
    await f.send("Long task");
    const running = await f.row();
    expect(running.continuation).toMatchObject({
      status: "running",
      executionLocation: "agentkib",
    });
    expect(workStoppedByQuit([running]).map((session) => session.id)).toEqual([f.id]);
    await f.ended();
    const idle = await f.row();
    expect(idle.continuation).toMatchObject({ status: "idle", reason: null });
    expect(workStoppedByQuit([idle])).toEqual([]);
  });

  it("lists a live ACP permission request as pending approval until it is answered", async () => {
    const f = fixture();
    f.requireApproval();
    expect(await f.send("Read the notes")).toMatchObject({ accepted: true });
    await expect.poll(async () => (await f.live()).status).toBe("waiting-approval");
    const waiting = await f.row();
    expect(waiting.continuation).toMatchObject({ status: "awaiting-approval" });
    expect(homeTaskGroups([waiting]).pendingApproval.map(({ session }) => session.id)).toEqual([
      f.id,
    ]);
    expect(
      await f.control("approve", {
        approvalId: "devin-approval",
        decision: "allow-once",
        turnId: (await f.live()).turnId,
      }),
    ).toMatchObject({ accepted: true });
    await f.ended();
    expect(homeTaskGroups([await f.row()]).pendingApproval).toEqual([]);
  });

  it("refuses a delegated Devin approval when authorization changes at the ACP write", async () => {
    const f = fixture();
    f.requireApproval();
    expect(await f.send("Read the notes")).toMatchObject({ accepted: true });
    await expect.poll(async () => (await f.live()).status).toBe("waiting-approval");
    const state = await f.live();
    let authorized = true;
    const respond = AntigravityAcp.prototype.respondPermission;
    vi.spyOn(AntigravityAcp.prototype, "respondPermission").mockImplementationOnce(function (
      this: AntigravityAcp,
      ...args
    ) {
      authorized = false;
      return respond.apply(this, args);
    });
    const identity = { requestId: randomUUID(), deviceId: "lead-device" };
    const request = {
      operation: "approve",
      sessionId: f.id,
      ...identity,
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      approvalId: "devin-approval",
      decision: "allow-once",
      turnId: state.turnId,
    };
    const refused = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "delegation-paused",
    };
    await expect(
      f.web.managedControl(request, false, {
        delegated: true,
        beforeWorkerDispatch() {
          if (!authorized) throw new Error("delegation-paused");
        },
      }),
    ).resolves.toMatchObject(refused);
    expect(readControlReceipt(f.root, identity)).toMatchObject({
      status: "not-dispatched",
      ack: refused,
    });
    expect(await f.live()).toMatchObject({ status: "waiting-approval" });
    await expect(
      f.control("approve", {
        approvalId: "devin-approval",
        decision: "allow-once",
        turnId: state.turnId,
      }),
    ).resolves.toMatchObject({ accepted: true });
    await f.ended();
  });

  it("explains a usage limit whose reset Devin's /usage does not tell, with no continue", async () => {
    const f = fixture();
    const failure = Promise.withResolvers<LocalRuntimeTraceEvent>();
    vi.spyOn(runtimeDiagnostics, "recordLocalRuntimeTrace").mockImplementation((event) => {
      if (event.kind === "devin-usage-probe") failure.resolve(event);
    });
    f.turn({ stderr: `Error: ${WEEKLY_QUOTA}\n`, code: 1 });
    await f.send("Hello");
    expect(await f.ended()).toMatchObject({
      status: "idle",
      reason: null,
      usageLimit: {
        agent: "devin",
        kind: "weekly",
        resetsAt: null,
        continueAt: null,
        manual: "reset-unknown",
      },
    });
    // `/usage` was asked once, in a terminal of its own, and said it has no data.
    expect(await failure.promise).toEqual({
      kind: "devin-usage-probe",
      stage: "no-quota-data",
      cliVersion: "3000.14.30833",
    });
    expect(f.log("usage.log")).toBe("start\n");
    expect(f.log("version.log")).toBe("probe\n");
    const features = await f.features();
    expect(features["usage-limit-continue"]?.available).toBe(false);
    expect(features["usage-limit-cancel"]?.available).toBe(false);
  });
});

describe.runIf(["darwin", "linux"].includes(process.platform))(
  "a Devin turn that meets the usage limit",
  { timeout: 30_000 },
  () => {
    it.each([false, true])(
      "continues after the limit and honors a delegation pause (%s)",
      async (pauseDelegation) => {
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "Date"],
          shouldAdvanceTime: true,
        });
        vi.spyOn(Math, "random").mockReturnValue(0);
        let paused = pauseDelegation;
        const f = fixture(() => paused);
        const taskStarted = vi.fn();
        const turnEnded = vi.fn();
        const limitEnded = vi.fn();
        f.web.observeLanes({ taskStarted, turnEnded, limitEnded, waiting: vi.fn() });
        const resetsAt = minuteAfter(60 * 60_000);
        f.usage(usageLine("Daily", 100, resetsAt), usageLine("Weekly", 64, resetsAt + 86_400_000));
        f.turn({ stderr: `Error: ${DAILY_QUOTA}\n`, code: 1 });
        expect(await f.send("Hello")).toMatchObject({ accepted: true });
        const { completedTurnId } = await f.ended();
        expect(completedTurnId).toEqual(expect.any(String));
        expect(limitEnded).not.toHaveBeenCalled();
        expect(turnEnded).toHaveBeenCalledExactlyOnceWith(
          f.id,
          completedTurnId,
          "usage-limit",
          expect.any(Number),
          undefined,
          null,
          expect.any(Number),
          true,
        );
        // Read the first completed state for this turn even if /usage has already updated the live view.
        const firstCompleted = f.events.find(
          ({ sessionId, type, payload }) =>
            sessionId === f.id && type === "state" && payload.completedTurnId === completedTurnId,
        );
        expect(firstCompleted?.payload.usageLimit).toMatchObject({ manual: "reset-unknown" });
        await vi.waitFor(
          async () =>
            expect((await f.live()).usageLimit).toEqual({
              agent: "devin",
              resetsAt,
              kind: null,
              scope: null,
              message: DAILY_QUOTA,
              continueAt: resetsAt + 30_000,
              manual: null,
              autoContinues: 0,
            }),
          { timeout: 15_000 },
        );
        expect(f.log("usage.log")).toBe("start\n");
        expect((await f.features())["usage-limit-cancel"]).toEqual({ available: true });
        f.turn();
        await vi.advanceTimersByTimeAsync(resetsAt + 30_000 - Date.now() + 1_000);
        if (pauseDelegation) {
          expect(f.log("prompts.log")).not.toContain(AUTO_CONTINUE_TEXT.devin);
          expect((await f.live()).usageLimit).toMatchObject({ continueAt: resetsAt + 30_000 });
          paused = false;
          f.web.resumeDueUsageLimit(f.id);
          await vi.advanceTimersByTimeAsync(1);
        }
        await vi.waitFor(() => expect(f.log("prompts.log")).toContain(AUTO_CONTINUE_TEXT.devin), {
          timeout: 10_000,
        });
        // The continue went through: the limit is over, also for a later run of AgentKib.
        await vi.waitFor(async () => expect((await f.live()).usageLimit ?? null).toBeNull(), {
          timeout: 10_000,
        });
        const continuation = await f.ended();
        expect(continuation.usageLimit ?? null).toBeNull();
        expect(continuation.completedTurnId).not.toBe(completedTurnId);
        expect(taskStarted.mock.calls).toEqual([
          [f.id, expect.any(String), continuation.completedTurnId, undefined, true],
        ]);
        expect(readManagedUsageLimit(f.root, f.id)).toBeNull();
        expect(limitEnded).toHaveBeenCalledExactlyOnceWith(f.id);
      },
    );

    async function reachDailyLimit(f: ReturnType<typeof fixture>) {
      f.turn({ stderr: DAILY_QUOTA, code: 1 });
      await runTurn(f, () => f.send("Initial"));
      const live = await f.live();
      expect(live.usageLimit).toMatchObject({ manual: "reset-unknown" });
      return live;
    }

    it("keeps a new Project Agent report out of a Devin session even with an empty queue", async () => {
      const f = fixture();
      await reachDailyLimit(f);
      f.turn();
      const controls = new MessageLeadReports({
        live: f.live,
        queue: () => f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        control: (request, report) =>
          f.web.managedControl(request, false, { report }) as Promise<Record<string, unknown>>,
      });
      await expect(controls.send(f.id, "phone", "Worker report", () => true)).rejects.toMatchObject(
        { message: "usage-limit" },
      );
      expect(f.log("prompts.log")).toBe("Initial\n");
      expect(readManagedUsageLimit(f.root, f.id)?.limit.manual).toBe("reset-unknown");
    });

    it("does not release Devin's hold when a personal recovery turn fails", async () => {
      const f = fixture();
      const initial = await reachDailyLimit(f);
      f.turn({ stderr: "synthetic upstream failure", code: 1 });
      await runTurn(f, () => f.send("Check quota again"));
      expect((await f.live()).completedTurnId).not.toBe(initial.completedTurnId);
      expect(readManagedUsageLimit(f.root, f.id)?.limit.manual).toBe("reset-unknown");
      expect((await f.live()).usageLimit).toMatchObject({ manual: "reset-unknown" });
      expect(f.log("prompts.log")).toBe("Initial\nCheck quota again\n");
    });

    function quotaProject(observeEvent?: (event: Event) => void, designated = true) {
      let orchestration: OrchestrationService;
      const f = fixture((id) => orchestration?.userDelegationPaused(id) === true, {
        usageLeadAuthority: (id) => orchestration?.usageLeadAuthority(id),
        serialLeadReports: () => orchestration?.serialLeadReports,
        observeEvent,
      });
      const reports = new MessageLeadReports({
        dataDir: () => f.root,
        receipt: leadReportReceiptReader(() => f.root),
        live: f.live,
        usage: (id) => f.web.leadUsage(id),
        queue: () =>
          f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }) as Promise<{
            data: Record<string, unknown>[];
          }>,
        control: (request, report) =>
          f.web.managedControl(request, false, { report }) as Promise<Record<string, unknown>>,
      });
      const live = vi.fn(f.live);
      const progress = new Map<
        string,
        { submitted: PromiseWithResolvers<void>; finished: PromiseWithResolvers<void> }
      >();
      orchestration = new OrchestrationService(
        f.root,
        "quota-test-boot",
        {
          live,
          control: (value) => f.web.managedControl(value),
          events: async () => [],
          session: (id) =>
            id === f.id ? { agent: "devin", workspaceId: "workspace", title: null } : null,
          managed: async () => true,
          workspaces: () => [{ id: "workspace", name: "Fixture" }],
          leadUsage: (id) => f.web.leadUsage(id),
          resumeDueUsageLimit: (id) => f.web.resumeDueUsageLimit(id),
        },
        (id) => id === f.id,
        async (id, device, text, canSend, reportId, _timing, options) => {
          const joined = await reports.send(id, device, text, canSend, reportId, options);
          for (const [part, signals] of progress)
            if (text.includes(part)) signals.submitted.resolve();
          return joined;
        },
      );
      cleanups.push(() => orchestration.close());
      if (designated)
        orchestration.registry.create({
          sessionId: f.id,
          deviceId: "phone",
          createdAt: new Date().toISOString(),
          paused: false,
          reason: null,
          scope: defaultLeadScope(["workspace"]),
        });
      let recovery: Promise<void> | void;
      const scheduledLimit = Promise.withResolvers<void>();
      const manualLimit = Promise.withResolvers<void>();
      const observe = (turnEnded: () => void = () => {}) =>
        f.web.observeLanes({
          waiting: vi.fn(),
          turnEnded: () => {
            const prompts = f.log("prompts.log");
            for (const [part, signals] of progress)
              if (prompts.includes(part)) signals.finished.resolve();
            turnEnded();
          },
          usageChanged: (id) => {
            orchestration.usageChanged(id);
            if (id !== f.id) return;
            const usage = f.web.leadUsage(id);
            if (usage === "manual") manualLimit.resolve();
            if (usage === "scheduled") scheduledLimit.resolve();
          },
          limitEnded: (id) => {
            recovery = orchestration.limitEnded(id);
          },
        });
      const run = async (send: () => Promise<unknown>) => {
        const ended = Promise.withResolvers<void>();
        recovery = undefined;
        observe(() => ended.resolve());
        expect(await send()).toMatchObject({ accepted: true });
        await ended.promise;
        await recovery;
      };
      observe();
      const stage = (text: string) => {
        const reportId = randomUUID();
        progress.set(text, {
          submitted: Promise.withResolvers<void>(),
          finished: Promise.withResolvers<void>(),
        });
        orchestration.registry.update(f.id, (lead) => {
          (lead.reportDeliveries ??= []).push({ reportId, text });
        });
        return reportId;
      };
      return {
        f,
        orchestration,
        reports,
        stage,
        observe,
        live,
        run,
        manualLimit: manualLimit.promise,
        scheduledLimit: scheduledLimit.promise,
        progress: (text: string) => progress.get(text)!,
      };
    }

    it.each([
      ["empty host queue", false, ["First report"]],
      ["host backlog", true, []],
      ["orchestration backlog", false, ["First report", "Second report"]],
      ["both backlogs", true, ["First report", "Second report"]],
      ["no subsequent reports", false, []],
    ] as const)(
      "keeps the Devin Project Agent recoverable with %s",
      async (_name, serial, pending) => {
        const { f, orchestration, stage, live, run, manualLimit, progress } = quotaProject();
        f.turn({ hold: serial, stderr: DAILY_QUOTA, code: 1 });
        await run(async () => {
          const result = await f.send("Initial");
          if (serial) {
            await f.control("queue-add", { text: "Still waiting at host" });
            f.turn({ stderr: DAILY_QUOTA, code: 1 });
          }
          return result;
        });
        await manualLimit;
        const overview = await orchestration.overview(f.id);
        expect(overview).toMatchObject({ paused: true, reason: "usage-limit" });
        expect(overview?.recovering).toBeUndefined();
        expect(live).not.toHaveBeenCalled();
        const ids = pending.map(stage);
        await orchestration.catchUp();
        expect(
          orchestration.status(f.id)?.reportDeliveries?.map(({ reportId }) => reportId) ?? [],
        ).toEqual(ids);
        expect((await f.web.serialScheduleList())[0]?.next ?? null).toBeNull();
        expect(f.log("prompts.log")).toBe("Initial\n");

        // A bare wake and a panel resume do not supply a successful native result.
        await orchestration.limitEnded(f.id);
        expect(orchestration.resume(f.id, "phone").reason).toBe("usage-limit");
        expect(f.log("prompts.log")).toBe("Initial\n");
        f.turn();
        if (serial) {
          await f.control("send", { allowQueue: true, text: "My new message" });
          await run(() => dispatchNext(f));
          expect(f.log("prompts.log")).toBe("Initial\nStill waiting at host\n");
          await run(() => dispatchNext(f));
        } else {
          await run(() => f.send("My new message"));
        }
        expect(orchestration.status(f.id)).toMatchObject({ paused: false, reason: null });
        await Promise.all(pending.map((report) => progress(report).submitted.promise));
        for (const report of pending) {
          if ((await f.web.serialScheduleList())[0]?.next) await run(() => dispatchNext(f));
          await progress(report).finished.promise;
        }
        const prompts = f.log("prompts.log");
        const person = prompts.indexOf("My new message");
        expect(person).toBeGreaterThan(0);
        for (const report of pending) expect(prompts.indexOf(report)).toBeGreaterThan(person);
        for (const report of pending) expect(prompts.split(report)).toHaveLength(2);
      },
    );

    it("reconstructs a Devin lead hold after restart without opening or resending", async () => {
      const { f, orchestration, stage, observe, run } = quotaProject();
      f.turn({ stderr: DAILY_QUOTA, code: 1 });
      await run(() => f.send("Initial"));
      await f.restart();
      observe();
      stage("Retained report");
      await orchestration.catchUp();
      expect(orchestration.status(f.id)).toMatchObject({ paused: true, reason: "usage-limit" });
      expect((await orchestration.overview(f.id))?.recovering).toBeUndefined();
      expect(f.log("prompts.log")).toBe("Initial\n");
    });

    it("keeps the Devin lead waiting when the logged-in account changes before recovery", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
      vi.spyOn(Math, "random").mockReturnValue(0);
      const { f, orchestration, run, manualLimit, scheduledLimit } = quotaProject();
      const resetsAt = minuteAfter(60 * 60_000);
      f.usage(usageLine("Daily", 100, resetsAt));
      f.turn({ stderr: DAILY_QUOTA, code: 1 });
      await run(() => f.send("Initial"));
      await scheduledLimit;
      expect((await f.live()).usageLimit?.continueAt).toBe(resetsAt + 30_000);
      f.accountName("other-account");
      f.turn();
      await vi.advanceTimersByTimeAsync(resetsAt + 30_000 - Date.now() + 1_000);
      await manualLimit;
      expect(orchestration.roles().get(f.id)).toMatchObject({ requiresUser: true, paused: true });
      expect(f.log("prompts.log")).toBe("Initial\n");
      expect(readManagedUsageLimit(f.root, f.id)?.limit.continueAt).toBeNull();
    });

    it("does not rearm a Devin usage probe overtaken by device revocation", async () => {
      const { f, orchestration, run } = quotaProject();
      const panel = Promise.withResolvers<devinUsage.DevinUsageWindow[]>();
      const started = Promise.withResolvers<void>();
      const terminal = vi.spyOn(DevinQuotaRecovery.prototype, "terminal");
      vi.spyOn(devinUsage, "readDevinUsage").mockImplementationOnce(() => {
        started.resolve();
        return panel.promise;
      });
      f.turn({ stderr: DAILY_QUOTA, code: 1 });
      await run(() => f.send("Initial"));
      await started.promise;
      orchestration.invalidateDevice("phone");
      f.web.invalidateUsageLimitDevice("phone");
      panel.resolve([{ label: "Daily", usedPercent: 100, resetsAt: minuteAfter(60 * 60_000) }]);
      const probe = terminal.mock.results[0]?.value;
      expect(probe).toBeInstanceOf(Promise);
      await probe;
      expect(readManagedUsageLimit(f.root, f.id)?.limit.continueAt).toBeNull();
      expect(orchestration.status(f.id)?.reason).toBe("authorization-changed");
      expect(f.log("prompts.log")).toBe("Initial\n");
    });

    it.each(["new device", "revoked device", "new registration", "same owner"] as const)(
      "holds reports after the first native quota hit with %s",
      async (handoff) => {
        const probe = vi.spyOn(devinUsage, "readDevinUsage").mockResolvedValue(null);
        const submitted = Promise.withResolvers<void>();
        const { f, orchestration, observe, stage } = quotaProject(({ type, payload }) => {
          if (type === "state" && payload.status === "running") submitted.resolve();
        });
        const terminal = Promise.withResolvers<void>();
        const terminated = vi.spyOn(DevinQuotaRecovery.prototype, "terminal");
        observe(() => terminal.resolve());
        f.turn({ hold: true });
        expect(await f.send("Initial")).toMatchObject({ accepted: true });
        await submitted.promise;
        expect(readManagedUsageLimit(f.root, f.id)).toBeNull();
        const original = orchestration.usageLeadAuthority(f.id)!;
        if (handoff === "new registration") {
          expect(await orchestration.release(f.id)).toBe(true);
          orchestration.designate({ sessionId: f.id, deviceId: "phone", workspaceId: "workspace" });
          expect(orchestration.usageLeadAuthority(f.id)?.generation).not.toBe(original.generation);
        } else if (handoff !== "same owner") {
          if (handoff === "revoked device") {
            orchestration.invalidateDevice("phone");
            f.web.invalidateUsageLimitDevice("phone");
          }
          orchestration.resume(f.id, "desktop-local");
          expect(orchestration.usageLeadAuthority(f.id)?.deviceId).toBe("desktop-local");
        }
        f.turn({ stderr: DAILY_QUOTA, code: 1 });
        await terminal.promise;
        await terminated.mock.results[0]?.value;
        expect(terminated).toHaveBeenCalledWith(
          f.id,
          f.workspace,
          expect.objectContaining({ usageLimit: expect.any(Object) }),
          true,
        );
        f.turn();
        const reportId = stage("Report after first quota hit");
        await orchestration.catchUp();
        expect(f.web.leadUsage(f.id)).toBe("manual");
        expect(orchestration.status(f.id)).toMatchObject({
          paused: true,
          reason: "usage-limit",
          reportDeliveries: [expect.objectContaining({ reportId })],
        });
        expect(readManagedUsageLimit(f.root, f.id)?.limit).toMatchObject({ continueAt: null });
        expect(probe).toHaveBeenCalledTimes(handoff === "same owner" ? 1 : 0);
        expect(f.log("prompts.log")).toBe("Initial\n");
      },
    );

    function acceptDelegation(orchestration: OrchestrationService, id: string, deviceId: string) {
      orchestration.pause(id);
      orchestration.resume(id, deviceId);
    }

    it.each(["handoff and return", "pause and resume", "no change"] as const)(
      "keeps only a current Devin quota probe eligible for a reservation after %s",
      async (change) => {
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "Date"],
          shouldAdvanceTime: true,
        });
        vi.spyOn(Math, "random").mockReturnValue(0);
        const { f, orchestration, run, stage } = quotaProject();
        const panel = Promise.withResolvers<devinUsage.DevinUsageWindow[]>();
        const started = Promise.withResolvers<void>();
        const ended = vi.spyOn(DevinQuotaRecovery.prototype, "terminal");
        vi.spyOn(devinUsage, "readDevinUsage").mockImplementationOnce(() => {
          started.resolve();
          return panel.promise;
        });
        const resetsAt = minuteAfter(60 * 60_000);
        f.turn({ stderr: DAILY_QUOTA, code: 1 });
        await run(() => f.send("Initial"));
        await started.promise;
        const before = orchestration.usageLeadAuthority(f.id)!;
        try {
          if (change === "handoff and return") {
            acceptDelegation(orchestration, f.id, "desktop-local");
            expect(orchestration.usageLeadAuthority(f.id)?.deviceId).toBe("desktop-local");
            await vi.advanceTimersByTimeAsync(5_000);
            acceptDelegation(orchestration, f.id, "phone");
          } else if (change === "pause and resume") {
            orchestration.pause(f.id);
            orchestration.resume(f.id, "phone");
          }
          expect(orchestration.usageLeadAuthority(f.id)).toMatchObject({
            deviceId: before.deviceId,
            generation: before.generation,
          });
        } finally {
          panel.resolve([{ label: "Daily", usedPercent: 100, resetsAt }]);
          await ended.mock.results[0]?.value;
        }
        const invalidated = change === "handoff and return";
        expect(f.web.leadUsage(f.id)).toBe(invalidated ? "manual" : "scheduled");
        expect(readManagedUsageLimit(f.root, f.id)?.limit.continueAt).toBe(
          invalidated ? null : resetsAt + 30_000,
        );
        if (invalidated) {
          f.turn();
          const reportId = stage("Report retained after device return");
          await vi.advanceTimersByTimeAsync(resetsAt + 31_000 - Date.now());
          await orchestration.catchUp();
          expect(f.log("prompts.log")).toBe("Initial\n");
          expect(orchestration.status(f.id)?.reportDeliveries).toMatchObject([{ reportId }]);
        }
      },
    );

    it.each(["query", "reservation", "FIFO permit"] as const)(
      "revokes an ordinary Devin session's quota %s across a lead role round trip",
      async (kind) => {
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "Date"],
          shouldAdvanceTime: true,
        });
        vi.spyOn(Math, "random").mockReturnValue(0);
        const { f, orchestration, run, observe } = quotaProject(undefined, false);
        const panel = Promise.withResolvers<devinUsage.DevinUsageWindow[] | null>();
        const started = Promise.withResolvers<void>();
        const terminal = vi.spyOn(DevinQuotaRecovery.prototype, "terminal");
        vi.spyOn(devinUsage, "readDevinUsage").mockImplementationOnce(() => {
          started.resolve();
          return panel.promise;
        });
        const fifo = kind === "FIFO permit";
        const resetsAt = minuteAfter(60 * 60_000);
        const read = () =>
          panel.resolve(fifo ? null : [{ label: "Daily", usedPercent: 100, resetsAt }]);
        f.turn({ hold: fifo, stderr: DAILY_QUOTA, code: 1 });
        await run(async () => {
          const result = await f.send("Initial");
          if (fifo) {
            await f.control("queue-add", { text: "Earlier" });
            f.turn({ stderr: DAILY_QUOTA, code: 1 });
          }
          return result;
        });
        await started.promise;
        if (kind !== "query") {
          read();
          await terminal.mock.results[0]?.value;
          expect(f.web.leadUsage(f.id)).toBe(fifo ? "manual" : "scheduled");
        }
        let prepared: Awaited<ReturnType<typeof prepareNext>> | undefined;
        if (fifo) {
          expect(await f.control("send", { allowQueue: true, text: "Later" })).toMatchObject({
            accepted: true,
            queuedSubmission: { status: "pending" },
          });
          prepared = await prepareNext(f);
        }
        expect(orchestration.status(f.id)).toBeFalsy();
        orchestration.designate({
          sessionId: f.id,
          deviceId: "desktop-local",
          workspaceId: "workspace",
        });
        orchestration.pause(f.id);
        expect(orchestration.resume(f.id, "phone").deviceId).toBe("phone");
        expect(await orchestration.release(f.id)).toBe(true);
        expect(orchestration.status(f.id)).toBeFalsy();
        if (kind === "query") {
          read();
          await terminal.mock.results[0]?.value;
        }
        f.turn();
        const ended = Promise.withResolvers<void>();
        observe(() => ended.resolve());
        if (prepared) {
          const result = await f.web.serialSchedule(prepared);
          if (result.accepted) await ended.promise;
          expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
          expect(
            await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
          ).toMatchObject({
            data: [{ text: "Earlier" }, { text: "Later" }],
          });
        } else {
          await vi.advanceTimersByTimeAsync(resetsAt + 31_000 - Date.now());
          if (f.web.leadUsage(f.id) === "checking") await ended.promise;
          expect(readManagedUsageLimit(f.root, f.id)?.limit.continueAt).toBeNull();
        }
        expect(f.web.leadUsage(f.id)).toBe("manual");
        expect(f.log("prompts.log")).toBe("Initial\n");
      },
    );

    it.each([false, true])(
      "keeps a personal Devin FIFO opportunity when the same hold's probe settles (reset found: %s)",
      async (hasReset) => {
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "Date"],
          shouldAdvanceTime: true,
        });
        vi.spyOn(Math, "random").mockReturnValue(0);
        const { f, run, observe } = quotaProject();
        const panel = Promise.withResolvers<devinUsage.DevinUsageWindow[] | null>();
        const started = Promise.withResolvers<void>();
        const terminal = vi.spyOn(DevinQuotaRecovery.prototype, "terminal");
        vi.spyOn(devinUsage, "readDevinUsage").mockImplementationOnce(() => {
          started.resolve();
          return panel.promise;
        });
        f.turn({ hold: true, stderr: DAILY_QUOTA, code: 1 });
        await run(async () => {
          const result = await f.send("Initial");
          await f.control("queue-add", { text: "Earlier" });
          f.turn({ stderr: DAILY_QUOTA, code: 1 });
          return result;
        });
        await started.promise;
        expect(await f.control("send", { allowQueue: true, text: "Later" })).toMatchObject({
          accepted: true,
          queuedSubmission: { status: "pending" },
        });
        const [before] = await f.web.serialScheduleList();
        expect(before.next).toBeTruthy();
        const prepared = hasReset ? undefined : await prepareNext(f);
        const resetsAt = minuteAfter(60 * 60_000);
        panel.resolve(hasReset ? [{ label: "Daily", usedPercent: 100, resetsAt }] : null);
        expect(terminal.mock.results[0]?.value).toBeInstanceOf(Promise);
        await terminal.mock.results[0]?.value;
        f.turn();
        if (hasReset) {
          const ended = Promise.withResolvers<void>();
          observe(() => ended.resolve());
          const controls = vi.spyOn(f.web.devinSessionProvider(), "control");
          await vi.advanceTimersByTimeAsync(resetsAt + 31_000 - Date.now());
          const automatic = controls.mock.calls.filter(([, , source]) => source === "continuation");
          if (automatic.length) await ended.promise;
          expect(automatic).toHaveLength(0);
          const [after] = await f.web.serialScheduleList();
          expect(after.next).toMatchObject({ itemId: before.next!.itemId });
        }
        expect(f.log("prompts.log")).toBe("Initial\n");
        await run(() => (prepared ? f.web.serialSchedule(prepared) : dispatchNext(f)));
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({
          data: [{ text: "Later", status: "pending" }],
        });
      },
    );

    it("rejects a report if a Devin quota hit arrives after its empty queue was sampled", async () => {
      const { f, run } = quotaProject();
      const read = Promise.withResolvers<void>();
      const hit = Promise.withResolvers<void>();
      const report = new MessageLeadReports({
        live: f.live,
        usage: (id) => f.web.leadUsage(id),
        queue: async () => {
          const empty = await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id });
          read.resolve();
          await hit.promise;
          return empty as { data: Record<string, unknown>[] };
        },
        control: (request, guard) =>
          f.web.managedControl(request, false, { report: guard }) as Promise<
            Record<string, unknown>
          >,
      });
      const sending = report
        .send(f.id, "phone", "Late Worker report", () => true)
        .catch((error) => error);
      await read.promise;
      f.turn({ stderr: DAILY_QUOTA, code: 1 });
      await run(() => f.send("Initial"));
      hit.resolve();
      expect(await sending).toMatchObject({
        message: "usage-limit",
        resumeWhen: expect.any(String),
      });
      expect(f.log("prompts.log")).toBe("Initial\n");
    });

    it.each([
      "pause",
      "pause then resume",
      "new registration",
      "new responsible device",
      "no change",
    ] as const)("rechecks the personal FIFO permit after %s", async (change) => {
      vi.spyOn(devinUsage, "readDevinUsage").mockResolvedValue(null);
      const { f, orchestration, run, manualLimit } = quotaProject();
      f.turn({ hold: true, stderr: DAILY_QUOTA, code: 1 });
      await run(async () => {
        const result = await f.send("Initial");
        await f.control("queue-add", { text: "Earlier" });
        f.turn({ stderr: DAILY_QUOTA, code: 1 });
        return result;
      });
      await manualLimit;
      expect(await f.control("send", { allowQueue: true, text: "Personal" })).toMatchObject({
        accepted: true,
        completed: false,
      });
      const permit = await prepareNext(f);
      if (change === "pause" || change === "pause then resume") {
        orchestration.pause(f.id);
        if (change === "pause then resume")
          expect(orchestration.resume(f.id, "phone").reason).toBe("usage-limit");
      } else if (change === "new registration" || change === "new responsible device") {
        orchestration.registry.update(f.id, (lead) => {
          if (change === "new registration") lead.createdAt = "2026-12-09T01:00:00.000Z";
          else lead.deviceId = "tablet";
        });
      }
      f.turn();
      if (change === "no change") {
        await run(() => f.web.serialSchedule(permit));
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
      } else {
        expect(await f.web.serialSchedule(permit)).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
        });
        expect(f.log("prompts.log")).toBe("Initial\n");
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({ data: [{ text: "Earlier" }, { text: "Personal" }] });
      }
    });

    it.each(["lead-briefing", "quit", "ordinary"] as const)(
      "keeps %s classified when a personal send unlocks a FIFO attempt",
      async (kind) => {
        vi.spyOn(devinUsage, "readDevinUsage").mockResolvedValue(null);
        const { f, orchestration, reports, run, manualLimit } = quotaProject();
        if (kind === "quit") {
          orchestration.registry.registerWorkers(
            f.id,
            () => [
              {
                id: "worker-lane",
                sessionId: "fixture-worker",
                name: "Fixture Worker",
                agent: "devin",
                workspaceId: "workspace",
                policyId: null,
                title: null,
                createdAt: "2026-12-09T00:00:00.000Z",
                reportedTurns: [],
                lastReport: null,
              },
            ],
            null,
          );
        }
        const routing: QueuedReportRouting =
          kind === "quit"
            ? { quitLaneId: "worker-lane" }
            : kind === "lead-briefing"
              ? { kind }
              : {};
        const canSend = Object.assign(() => true, { queueRouting: routing });
        const queue = () => f.web.managedQueueList({ operation: "queue-list", sessionId: f.id });
        f.turn({ hold: true, stderr: DAILY_QUOTA, code: 1 });
        await run(async () => {
          const result = await f.send("Initial");
          await reports.send(f.id, "phone", kind, canSend, undefined, {
            independent: kind !== "ordinary",
          });
          expect(await queue()).toMatchObject({ data: [{ text: kind, status: "pending" }] });
          f.turn({ stderr: DAILY_QUOTA, code: 1 });
          return result;
        });
        await manualLimit;
        expect(await f.control("send", { allowQueue: true, text: "Personal" })).toMatchObject({
          accepted: true,
        });
        f.turn();
        if (kind === "ordinary") {
          await run(() => dispatchNext(f));
          expect(f.log("prompts.log")).toBe("Initial\nordinary\n");
          expect(await queue()).toMatchObject({ data: [{ text: "Personal" }] });
          return;
        }

        expect(await dispatchNext(f)).toMatchObject({
          accepted: false,
          completed: true,
          controlOutcome: "not-dispatched",
        });
        expect(f.log("prompts.log")).toBe("Initial\n");
        expect(await queue()).toMatchObject({ data: [{ text: "Personal" }] });
        const pending = orchestration.status(f.id)?.reportDeliveries;
        expect(pending).toEqual([expect.objectContaining({ ...routing, text: kind })]);

        const delivered = Promise.withResolvers<void>();
        const send = reports.send.bind(reports);
        vi.spyOn(reports, "send").mockImplementation(async (...args) => {
          const sent = await send(...args);
          if (args[2] === kind) delivered.resolve();
          return sent;
        });
        await run(() => dispatchNext(f));
        await delivered.promise;
        await orchestration.catchUp();
        if ((await f.web.serialScheduleList())[0]?.next) await run(() => dispatchNext(f));
        expect(f.log("prompts.log")).toBe(`Initial\nPersonal\n${kind}\n`);
      },
    );

    async function scheduledQuota() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
      vi.spyOn(Math, "random").mockReturnValue(0);
      const resetsAt = minuteAfter(60 * 60_000);
      const probe = vi
        .spyOn(devinUsage, "readDevinUsage")
        .mockResolvedValue([{ label: "Daily", usedPercent: 100, resetsAt }]);
      const scheduled = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let watchStart = false;
      const due = resetsAt + 30_000;
      const project = quotaProject(({ type, payload }) => {
        if (type !== "state") return;
        if ((payload.usageLimit as { continueAt?: number } | null)?.continueAt === due)
          scheduled.resolve();
        if (watchStart && payload.status === "running") started.resolve();
      });
      const { f, run } = project;
      f.turn({ stderr: DAILY_QUOTA, code: 1 });
      await run(() => f.send("Initial"));
      await scheduled.promise;
      watchStart = true;
      return { ...project, started: started.promise, due, probe };
    }

    it.each(
      (["automatic", "personal"] as const).flatMap((source) =>
        (["new registration", "new device", "device handoff and return"] as const).flatMap(
          (change) =>
            (["completed", "limited again"] as const).map(
              (outcome) => [source, change, outcome] as const,
            ),
        ),
      ),
    )(
      "retires the %s turn without settling the current quota after %s (%s)",
      async (source, change, outcome) => {
        const { f, due, orchestration, observe, stage, started, probe } = await scheduledQuota();
        const terminal = Promise.withResolvers<void>();
        observe(() => terminal.resolve());
        const oldLead = orchestration.usageLeadAuthority(f.id)!;
        f.turn({ hold: true });
        if (source === "automatic") await vi.advanceTimersByTimeAsync(due - Date.now() + 100);
        else expect(await f.send("Personal recovery")).toMatchObject({ accepted: true });
        await started;

        if (change === "new registration") {
          expect(await orchestration.release(f.id)).toBe(true);
          orchestration.designate({ sessionId: f.id, deviceId: "phone", workspaceId: "workspace" });
          expect(orchestration.usageLeadAuthority(f.id)?.generation).not.toBe(oldLead.generation);
        } else if (change === "new device") {
          orchestration.invalidateDevice("phone");
          f.web.invalidateUsageLimitDevice("phone");
          orchestration.resume(f.id, "desktop-local");
          expect(orchestration.usageLeadAuthority(f.id)?.deviceId).toBe("desktop-local");
        } else {
          acceptDelegation(orchestration, f.id, "desktop-local");
          expect(orchestration.usageLeadAuthority(f.id)?.deviceId).toBe("desktop-local");
          acceptDelegation(orchestration, f.id, "phone");
          expect(orchestration.usageLeadAuthority(f.id)).toMatchObject({
            deviceId: oldLead.deviceId,
            generation: oldLead.generation,
          });
        }
        expect(orchestration.status(f.id)).toMatchObject({ paused: true, reason: "usage-limit" });
        const reportId = stage("Report for the current lead");
        f.turn(outcome === "completed" ? {} : { stderr: DAILY_QUOTA, code: 1 });
        await terminal.promise;

        expect(f.web.leadUsage(f.id)).toBe("manual");
        expect(readManagedUsageLimit(f.root, f.id)?.limit).toMatchObject({ continueAt: null });
        expect(probe).toHaveBeenCalledOnce();
        await orchestration.catchUp();
        await vi.advanceTimersByTimeAsync(180_000);
        expect(orchestration.status(f.id)).toMatchObject({ paused: true, reason: "usage-limit" });
        expect(orchestration.status(f.id)?.reportDeliveries).toMatchObject([{ reportId }]);
        expect(f.log("prompts.log")).toBe(
          `Initial\n${source === "automatic" ? AUTO_CONTINUE_TEXT.devin : "Personal recovery"}\n`,
        );
      },
    );

    it.each(["person writes", "person is refused before writing"] as const)(
      "gives an empty-queue personal preflight priority over a due continuation (%s)",
      async (outcome) => {
        const { f, due, observe } = await scheduledQuota();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const ended = Promise.withResolvers<void>();
        observe(() => ended.resolve());
        const load = AntigravityAcp.prototype.loadSession;
        vi.spyOn(AntigravityAcp.prototype, "loadSession").mockImplementationOnce(async function (
          ...args
        ) {
          entered.resolve();
          await release.promise;
          if (outcome !== "person writes") throw new Error("Fixture refused before writing");
          return load.apply(this, args);
        });
        const controls = vi.spyOn(f.web.devinSessionProvider() as DevinSessionProvider, "control");
        f.turn();
        await vi.advanceTimersByTimeAsync(due - Date.now() - 900);
        const person = f.control("send", { text: "Real person", allowQueue: true });
        await entered.promise;
        try {
          await vi.advanceTimersByTimeAsync(due - Date.now() + 100);
          expect(
            controls.mock.calls.filter(([, , source]) => source === "continuation"),
          ).toHaveLength(0);
          expect(f.log("prompts.log")).toBe("Initial\n");
        } finally {
          release.resolve();
          await person;
        }
        if (outcome === "person writes") {
          await expect(person).resolves.toMatchObject({ accepted: true });
        } else {
          await expect(person).resolves.toMatchObject({ controlOutcome: "not-dispatched" });
          expect(f.log("prompts.log")).toBe("Initial\n");
          await vi.advanceTimersByTimeAsync(1);
        }
        await ended.promise;
        const text = outcome === "person writes" ? "Real person" : AUTO_CONTINUE_TEXT.devin;
        expect(f.log("prompts.log")).toBe(`Initial\n${text}\n`);
      },
    );

    it("keeps an accepted continuation ahead of a new personal send", async () => {
      const { f, due, observe, started } = await scheduledQuota();
      const ended = Promise.withResolvers<void>();
      observe(() => ended.resolve());
      f.turn({ hold: true });
      await vi.advanceTimersByTimeAsync(due - Date.now() + 100);
      await started;
      expect(await f.control("send", { text: "Later", allowQueue: true })).toMatchObject({
        accepted: true,
        queuedSubmission: { status: "pending" },
      });
      const prompts = `Initial\n${AUTO_CONTINUE_TEXT.devin}\n`;
      expect(f.log("prompts.log")).toBe(prompts);
      f.turn();
      await ended.promise;
      expect(f.web.leadUsage(f.id)).toBe("cleared");
      expect(f.log("prompts.log")).toBe(prompts);
      expect(
        await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
      ).toMatchObject({
        data: [{ text: "Later", status: "pending" }],
      });
    });

    it("does not let the revoked writer settle a different device's current quota", async () => {
      const { f, orchestration, observe, started } = await scheduledQuota();
      const terminal = Promise.withResolvers<void>();
      observe(() => terminal.resolve());
      f.turn({ hold: true });
      expect(
        await f.control("send", { text: "Personal recovery", deviceId: "guest" }),
      ).toMatchObject({
        accepted: true,
      });
      await started;
      f.web.invalidateUsageLimitDevice("guest");
      expect(orchestration.usageLeadAuthority(f.id)?.deviceId).toBe("phone");
      f.turn();
      await terminal.promise;
      expect(f.web.leadUsage(f.id)).toBe("manual");
      expect(orchestration.status(f.id)).toMatchObject({ paused: true, reason: "usage-limit" });
    });

    it("keeps a quota-clear observation bound to its completed delegation", async () => {
      const { f, orchestration, run } = await scheduledQuota();
      f.turn();
      await run(() => f.send("Personal recovery"));
      expect(f.web.leadUsage(f.id)).toBe("cleared");
      expect(await orchestration.release(f.id)).toBe(true);
      orchestration.designate({ sessionId: f.id, deviceId: "phone", workspaceId: "workspace" });
      expect(f.web.leadUsage(f.id)).toBe("unrestricted");
    });

    async function devinFifoQueue({ limited = true } = {}) {
      const f = fixture();
      offerSwe21(f);
      if (limited) await reachDailyLimit(f);
      else await runTurn(f, () => f.send("Initial"));
      const next = async () => (await f.web.serialScheduleList())[0]?.next;
      await f.control("queue-pause");
      await f.control("queue-add", { text: "Earlier" });
      expect(await f.control("settings", { model: "swe-2.1", effort: "max" })).toMatchObject({
        accepted: true,
      });
      await f.control("queue-resume");
      if (limited) expect(await next()).toBeNull();
      return { f, next };
    }

    async function prepareNext(f: ReturnType<typeof fixture>) {
      const [session] = await f.web.serialScheduleList();
      const head = session!.next!;
      const attempt = {
        sessionId: f.id,
        expectedRevision: session!.revision,
        runtimeBootId: session!.runtimeBootId,
        itemId: head.itemId,
        deviceId: head.deviceId,
        requestId: head.requestId,
      };
      const permit = await f.web.serialSchedule({ ...attempt, operation: "schedule-prepare" });
      expect(permit).toMatchObject({ accepted: true });
      return { ...attempt, operation: "schedule-dispatch", permitId: permit.permitId };
    }

    async function dispatchNext(f: ReturnType<typeof fixture>) {
      return f.web.serialSchedule(await prepareNext(f));
    }

    it.each(["list", "schedule-prepare", "schedule-dispatch", "queue-add", "send"] as const)(
      "keeps the limited Devin FIFO attempt when saving settings overlaps %s",
      async (operation) => {
        vi.spyOn(devinUsage, "readDevinUsage").mockResolvedValue(null);
        const { f, next } = await devinFifoQueue();
        const queue = () => f.web.managedQueueList({ operation: "queue-list", sessionId: f.id });
        const earlier = (await queue())!.data[0]!.id;
        const adding = operation === "queue-add" || operation === "send";
        if (!adding) {
          expect(await f.control("send", { text: "Later", allowQueue: true })).toMatchObject({
            accepted: true,
          });
          expect(await next()).toMatchObject({ itemId: earlier });
        }
        const original = await next();
        const permit = operation === "schedule-dispatch" ? await prepareNext(f) : undefined;
        const live = await f.live();
        const scope = {
          sessionId: f.id,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
        };
        const save = f.web.managedControl({
          ...scope,
          operation: "settings",
          deviceId: "phone",
          requestId: randomUUID(),
          experimentalEnabled: true,
          permissionMode: "auto",
        });
        const concurrent = adding
          ? f.web.managedControl({
              ...scope,
              operation,
              deviceId: "phone",
              requestId: randomUUID(),
              experimentalEnabled: true,
              text: "Later",
              ...(operation === "send" && { allowQueue: true }),
            })
          : operation === "list"
            ? f.web.serialScheduleList()
            : f.web
                .serialSchedule(
                  permit ?? {
                    ...scope,
                    operation,
                    itemId: original!.itemId,
                    deviceId: original!.deviceId,
                    requestId: original!.requestId,
                  },
                )
                .catch((error: unknown) => {
                  if (operation !== "schedule-prepare" || !(error instanceof Error)) throw error;
                  expect(error.message).toBe("session-busy");
                });

        const [saved, result] = await Promise.all([save, concurrent]);
        expect(saved).toMatchObject({ accepted: true });
        if (adding) expect(result).toMatchObject({ accepted: true });
        if (permit) expect(result).toMatchObject({ controlOutcome: "not-dispatched" });
        expect(f.log("prompts.log")).toBe("Initial\n");
        expect(await queue()).toMatchObject({
          data: [
            { id: earlier, text: "Earlier", status: "pending" },
            { text: "Later", status: "pending" },
          ],
        });

        expect(await next()).toMatchObject({ itemId: earlier });
        f.turn();
        await runTurn(f, () => dispatchNext(f));
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
        expect(f.log("permissions.log")).toBe("auto\n");
        expect(await queue()).toMatchObject({ data: [{ text: "Later", status: "pending" }] });
      },
    );

    it.each([
      ["Error: not logged in", "devin-login-required"],
      ["Error: this workspace is untrusted", "devin-workspace-untrusted"],
    ])("keeps a Devin pause for %s when another setting is saved", async (native, reason) => {
      const f = fixture();
      const queue = () => f.web.managedQueueList({ operation: "queue-list", sessionId: f.id });
      await f.control("queue-add", { text: "Pending" });
      const prepared = await prepareNext(f);
      const refusal = path.join(f.root, "bin", "refuse-attach");
      writeFileSync(refusal, native);
      expect(await f.web.serialSchedule(prepared)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason,
      });
      const held = {
        paused: true,
        reason,
        data: [{ id: prepared.itemId, text: "Pending", status: "pending" }],
      };
      expect(await queue()).toMatchObject(held);
      rmSync(refusal);
      expect(await f.control("settings", { permissionMode: "auto" })).toMatchObject({
        accepted: true,
      });
      expect.soft(await queue()).toMatchObject(held);
      expect.soft(await f.web.serialScheduleList()).toMatchObject([{ next: null }]);
      expect(f.log("prompts.log")).toBe("");
      expect(await f.control("queue-resume")).toMatchObject({ accepted: true });
      await runTurn(f, () => dispatchNext(f));
      expect(f.log("prompts.log")).toBe("Pending\n");
    });

    it.each([
      [true, false, false],
      [true, true, false],
      [true, true, true],
      [false, true, true],
    ] as const)(
      "refreshes the same Devin FIFO intent after settings are saved (limited: %s, old permit: %s, write boundary: %s)",
      async (limited, takePermit, atWrite) => {
        vi.spyOn(devinUsage, "readDevinUsage").mockResolvedValue(null);
        const { f, next } = await devinFifoQueue({ limited });
        // The personal item provides permission to try the earlier head, not itself.
        expect(await f.control("send", { text: "Later", allowQueue: true })).toMatchObject({
          accepted: true,
        });
        const original = await next();
        expect(original).toBeTruthy();
        const oldPermit = takePermit ? await prepareNext(f) : null;
        const revision = (await f.live()).revision;
        const selection = { effort: "medium", permissionMode: "auto" };
        f.turn();
        if (atWrite) {
          const lookup = Promise.withResolvers<void>();
          const nativeModel = Promise.withResolvers<string>();
          vi.spyOn(f.readers, "devinSessionModel").mockImplementationOnce(() => {
            lookup.resolve();
            return nativeModel.promise;
          });
          const save = f.control("settings", selection);
          try {
            await Promise.race([
              lookup.promise,
              save.then(() => {
                throw new Error("The settings write bypassed the held lookup");
              }),
            ]);
            const statesAtWrite: unknown[] = [];
            const prompt = AntigravityAcp.prototype.prompt;
            const pendingNative = vi
              .spyOn(AntigravityAcp.prototype, "prompt")
              .mockImplementationOnce(function (this: AntigravityAcp, ...args) {
                nativeModel.resolve("swe-2-1-max");
                const [sessionId, input, beforeWrite] = args;
                return prompt.call(this, sessionId, input, () => {
                  const file = path.join(f.root, "devin-session-settings.json");
                  statesAtWrite.push(JSON.parse(readFileSync(file, "utf8"))["brisk-otter"]);
                  beforeWrite?.();
                });
              });
            const rejected = await f.web.serialSchedule(oldPermit!);
            expect(pendingNative).toHaveBeenCalledOnce();
            expect(statesAtWrite).toEqual([expect.objectContaining(selection)]);
            expect
              .soft(rejected)
              .toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
          } finally {
            nativeModel.resolve("swe-2-1-max");
            expect(await save).toMatchObject({ accepted: true, appliesTo: "next-turn" });
          }
        } else {
          expect(await f.control("settings", selection)).toMatchObject({ accepted: true });
          if (oldPermit) {
            expect(await f.web.serialSchedule(oldPermit)).toMatchObject({
              accepted: false,
              controlOutcome: "not-dispatched",
            });
          }
        }
        expect.soft(f.log("prompts.log")).toBe("Initial\n");
        expect(await f.live()).toMatchObject({ revision: Number(revision) + 1 });
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({
          paused: false,
          data: [
            { id: original!.itemId, text: "Earlier", status: "pending" },
            { text: "Later", status: "pending" },
          ],
        });
        expect(await next()).toMatchObject({ itemId: original!.itemId });
        await runTurn(f, () => dispatchNext(f));
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
        expect(f.log("efforts.log")).toBe(atWrite ? "max\nmedium\n" : "medium\n");
        expect(f.log("permissions.log")).toBe("auto\n");
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({
          paused: false,
          data: [{ text: "Later", status: "pending" }],
        });
      },
    );

    it.each([
      ["send", true],
      ["queue-add", true],
      ["send", false],
    ] as const)(
      "retries only the FIFO head once after a personal %s while Devin is limited (limited again: %s)",
      async (operation, limitedAgain) => {
        const { f, next } = await devinFifoQueue();

        const fields = {
          requestId: randomUUID(),
          expectedRevision: (await f.live()).revision,
          text: "Later",
          ...(operation === "send" && { allowQueue: true }),
        };
        const ack = await f.control(operation, fields);
        expect(ack).toMatchObject({ accepted: true, queuedSubmission: { status: "pending" } });
        expect(await f.control(operation, fields)).toEqual(ack);
        const head = await next();
        expect(head).toBeTruthy();
        expect(await next()).toEqual(head);
        expect(readManagedUsageLimit(f.root, f.id)).not.toBeNull();
        if (!limitedAgain) f.turn();
        await runTurn(f, () => dispatchNext(f));
        const end = await f.live();
        expect(await f.control(operation, fields)).toEqual(ack);
        if (limitedAgain) {
          expect(end.usageLimit).toMatchObject({ manual: "reset-unknown" });
          expect(await next()).toBeNull();
        } else {
          expect(end.usageLimit ?? null).toBeNull();
          expect(readManagedUsageLimit(f.root, f.id)).toBeNull();
          expect(await next()).toMatchObject({ originRequestId: fields.requestId });
        }
        expect(f.log("models.log")).toBe("swe-2-1-medium\n");
        expect(f.log("efforts.log")).toBe("max\n");
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({ paused: false, data: [{ text: "Later", status: "pending" }] });
      },
    );

    it.each(["medium", "max"] as const)(
      "takes the same FIFO head with a new permit after saving the %s effort",
      async (effort) => {
        const { f, next } = await devinFifoQueue();
        await f.control("send", { text: "Later", allowQueue: true });
        const prepared = await prepareNext(f);
        expect(await f.control("settings", { effort })).toMatchObject({
          accepted: true,
          appliesTo: "next-turn",
        });
        expect(await f.web.serialSchedule(prepared)).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
        });
        expect(f.log("prompts.log")).toBe("Initial\n");

        const replacement = await prepareNext(f);
        expect(replacement.itemId).toBe(prepared.itemId);
        expect(replacement.permitId).not.toBe(prepared.permitId);
        await runTurn(f, () => f.web.serialSchedule(replacement));
        expect(await next()).toBeNull();
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
        expect(f.log("efforts.log")).toBe(`${effort}\n`);
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({ data: [{ text: "Later", status: "pending" }] });
      },
    );

    it("releases a prepared FIFO head immediately when its retry is withdrawn before dispatch", async () => {
      const { f, next } = await devinFifoQueue();
      const requestId = randomUUID();
      expect(
        await f.control("send", { allowQueue: true, text: "Withdraw", requestId }),
      ).toMatchObject({
        accepted: true,
        queuedSubmission: { id: requestId },
      });
      const prepared = await prepareNext(f);
      expect(await f.control("queue-delete", { queuedSubmissionId: requestId })).toMatchObject({
        accepted: true,
      });
      expect(await f.web.serialSchedule(prepared)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-busy",
      });
      expect(f.log("prompts.log")).toBe("Initial\n");

      expect(await f.control("send", { allowQueue: true, text: "Retry" })).toMatchObject({
        accepted: true,
        queuedSubmission: { status: "pending" },
      });
      expect(await next()).toMatchObject({ itemId: prepared.itemId });
      f.turn();
      await runTurn(f, () => dispatchNext(f));
      expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
      expect(
        await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
      ).toMatchObject({
        data: [{ text: "Retry", status: "pending" }],
      });
    });

    it.each(["send", "queue-add"] as const)(
      "keeps an edited personal %s eligible after withdrawing the other retry source",
      async (operation) => {
        const { f, next } = await devinFifoQueue();
        const submit = async (text: string) => {
          const result = await f.control(operation, {
            text,
            ...(operation === "send" && { allowQueue: true }),
          });
          expect(result).toMatchObject({ accepted: true });
          return (result.queuedSubmission as { id: string }).id;
        };
        const edited = await submit("B");
        const head = await next();
        const withdrawn = await submit("C");
        expect(
          await f.control("queue-update", { queuedSubmissionId: edited, text: "B edited" }),
        ).toMatchObject({ accepted: true, queuedSubmission: { id: edited } });
        expect(await f.control("queue-delete", { queuedSubmissionId: withdrawn })).toMatchObject({
          accepted: true,
        });
        expect(await next()).toMatchObject({ itemId: head!.itemId });
        await runTurn(f, () => dispatchNext(f));
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
        expect(await next()).toBeNull();
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({ data: [{ id: edited, text: "B edited", status: "pending" }] });
      },
    );

    it("does not make an ineligible edited item a retry source", async () => {
      const { f, next } = await devinFifoQueue();
      const queue = await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id });
      const earlier = (queue.data as { id: string }[])[0]!.id;
      const later = await f.control("send", { allowQueue: true, text: "Retry" });
      expect(await next()).toBeTruthy();
      expect(
        await f.control("queue-update", { queuedSubmissionId: earlier, text: "Edited head" }),
      ).toMatchObject({ accepted: true });
      expect(
        await f.control("queue-delete", {
          queuedSubmissionId: (later.queuedSubmission as { id: string }).id,
        }),
      ).toMatchObject({ accepted: true });
      expect(await next()).toBeNull();
      expect(f.log("prompts.log")).toBe("Initial\n");
    });

    it.each([false, true])(
      "retires Devin quota retry on committed disable, without a scheduler read (claimed: %s)",
      async (claim) => {
        const { f, next } = await devinFifoQueue();
        const live = await f.live();
        await f.control("send", { text: "Old retry", allowQueue: true });
        const head = await next();
        expect(head).toBeTruthy();
        const permit = claim ? await prepareNext(f) : undefined;
        const policy = f.web.providerSettings;
        const off = {
          action: "change",
          agent: "devin",
          enabled: false,
          expectedRevision: 0,
        } as const;
        const confirmation = policy.request(off);
        const disabled =
          confirmation.status === "confirmation-required"
            ? policy.request({ ...off, confirmationToken: confirmation.impact.confirmationToken })
            : confirmation;
        expect(disabled).toMatchObject({ status: "ok" });
        expect(policy.request({ ...off, enabled: true, expectedRevision: 1 })).toMatchObject({
          status: "ok",
        });
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: f.id }),
        ).toMatchObject({
          paused: true,
          data: [
            { text: "Earlier", status: "pending" },
            { text: "Old retry", status: "pending" },
          ],
        });
        expect(await f.control("queue-resume")).toMatchObject({ accepted: true });
        expect(await f.live()).toMatchObject({
          revision: live.revision,
          usageLimit: { manual: "reset-unknown" },
        });
        expect(await next()).toBeNull();
        expect(f.log("prompts.log")).toBe("Initial\n");
        expect(await f.control("send", { text: "Fresh retry", allowQueue: true })).toMatchObject({
          accepted: true,
        });
        expect(await next()).toMatchObject({ itemId: head!.itemId });
        if (permit)
          await expect(f.web.serialSchedule(permit)).rejects.toThrow("schedule-permit-unavailable");
        await runTurn(f, () => dispatchNext(f));
        expect(f.log("prompts.log")).toBe("Initial\nEarlier\n");
        expect(await next()).toBeNull();
      },
    );

    it("never wakes a limited Devin queue on reports, paused sends or a withdrawn retry", async () => {
      const returned = vi.fn();
      const f = fixture(undefined, {
        serialLeadReports: () => ({ check: () => "return", return: returned }),
      });
      const deviceId = "lead-device";
      const registry = new LeadRegistry(f.root, "boot");
      registry.create({
        sessionId: f.id,
        deviceId,
        createdAt: "2026-12-11T00:00:00.000Z",
        paused: false,
        reason: null,
        scope: defaultLeadScope(["workspace"]),
      });
      const live = await reachDailyLimit(f);
      const next = async () => (await f.web.serialScheduleList())[0]?.next;
      expect(
        await f.web.managedControl(
          {
            operation: "queue-add",
            sessionId: f.id,
            deviceId,
            requestId: randomUUID(),
            expectedRevision: live.revision,
            runtimeBootId: live.runtimeBootId,
            experimentalEnabled: true,
            text: "Worker report",
          },
          false,
          { report: { beforeDispatch() {} } },
        ),
      ).toMatchObject({ accepted: true });
      expect(await next()).toBeNull();
      await f.control("queue-pause");
      await f.control("send", { allowQueue: true, text: "Paused" });
      await f.control("queue-resume");
      expect(await next()).toBeNull();
      const requestId = randomUUID();
      await f.control("send", { allowQueue: true, text: "Retry", requestId });
      expect(await next()).toBeTruthy();
      await f.control("queue-delete", { queuedSubmissionId: requestId });
      expect(await next()).toBeNull();
      // An obsolete report returned before the native write cannot spend the person's retry.
      await f.control("send", { allowQueue: true, text: "Try again" });
      expect(await dispatchNext(f)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(returned).toHaveBeenCalledTimes(1);
      expect(await next()).toBeTruthy();
      expect(f.log("prompts.log")).toBe("Initial\n");
    });

    it("gives way to the person's message, and can be turned off and on again", async () => {
      const f = fixture();
      const resetsAt = minuteAfter(60 * 60_000);
      f.usage(usageLine("Weekly", 100, resetsAt));
      f.turn({ stderr: `Error: ${WEEKLY_QUOTA}\n`, code: 1 });
      await f.send("Hello");
      await vi.waitFor(
        async () =>
          expect((await f.live()).usageLimit).toMatchObject({
            kind: "weekly",
            resetsAt,
            manual: null,
          }),
        { timeout: 15_000 },
      );
      expect(await f.control("usage-limit-cancel")).toMatchObject({
        accepted: true,
        completed: true,
      });
      expect((await f.live()).usageLimit).toMatchObject({ continueAt: null, manual: "cancelled" });
      const features = await f.features();
      expect(features["usage-limit-cancel"]?.available).toBe(false);
      expect(features["usage-limit-continue"]).toEqual({ available: true });
      expect(await f.control("usage-limit-continue")).toMatchObject({ accepted: true });
      expect((await f.live()).usageLimit).toMatchObject({ manual: null, autoContinues: 0 });
      expect(typeof (await f.live()).usageLimit?.continueAt).toBe("number");
      // A personal send cancels the timer, with the hold retained until successful completion.
      f.turn({ sleep: 1 });
      await f.send("Carry on");
      expect(readManagedUsageLimit(f.root, f.id)).not.toBeNull();
      await f.ended();
      expect((await f.live()).usageLimit ?? null).toBeNull();
      expect(readManagedUsageLimit(f.root, f.id)).toBeNull();
      expect(f.log("prompts.log")).not.toContain(AUTO_CONTINUE_TEXT.devin);
    });

    it("keeps the notice through a restart, for the person to continue", async () => {
      const f = fixture();
      const resetsAt = minuteAfter(60 * 60_000);
      f.usage(usageLine("Daily", 100, resetsAt));
      f.turn({ stderr: `Error: ${DAILY_QUOTA}\n`, code: 1 });
      await f.send("Hello");
      await vi.waitFor(
        async () => expect((await f.live()).usageLimit).toMatchObject({ manual: null }),
        { timeout: 15_000 },
      );
      await f.restart();
      // AgentKib's continue ended with the run that armed it; the notice stays.
      expect((await f.live()).usageLimit).toMatchObject({
        agent: "devin",
        resetsAt,
        message: DAILY_QUOTA,
        continueAt: null,
        manual: "restarted",
      });
      const features = await f.features();
      expect(features["usage-limit-cancel"]?.available).toBe(false);
      expect(features["usage-limit-continue"]).toEqual({ available: true });
      // The next turn ends it.
      f.turn();
      await f.send("Carry on");
      await f.ended();
      await f.restart();
      expect((await f.live()).usageLimit ?? null).toBeNull();
    });

    it("keeps a notice without a reset time through a restart as it was", async () => {
      const f = fixture();
      f.turn({ stderr: `Error: ${DAILY_QUOTA}\n`, code: 1 });
      await f.send("Hello");
      await f.ended();
      await vi.waitFor(() => expect(f.log("usage.log")).toBe("start\n"));
      await f.restart();
      expect((await f.live()).usageLimit).toMatchObject({
        message: DAILY_QUOTA,
        continueAt: null,
        manual: "reset-unknown",
      });
    });
  },
);

describe.runIf(process.platform !== "win32")("a Devin turn's result", () => {
  function persistAnswer(f: ReturnType<typeof fixture>, timestamp: string) {
    const cliData = path.join(f.environment.DEVIN_SESSIONS_DIR, "cli");
    mkdirSync(cliData, { recursive: true });
    const native = new DatabaseSync(path.join(cliData, "sessions.db"));
    try {
      native.exec(`
        CREATE TABLE sessions(id TEXT PRIMARY KEY, working_directory TEXT, title TEXT,
          created_at INTEGER, last_activity_at INTEGER, hidden INTEGER, main_chain_id INTEGER);
        CREATE TABLE message_nodes(session_id TEXT, node_id INTEGER, parent_node_id INTEGER,
          chat_message TEXT, metadata TEXT, created_at INTEGER);
      `);
      const seconds = Math.floor(Date.parse(timestamp) / 1000);
      native
        .prepare("INSERT INTO sessions VALUES ('brisk-otter', ?, 'Fixture', ?, ?, 0, 2)")
        .run(f.workspace, seconds, seconds);
      const insert = native.prepare(
        "INSERT INTO message_nodes VALUES ('brisk-otter', ?, ?, ?, NULL, ?)",
      );
      for (const [index, event] of f.history.entries()) {
        const user = event.kind === "user-message";
        insert.run(
          index + 1,
          index || null,
          JSON.stringify({
            message_id: event.id.slice("devin-".length),
            role: user ? "user" : "assistant",
            content: event.content,
            phase: event.message_phase,
            metadata: { created_at: timestamp, is_user_input: user },
          }),
          seconds,
        );
      }
    } finally {
      native.close();
    }
  }

  async function beginAnsweredTurn(f: ReturnType<typeof fixture>) {
    const history = f.history.splice(0);
    f.turn({ hold: true });
    await f.send("Hello");
    return () => {
      const timestamp = new Date().toISOString();
      f.history.push(...history.map((event) => ({ ...event, timestamp })));
      persistAnswer(f, timestamp);
      f.turn();
    };
  }

  it("is recorded as each turn AgentKib ran ends: answered, failed or stopped", async () => {
    const f = fixture();
    const results: Array<{ target: Record<string, unknown>; result: Record<string, unknown> }> = [];
    const answered = Promise.withResolvers<void>();
    f.web.observeResults((target, result) => {
      results.push({ target, result });
      if (result.outcome === "completed") answered.resolve();
    });
    const finish = await beginAnsweredTurn(f);
    finish();
    await answered.promise;
    f.turn({ stderr: "Error: something broke\n", code: 2 });
    await f.send("Again");
    await f.ended();
    f.turn({ sleep: 30 });
    await f.send("Long task");
    const running = await f.live();
    await f.control("stop", { turnId: running.turnId });
    await f.ended();
    expect(results.map(({ result }) => result.outcome)).toEqual([
      "completed",
      "failed",
      "cancelled",
    ]);
    for (const { target, result } of results) {
      expect(target).toEqual({
        provider: "devin",
        home: path.join(f.root, "devin", "cli"),
        nativeId: "brisk-otter",
        workspace: f.workspace,
      });
      expect(result).toMatchObject(
        result.outcome === "completed"
          ? { turnId: "devin-m1", itemId: "devin-m2" }
          : { turnId: null, itemId: null },
      );
      expect(result.id).toMatch(/^turn:/);
    }
  });

  it("is unread on the home until read, which the phone's alerts follow", async () => {
    const f = fixture();
    const reads = new ConversationReadStates(
      f.store,
      f.readers,
      f.root,
      f.environment,
      () => null,
      () => undefined,
      () => false,
    );
    cleanups.push(() => reads.close());
    const answered = Promise.withResolvers<void>();
    f.web.observeResults((target, result, options) => {
      reads.recordTerminal(target, result, options);
      answered.resolve();
    });
    // A session none of whose turns AgentKib ran has nothing to read.
    expect(await reads.get(f.id, "desktop")).toMatchObject({
      source: "agentkib",
      status: "read",
      freshness: "current",
    });
    const finish = await beginAnsweredTurn(f);
    expect(homeSessionGroups([await f.row()]).running).toHaveLength(1);
    finish();
    await answered.promise;
    const unread = await reads.get(f.id, "desktop");
    expect(unread).toMatchObject({
      source: "agentkib",
      status: "unread",
      freshness: "current",
      firstUnread: { type: "result", turnId: "devin-m1" },
      latestResult: { outcome: "completed", turnId: "devin-m1", itemId: "devin-m2" },
    });
    const [row] = reads.project([await f.row()], "desktop");
    expect(homeSessionGroups([row!]).review).toEqual([{ session: row, result: "completed" }]);
    const read = await reads.update(f.id, "desktop", unread.version!, unread.latestResult!.id);
    expect(read).toMatchObject({ status: "read", freshness: "current" });
    expect(homeSessionGroups(reads.project([await f.row()], "desktop")).review).toEqual([]);
    // Each reader keeps its own place: the phone's has not read it yet.
    expect(await reads.get(f.id, "local")).toMatchObject({ status: "unread" });
  });
});

describe.runIf(process.platform !== "win32")("restart of a managed Devin Worker", () => {
  it("keeps legacy restart stops pending without proof tied to the original writer", async () => {
    const f = fixture();
    const { lease, registry } = reserveColdWorkerRestart(f.root, f.id, "devin");
    expect(await f.web.devinSessionProvider().reconcileWorkerRestart(lease)).toBe(false);
    expect(registry.workerRestartWindow(f.id).pending?.requestId).toBe(lease.requestId);
  });

  it("requires the original Devin writer to exit even when the native lock is absent", async () => {
    const f = fixture();
    const { lease: previous, registry } = reserveColdWorkerRestart(f.root, f.id, "devin");
    const provider = f.web.devinSessionProvider();
    const sessionHome = path.join(f.environment.DEVIN_SESSIONS_DIR, "cli");
    const writer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const exited = once(writer, "exit");
    cleanups.push(async () => {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
      await exited;
    });
    expect(writer.pid).toBeDefined();
    acknowledgeDispatchedManagedCommand(f.root, previous.requestId, {
      ...JSON.parse(previous.evidence),
      nativeId: "brisk-otter",
      sessionHome,
      writerPid: writer.pid,
    });
    const lease = pendingWorkerRestartLeases(f.root).find(
      (item) => item.requestId === previous.requestId,
    )!;
    expect(await provider.reconcileWorkerRestart(lease)).toBe(false);
    expect(registry.workerRestartWindow(f.id).pending?.requestId).toBe(lease.requestId);
    writer.kill("SIGKILL");
    await exited;
    const locks = path.join(sessionHome, "session_locks");
    const lock = path.join(locks, "brisk-otter.lock");
    mkdirSync(locks, { recursive: true });
    for (const contents of [String(process.pid), "malformed"]) {
      writeFileSync(lock, contents);
      expect(await provider.reconcileWorkerRestart(lease)).toBe(false);
      expect(registry.workerRestartWindow(f.id).pending?.requestId).toBe(lease.requestId);
    }
    rmSync(lock);
    expect(await provider.reconcileWorkerRestart(lease)).toBe(true);
    expect(registry.workerRestartWindow(f.id).pending).toBeNull();
    expect(
      readControlReceipt(f.root, { requestId: lease.requestId, deviceId: lease.deviceId }),
    ).toMatchObject({
      status: "unknown",
      operation: "stop",
      ack: { recovery: "worker-restart-writer-released" },
    });
    expect(f.log("resume.log")).toBe("");
  });

  async function restart(f: ReturnType<typeof fixture>) {
    const provider = f.web.devinSessionProvider() as DevinSessionProvider;
    const live = await f.live();
    const request: WorkerRestartRequest = {
      sessionId: f.id,
      workspaceId: "workspace",
      deviceId: "phone",
      requestId: randomUUID(),
      runtimeBootId: String(live.runtimeBootId),
      expectedRevision: Number(live.revision),
      turnId: typeof live.turnId === "string" ? live.turnId : null,
      experimentalEnabled: true,
    };
    const admit = vi.fn();
    const { requestId, deviceId } = request;
    return {
      admit,
      send: () => provider.restartWorker(request, admit),
      receipt: () => readControlReceipt(f.root, { requestId, deviceId }),
    };
  }

  it("recycles only its running process and keeps the native session and its host queue", async () => {
    const f = fixture();
    const cliData = path.join(f.environment.DEVIN_SESSIONS_DIR, "cli");
    mkdirSync(cliData, { recursive: true });
    const native = new DatabaseSync(path.join(cliData, "sessions.db"));
    try {
      native.exec(`
        CREATE TABLE sessions(id TEXT PRIMARY KEY, working_directory TEXT, title TEXT,
          created_at INTEGER, last_activity_at INTEGER, hidden INTEGER, main_chain_id INTEGER);
        CREATE TABLE message_nodes(session_id TEXT, node_id INTEGER, parent_node_id INTEGER,
          chat_message TEXT, metadata TEXT, created_at INTEGER);
      `);
      native
        .prepare("INSERT INTO sessions VALUES ('brisk-otter', ?, 'Fixture', 1, 2, 0, 2)")
        .run(f.workspace);
      const insert = native.prepare(
        "INSERT INTO message_nodes VALUES ('brisk-otter', ?, ?, ?, NULL, ?)",
      );
      insert.run(
        1,
        null,
        JSON.stringify({ role: "user", content: "Hello", metadata: { is_user_input: true } }),
        1,
      );
      insert.run(2, 1, JSON.stringify({ role: "assistant", content: "Done." }), 2);
    } finally {
      native.close();
    }
    f.turn({ hold: true });
    expect(await f.send("Running work")).toMatchObject({ accepted: true });
    await expect.poll(() => f.log("resume.log")).toBe("brisk-otter\n");
    const queue = () => f.web.managedQueueList({ operation: "queue-list", sessionId: f.id });
    const history = () => f.web.request({ operation: "events", sessionId: f.id, limit: 20 });
    expect(await f.control("queue-add", { text: "Waiting work" })).toMatchObject({
      accepted: true,
    });
    expect(await f.control("queue-pause")).toMatchObject({ accepted: true });
    const pending = await queue();
    expect(pending).toMatchObject({
      paused: true,
      data: [{ status: "pending", text: "Waiting work" }],
    });
    const previous = await history();
    expect(previous).toMatchObject({
      events: expect.arrayContaining([
        expect.objectContaining({ kind: "user-message", content: "Hello" }),
        expect.objectContaining({ kind: "agent-message", content: "Done." }),
      ]),
    });

    const { admit, send, receipt } = await restart(f);
    const result = await send();
    expect(result).toEqual({ accepted: true, controlOutcome: "accepted" });
    expect(receipt()).toMatchObject({ status: "accepted" });
    expect(await send()).toEqual(result);
    expect(admit).toHaveBeenCalledTimes(1);
    await f.ended();
    expect(await queue()).toEqual(pending);
    expect(await history()).toEqual(previous);

    f.turn();
    expect(await f.send("Continue the same conversation")).toMatchObject({
      sessionId: f.id,
      accepted: true,
    });
    await f.ended();
    expect(f.log("resume.log").trim().split("\n")).toEqual(["brisk-otter", "brisk-otter"]);
  }, 15_000);

  it("refuses a session when AgentKib owns no process for it", async () => {
    const f = fixture();
    const { admit, send } = await restart(f);
    expect(await send()).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-restart-user-only",
    });
    expect(admit).not.toHaveBeenCalled();
    expect(f.log("resume.log")).toBe("");
  });

  it("replays an unknown stop receipt without sending another signal", async () => {
    const f = fixture();
    f.turn({ hold: true });
    expect(await f.send("Running work")).toMatchObject({ accepted: true });
    const nativeStop = DevinManagedRunner.prototype.stop;
    const stop = vi.spyOn(DevinManagedRunner.prototype, "stop").mockImplementation(async function (
      this: DevinManagedRunner,
      ...args
    ) {
      await nativeStop.call(this, ...args);
      throw new Error("stop-acknowledgement-lost");
    });
    const { admit, send, receipt } = await restart(f);
    expect(await send()).toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect(receipt()).toMatchObject({ status: "unknown" });
    expect(readUnknownManagedCommands(f.root, f.id)).toEqual([
      expect.objectContaining({
        evidence: expect.objectContaining({
          operation: "worker-restart",
          nativeId: "brisk-otter",
          writerPid: expect.any(Number),
        }),
      }),
    ]);
    expect(await send()).toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect(admit).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await f.ended();
  }, 15_000);
});

describe.runIf(process.platform !== "win32")("an assigned Devin Worker", () => {
  function project(
    f: ReturnType<typeof fixture>,
    providerEligibility = false,
    observe?: LaneHost["observe"],
  ) {
    const lead = "fixture-lead";
    const reports: string[] = [];
    const session = (id: string) =>
      id === f.id ? { agent: "devin" as const, workspaceId: "workspace", title: null } : null;
    const roles = projectAgentRoleAdapters({
      session,
      web: async (read) => await read(f.web),
      antigravityEnabled: false,
    });
    const orchestration = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (value) => f.web.managedControl(value),
        live: () => f.live(),
        observe,
        events: async (_sessionId, limit) => f.history.slice(-limit),
        endedTurns: (id) => f.web.devinEndedTurns(id),
        session,
        ...(providerEligibility && {
          projectAgentRole: (id, role, live, purpose) =>
            id === lead
              ? Promise.resolve({ executionSide: "agentkib" })
              : roles(id, role, live, purpose),
        }),
        managed: async () => true,
        workspaces: () => [{ id: "workspace", name: "Fixture" }],
      },
      (id) => id === lead,
      (_id, _device, text) => {
        reports.push(text);
        return false;
      },
    );
    cleanups.push(() => orchestration.close());
    return {
      orchestration,
      reports,
      options: () => orchestration.assignmentOptions(lead, "workspace", [f.id]),
      assign: () =>
        orchestration.assignWorkers({
          sessionId: lead,
          deviceId: "desktop-local",
          workspaceId: "workspace",
          workers: [f.id],
        }),
      call: async (name: string, input: Record<string, unknown>) =>
        JSON.parse((await orchestration.call(lead, name, input)).text),
    };
  }

  it.each(["indexed hint", "cold index"])(
    "disables assignment until an external Devin writer exits (%s)",
    async (source) => {
      const f = fixture();
      const { options, assign } = project(f, true);
      const login = vi.spyOn(DevinRoleLogin.prototype, "readiness");
      const trust = vi.spyOn(DevinWorkspaceTrust.prototype, "read").mockResolvedValue("trusted");
      const resolve = vi.mocked(f.readers.resolve);
      resolve.mockRejectedValue(new Error("assignment must not open Devin history"));
      if (source === "cold index")
        vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
      const fake = path.join(f.root, "desktop", "Devin");
      mkdirSync(path.dirname(fake));
      copyFileSync("/bin/sleep", fake);
      chmodSync(fake, 0o755);
      const writer = spawn(fake, ["30"], { stdio: "ignore" });
      const exited = once(writer, "exit");
      try {
        await once(writer, "spawn");
        const locks = path.join(f.environment.DEVIN_SESSIONS_DIR, "cli", "session_locks");
        mkdirSync(locks, { recursive: true });
        const marker = path.join(locks, "brisk-otter.lock");
        writeFileSync(marker, String(writer.pid));
        await expect(options()).resolves.toMatchObject({
          candidates: [
            {
              sessionId: f.id,
              reason: "session-open-elsewhere",
              eligibility: {
                executionSide: "external",
                availability: { available: false, reason: "session-open-elsewhere" },
                actions: { send: false },
              },
            },
          ],
        });
        await expect(assign()).rejects.toThrow("session-open-elsewhere");
        expect(login).not.toHaveBeenCalled();
        expect(trust).not.toHaveBeenCalled();
        writer.kill();
        await exited;
        expect(existsSync(marker)).toBe(true);
        await expect(options()).resolves.toMatchObject({
          candidates: [{ sessionId: f.id, reason: null }],
        });
        await expect(assign()).resolves.toMatchObject({ designated: true });
        expect(login).toHaveBeenCalledTimes(2);
        expect(resolve).not.toHaveBeenCalled();
        expect(f.log("initialize.log")).toBe("");
        expect(f.log("prompts.log")).toBe("");
      } finally {
        if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
        await exited;
      }
    },
  );

  async function establishAssignment(f: ReturnType<typeof fixture>) {
    mkdirSync(path.dirname(f.trustMarker), { recursive: true });
    writeFileSync(f.trustMarker, "synthetic workspace trust");
    expect(await f.send("Establish workspace proof")).toMatchObject({ accepted: true });
    await f.ended();
    const lead = project(f, true);
    await expect(lead.assign()).resolves.toMatchObject({ designated: true });
    return lead;
  }

  it("assigns a trusted native workspace across a cold host restart without opening a session", async () => {
    const f = fixture();
    mkdirSync(path.dirname(f.trustMarker), { recursive: true });
    const nativeTrust = JSON.stringify({ trusted_paths: [f.workspace] });
    writeFileSync(f.trustMarker, nativeTrust);
    await f.restart();

    const lead = project(f, true);
    await expect(lead.options()).resolves.toMatchObject({
      candidates: [{ sessionId: f.id, reason: null }],
    });
    await expect(lead.assign()).resolves.toMatchObject({ designated: true });
    expect(readFileSync(f.trustMarker, "utf8")).toBe(nativeTrust);
    expect(f.log("initialize.log")).toBe("");
    expect(f.log("resume.log")).toBe("");
    expect(f.log("prompts.log")).toBe("");
  });

  it("rechecks a replaced trust file at assignment and distinguishes unreadable evidence", async () => {
    const f = fixture();
    const lead = project(f, true);
    const replaceTrust = (value: unknown) => {
      mkdirSync(path.dirname(f.trustMarker), { recursive: true });
      const next = f.trustMarker + ".next";
      writeFileSync(next, JSON.stringify(value));
      renameSync(next, f.trustMarker);
    };
    replaceTrust({ trusted_paths: [f.workspace] });
    await expect(lead.options()).resolves.toMatchObject({
      candidates: [{ sessionId: f.id, reason: null }],
    });
    replaceTrust({ trusted_paths: [f.workspace + "-different"] });
    await expect(lead.assign()).rejects.toThrow("devin-workspace-untrusted");
    await expect(lead.options()).resolves.toMatchObject({
      candidates: [{ sessionId: f.id, reason: "devin-workspace-untrusted" }],
    });

    replaceTrust({ paths: [f.workspace] });
    await expect(lead.assign()).rejects.toThrow("devin-workspace-trust-unverified");
    writeFileSync(
      f.trustMarker,
      `{"trusted_paths":[],"trusted_paths":${JSON.stringify([f.workspace])}}`,
    );
    await expect(lead.assign()).rejects.toThrow("devin-workspace-trust-unverified");
    rmSync(f.trustMarker);
    const fixtureTarget = path.join(f.root, "other-trust.json");
    writeFileSync(fixtureTarget, JSON.stringify({ trusted_paths: [f.workspace] }));
    symlinkSync(fixtureTarget, f.trustMarker);
    await expect(lead.options()).resolves.toMatchObject({
      candidates: [{ sessionId: f.id, reason: "devin-workspace-trust-unverified" }],
    });
    await expect(lead.assign()).rejects.toThrow("devin-workspace-trust-unverified");
    expect(f.log("initialize.log")).toBe("");
    expect(f.log("prompts.log")).toBe("");
  });

  it("still requires workspace evidence on both candidate read and assignment", async () => {
    const f = fixture();
    const lead = project(f, true);
    await expect(lead.options()).resolves.toMatchObject({
      candidates: [{ sessionId: f.id, reason: "devin-workspace-untrusted" }],
    });
    await expect(lead.assign()).rejects.toThrow("devin-workspace-untrusted");
    expect(f.log("initialize.log")).toBe("");
  });

  it("dispatches an assigned Worker across a cold host restart", async () => {
    const f = fixture();
    const previous = await establishAssignment(f);
    await previous.orchestration.close();
    await f.restart();
    const lead = project(f, true);
    await expect(f.web.devinSessionProvider().projectAgentRefusal(f.id)).resolves.toBe(
      "devin-workspace-trust-unverified",
    );
    await expect(
      lead.call("worker_send", { worker: "worker-1", text: "After restart" }),
    ).resolves.toMatchObject({ accepted: true, controlOutcome: "accepted" });
    await f.ended();
    expect(f.log("prompts.log")).toBe("Establish workspace proof\nAfter restart\n");
  });

  it("honors native workspace refusal even when the trust file still lists the workspace", async () => {
    const f = fixture();
    mkdirSync(path.dirname(f.trustMarker), { recursive: true });
    writeFileSync(f.trustMarker, JSON.stringify({ trusted_paths: [f.workspace] }));
    const lead = project(f, true);
    await expect(lead.assign()).resolves.toMatchObject({ designated: true });
    expect(f.log("initialize.log")).toBe("");
    writeFileSync(path.join(f.root, "bin", "refuse-attach"), "Error: this workspace is untrusted");
    await expect(
      lead.call("worker_send", { worker: "worker-1", text: "Do not send" }),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "devin-workspace-untrusted",
    });
    await expect(lead.orchestration.catchUp()).resolves.toBeUndefined();
    expect(f.log("initialize.log")).toBe("initialize\n");
    expect(f.log("prompts.log")).toBe("");
    await expect(f.web.devinSessionProvider().projectAgentRefusal(f.id)).resolves.toBe(
      "devin-workspace-untrusted",
    );
  });

  it("preserves workspace evidence and assigned dispatch after cycling the Provider switch", async () => {
    const f = fixture();
    const lead = await establishAssignment(f);
    const policy = f.web.providerSettings;
    const disable = {
      action: "change",
      agent: "devin",
      enabled: false,
      expectedRevision: 0,
    } as const;
    const reply = policy.request(disable);
    if (reply.status !== "confirmation-required") throw new Error("expected disable confirmation");
    expect(
      policy.request({ ...disable, confirmationToken: reply.impact.confirmationToken }).status,
    ).toBe("ok");
    expect(policy.request({ ...disable, enabled: true, expectedRevision: 1 }).status).toBe("ok");
    await expect(f.web.devinSessionProvider().projectAgentRefusal(f.id)).resolves.toBeUndefined();
    await expect(
      lead.call("worker_send", { worker: "worker-1", text: "After reopening" }),
    ).resolves.toMatchObject({ accepted: true, controlOutcome: "accepted" });
    await f.ended();
    expect(f.log("prompts.log")).toBe("Establish workspace proof\nAfter reopening\n");
  });

  function recordAnswer(f: ReturnType<typeof fixture>, prompt: string, reply: string) {
    const turnId = `worker-${f.history.length}`;
    const timestamp = new Date().toISOString();
    f.history.push(
      { ...f.history[0]!, id: turnId, turn_id: turnId, content: prompt, timestamp },
      { ...f.history[1]!, id: `${turnId}-answer`, turn_id: turnId, content: reply, timestamp },
    );
    return turnId;
  }

  it("sends tasks, reports the observed reply and stops without quoting a prior turn", async () => {
    const f = fixture();
    const { orchestration, reports, assign, call } = project(f);
    const observed: Array<{ turnId: string; historyTurnId: string | undefined }> = [];
    const waiting = vi.fn();
    f.web.observeLanes({
      turnEnded: (id, turnId, outcome, durationMs, historyTurnId, replyText) => {
        observed.push({ turnId, historyTurnId });
        void orchestration.laneTurnEnded(id, turnId, outcome, durationMs, historyTurnId, replyText);
      },
      waiting,
    });
    await assign();
    expect(
      await f.control("settings", { model: "saved-model", permissionMode: "auto" }),
    ).toMatchObject({ accepted: true });
    f.turn({ hold: true });
    expect(
      await call("worker_send", { worker: "worker-1", text: "Run the fixture" }),
    ).toMatchObject({
      accepted: true,
      operation: "send",
    });
    const first = await f.live();
    expect(first).toMatchObject({ status: "running", approvals: [], questions: [] });
    expect(
      await call("worker_send", { worker: "worker-1", text: "Do not insert", mode: "steer" }),
    ).toEqual({ accepted: false, reason: "steer-unsupported", controlOutcome: "not-dispatched" });
    const historyTurnId = recordAnswer(f, "Run the fixture", "Fixture complete");
    f.turn();
    await f.ended();
    await expect.poll(() => reports.length).toBe(1);
    expect(reports[0]).toMatch(/Worker "worker-1" \(Devin\) · turn ended: completed after /);
    expect(reports[0]).toContain("Fixture complete");
    expect(observed).toEqual([{ turnId: first.turnId, historyTurnId }]);
    const worker = await call("worker_read", { worker: "worker-1" });
    expect(worker).toMatchObject({
      status: "idle",
      replies: expect.arrayContaining([expect.objectContaining({ text: "Fixture complete" })]),
    });
    expect(worker).not.toHaveProperty("waiting");
    expect(f.log("prompts.log")).toContain("Run the fixture");
    expect(f.log("models.log")).toBe("saved-model\n");
    expect(f.log("permissions.log")).toBe("auto\n");

    f.turn({ hold: true });
    expect(await call("worker_send", { worker: "worker-1", text: "Stop this turn" })).toMatchObject(
      {
        accepted: true,
      },
    );
    const second = await f.live();
    expect(await call("worker_stop", { worker: "worker-1" })).toMatchObject({ accepted: true });
    await f.ended();
    await expect.poll(() => reports.length).toBe(2);
    expect(reports[1]).toContain("turn ended: cancelled");
    expect(reports[1]).not.toContain("Fixture complete");
    expect(observed[1]).toEqual({ turnId: second.turnId, historyTurnId: undefined });
    // Nothing waits for an answer; Devin asks no free-form questions over ACP.
    expect(await f.features()).toMatchObject({
      approve: { available: false },
      answer: { available: false, reason: "unsupported-operation" },
    });
    expect(waiting).not.toHaveBeenCalled();
  }, 15_000);

  it("reports the current Devin commentary as unfinished work after a stop", async () => {
    const f = fixture();
    const { orchestration, reports, assign, call } = project(f);
    const reported = Promise.withResolvers<void>();
    f.web.observeLanes({
      turnEnded: (id, turnId, outcome, durationMs, historyTurnId, replyText) => {
        void orchestration
          .laneTurnEnded(id, turnId, outcome, durationMs, historyTurnId, replyText)
          .then(reported.resolve, reported.reject);
      },
    });
    await assign();
    f.turn({ hold: true });
    expect(
      await call("worker_send", { worker: "worker-1", text: "Run the fixture" }),
    ).toMatchObject({
      accepted: true,
    });
    recordAnswer(f, "Run the fixture", "I started the checks.");
    f.history.at(-1)!.message_phase = "commentary";
    expect(await call("worker_stop", { worker: "worker-1" })).toMatchObject({ accepted: true });

    await reported.promise;
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("(Devin) · turn ended: cancelled");
    expect(reports[0]).toContain("This turn did not complete.");
    expect(reports[0]).toContain("unfinished work");
    expect(reports[0]).toContain("I started the checks.");
    expect(reports[0]).not.toContain("(no reply was recorded)");
  }, 15_000);

  it.each([true, false])(
    "waits for the quota probe before reporting a quota-ending turn (reset found: %s)",
    async (knownReset) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const startedAt = Date.now();
      const resetsAt = knownReset ? minuteAfter(60 * 60_000) : null;
      const quotaRead = Promise.withResolvers<void>();
      const f = fixture(undefined, {
        observeEvent: ({ type, payload }) => {
          const limit = payload.usageLimit as { resetsAt?: number } | undefined;
          if (knownReset && type === "state" && limit?.resetsAt === resetsAt) quotaRead.resolve();
        },
      });
      vi.spyOn(runtimeDiagnostics, "recordLocalRuntimeTrace").mockImplementation((event) => {
        if (!knownReset && event.kind === "devin-usage-probe" && event.stage === "no-quota-data")
          quotaRead.resolve();
      });
      const { orchestration, reports, assign, call } = project(f, false, async (id) =>
        f.web.devinSessionProvider().observeWorkerUsage(id, startedAt),
      );
      const ended = Promise.withResolvers<void>();
      f.web.observeLanes({
        turnEnded: (...args) =>
          void orchestration.laneTurnEnded(...args).then(ended.resolve, ended.reject),
      });
      await assign();
      if (resetsAt !== null) f.usage(usageLine("Weekly", 100, resetsAt));
      f.holdUsage();
      f.turn({ stderr: `Error: ${WEEKLY_QUOTA}\n`, code: 1 });
      await expect(
        call("worker_send", { worker: "worker-1", text: "Check usage" }),
      ).resolves.toMatchObject({ accepted: true });
      await ended.promise;

      const live = await f.live();
      expect(live.usageLimit).toMatchObject({ manual: "reset-unknown" });
      expect(live).not.toHaveProperty("usageLimitPending");
      expect(readManagedUsageLimit(f.root, f.id)?.limit).toMatchObject({ manual: "reset-unknown" });
      if (knownReset) {
        // Advancing the wall clock does not finish the native read or its timeout.
        vi.setSystemTime(startedAt + DEVIN_USAGE_TIMEOUT_MS + 1000);
      }
      await orchestration.catchUp();
      expect(reports).toEqual([]);

      f.releaseUsage();
      await quotaRead.promise;
      await orchestration.catchUp();
      await orchestration.catchUp();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain(
        `Resets at ${resetsAt === null ? "unknown" : new Date(resetsAt).toISOString()}.`,
      );
    },
    15_000,
  );

  it("recovers only stored post-assignment terminal results, once after restart", async () => {
    const f = fixture();
    const readStates = new ConversationReadStates(
      f.store,
      f.readers,
      f.root,
      f.environment,
      () => null,
      () => undefined,
      () => false,
    );
    cleanups.push(() => readStates.close());
    f.web.observeResults((target, result, options) =>
      readStates.recordTerminal(target, result, options),
    );
    f.turn();
    await f.send("Before assignment");
    await f.ended();
    const { orchestration, reports, assign, call } = project(f);
    await assign();

    // Only read state hears this result. Worker report delivery was unavailable.
    f.turn({ hold: true });
    expect(
      await call("worker_send", { worker: "worker-1", text: "Recover this task" }),
    ).toMatchObject({ accepted: true });
    const live = await f.live();
    const historyTurnId = recordAnswer(f, "Recover this task", "Recovered fixture reply");
    f.turn();
    await f.ended();
    readStates.recordTerminal(
      {
        provider: "devin",
        home: path.join(f.root, "devin", "cli"),
        nativeId: "brisk-otter",
        workspace: f.workspace,
      },
      {
        id: "turn:legacy-completion",
        turnId: null,
        itemId: null,
        outcome: "completed",
        completedAt: new Date().toISOString(),
      },
    );
    await f.restart();
    recordAnswer(f, "Sent in a native client", "No stored terminal evidence");
    const turns = await f.web.devinEndedTurns(f.id);
    expect(turns).toHaveLength(2);
    expect(turns.at(-1)).toMatchObject({
      turnId: live.turnId,
      outcome: "completed",
      startedAt: expect.any(String),
      endedAt: expect.any(String),
      historyTurnId,
      replyText: "Recovered fixture reply",
    });
    const later = Date.now() + 60_000;
    await orchestration.catchUp(later);
    await orchestration.catchUp(later);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("Recovered fixture reply");
    expect(reports[0]).not.toContain("No stored terminal evidence");
  }, 15_000);
});
