import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const host = "127.0.0.1";
const maxWaitMs = 600_000;
const neutralReply = "LOOPBACK-NEUTRAL";
const errorTypes = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  529: "overloaded_error",
};
const ruleId = /^[A-Za-z0-9._-]{1,64}$/;
// A file name in the sandbox root; "." and ".." would always exist.
const fileName = /^(?!\.+$)[A-Za-z0-9._-]{1,128}$/;

const within = (base, entry) => entry.startsWith(base + path.sep);

/** A loopback file sits in a canonical folder of the sandbox, so no link leads it outside. */
function sandboxFile(sandbox, file) {
  const resolved = path.resolve(file);
  const folder = realpathSync(path.dirname(resolved));
  if (folder !== sandbox && !within(sandbox, folder))
    throw new Error("Loopback files must stay in the sandbox");
  const own = path.join(folder, path.basename(resolved));
  if (lstatSync(own, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("Loopback files must not be links");
  return own;
}

// Windows has no O_NOFOLLOW; the link check before opening still applies there.
const noFollow = constants.O_NOFOLLOW ?? 0;

function openOwnFile(file, flags, mode) {
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("Loopback files must not be links");
  return openSync(file, flags | noFollow, mode);
}

function writeOwnFile(file, text, { append = false, mode = 0o600 } = {}) {
  const flags =
    constants.O_WRONLY | constants.O_CREAT | (append ? constants.O_APPEND : constants.O_TRUNC);
  const fd = openOwnFile(file, flags, mode);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/** Only canonical paths under the temporary directory can hold a loopback sandbox. */
export function assertSandboxRoot(root) {
  const resolved = realpathSync(root);
  // macOS sandboxes use both the per-user temporary directory and /private/tmp.
  const bases = [realpathSync(tmpdir())];
  if (process.platform === "darwin") bases.push(realpathSync("/tmp"));
  if (resolved !== root || !bases.some((base) => within(base, resolved))) {
    throw new Error("The Claude loopback requires a canonical temporary sandbox");
  }
  return resolved;
}

const wait = (value, name) => {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0 || value > maxWaitMs) {
    throw new Error(`${name} must be between 0 and ${maxWaitMs} ms`);
  }
  return value;
};

function parseRule(rule, ids) {
  if (!rule || typeof rule !== "object" || !ruleId.test(rule.id ?? "") || ids.has(rule.id)) {
    throw new Error("Each rule needs a unique id of letters, digits, '.', '_' or '-'");
  }
  ids.add(rule.id);
  if (typeof rule.match !== "string" || !rule.match)
    throw new Error(`${rule.id}: match is required`);
  const { when, fail, hold, tool } = rule;
  if (when?.stream !== undefined && typeof when.stream !== "boolean") {
    throw new Error(`${rule.id}: when.stream must be a boolean`);
  }
  if (when?.tool !== undefined && (typeof when.tool !== "string" || !when.tool)) {
    throw new Error(`${rule.id}: when.tool must name a tool`);
  }
  if (fail) {
    if (!Number.isInteger(fail.status) || fail.status < 400 || fail.status > 599) {
      throw new Error(`${rule.id}: fail.status must be an HTTP error status`);
    }
    if (fail.times !== undefined && (!Number.isSafeInteger(fail.times) || fail.times < 1)) {
      throw new Error(`${rule.id}: fail.times must be a positive integer`);
    }
  }
  if (hold && !fileName.test(hold.until ?? "")) {
    throw new Error(`${rule.id}: hold.until must be a file name in the sandbox root`);
  }
  if (tool && (typeof tool.name !== "string" || !tool.name || typeof tool.input !== "object")) {
    throw new Error(`${rule.id}: tool needs a name and an input object`);
  }
  if (tool && rule.reply !== undefined) throw new Error(`${rule.id}: use either reply or tool`);
  if (rule.reply !== undefined && typeof rule.reply !== "string") {
    throw new Error(`${rule.id}: reply must be text`);
  }
  return {
    ...rule,
    delayMs: wait(rule.delayMs, `${rule.id}: delayMs`),
    hold: hold && {
      until: hold.until,
      timeoutMs: wait(hold.timeoutMs, `${rule.id}: hold.timeoutMs`) ?? 120_000,
    },
  };
}

/** Rules are read again for every request, so a harness can change them between steps. */
export function readControl(file) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return { reply: neutralReply, rules: [] };
  const fd = openOwnFile(file, constants.O_RDONLY);
  let text;
  try {
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const control = JSON.parse(text);
  if (control.reply !== undefined && typeof control.reply !== "string") {
    throw new Error("reply must be text");
  }
  if (control.rules !== undefined && !Array.isArray(control.rules))
    throw new Error("rules must be a list");
  const ids = new Set();
  return {
    reply: control.reply ?? neutralReply,
    rules: (control.rules ?? []).map((rule) => parseRule(rule, ids)),
  };
}

const blocks = (message) =>
  typeof message?.content === "string"
    ? [{ type: "text", text: message.content }]
    : (message?.content ?? []);

function latestUserText(messages) {
  const texts = [];
  for (const block of blocks(messages.findLast((message) => message?.role === "user"))) {
    if (block.type === "text") texts.push(block.text);
    if (block.type === "tool_result") {
      texts.push(
        ...blocks({ content: block.content })
          .filter((entry) => entry.type === "text")
          .map((entry) => entry.text),
      );
    }
  }
  return texts.filter((text) => typeof text === "string").join("\n");
}

function matches(rule, text, body, offered) {
  if (!text.includes(rule.match)) return false;
  if (rule.when?.stream !== undefined && rule.when.stream !== (body.stream === true)) return false;
  return !rule.when?.tool || offered.some((name) => name.endsWith(rule.when.tool));
}

function sendError(res, status, message, retry = false) {
  res.writeHead(status, { "content-type": "application/json", "x-should-retry": String(retry) });
  res.end(
    JSON.stringify({ type: "error", error: { type: errorTypes[status] ?? "api_error", message } }),
  );
}

function sendMessage(res, body, content) {
  const tool = content.type === "tool_use";
  const message = {
    id: `msg_${randomUUID().replaceAll("-", "")}`,
    type: "message",
    role: "assistant",
    model: body.model,
    content: [content],
    stop_reason: tool ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 64, output_tokens: 8 },
  };
  if (body.stream !== true) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(message));
    return;
  }
  const event = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  event("message_start", { message: { ...message, content: [], stop_reason: null } });
  event("content_block_start", {
    index: 0,
    content_block: tool ? { ...content, input: {} } : { type: "text", text: "" },
  });
  event("content_block_delta", {
    index: 0,
    delta: tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(content.input) }
      : { type: "text_delta", text: content.text },
  });
  event("content_block_stop", { index: 0 });
  event("message_delta", {
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: 8 },
  });
  event("message_stop", {});
  res.end();
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function handle(context, req, res, signal) {
  const url = req.url ?? "";
  if (req.method !== "POST" || !url.startsWith("/v1/messages")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  if (url.startsWith("/v1/messages/count_tokens")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"input_tokens":64}');
    return;
  }
  const entry = { at: Date.now(), rule: null, attempt: 0, stream: false };
  try {
    const body = await readBody(req);
    entry.stream = body.stream === true;
    const control = readControl(context.control);
    const offered = (body.tools ?? [])
      .map((tool) => tool?.name)
      .filter((name) => typeof name === "string");
    const text = latestUserText(Array.isArray(body.messages) ? body.messages : []);
    const rule = control.rules.find((candidate) => matches(candidate, text, body, offered));
    if (rule) {
      entry.rule = rule.id;
      entry.attempt = (context.attempts.get(rule.id) ?? 0) + 1;
      context.attempts.set(rule.id, entry.attempt);
    }
    if (rule?.delayMs) await delay(rule.delayMs, undefined, { signal });
    if (rule?.hold) {
      const started = Date.now();
      const release = path.join(context.root, rule.hold.until);
      while (!existsSync(release)) {
        if (Date.now() - started >= rule.hold.timeoutMs) {
          entry.status = 504;
          entry.hold = "timeout";
          sendError(res, 504, `Loopback hold ${rule.id} was not released in time`);
          return;
        }
        await delay(50, undefined, { signal });
      }
      entry.heldMs = Date.now() - started;
    }
    if (rule?.fail && entry.attempt <= (rule.fail.times ?? Number.POSITIVE_INFINITY)) {
      entry.status = rule.fail.status;
      sendError(
        res,
        rule.fail.status,
        `Synthetic loopback failure ${rule.id}`,
        rule.fail.retry === true,
      );
      return;
    }
    let content = { type: "text", text: rule?.reply ?? control.reply };
    if (rule?.tool) {
      const name = offered.find((candidate) => candidate.endsWith(rule.tool.name));
      entry.tool = rule.tool.name;
      entry.toolAvailable = Boolean(name);
      content = name
        ? {
            type: "tool_use",
            id: `toolu_${randomUUID().replaceAll("-", "")}`,
            name,
            input: rule.tool.input,
          }
        : { type: "text", text: `LOOPBACK-TOOL-UNAVAILABLE-${rule.tool.name}` };
    }
    entry.status = 200;
    sendMessage(res, body, content);
  } catch (error) {
    if (signal.aborted) {
      entry.aborted = true;
      return;
    }
    entry.status = 500;
    entry.error = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) sendError(res, 500, `Loopback fixture error: ${entry.error}`);
  } finally {
    context.requests.push(entry);
    writeOwnFile(context.log, `${JSON.stringify(entry)}\n`, { append: true });
  }
}

