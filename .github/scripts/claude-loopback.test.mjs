import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  assertSandboxRoot,
  readControl,
  startClaudeLoopback,
  writeLoopbackClaude,
} from "../../qa/fixtures/loopback/claude-loopback.mjs";

function sandbox(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-loopback-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function loopback(t, control) {
  const root = sandbox(t);
  if (control) writeFileSync(path.join(root, "loopback.json"), JSON.stringify(control));
  const server = await startClaudeLoopback({ root });
  t.after(() => server.close());
  return { root, server };
}

function request(server, text, { stream = true, tools = [], content, signal } = {}) {
  return fetch(`${server.url}/v1/messages?beta=true`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-fixture",
      stream,
      tools: tools.map((name) => ({ name, input_schema: { type: "object" } })),
      messages: [
        { role: "user", content: "SYNTH-EARLIER-TURN" },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: content ?? [{ type: "text", text }] },
      ],
    }),
    signal,
  });
}

function events(text) {
  return text
    .trim()
    .split("\n\n")
    .map((chunk) => {
      const [event, data] = chunk.split("\n");
      assert.match(event, /^event: /);
      assert.match(data, /^data: /);
      const payload = JSON.parse(data.slice("data: ".length));
      assert.equal(payload.type, event.slice("event: ".length));
      return payload;
    });
}

test("fails the first matching requests as often as the rule says, then replies", async (t) => {
  const { root, server } = await loopback(t, {
    rules: [
      {
        id: "first-report",
        match: "SYNTH-REPORT-1",
        fail: { status: 500, times: 2 },
        reply: "SYNTH-ACK-1",
      },
    ],
  });
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await request(server, "[AgentKib report] SYNTH-REPORT-1");
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("x-should-retry"), "false");
    assert.deepEqual(await response.json(), {
      type: "error",
      error: { type: "api_error", message: "Synthetic loopback failure first-report" },
    });
  }
  const success = await request(server, "[AgentKib report] SYNTH-REPORT-1");
  assert.equal(success.status, 200);
  assert.equal(success.headers.get("content-type"), "text/event-stream");
  const stream = events(await success.text());
  assert.deepEqual(
    stream.map((event) => event.type),
    [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ],
  );
  assert.deepEqual(stream[2].delta, { type: "text_delta", text: "SYNTH-ACK-1" });
  assert.equal(stream[4].delta.stop_reason, "end_turn");
  assert.deepEqual(
    server.requests.map(({ rule, attempt, status }) => [rule, attempt, status]),
    [
      ["first-report", 1, 500],
      ["first-report", 2, 500],
      ["first-report", 3, 200],
    ],
  );
  const log = readFileSync(path.join(root, "loopback-requests.jsonl"), "utf8");
  assert.equal(log.trim().split("\n").length, 3);
  assert.doesNotMatch(log, /SYNTH-REPORT-1|SYNTH-EARLIER-TURN/);
  assert.equal(server.address, "127.0.0.1");
  assert.equal(server.url, `http://127.0.0.1:${server.port}`);
  assert.equal(readFileSync(path.join(root, "model-port"), "utf8"), String(server.port));
  if (process.platform !== "win32") {
    assert.equal(statSync(path.join(root, "model-port")).mode & 0o777, 0o600);
  }
});

test("keeps failing without a count and leaves other requests neutral", async (t) => {
  const { server } = await loopback(t, {
    rules: [
      { id: "always", match: "SYNTH-ALWAYS", fail: { status: 500 } },
      { id: "busy", match: "SYNTH-BUSY", fail: { status: 529, times: 1, retry: true } },
    ],
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal((await request(server, "SYNTH-ALWAYS")).status, 500);
  }
  const busy = await request(server, "SYNTH-BUSY");
  assert.equal(busy.status, 529);
  assert.equal(busy.headers.get("x-should-retry"), "true");
  assert.equal((await busy.json()).error.type, "overloaded_error");
  const neutral = events(await (await request(server, "SYNTH-OTHER")).text());
  assert.equal(neutral[2].delta.text, "LOOPBACK-NEUTRAL");
  assert.equal(server.requests.at(-1).rule, null);
});

test("holds the reply until the release file appears", async (t) => {
  const { root, server } = await loopback(t, {
    rules: [
      {
        id: "dispatch-hold",
        match: "SYNTH-DISPATCH",
        hold: { until: "release-dispatch", timeoutMs: 10_000 },
        reply: "SYNTH-DONE",
      },
    ],
  });
  let settled = false;
  const pending = request(server, "SYNTH-DISPATCH").then((response) => {
    settled = true;
    return response;
  });
  await delay(400);
  assert.equal(settled, false);
  writeFileSync(path.join(root, "release-dispatch"), "");
  const response = await pending;
  assert.equal(events(await response.text())[2].delta.text, "SYNTH-DONE");
  assert.ok(server.requests[0].heldMs >= 350, `held ${server.requests[0].heldMs} ms`);
});

test("ends an unreleased hold with 504 and stops waiting for a closed client", async (t) => {
  const { server } = await loopback(t, {
    rules: [
      { id: "short", match: "SYNTH-SHORT", hold: { until: "never", timeoutMs: 200 } },
      { id: "closed", match: "SYNTH-CLOSED", hold: { until: "never" } },
    ],
  });
  const timedOut = await request(server, "SYNTH-SHORT");
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.headers.get("x-should-retry"), "false");
  const controller = new AbortController();
  const closed = request(server, "SYNTH-CLOSED", { signal: controller.signal });
  await delay(150);
  controller.abort();
  await assert.rejects(closed);
  for (let attempt = 0; attempt < 40 && server.requests.length < 2; attempt += 1) await delay(25);
  assert.deepEqual(
    server.requests.map(({ rule, status, hold, aborted }) => ({ rule, status, hold, aborted })),
    [
      { rule: "short", status: 504, hold: "timeout", aborted: undefined },
      { rule: "closed", status: undefined, hold: undefined, aborted: true },
    ],
  );
});

