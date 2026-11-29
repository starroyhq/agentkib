// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { ClaudeManagedRunnerProcess } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { claudeProjectKey } from "../../../packages/backend/src/agents/claude/claude-project-path";
import { Commands } from "../../../packages/backend/src/commands";
import { createFakeClaude, processAlive } from "./fixtures/claude-fake-cli";
import { startBackend, startHost } from "./session-baseline/harness";

const agent = "claude-code";

function waitForRecord(file: string, matches: (record: ClaudeRecord) => boolean) {
  const { promise, resolve, reject } = Promise.withResolvers<ClaudeRecord>();
  const inspect = () => {
    try {
      const record = JSON.parse(readFileSync(file, "utf8")) as ClaudeRecord;
      if (matches(record)) resolve(record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") reject(error);
    }
  };
  const watcher = watch(dirname(file), { persistent: false }, inspect);
  watcher.once("error", reject);
  watcher.once("close", () => reject(new Error("Claude record closed before the expected state")));
  onTestFinished(() => watcher.close());
  inspect();
  return promise.finally(() => watcher.close());
}

function lifecycle(commandUuid: string, state: string) {
  return { type: "command_lifecycle", command_uuid: commandUuid, state };
}

function beginReply(inputId: string, text: string) {
  const messages = { user_message_uuids: [inputId] };
  return [
    { type: "system", subtype: "init", model: "fixture-model", ...messages },
    { type: "system", subtype: "status", status: "requesting", ...messages },
    {
      type: "stream_event",
      parent_tool_use_id: null,
      user_message_uuid: inputId,
      ...messages,
      event: {
        type: "message_start",
        message: { id: `msg_${inputId}`, model: "fixture-model", usage: { input_tokens: 7 } },
      },
    },
    {
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    },
    {
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    },
  ];
}

function finishReply(replyId: string, text: string, inputId?: string) {
  return [
    {
      type: "assistant",
      uuid: replyId,
      parent_tool_use_id: null,
      message: {
        id: `msg_${replyId}`,
        model: "fixture-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      terminal_reason: "completed",
      ...(inputId ? { user_message_uuid: inputId, user_message_uuids: [inputId] } : {}),
    },
  ];
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "managed Claude recovery after a verified worker exit",
  () => {
    it.each(["missing-result-uuid", "missing-start"] as const)(
      "advertises and performs read-only reconciliation for %s from a real runner",
      async (failure) => {
        const cli = createFakeClaude("agentkib-claude-steering-recovery-");
        const data = join(cli.root, "data");
        let backend: Awaited<ReturnType<typeof startBackend>> | undefined;
        const hosts: Awaited<ReturnType<typeof startHost>>[] = [];
        onTestFinished(async () => {
          try {
            await Promise.all(hosts.map((host) => host.dispose()));
          } finally {
            try {
              await backend?.close();
            } finally {
              vi.restoreAllMocks();
              rmSync(cli.root, { recursive: true, force: true });
            }
          }
        });

        const run = Commands.prototype.run;
        vi.spyOn(Commands.prototype, "run").mockImplementation(
          function (this: Commands, program, args, options) {
            let output: string | undefined;
            if (program === "/bin/ps" && args.join(" ") === "-axo pid=,pgid=,lstart=,command=")
              output = "";
            if (program === cli.executable && args.join(" ") === "--version")
              output = "2.1.332 (Claude Code)\n";
            if (program === cli.executable && args.join(" ") === "agents --json") output = "[]\n";
            return output === undefined
              ? run.call(this, program, args, options)
              : Promise.resolve({
                  success: true,
                  bytes: Buffer.from(output),
                  error: "",
                  truncated: false,
                  exitCode: 0,
                });
          },
        );

        let originalPid: number | null | undefined;
        const sendNative = ClaudeManagedRunnerProcess.prototype.send;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(
          async function (this: ClaudeManagedRunnerProcess, ...args) {
            await sendNative.apply(this, args);
            originalPid = this.processId;
          },
        );
        backend = await startBackend({
          data,
          workspace: cli.workspace,
          environment: cli.environment,
        });
        const client = await startHost({
          root: cli.root,
          workspace: cli.workspace,
          rpc: backend.rpc,
        });
        hosts.push(client);
        const created = await client.http("/managed/create", {
          agent,
          bootId: client.bootId,
          workspaceId: "workspace",
          requestId: randomUUID(),
        });
        expect(created).toMatchObject({
          status: 200,
          body: {
            accepted: true,
            sessionId: expect.any(String),
            sourceSessionId: expect.any(String),
          },
        });
        const sessionId = String(created.body.sessionId);
        const nativeId = String(created.body.sourceSessionId);
        const recordFile = join(data, "claude-managed", `${sessionId}.json`);
        const livePath = `/live?sessionId=${sessionId}`;
        const capsPath = `/managed/capabilities?agent=${agent}&sessionId=${sessionId}`;
        const request = async (
          path: string,
          requestId: string,
          fields: Record<string, unknown>,
        ) => {
          const state = await client.http(livePath);
          expect(state.status).toBe(200);
          return client.http(path, {
            bootId: client.bootId,
            sessionId,
            requestId,
            expectedRevision: state.body.revision,
            ...fields,
          });
        };
        const inputs = () =>
          cli
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid);

        const opener = randomUUID();
        const openerReply = randomUUID();
        const steer = randomUUID();
        cli.setPlan({
          noResult: true,
          onUser: [
            lifecycle(opener, "queued"),
            lifecycle(opener, "started"),
            ...beginReply(opener, "First reply"),
          ],
        });
        const streaming = waitForRecord(
          recordFile,
          ({ snapshot }) => snapshot.turnId === opener && snapshot.streamText === "First reply",
        );
        void streaming.catch(() => undefined);
        expect(await request("/send", opener, { text: "Initial request" })).toMatchObject({
          status: 200,
          body: { accepted: true, requestId: opener },
        });
        await streaming;
        if (!originalPid) throw new Error("Claude fixture did not start a worker");
        expect(processAlive(originalPid)).toBe(true);

        // Seed only the transcript required to resume the original native identity. The
        // streamed result, accepted steer receipt, and exit proof come from the real runner.
        const key = claudeProjectKey(cli.workspace);
        if (!key.ok) throw new Error("Fixture workspace cannot be represented as a Claude project");
        const project = join(cli.config, "projects", key.key);
        mkdirSync(project, { recursive: true });
        const transcript = join(project, `${nativeId}.jsonl`);
        const originalHistory =
          [
            {
              uuid: opener,
              type: "user",
              parentUuid: null,
              message: { role: "user", content: "Initial request" },
            },
            {
              uuid: openerReply,
              type: "assistant",
              parentUuid: opener,
              message: {
                role: "assistant",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "First reply" }],
              },
            },
            {
              uuid: steer,
              type: "user",
              parentUuid: openerReply,
              message: { role: "user", content: "Join the current turn" },
            },
          ]
            .map((row) =>
              JSON.stringify({
                ...row,
                cwd: cli.workspace,
                sessionId: nativeId,
                entrypoint: "sdk-cli",
                timestamp: "2026-11-28T00:00:00.000Z",
              }),
            )
            .join("\n") + "\n";
        writeFileSync(transcript, originalHistory);

        cli.setPlan({
          noResult: true,
          onUser: [
            lifecycle(steer, "queued"),
            ...finishReply(openerReply, "First reply", opener),
            lifecycle(opener, "completed"),
            ...(failure === "missing-result-uuid" ? [lifecycle(steer, "started")] : []),
            ...beginReply(steer, "Second reply"),
            ...(failure === "missing-result-uuid" ? finishReply(randomUUID(), "Second reply") : []),
          ],
        });
        const stopped = waitForRecord(
          recordFile,
          ({ snapshot }) => snapshot.steeringRecovery !== undefined,
        );
        void stopped.catch(() => undefined);
        expect(
          await request("/managed/action", steer, {
            agent,
            operation: "steer",
            turnId: opener,
            text: "Join the current turn",
          }),
        ).toMatchObject({ status: 200, body: { accepted: true, requestId: steer } });
        expect(await stopped).toMatchObject({
          completedRequests: [opener],
          snapshot: {
            status: "outcome-unknown",
            pendingSteeringIds: [steer],
            steeringRecovery: { version: 1, inputIds: [steer] },
          },
        });
        expect(processAlive(originalPid)).toBe(false);
        expect(inputs()).toEqual([opener, steer]);

        const recovery = await startHost({
          root: join(cli.root, "recovery"),
          workspace: cli.workspace,
          rpc: backend.rpc,
          verifiedClaudeManaged: false,
        });
        hosts.push(recovery);
        for (const read of [recovery.desktop, recovery.http]) {
          expect(await read(livePath)).toMatchObject({
            status: 200,
            body: { status: "outcome-unknown", sendEnabled: false },
          });
          expect(await read(capsPath)).toMatchObject({
            status: 200,
            body: { features: { reconcile: { available: true }, send: { available: false } } },
          });
        }
        const status = (requestId: string) => client.http(`/requests/${requestId}`);
        const completedOpener = await status(opener);
        expect(completedOpener).toMatchObject({
          body: { status: "accepted", completionObserved: true },
        });
        expect(await status(steer)).toMatchObject({
          body: { status: "accepted", completionObserved: false },
        });
        const reconcileRequest = {
          agent,
          bootId: recovery.bootId,
          sessionId,
          requestId: randomUUID(),
        };
        const reconciliation = await recovery.http("/managed/reconcile", reconcileRequest);
        expect(reconciliation).toMatchObject({
          status: 200,
          body: { reconciled: true, live: { status: "idle" } },
        });
        expect(await recovery.http("/managed/reconcile", reconcileRequest)).toEqual(reconciliation);
        expect(await status(steer)).toMatchObject({
          body: {
            status: "unknown",
            completionObserved: false,
            ack: {
              controlOutcome: "unknown",
              requestId: steer,
              recovery: "orphaned-claude-command",
            },
          },
        });
        expect(await status(opener)).toEqual(completedOpener);
        expect(
          await recovery.http("/managed/create", {
            agent,
            bootId: recovery.bootId,
            workspaceId: "workspace",
            requestId: randomUUID(),
          }),
        ).toMatchObject({ status: 409, body: { error: "unsupported_host" } });
        expect(readFileSync(transcript, "utf8")).toBe(originalHistory);
        expect(inputs()).toEqual([opener, steer]);

        const next = randomUUID();
        cli.setPlan({ lifecycle: true });
        const finished = waitForRecord(
          recordFile,
          ({ snapshot }) => snapshot.status === "idle" && snapshot.turnId === next,
        );
        void finished.catch(() => undefined);
        expect(
          await request("/send", next, { text: "A new request after checking" }),
        ).toMatchObject({
          status: 200,
          body: { accepted: true, requestId: next },
        });
        await finished;
        expect(await status(next)).toMatchObject({
          body: { status: "accepted", completionObserved: true },
        });
        expect(inputs()).toEqual([opener, steer, next]);
      },
    );
  },
);
