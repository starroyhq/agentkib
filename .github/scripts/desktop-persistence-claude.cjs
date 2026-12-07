const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");

const args = process.argv.slice(2);
const home = process.env.CLAUDE_CONFIG_DIR;
const scratch = process.argv[1] && path.dirname(process.argv[1]);
const userInput = (frame) =>
  typeof frame.message?.content === "string"
    ? frame.message.content
    : frame.message?.content
        ?.filter(({ type }) => type === "text")
        .map(({ text }) => text)
        .join("\n");

function main() {
  if (args[0] === "fixture-foreground") {
    const [, sessionId, cwd] = args;
    if (!home || !/^[a-f0-9-]{36}$/.test(sessionId) || !path.isAbsolute(cwd)) process.exit(2);
    const dir = path.join(home, "sessions");
    const file = path.join(dir, process.pid + ".json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const procStart = execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], {
      env: { TZ: "UTC", LC_ALL: "C" },
      timeout: 3_000,
      encoding: "utf8",
    }).trim();
    writeFileSync(
      file,
      JSON.stringify({
        pid: process.pid,
        pidDomain: process.platform,
        sessionId,
        cwd,
        procStart,
        kind: "interactive",
      }),
      { mode: 0o600, flag: "wx" },
    );
    process.on("exit", () => rmSync(file, { force: true }));
    process.on("SIGTERM", () => process.exit(0));
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
    setTimeout(() => process.exit(124), 45_000).unref();
    return;
  }

  if (args.includes("--version")) {
    console.log("2.1.332 (Claude Code)");
    process.exit(0);
  }
  if (args[0] === "agents") {
    console.log("[]");
    process.exit(0);
  }
  if (args.join(" ") === "auth status --json") {
    console.log('{"loggedIn":true}');
    process.exit(0);
  }
  if (args[0] === "plugin") process.exit(0);
  if (!args.includes("stream-json") || !home || !scratch) process.exit(2);

  const value = (name) =>
    args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1) ??
    (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const sessionId = value("--resume") ?? value("--session-id");
  if (!/^[a-f0-9-]{36}$/.test(sessionId ?? "")) process.exit(2);

  const cwd = process.cwd();
  const model = "claude-haiku-5-5";
  const folder = path.join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const transcript = path.join(folder, sessionId + ".jsonl");
  const trace = path.join(scratch, "native-stdin.jsonl");
  const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  const append = (file, value) =>
    appendFileSync(file, JSON.stringify(value) + "\n", { mode: 0o600 });
  const deadline = setTimeout(() => process.exit(124), 120_000);
  deadline.unref();

  let parentUuid = existsSync(transcript)
    ? JSON.parse(readFileSync(transcript, "utf8").trimEnd().split("\n").at(-1)).uuid
    : null;
  function native(type, extra, uuid = randomUUID()) {
    append(transcript, {
      type,
      uuid,
      parentUuid,
      sessionId,
      cwd,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      entrypoint: "sdk-cli",
      ...extra,
    });
    parentUuid = uuid;
  }

  async function complete(frame, text) {
    const uuid = frame.uuid ?? randomUUID();
    const lifecycle = (state) => send({ type: "command_lifecycle", state, command_uuid: uuid });
    lifecycle("queued");
    lifecycle("started");
    native("user", { message: { role: "user", content: text } }, uuid);
    const marker = /roundtrip-report-([ABC])/.exec(text)?.[1];
    if (marker) {
      const flag = path.join(scratch, "hold-" + marker);
      const deadline = Date.now() + 20_000;
      while (existsSync(flag) && Date.now() < deadline) await delay(50);
      if (existsSync(flag)) throw new Error("Fixture report was not released in time");
    }
    const message = {
      id: "msg_" + randomUUID(),
      role: "assistant",
      model,
      usage: { input_tokens: 7, output_tokens: 1 },
      stop_reason: "end_turn",
      content: [
        {
          type: "text",
          text: marker
            ? "Fixture completed roundtrip-report-" + marker
            : "Persistence fixture completed.",
        },
      ],
    };
    native("assistant", { message });
    native("system", { subtype: "turn_duration", durationMs: 20 });
    send({ type: "assistant", parent_tool_use_id: null, message, session_id: sessionId });
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      terminal_reason: "completed",
      usage: { input_tokens: 7, output_tokens: 1 },
      modelUsage: { [model]: { contextWindow: 200_000 } },
    });
    lifecycle("completed");
  }

  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.type === "control_request") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: frame.request_id,
          response:
            frame.request.subtype === "initialize"
              ? {
                  commands: [],
                  models: [{ value: model, displayName: "Haiku", supportedEffortLevels: ["low"] }],
                }
              : { still_queued: [] },
        },
      });
    } else if (frame.type === "user") {
      const text = userInput(frame) ?? "";
      append(trace, { sessionId, uuid: frame.uuid, text });
      complete(frame, text).catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
        input.close();
        process.stdin.destroy();
      });
    }
  });
  input.on("close", () => clearTimeout(deadline));
}

main();