test("delays a reply by a fixed time", async (t) => {
  const { server } = await loopback(t, {
    rules: [{ id: "slow", match: "SYNTH-SLOW", delayMs: 300 }],
  });
  const started = Date.now();
  await (await request(server, "SYNTH-SLOW")).text();
  assert.ok(Date.now() - started >= 280);
});

test("calls an offered tool by its name suffix", async (t) => {
  const input = { worker: "worker-1", title: "Synthetic task", text: "SYNTH-TASK-1" };
  const { server } = await loopback(t, {
    rules: [{ id: "send", match: "SYNTH-DISPATCH", tool: { name: "worker_send", input } }],
  });
  const offered = ["Bash", "mcp__agentkib__worker_send"];
  const stream = events(await (await request(server, "SYNTH-DISPATCH", { tools: offered })).text());
  assert.equal(stream[1].content_block.type, "tool_use");
  assert.equal(stream[1].content_block.name, "mcp__agentkib__worker_send");
  assert.match(stream[1].content_block.id, /^toolu_[0-9a-f]{32}$/);
  assert.deepEqual(JSON.parse(stream[2].delta.partial_json), input);
  assert.equal(stream[4].delta.stop_reason, "tool_use");
  const missing = events(await (await request(server, "SYNTH-DISPATCH")).text());
  assert.equal(missing[2].delta.text, "LOOPBACK-TOOL-UNAVAILABLE-worker_send");
  assert.deepEqual(
    server.requests.map(({ toolAvailable }) => toolAvailable),
    [true, false],
  );
});

test("narrows rules by streaming and offered tools and reads tool results", async (t) => {
  const { server } = await loopback(t, {
    reply: "SYNTH-DEFAULT",
    rules: [
      { id: "side", match: "SYNTH-MARK", when: { stream: false }, reply: "SYNTH-SIDE" },
      { id: "lead", match: "SYNTH-MARK", when: { tool: "worker_list" }, reply: "SYNTH-LEAD" },
      { id: "result", match: "SYNTH-RESULT", reply: "SYNTH-RESULT-SEEN" },
    ],
  });
  const side = await (await request(server, "SYNTH-MARK", { stream: false })).json();
  assert.deepEqual(side.content, [{ type: "text", text: "SYNTH-SIDE" }]);
  const tools = ["mcp__agentkib__worker_list"];
  const lead = events(await (await request(server, "SYNTH-MARK", { tools })).text());
  assert.equal(lead[2].delta.text, "SYNTH-LEAD");
  const plain = events(await (await request(server, "SYNTH-MARK")).text());
  assert.equal(plain[2].delta.text, "SYNTH-DEFAULT");
  const content = [
    {
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: [{ type: "text", text: '{"status":"SYNTH-RESULT"}' }],
    },
  ];
  const result = events(await (await request(server, "", { content })).text());
  assert.equal(result[2].delta.text, "SYNTH-RESULT-SEEN");
});

