const { appendFileSync, existsSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const readline = require("node:readline");

// The launcher supplies the isolated workspace, account fixture and reporting schedule.
const fixture = JSON.parse(process.env.AGENTKIB_RESTART_TEST_SERVER);
const input = readline.createInterface({ input: process.stdin });
const write = (...frames) =>
  process.stdout.write(frames.map((frame) => JSON.stringify(frame) + "\n").join(""));
const userMessage = (clientId) => ({
  id: randomUUID(),
  type: "userMessage",
  clientId,
  content: [{ type: "text", text: "Worker input" }],
});

let releasedNotification;
input.on("close", () => clearInterval(releasedNotification));
input.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync(fixture.frames, JSON.stringify({ method, params }) + "\n");
  const reply = (result) => write({ id, result });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture" });
    case "model/list":
      return reply({ data: [fixture.model], nextCursor: null });
    case "account/read":
      return reply(fixture.account);
    case "account/rateLimits/read":
      return write({ id, error: { code: -32603, message: "account-rate-limits-unavailable" } });
    case "collaborationMode/list":
      return reply({
        data: [
          { name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
          { name: "Default", mode: "default", model: null, reasoning_effort: null },
        ],
      });
    case "thread/goal/get":
      return reply({ goal: null });
    case "thread/queue/list":
    case "skills/list":
      return reply({ data: [], nextCursor: null });
    case "thread/read":
      return reply({
        thread: {
          id: params.threadId,
          cwd: fixture.workspace,
          model: "model-a",
          reasoningEffort: "low",
          status: { type: "idle" },
          turns: [{ id: "finished-turn", status: "completed", items: [] }],
        },
      });
    case "thread/resume":
      return reply({
        thread: {
          id: params.threadId,
          cwd: fixture.workspace,
          status: { type: "idle" },
          turns: [],
        },
        cwd: fixture.workspace,
        model: params.model ?? fixture.model.model,
        reasoningEffort: "low",
        serviceTier: "priority",
        approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer,
        sandbox: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar:
            params.config?.["sandbox_workspace_write.exclude_tmpdir_env_var"] === true,
          excludeSlashTmp: params.config?.["sandbox_workspace_write.exclude_slash_tmp"] === true,
        },
      });
    case "turn/start": {
      const turn = {
        id: fixture.turnId,
        status: "inProgress",
        items: [userMessage(params.clientUserMessageId)],
      };
      const ack = { id, result: { turn } };
      if (fixture.mode === "healthy" || fixture.mode === "interrupted") return write(ack);
      const notification = {
        method: "turn/started",
        params: {
          threadId: fixture.mode === "different-thread" ? fixture.otherThread : fixture.threadId,
          turn: {
            ...turn,
            items: fixture.mode === "same-client" ? turn.items : [userMessage(fixture.otherClient)],
          },
        },
      };
      if (fixture.mode === "before-ack") return write(notification, ack);
      if (fixture.mode !== "after-ack-separate") return write(ack, notification);
      write(ack);
      releasedNotification = setInterval(() => {
        if (!existsSync(fixture.release)) return;
        clearInterval(releasedNotification);
        write(notification);
      }, 5);
      return;
    }
    case "turn/interrupt": {
      const notification = {
        method: "turn/completed",
        params: {
          threadId: params.threadId,
          turn: {
            id: params.turnId,
            status: "interrupted",
            items: fixture.mode === "interrupted" ? [userMessage(fixture.otherClient)] : [],
          },
        },
      };
      return write(notification, { id, result: {} });
    }
    default:
      return write({ id, error: { code: -32601, message: "fixture has no response for method" } });
  }
});