/**
 * Serves a synthetic Anthropic Messages API on 127.0.0.1 for a sandboxed Claude CLI and writes
 * its port to `<root>/model-port`. Requests and their outcomes, never message text, are
 * appended to `<root>/loopback-requests.jsonl`.
 */
export async function startClaudeLoopback({
  root,
  control = path.join(root, "loopback.json"),
  log = path.join(root, "loopback-requests.jsonl"),
}) {
  const sandbox = assertSandboxRoot(root);
  const context = {
    root: sandbox,
    control: sandboxFile(sandbox, control),
    log: sandboxFile(sandbox, log),
    attempts: new Map(),
    requests: [],
  };
  const pending = new Set();
  const server = createServer((req, res) => {
    const controller = new AbortController();
    pending.add(controller);
    res.on("close", () => {
      pending.delete(controller);
      if (!res.writableFinished) controller.abort();
    });
    handle(context, req, res, controller.signal).catch(() => res.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  const { address, port } = server.address();
  try {
    writeOwnFile(path.join(sandbox, "model-port"), String(port));
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    address,
    port,
    url: `http://${address}:${port}`,
    requests: context.requests,
    close: () =>
      new Promise((resolve) => {
        for (const controller of pending) controller.abort();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Writes `<bin>/claude`, which points a real Claude CLI at the loopback. It refuses to start
 * unless HOME and CLAUDE_CONFIG_DIR are the sandbox's own.
 */
export function writeLoopbackClaude({ root, bin, claude, home = path.join(root, "home") }) {
  const sandbox = assertSandboxRoot(root);
  for (const directory of [bin, home]) {
    if (realpathSync(directory) !== directory || !within(sandbox, directory)) {
      throw new Error("bin and home must be canonical folders in the sandbox");
    }
  }
  // A CLI in the wrapper folder would be the wrapper itself.
  if (!path.isAbsolute(claude) || realpathSync(path.dirname(claude)) === bin) {
    throw new Error("claude must be an absolute path outside the wrapper folder");
  }
  accessSync(claude, constants.X_OK);
  const config = path.join(home, ".claude");
  const wrapper = path.join(bin, "claude");
  writeOwnFile(
    wrapper,
    `#!/bin/sh
set -eu
if [ "\${HOME:-}" != ${quote(home)} ] || [ "\${CLAUDE_CONFIG_DIR:-}" != ${quote(config)} ]; then
  echo 'Claude loopback: HOME and CLAUDE_CONFIG_DIR must point into the sandbox' >&2
  exit 70
fi
port=$(/bin/cat ${quote(path.join(sandbox, "model-port"))} 2>/dev/null || true)
case "$port" in
  '' | *[!0-9]*) echo 'Claude loopback: the model port is not ready' >&2; exit 70 ;;
esac
unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN
export ANTHROPIC_BASE_URL="http://${host}:$port" ANTHROPIC_AUTH_TOKEN=agentkib-loopback
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
export DISABLE_AUTOUPDATER=1 ENABLE_TOOL_SEARCH=false
exec ${quote(claude)} "$@"
`,
    { mode: 0o700 },
  );
  return wrapper;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, flag, control] = process.argv.slice(2);
  if (!root || (flag !== undefined && (flag !== "--control" || !control))) {
    process.stderr.write("Usage: node claude-loopback.mjs <sandbox-root> [--control <file>]\n");
    process.exit(1);
  }
  const loopback = await startClaudeLoopback({
    root,
    ...(control && { control: path.resolve(control) }),
  });
  process.stdout.write(`${loopback.url}\n`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => loopback.close().then(() => process.exit(0)));
  }
}