test("answers token counts and other endpoints, and rereads the control file", async (t) => {
  const { root, server } = await loopback(t);
  const counted = await fetch(`${server.url}/v1/messages/count_tokens`, { method: "POST" });
  assert.deepEqual(await counted.json(), { input_tokens: 64 });
  assert.deepEqual(await (await fetch(`${server.url}/api/hello`)).json(), {});
  assert.equal(
    events(await (await request(server, "SYNTH-LATER")).text())[2].delta.text,
    "LOOPBACK-NEUTRAL",
  );
  const control = path.join(root, "loopback.json");
  writeFileSync(control, "{ not json");
  const broken = await request(server, "SYNTH-LATER");
  assert.equal(broken.status, 500);
  assert.match((await broken.json()).error.message, /^Loopback fixture error: /);
  assert.match(server.requests.at(-1).error, /JSON/);
  writeFileSync(
    control,
    JSON.stringify({ rules: [{ id: "later", match: "SYNTH-LATER", reply: "SYNTH-NOW" }] }),
  );
  assert.equal(
    events(await (await request(server, "SYNTH-LATER")).text())[2].delta.text,
    "SYNTH-NOW",
  );
  assert.equal(server.requests.length, 3);
});

test("rejects invalid rules", (t) => {
  const root = sandbox(t);
  const file = path.join(root, "loopback.json");
  const invalid = [
    { rules: [{ match: "x" }] },
    {
      rules: [
        { id: "a", match: "x" },
        { id: "a", match: "y" },
      ],
    },
    { rules: [{ id: "a", match: "" }] },
    { rules: [{ id: "a", match: "x", fail: { status: 200 } }] },
    { rules: [{ id: "a", match: "x", fail: { status: 500, times: 0 } }] },
    { rules: [{ id: "a", match: "x", hold: { until: "../outside" } }] },
    { rules: [{ id: "a", match: "x", hold: { until: "." } }] },
    { rules: [{ id: "a", match: "x", hold: { until: ".." } }] },
    { rules: [{ id: "a", match: "x", delayMs: 600_001 }] },
    { rules: [{ id: "a", match: "x", reply: "y", tool: { name: "worker_send", input: {} } }] },
    { rules: [{ id: "a", match: "x", when: { stream: "yes" } }] },
    { rules: {} },
  ];
  for (const control of invalid) {
    writeFileSync(file, JSON.stringify(control));
    assert.throws(() => readControl(file), undefined, JSON.stringify(control));
  }
  assert.deepEqual(readControl(path.join(root, "missing.json")), {
    reply: "LOOPBACK-NEUTRAL",
    rules: [],
  });
});

test("only runs inside a canonical temporary sandbox", async (t) => {
  const root = sandbox(t);
  assert.equal(assertSandboxRoot(root), root);
  // The filesystem root is never a temporary directory, wherever the checkout lives.
  assert.throws(
    () => assertSandboxRoot(path.parse(process.cwd()).root),
    /canonical temporary sandbox/,
  );
  const link = path.join(sandbox(t), "link");
  symlinkSync(root, link, "junction");
  assert.throws(() => assertSandboxRoot(link), /canonical temporary sandbox/);
  await assert.rejects(
    startClaudeLoopback({ root, control: path.join(tmpdir(), "elsewhere.json") }),
    /stay in the sandbox/,
  );
  await assert.rejects(
    startClaudeLoopback({ root, log: path.join(tmpdir(), "elsewhere.jsonl") }),
    /stay in the sandbox/,
  );
  // A folder link inside the sandbox must not lead the control file or the log outside.
  const outside = sandbox(t);
  writeFileSync(path.join(outside, "rules.json"), JSON.stringify({ reply: "FROM-OUTSIDE" }));
  symlinkSync(outside, path.join(root, "outside"), "junction");
  for (const files of [
    { control: path.join(root, "outside", "rules.json") },
    { log: path.join(root, "outside", "log.jsonl") },
  ]) {
    await assert.rejects(startClaudeLoopback({ root, ...files }), /stay in the sandbox/);
  }
  assert.deepEqual(readdirSync(outside), ["rules.json"]);
});

test(
  "accepts a sandbox under /private/tmp on macOS",
  { skip: process.platform !== "darwin" && "Only macOS sandboxes use /private/tmp" },
  async (t) => {
    const root = mkdtempSync("/private/tmp/agentkib-loopback-test-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    assert.equal(assertSandboxRoot(root), root);
    const server = await startClaudeLoopback({ root });
    t.after(() => server.close());
    const response = await request(server, "hello", { stream: false });
    assert.equal(response.status, 200);
  },
);

test(
  "never writes or reads through a file link in the sandbox",
  { skip: process.platform === "win32" && "File links need extra rights on Windows" },
  async (t) => {
    const outside = sandbox(t);
    const target = path.join(outside, "target");
    writeFileSync(target, JSON.stringify({ reply: "FROM-OUTSIDE" }));
    for (const name of ["loopback.json", "loopback-requests.jsonl", "model-port"]) {
      const root = sandbox(t);
      symlinkSync(target, path.join(root, name));
      await assert.rejects(startClaudeLoopback({ root }), /must not be links/, name);
    }
    // A link made after start is still refused, by the read and by the log append. The append
    // runs after the reply, so its refusal may close the socket before the reply arrives.
    const { root, server } = await loopback(t);
    symlinkSync(target, path.join(root, "loopback.json"));
    const response = await request(server, "hello", { stream: false });
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /FROM-OUTSIDE/);
    assert.equal(readFileSync(target, "utf8"), JSON.stringify({ reply: "FROM-OUTSIDE" }));
    rmSync(path.join(root, "loopback.json"));
    const log = path.join(root, "loopback-requests.jsonl");
    rmSync(log, { force: true });
    symlinkSync(target, log);
    await request(server, "hello", { stream: false })
      .then((reply) => reply.text())
      .catch(() => undefined);
    assert.equal(readFileSync(target, "utf8"), JSON.stringify({ reply: "FROM-OUTSIDE" }));
    assert.deepEqual(readdirSync(outside), ["target"]);
  },
);

