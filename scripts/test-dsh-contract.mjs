// macOS, Node 24.22.3. Run from the repository root in a subshell.
// (set -eu; prefix=$(mktemp -d); trap 'rm -rf "$prefix"' EXIT
// npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund @deepseek-ai/dsh@0.2.3-alpha.3
// pnpm test:dsh-contract "$prefix")
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createBridge } from "../packages/dsh-bridge-plugin/bridge.js";

const version = "0.2.3-alpha.3";
assert.equal(process.platform, "darwin", "DSH contracts require macOS sandbox-exec");
assert.ok(process.argv[2], "Expected an isolated npm installation prefix");
const prefix = realpathSync(process.argv[2]);
const contracts = ["list", "fork", "/plan", "userQuestions.ask"];

// Apply OS-level isolation before importing the official profile or any native addons.
// Only the synthetic host uses a Unix socket. No IP connections, even at startup.
function sandboxPolicy() {
  const readable = [
    dirname(process.execPath),
    import.meta.dirname,
    resolve(import.meta.dirname, "../packages/dsh-bridge-plugin"),
    join(prefix, "node_modules"),
  ];
  const ancestors = new Set();
  for (const directory of readable) {
    for (let parent = dirname(directory); parent !== dirname(parent); parent = dirname(parent))
      ancestors.add(parent);
  }
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(allow network* (local unix-socket) (remote unix-socket))",
    '(deny file-read* file-write* (subpath "/Users") (subpath "/System/Volumes/Data/Users") (subpath "/Volumes") (subpath "/Library/Keychains"))',
    '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc"))',
    ...readable.map((dir) => "(allow file-read* (subpath " + JSON.stringify(dir) + "))"),
    ...[...ancestors].map(
      (dir) => "(allow file-read-metadata (literal " + JSON.stringify(dir) + "))",
    ),
  ].join("\n");
}
if (process.argv[3] !== "--isolated") {
  const home = mkdtempSync("/private/tmp/ak-dsh-");
  try {
    const child = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", sandboxPolicy(), process.execPath, import.meta.filename, prefix, "--isolated"],
      {
        cwd: home,
        stdio: ["ignore", "inherit", "inherit", "pipe"],
        encoding: "utf8",
        timeout: 30000,
        killSignal: "SIGKILL",
        env: {
          PATH: dirname(process.execPath),
          HOME: home,
          DSH_HOME: join(home, "dsh"),
          TMPDIR: home,
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_DATA_HOME: join(home, "data"),
          XDG_CACHE_HOME: join(home, "cache"),
          XDG_STATE_HOME: join(home, "state"),
        },
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 0, "DSH contract process failed");
    assert.equal(child.output[3], JSON.stringify(contracts), "Incomplete DSH contracts");
    console.log("DSH " + version + " passed " + contracts.join(", "));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
} else {
  assert.equal(process.env.DSH_HOME, join(process.cwd(), "dsh"));
  assert.equal(process.env.HOME, process.cwd());
  const completed = [];
  await verify(completed);
  // stdout belongs to the profile. Confirm all four checks only after clean teardown.
  writeFileSync(3, JSON.stringify(completed));
}

async function verify(completed) {
  const require = createRequire(join(prefix, "package.json"));
  assert.equal(require("@deepseek-ai/dsh/package.json").version, version);
  // Only the synthetic AgentKib host may receive bridge reports.
  const socketPath = "./host.sock";
  const connect = Socket.prototype.connect;
  let denied = 0;
  Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (options?.path !== socketPath) {
      denied++;
      throw new Error("DSH contract attempted an external connection");
    }
    return connect.apply(this, args);
  };
  const { runProfile } = await import(require.resolve("@deepseek-ai/dsh/profile-boot"));
  const { loadLayeredEnv } = await import(require.resolve("@deepseek-ai/dsh-app-boot"));
  // Keep the native controller and query index, without the browser, native token or title model.
  writeFileSync(
    "patch.json",
    JSON.stringify(
      [
        "webserver",
        "web-runtime",
        "authentication-token",
        "session-telemetry-otel",
        "session-title-llm",
      ].map((id) => ({ id, disabled: true })),
    ),
  );
  const { ctx, shutdown } = await runProfile({
    environment: loadLayeredEnv("dsh"),
    profile: "web",
    patchFiles: [resolve("patch.json")],
    args: [],
  });
  let modelRequests = 0;
  ctx.on(
    "agent/request",
    () => {
      modelRequests++;
      throw new Error("Unexpected model request");
    },
    { prepend: true },
  );
  // One report can satisfy several checks. Replay earlier reports once, then
  // wait for the host to receive a matching update. The parent bounds the run.
  const reports = [];
  const host = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const report = JSON.parse(body);
    reports.push(report);
    host.emit("report", report);
    res.end("{}");
  });
  function reported(select) {
    return new Promise((resolve) => {
      function accept(report) {
        const match = select(report);
        if (!match) return false;
        host.off("report", accept);
        resolve(match);
        return true;
      }
      if (!reports.some(accept)) host.on("report", accept);
    });
  }
  const bridge = createBridge(ctx, { roots: [], debounceMs: 10, listThrottleMs: 10 });
  try {
    await new Promise((done, reject) => host.once("error", reject).listen(socketPath, done));
    const controller = ctx.get("sessionController");
    const cwd = process.cwd();
    const { sessionId } = await controller.create({ cwd, sessionId: crypto.randomUUID() });
    const agent = ctx.get("agents").get(sessionId);
    bridge.hosts.set(socketPath, {
      socketPath,
      acked: 0,
      token: "synthetic",
      watch: new Set([sessionId]),
    });
    await controller.rename({ sessionId, title: "Gate title" });
    const sessions = ctx.get("sessions");
    await assert.rejects(bridge.run({ type: "fork", sessionId }), {
      code: "session/fork-unavailable",
    });
    // Seed the real log directly. An empty session has no legal fork boundary.
    const source = sessions.get(sessionId);
    source.append("turn/start", { turn: 1 });
    const end = source.append("turn/end", { turn: 1, reason: { kind: "completed" } });
    const side = await controller.fork({ sessionId, origin: "side" });
    const sub = crypto.randomUUID();
    sessions.create(sub, { meta: { cwd, origin: "subagent", parentSession: sessionId } });
    await bridge.run({ type: "refresh" });
    // The cold subagent is blank. The completed root retains its projected title.
    const { items } = await controller.list({});
    const row = (id) => items.find((item) => item.sessionId === id);
    assert.equal(row(sessionId).origin, undefined);
    assert.equal(row(sessionId).blank, false);
    assert.equal(row(sessionId).projections.values.title, "Gate title");
    assert.equal(row(side.sessionId).origin, "side");
    assert.equal(row(sub).origin, "subagent");
    assert.equal(row(sub).blank, true);
    const listing = await reported(
      (r) =>
        r.sideSessions?.some((item) => item.sessionId === side.sessionId) &&
        r.sessions?.some((item) => item.sessionId === sub) &&
        r,
    );
    assert.deepEqual(listing.sideSessions, [{ sessionId: side.sessionId, cwd }]);
    assert.equal(listing.sessions.length, 2);
    const projected = (id) => listing.sessions.find((item) => item.sessionId === id);
    assert.partialDeepStrictEqual(projected(sessionId), {
      title: "Gate title",
      blank: false,
      origin: null,
    });
    assert.partialDeepStrictEqual(projected(sub), {
      blank: true,
      origin: "subagent",
      parentSessionId: sessionId,
    });

    completed.push("list");

    const fork = await bridge.run({ type: "fork", sessionId });
    assert.ok(fork.sessionId && !items.some((item) => item.sessionId === fork.sessionId));
    const child = sessions.get(fork.sessionId);
    assert.deepEqual(child.eventAt(end.seq), end);
    await reported((r) =>
      r.sessions?.some((item) => item.sessionId === fork.sessionId && item.cwd === cwd),
    );

    completed.push("fork");

    const plan = await reported((r) =>
      r.sessionCommands
        ?.find((entry) => entry.sessionId === sessionId)
        ?.commands?.find((command) => command.name === "plan"),
    );
    const nativePlan = ctx
      .get("commands")
      .list(agent)
      .find((command) => command.name === "plan");
    assert.ok(nativePlan.description?.trim() && nativePlan.input?.hint?.trim());
    assert.partialDeepStrictEqual(plan, {
      description: nativePlan.description,
      hint: nativePlan.input.hint,
    });
    const start = source.seq;
    const result = await bridge.run({
      type: "prompt",
      sessionId,
      requestId: "plan",
      content: [{ type: "text", text: "/plan" }],
    });
    const events = Array.from({ length: source.seq - start }, (_, index) =>
      source.eventAt(start + index),
    );
    const run = events.find((event) => event.type === "command/run" && event.data.name === "plan");
    assert.ok(run?.data.commandId);
    const done = events.filter(
      (event) => event.type === "command/done" && event.data.commandId === run.data.commandId,
    );
    assert.equal(done.length, 1);
    assert.equal(done[0].data.kind, "success");
    assert.ok(done[0].data.text?.trim());
    assert.deepEqual(result, {
      command: "plan",
      matched: true,
      running: false,
      ok: true,
      text: done[0].data.text,
    });
    completed.push("/plan");

    const cancel = new AbortController();
    const pending = ctx.get("userQuestions").ask({
      agent,
      signal: cancel.signal,
      wait: { callId: "test", timed: true },
      questions: [{ id: "q", question: "Continue?", options: [{ label: "Yes" }] }],
    });
    // A projection assertion can fail while DSH still awaits an answer. Do not
    // let teardown turn that failure into an unrelated unhandled rejection.
    try {
      const question = await Promise.race([
        pending.then(() => assert.fail("Question settled before bridge answer")),
        reported((r) =>
          r.interactions?.find((item) => item.sessionId === sessionId && item.kind === "question"),
        ),
      ]);
      assert.partialDeepStrictEqual(question.questions, [
        { id: "q", question: "Continue?", options: [{ label: "Yes" }] },
      ]);
      const value = { answers: [{ id: "q", selected: ["Yes"] }] };
      const command = { type: "answer", interactionId: question.id, value };
      assert.deepEqual(await bridge.run(command), { found: true, settled: true });
      assert.deepEqual(await pending, value);
      assert.deepEqual(await bridge.run(command), { found: false });
    } finally {
      cancel.abort();
      await Promise.allSettled([pending]);
    }
    completed.push("userQuestions.ask");
  } finally {
    bridge.close();
    host.close();
    await shutdown.shutdown(0);
    assert.equal(modelRequests, 0);
    assert.equal(denied, 0);
  }
}