test(
  "the wrapper points the CLI at the loopback and refuses other homes",
  { skip: process.platform === "win32" && "The wrapper is a POSIX shell script" },
  (t) => {
    const root = sandbox(t);
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    mkdirSync(bin);
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const cli = path.join(root, "cli.cjs");
    writeFileSync(
      cli,
      `#!${process.execPath}\nconst e = process.env;\nconsole.log(JSON.stringify({args: process.argv.slice(2), base: e.ANTHROPIC_BASE_URL, token: e.ANTHROPIC_AUTH_TOKEN, key: e.ANTHROPIC_API_KEY ?? null, oauth: e.CLAUDE_CODE_OAUTH_TOKEN ?? null, traffic: e.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, memory: e.CLAUDE_CODE_DISABLE_AUTO_MEMORY, updater: e.DISABLE_AUTOUPDATER, toolSearch: e.ENABLE_TOOL_SEARCH}));\n`,
      { mode: 0o700 },
    );
    assert.throws(
      () => writeLoopbackClaude({ root, bin, claude: path.join(bin, "claude") }),
      /outside the wrapper/,
    );
    // A home outside this sandbox would let the real CLI read a real ~/.claude.
    const otherHome = path.join(sandbox(t), "home");
    mkdirSync(path.join(otherHome, ".claude"), { recursive: true });
    assert.throws(
      () => writeLoopbackClaude({ root, bin, claude: cli, home: otherHome }),
      /bin and home must be canonical folders in the sandbox/,
    );
    // A wrapper folder outside the sandbox could be on the real PATH, next to the real CLI.
    const otherBin = path.join(sandbox(t), "bin");
    mkdirSync(otherBin);
    assert.throws(
      () => writeLoopbackClaude({ root, bin: otherBin, claude: cli }),
      /bin and home must be canonical folders in the sandbox/,
    );
    const linkedHome = path.join(root, "linked-home");
    symlinkSync(otherHome, linkedHome);
    assert.throws(
      () => writeLoopbackClaude({ root, bin, claude: cli, home: linkedHome }),
      /bin and home must be canonical folders in the sandbox/,
    );
    // An existing link in place of the wrapper could point at the real CLI.
    const realCli = path.join(otherHome, "claude");
    writeFileSync(realCli, "real", { mode: 0o700 });
    symlinkSync(realCli, path.join(bin, "claude"));
    assert.throws(() => writeLoopbackClaude({ root, bin, claude: cli }), /must not be links/);
    assert.equal(readFileSync(realCli, "utf8"), "real");
    rmSync(path.join(bin, "claude"));
    const wrapper = writeLoopbackClaude({ root, bin, claude: cli });
    assert.equal(wrapper, path.join(bin, "claude"));
    const environment = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      ANTHROPIC_API_KEY: "must-not-pass",
      CLAUDE_CODE_OAUTH_TOKEN: "must-not-pass",
    };
    const run = (env) => spawnSync(wrapper, ["--print", "it's quoted"], { env, encoding: "utf8" });
    assert.equal(run(environment).status, 70);
    writeFileSync(path.join(root, "model-port"), "43210");
    const started = run(environment);
    assert.equal(started.status, 0, started.stderr);
    assert.deepEqual(JSON.parse(started.stdout), {
      args: ["--print", "it's quoted"],
      base: "http://127.0.0.1:43210",
      token: "agentkib-loopback",
      key: null,
      oauth: null,
      traffic: "1",
      memory: "1",
      updater: "1",
      toolSearch: "false",
    });
    const elsewhere = run({ ...environment, HOME: root });
    assert.equal(elsewhere.status, 70);
    assert.match(elsewhere.stderr, /must point into the sandbox/);
    assert.equal(run({ ...environment, CLAUDE_CONFIG_DIR: undefined }).status, 70);
  },
);
