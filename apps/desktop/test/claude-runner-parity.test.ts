import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as supervisor from "../../../packages/backend/src/agents/claude/claude-runner-supervisor";
import { MacOwnedProcessTree } from "../../../packages/backend/src/mac-owned-process-tree";
import {
  ClaudeManagedRunnerProcess,
  ClaudeUndispatchedError,
  type ClaudeRunnerOptions,
  type ClaudeRunnerSnapshot,
  type ClaudeRunnerTerminalResult,
} from "../../../packages/backend/src/agents/claude/claude-managed-runner";

import {
  CLAUDE_STEERING_START_TIMEOUT_MS,
  ClaudeSteeringDeadline,
} from "../../../packages/backend/src/agents/claude/claude-steering";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixtureDescendantControl() {
  const connected = Promise.withResolvers<Socket>();
  const completion = Promise.withResolvers<string>();
  let connection: Socket | undefined;
  const server = createServer((socket) => {
    if (connection) return socket.destroy();
    connection = socket;
    let reply = "";
    socket.setEncoding("utf8");
    socket.on("data", (part) => (reply += part));
    socket.on("error", () => socket.destroy());
    socket.once("close", () => completion.resolve(reply));
    connected.resolve(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    connection?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  return {
    port: (server.address() as AddressInfo).port,
    connected: connected.promise,
    async stop() {
      const socket = await connected.promise;
      socket.write("stop");
      return await completion.promise;
    },
  };
}

function fixture(
  mode = "ordinary",
  options: ClaudeRunnerOptions = {},
  fresh = true,
  descendantPort?: number,
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-claude-runner-parity-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const config = path.join(root, "config");
  for (const directory of [home, workspace, config]) mkdirSync(directory, { mode: 0o700 });
  const log = path.join(root, "synthetic-frames.jsonl");
  const windows = process.platform === "win32";
  const executable = path.join(root, windows ? "synthetic-claude.cjs" : "synthetic-claude");
  if (windows) {
    const launch = supervisor.spawnClaudeSupervisor;
    const executableScript = vi
      .spyOn(supervisor, "spawnClaudeSupervisor")
      .mockImplementation((script, args, options) =>
        launch(process.execPath, [script, ...args], options),
      );
    cleanups.push(() => {
      executableScript.mockRestore();
    });
  }
  const nativeReplyIds = [randomUUID(), randomUUID()];
  writeFileSync(
    executable,
    `#!${process.execPath}\n${String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const log = (value) => fs.appendFileSync(process.env.PARITY_LOG, JSON.stringify(value) + '\n');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
log({args: process.argv.slice(2), managedBridge: process.env.AGENTKIB_CLAUDE_MANAGED});
const mode = process.env.PARITY_MODE;
const closeForegroundStream = code => {
  process.stdout.write('', () => {
    // macOS must freeze the live root before it can prove descendant exit.
    // On other platforms the supervisor itself proves a natural exit.
    if(process.platform === 'darwin') fs.closeSync(1);
    else process.exit(code);
  });
};
let first, firstSession;
const steers = [];
const lifecycle = (command_uuid, state) => send({type:'command_lifecycle', command_uuid, state});
const beginReply = (ids, text) => {
  const messages = ids.length ? {user_message_uuids:ids} : {};
  send({type:'system', subtype:'init', model:'fixture-model', ...messages});
  send({type:'system', subtype:'status', status:'requesting', ...messages});
  send({type:'stream_event', parent_tool_use_id:null,
    ...messages, user_message_uuid:ids.at(-1),
    event:{type:'message_start',message:{id:'msg_'+(ids.at(-1) || 'unbound'),model:'fixture-model',usage:{input_tokens:7}}},
  });
  send({type:'stream_event', parent_tool_use_id:null, event:{
    type:'content_block_start', index:0, content_block:{type:'text', text:''},
  }});
  send({type:'stream_event', parent_tool_use_id:null, event:{
    type:'content_block_delta', index:0, delta:{type:'text_delta', text},
  }});
};
const finishReply = (ids, replyId, text) => {
  send({type:'assistant', uuid:replyId, parent_tool_use_id:null, message:{
    id:'msg_'+replyId, model:'fixture-model', stop_reason:'end_turn', content:[{type:'text', text}],
  }});
  send({type:'result', subtype:'success', is_error:false, num_turns:1, terminal_reason:'completed',
    ...(ids.length && {user_message_uuid:ids.at(-1), user_message_uuids:ids}),
  });
};
readline.createInterface({input:process.stdin}).on('line', line => {
  const frame = JSON.parse(line); log(frame);
  if(frame.type === 'control_request') {
    if(frame.request.subtype !== 'initialize' && process.env.PARITY_MODE === 'timeout') return;
    if(frame.request.subtype === 'initialize' && process.env.PARITY_MODE === 'model-alias')
      send({type:'system',subtype:'init',model:'fixture-actual-model',permissionMode:'plan'});
    if(frame.request.subtype === 'initialize' && process.env.PARITY_MODE === 'inherited-plan')
      send({type:'system',subtype:'init',model:'fixture-model',permissionMode:'plan'});
    if(frame.request.subtype === 'initialize' && mode === 'handover-effort')
      send({type:'system',subtype:'init',model:'fixture-model',permissionMode:'plan'});
    if(first && frame.request.subtype === 'set_model' && process.env.PARITY_MODE.startsWith('model-replay-')) {
      send({type:'user',isReplay:true,parent_tool_use_id:null,session_id:firstSession,uuid:first,
        message:{role:'user',content:process.env.PARITY_MODE === 'model-replay-output'
          ? '<local-command-stdout>Set model to \`fixture-model (fixture-actual-model)\`</local-command-stdout>'
          : 'Unexpected user message'}});
    }
    const response = frame.request.subtype === 'initialize' ? {
      models: process.env.PARITY_MODE === 'model-alias'
        ? [{value:'fixture-alias',resolvedModel:'fixture-actual-model',displayName:'Fixture',supportedEffortLevels:['low','high']}]
        : mode === 'fable-concrete-catalog'
          ? [{value:'claude-fable-5-2',displayName:'Fable 5.2',supportedEffortLevels:['low','max']}]
          : mode === 'handover-effort'
            ? [{value:'fixture-model',displayName:'Fixture',supportedEffortLevels:['low','high']},
                {value:'claude-fable-5-2',displayName:'Fable 5.2',supportedEffortLevels:['low','max']}]
          : [{value:'fixture-model',displayName:'Fixture',supportedEffortLevels:mode === 'hold-startup-effort' ? ['low','high','max'] : ['low','high'],
              ...(process.env.PARITY_MODE === 'bad-resolved-model' ? {resolvedModel:[]} : {})}],
      commands: [{name:'fixture:check',description:'Synthetic command'}],
      account: {apiKeySource:'must-not-be-forwarded'},
    } : {};
    send({type:'control_response',response:{
      subtype:'success', request_id: process.env.PARITY_MODE === 'wrong-id' &&
        frame.request.subtype !== 'initialize' ? 'unrelated' : frame.request_id, response,
    }});
  } else if(frame.type === 'user') {
    first ||= frame.uuid;
    firstSession ||= frame.session_id;
    if(mode.startsWith('steer-rollover')) {
      if(!frame.priority) {
        lifecycle(first, 'queued');
        lifecycle(first, 'started');
        beginReply([first], 'First reply');
        return;
      }
      const [firstReply, nextReply] = JSON.parse(process.env.PARITY_REPLY_IDS);
      // The CLI queues the steer during the current stream, then starts it after the first result.
      steers.push(frame.uuid);
      lifecycle(frame.uuid, 'queued');
      if(mode === 'steer-rollover-exit-with-open-opener') {
        closeForegroundStream(1);
        return;
      }
      const batch = mode === 'steer-rollover-batch' || mode.startsWith('steer-rollover-partial-result') ||
        mode.startsWith('steer-rollover-no-start');
      if(batch && steers.length < 2) return;
      finishReply([first], firstReply, 'First reply');
      lifecycle(first, 'completed');
      if(mode === 'steer-rollover-exit-before-start') {
        closeForegroundStream(1);
        return;
      }
      if(mode.startsWith('steer-rollover-no-start')) {
        if(mode.endsWith('completed-only')) for(const uuid of steers) lifecycle(uuid, 'completed');
        // Prove the child and frame reader are still live after omitting the start events.
        send({type:'system', subtype:'commands_changed', commands:[{name:'fixture:steer-boundary', description:'Boundary reached'}]});
        return;
      }
      if(mode.startsWith('steer-rollover-missing-start-stream')) {
        const inputs = mode.endsWith('unbound') ? [] :
          mode.endsWith('foreign') ? [...steers, require('node:crypto').randomUUID()] : steers;
        beginReply(inputs, 'Second reply');
        return;
      }
      if(mode === 'steer-rollover-cancelled') lifecycle(frame.uuid, 'cancelled');
      const next = mode === 'steer-rollover-unrelated' ? [require('node:crypto').randomUUID()] :
        mode === 'steer-rollover-unattributed' ? [] : steers;
      const continueTurn = () => {
        for(const uuid of next) lifecycle(uuid, 'started');
        const reported = mode === 'steer-rollover-mismatch' ? [require('node:crypto').randomUUID()] : next;
        beginReply(reported, 'Second reply');
        const resultIds = mode === 'steer-rollover-partial-result-omits-first' ? reported.slice(1) :
          mode === 'steer-rollover-partial-result-omits-last' ? reported.slice(0, -1) :
          mode === 'steer-rollover-partial-result-omits-all' ? [] :
          mode === 'steer-rollover-partial-result-duplicate' ? reported.map(() => reported[0]) :
          mode === 'steer-rollover-partial-result-malformed' ? [reported[0], null] :
          mode === 'steer-rollover-partial-result-foreign' ? [require('node:crypto').randomUUID()] : reported;
        finishReply(resultIds, nextReply, 'Second reply');
        for(const uuid of next) lifecycle(uuid, 'completed');
      };
      if(mode === 'steer-rollover-gap') {
        const gate = process.env.PARITY_ROLLOVER_GATE;
        const release = () => {
          if(!fs.existsSync(gate)) return;
          clearInterval(poll);
          continueTurn();
        };
        // The gate is durable even if its creation event would have been missed.
        const poll = setInterval(release, 25).unref();
        release();
      } else continueTurn();
      return;
    }
    if(mode.startsWith('foreground-') && frame.message.content === 'run a foreground tool') {
      send({type:'assistant',parent_tool_use_id:null,message:{id:'msg_'+frame.uuid, model:'fixture-model',
        content:[{type:'tool_use', id:'toolu_foreground', name:'Bash', input:{command:'echo fixture'}}]}});
      send({type:'system', subtype:'task_started', task_type:'local_bash', task_id:'foreground-task',
        tool_use_id:'toolu_foreground', is_backgrounded:false});
      if(mode === 'foreground-exit') {
        closeForegroundStream(3);
        return;
      }
      if(mode === 'foreground-limit' || mode.startsWith('foreground-limit-native-exit')) {
        send({type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:1800000000}});
        send({type:'result',subtype:'success',is_error:true,api_error:'usage_limit_reached',
          api_error_status:429,result:'Synthetic 5-hour limit reached',user_message_uuid:frame.uuid});
        if(mode.endsWith('-descendant')) {
          const child = require('node:child_process').spawn(process.execPath, ['-e',
            "const socket=require('node:net').createConnection({host:'127.0.0.1',port:Number(process.argv[1])});" +
            "socket.setEncoding('utf8');let input='';" +
            "socket.on('data',part=>{input+=part;if(input==='stop')socket.end('stopped')});" +
            "socket.on('error',()=>process.exit(1));socket.on('close',()=>process.exit(0));",
            process.env.PARITY_DESCENDANT_PORT],
            {detached:true,stdio:'ignore'});
          child.unref();
        }
        if(mode.startsWith('foreground-limit-native-exit')) process.stdout.write('', () => process.exit(1));
        return;
      }
      if(mode === 'foreground-result-and-exit') {
        send({type:'result',subtype:'error_during_execution',is_error:true,errors:['Synthetic failure'],
          user_message_uuid:frame.uuid});
        closeForegroundStream(1);
        return;
      }
    }
    if(process.env.PARITY_MODE === 'inherited-plan-late')
      send({type:'system',subtype:'init',model:'fixture-model',permissionMode:'plan'});
    if(mode === 'steer' || mode === 'hold-startup-effort') {
      lifecycle(frame.uuid, 'queued');
      lifecycle(frame.uuid, 'started');
      if(!frame.priority) return;
      send({type:'system', subtype:'status', status:'requesting', user_message_uuids:[first,frame.uuid]});
    }
    if(mode === 'self-block-identity') {
      lifecycle(frame.uuid, 'started');
      send({type:'system',subtype:'task_started',task_type:'local_bash',task_id:'fixture-task',is_backgrounded:true});
    }
    send({type:'assistant',parent_tool_use_id:null,message:{
      id: first, model:'fixture-model', usage:{input_tokens:7},content:[],
    }});
    if(process.env.PARITY_MODE === 'missing-result') {
      // Report EOF without racing the host's owned-process cleanup.
      process.stdout.end();
      return;
    }
    send({type:'result',subtype:process.env.PARITY_MODE === 'error' ? 'error_during_execution' : 'success',
      is_error:process.env.PARITY_MODE === 'error', usage:{input_tokens:19,output_tokens:11,cache_read_input_tokens:23},
      modelUsage:{'fixture-model':{contextWindow:100}},total_cost_usd:0.012,
      terminal_reason: process.env.PARITY_MODE === 'aborted' ? 'aborted_tools' : 'completed',
      ...(mode === 'steer' && {user_message_uuids:[first,frame.uuid]}),
    });
    if(mode === 'steer') {
      lifecycle(first, 'completed');
      lifecycle(frame.uuid, 'completed');
    }
    if(mode === 'self-block-identity') {
      const stream = event => send({type:'stream_event',parent_tool_use_id:null,event});
      stream({type:'message_start',message:{id:'msg_fixture_self',role:'assistant',model:'fixture-model'}});
      stream({type:'content_block_start',index:1,content_block:{type:'text',text:''}});
      stream({type:'content_block_delta',index:1,delta:{type:'text_delta',text:'Synthetic self turn'}});
    }
  }
});
`}`,
    { mode: 0o700 },
  );
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const results: ClaudeRunnerTerminalResult[] = [];
  const observations: Array<Parameters<NonNullable<ClaudeRunnerOptions["onResult"]>>[1]> = [];
  const events: Array<{ type: string; turnId: string; text: unknown; blockIdentity?: unknown }> =
    [];
  const listeners = new Set<(snapshot: ClaudeRunnerSnapshot) => void>();
  const completions = new Map<string, () => void>();
  const waitForResult = (turnId: string) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    completions.set(turnId, resolve);
    return promise;
  };
  const runner = new ClaudeManagedRunnerProcess(
    workspace,
    randomUUID(),
    fresh,
    0,
    {
      HOME: home,
      SystemRoot: process.env.SystemRoot,
      PATH: root,
      XDG_DATA_HOME: path.join(home, "data"),
      CLAUDE_CONFIG_DIR: config,
      AGENTKIB_CLAUDE_MANAGED: "0",
      PARITY_LOG: log,
      PARITY_MODE: mode,
      PARITY_REPLY_IDS: JSON.stringify(nativeReplyIds),
      PARITY_ROLLOVER_GATE: path.join(root, "continue-steer"),
      ...(descendantPort !== undefined && { PARITY_DESCENDANT_PORT: String(descendantPort) }),
    },
    (snapshot) => {
      for (const listener of listeners) listener(snapshot);
    },
    true,
    (type, payload, live) =>
      events.push({
        type,
        turnId: live.turnId,
        text: payload.text,
        ...(payload.block_identity !== undefined && { blockIdentity: payload.block_identity }),
      }),
    {
      ...options,
      onResult: (result, observation) => {
        results.push(result);
        observations.push(observation);
        completions.get(result.turnId)?.();
        completions.delete(result.turnId);
      },
    },
  );
  let permitUnconfirmedCleanup = false;
  cleanups.push(async () => {
    try {
      await runner.shutdown();
    } catch (error) {
      if (!permitUnconfirmedCleanup || !runner.cleanupError) throw error;
    }
  });
  const frames = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const waitForSnapshot = (matches: (snapshot: ClaudeRunnerSnapshot) => boolean) => {
    const snapshot = runner.snapshot();
    if (matches(snapshot)) return Promise.resolve(snapshot);
    return new Promise<ClaudeRunnerSnapshot>((resolve) => {
      listeners.add(function listen(snapshot) {
        if (!matches(snapshot)) return;
        listeners.delete(listen);
        resolve(snapshot);
      });
    });
  };
  return {
    runner,
    executable,
    frames,
    results,
    observations,
    events,
    nativeReplyIds,
    expectUnconfirmedCleanup: () => (permitUnconfirmedCleanup = true),
    releaseRollover: () => writeFileSync(path.join(root, "continue-steer"), ""),
    waitForSnapshot,
    waitForResult,
  };
}

describe.skipIf(!["darwin", "linux", "win32"].includes(process.platform))(
  "Claude remote runner protocol",
  () => {
    it("uses the self turn opened by a message-start frame for its block identity", async () => {
      const scope = "synthetic-file-scope";
      const f = fixture("self-block-identity", {
        blockScope: async () => ({ scope, isCurrent: () => true, revalidate: async () => true }),
      });
      await f.runner.prepare(f.executable);
      // The child only emits synthetic lifecycle frames, so this tests the runner on every OS.
      f.runner.state.backgroundTasksEnabled = true;
      const opener = randomUUID();
      const preview = f.waitForSnapshot(
        (snapshot) => snapshot.streamText === "Synthetic self turn",
      );
      await f.runner.send(f.executable, "start", opener, f.runner.snapshot().revision);
      const live = await preview;
      expect(live.turnOrigin).toBe("self");
      expect(live.turnId).not.toBe(opener);
      expect(f.events.find(({ type }) => type === "text-delta")).toMatchObject({
        type: "text-delta",
        turnId: live.turnId,
        text: "Synthetic self turn",
        blockIdentity: { scope, index: 1, kind: "text" },
      });
    });

    it("prepares and discovers options without sending a model turn; settings require native acknowledgements", async () => {
      const f = fixture();
      const discovered = await f.runner.prepare(f.executable);
      expect(f.frames()[0]).toMatchObject({ managedBridge: "1" });
      expect(discovered).toMatchObject({
        models: [{ value: "fixture-model" }],
        commands: [{ name: "fixture:check" }],
        settingsAcknowledged: true,
      });
      expect(discovered).not.toHaveProperty("account");
      expect(f.runner.snapshot()).toMatchObject({
        status: "idle",
        turnId: "",
        terminalResult: null,
      });
      const changing = f.runner.configure(
        { model: "fixture-model", effort: "high", permissionMode: "plan" },
        f.runner.snapshot().revision,
      );
      expect(f.runner.optionsSnapshot.settingsAcknowledged).toBe(false);
      await expect(changing).resolves.toMatchObject({
        settings: { model: "fixture-model", effort: "high", permissionMode: "plan" },
        settingsAcknowledged: true,
      });
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(0);
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "control_request")
          .map((frame) => frame.request),
      ).toEqual([
        { subtype: "initialize", hooks: null },
        { subtype: "set_model", model: "fixture-model" },
        { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
        { subtype: "set_permission_mode", mode: "plan" },
      ]);
    });

    it("keeps an idle runner ready when set_model replays its local command output", async () => {
      const f = fixture("model-replay-output");
      const firstTurn = randomUUID();
      const firstResult = f.waitForResult(firstTurn);
      await f.runner.send(f.executable, "first turn", firstTurn, 0);
      await firstResult;
      expect(f.results).toHaveLength(1);
      const before = f.runner.snapshot();
      await expect(
        f.runner.configure({ model: "fixture-model", effort: "high" }, before.revision),
      ).resolves.toMatchObject({
        settings: { model: "fixture-model", effort: "high" },
        settingsAcknowledged: true,
      });
      expect(f.runner.snapshot()).toMatchObject({
        status: "idle",
        turnId: firstTurn,
        terminalResult: before.terminalResult,
      });
      expect(f.results).toHaveLength(1);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);

      const nextTurn = randomUUID();
      const nextResult = f.waitForResult(nextTurn);
      await f.runner.send(f.executable, "next turn", nextTurn, f.runner.snapshot().revision);
      await nextResult;
      expect(f.results.map((result) => result.turnId)).toEqual([firstTurn, nextTurn]);
      expect(f.frames().filter((frame) => frame.args)).toHaveLength(1);
      expect(f.frames().filter((frame) => frame.type === "user")).toMatchObject([
        { uuid: firstTurn },
        { uuid: nextTurn },
      ]);
    });

    it("still rejects an unexpected user frame while waiting for set_model", async () => {
      const f = fixture("model-replay-user");
      const turn = randomUUID();
      const completed = f.waitForResult(turn);
      await f.runner.send(f.executable, "first turn", turn, 0);
      await completed;
      expect(f.results).toHaveLength(1);
      await expect(
        f.runner.configure({ model: "fixture-model" }, f.runner.snapshot().revision),
      ).rejects.toThrow("Claude user frame outside an active turn");
      expect(f.runner.snapshot().status).toBe("outcome-unknown");
    });

    it("rejects unavailable model and effort before sending controls", async () => {
      const f = fixture();
      await f.runner.prepare(f.executable);
      const revision = f.runner.snapshot().revision;
      const claim = vi.fn();
      await expect(f.runner.configure({ model: "unknown" }, revision, claim)).rejects.toThrow(
        "unsupported Claude model",
      );
      await expect(
        f.runner.configure({ model: "fixture-model", effort: "max" }, revision, claim),
      ).rejects.toThrow("unsupported Claude effort");
      expect(claim).not.toHaveBeenCalled();
      expect(f.frames().filter((frame) => frame.type === "control_request")).toHaveLength(1);
      expect(f.runner.snapshot().status).toBe("idle");
    });

    it("changes only effort when the launch alias matches the catalog's concrete ID", async () => {
      const f = fixture("fable-concrete-catalog", { model: "fable" }, false);
      const prepared = await f.runner.prepare(f.executable);
      expect(prepared.models).toEqual([
        {
          value: "claude-fable-5-2",
          displayName: "Fable 5.2",
          supportedEffortLevels: ["low", "max"],
        },
      ]);
      expect(prepared.settings.model).toBe("fable");
      const claim = vi.fn();
      const configured = await f.runner.configure(
        { effort: "max" },
        f.runner.snapshot().revision,
        claim,
      );
      expect(claim).toHaveBeenCalledOnce();
      expect(configured.settings).toMatchObject({ model: "fable", effort: "max" });
      const controls = () =>
        f
          .frames()
          .filter((frame) => frame.type === "control_request")
          .map((frame) => frame.request);
      expect(controls()).toEqual([
        { subtype: "initialize", hooks: null },
        { subtype: "apply_flag_settings", settings: { effortLevel: "max" } },
      ]);
      await expect(
        f.runner.configure({ model: "FABLE" }, f.runner.snapshot().revision),
      ).resolves.toMatchObject({ settings: { model: "claude-fable-5-2", effort: "max" } });
      expect(controls().at(-1)).toEqual({ subtype: "set_model", model: "claude-fable-5-2" });
    });

    it("requires an explicit effort model when native handover initialized with a different model", async () => {
      const f = fixture(
        "handover-effort",
        { terminalHandover: true, requireExplicitEffortModel: true },
        false,
      );
      const prepared = await f.runner.prepare(f.executable);
      expect(prepared.settings.model).toBe("fixture-model");
      expect(f.frames()[0].args).not.toContain("--model");
      expect(f.frames()[0].args).not.toContain("--effort");

      const claim = vi.fn();
      const revision = f.runner.snapshot().revision;
      for (const effort of ["high", "max", null] as const) {
        await expect(f.runner.configure({ effort }, revision, claim)).rejects.toThrow(
          "native-model-unconfirmed",
        );
      }
      expect(claim).not.toHaveBeenCalled();
      expect(f.frames().filter((frame) => frame.type === "control_request")).toHaveLength(1);

      await expect(
        f.runner.configure({ model: "fable", effort: "max" }, revision, claim),
      ).resolves.toMatchObject({ settings: { model: "claude-fable-5-2", effort: "max" } });
      expect(claim).toHaveBeenCalledOnce();
      expect(f.frames().filter((frame) => frame.request?.subtype === "set_model")).toMatchObject([
        { request: { model: "claude-fable-5-2" } },
      ]);
      await expect(
        f.runner.configure({ effort: "low" }, f.runner.snapshot().revision),
      ).resolves.toMatchObject({ settings: { effort: "low" } });
    });

    it("validates effort against the resolved inherited model without selecting the alias", async () => {
      const f = fixture("model-alias");
      const discovered = await f.runner.prepare(f.executable);
      expect(discovered.models[0]).toMatchObject({
        value: "fixture-alias",
        resolvedModel: "fixture-actual-model",
      });
      await f.runner.configure({ effort: "high" }, f.runner.snapshot().revision);
      expect(f.runner.optionsSnapshot.settings).toEqual({
        model: "fixture-actual-model",
        effort: "high",
        permissionMode: "plan",
      });
      expect(f.frames().filter((frame) => frame.request?.subtype === "set_model")).toEqual([]);
    });

    it("rejects malformed resolved models and shares failure cleanup with immediate shutdown", async () => {
      const f = fixture("bad-resolved-model");
      await expect(f.runner.prepare(f.executable)).rejects.toThrow("invalid Claude resolved model");
      await expect(Promise.all([f.runner.shutdown(), f.runner.shutdown()])).resolves.toEqual([
        undefined,
        undefined,
      ]);
      expect(f.runner.snapshot().status).toBe("outcome-unknown");
      expect(f.runner.optionsSnapshot.settingsAcknowledged).toBe(false);
      expect(f.runner.hasWorker).toBe(false);
      expect(f.runner.cleanupError).toBeNull();
    });

    it("keeps inherited permission settings unknown until the CLI reports them", async () => {
      const f = fixture();
      const discovered = await f.runner.prepare(f.executable);
      expect(discovered.settingsAcknowledged).toBe(true);
      expect(discovered.settings.permissionMode).toBeNull();
      await f.runner.configure({ model: "fixture-model" }, f.runner.snapshot().revision);
      expect(f.runner.optionsSnapshot.settings.permissionMode).toBeNull();
      expect(f.frames()[0].args).not.toContain("--permission-mode");
      expect(
        f.frames().filter((frame) => frame.request?.subtype === "set_permission_mode"),
      ).toEqual([]);
    });

    it("reports inherited Plan mode without turning it into an explicit setting", async () => {
      const f = fixture("inherited-plan");
      const discovered = await f.runner.prepare(f.executable);
      expect(discovered.settings.permissionMode).toBe("plan");
      await f.runner.configure({ effort: "high" }, f.runner.snapshot().revision);
      expect(f.runner.optionsSnapshot.settings).toMatchObject({
        model: "fixture-model",
        effort: "high",
        permissionMode: "plan",
      });
      await f.runner.configure({ model: "fixture-model" }, f.runner.snapshot().revision);
      expect(f.runner.optionsSnapshot.settings.permissionMode).toBe("plan");
      expect(
        f.frames().filter((frame) => frame.request?.subtype === "set_permission_mode"),
      ).toEqual([]);
      await f.runner.retireIfInactive();
      await f.runner.prepare(f.executable);
      const launches = f.frames().filter((frame) => frame.args);
      expect(launches).toHaveLength(2);
      expect(launches.every((frame) => !frame.args.includes("--permission-mode"))).toBe(true);
      expect(f.runner.optionsSnapshot.settings.permissionMode).toBe("plan");
    });

    it("updates inherited permissions when native init arrives with the first turn", async () => {
      const f = fixture("inherited-plan-late");
      const discovered = await f.runner.prepare(f.executable);
      expect(discovered.settings.permissionMode).toBeNull();
      await f.runner.send(f.executable, "first turn", randomUUID(), f.runner.snapshot().revision);
      await expect.poll(() => f.runner.snapshot().status).toBe("idle");
      expect(f.runner.optionsSnapshot.settings.permissionMode).toBe("plan");
    });

    it.each(["bypassPermissions", null])(
      "rejects unsafe or invalid permission mode %s",
      async (mode) => {
        const f = fixture();
        await f.runner.prepare(f.executable);
        await expect(
          f.runner.configure(
            { permissionMode: mode } as unknown as Parameters<typeof f.runner.configure>[0],
            f.runner.snapshot().revision,
          ),
        ).rejects.toThrow("unsupported Claude permission mode");
        expect(
          f.frames().filter((frame) => frame.request?.subtype === "set_permission_mode"),
        ).toEqual([]);
      },
    );

    it("confirms an explicit permission change and retains default on worker restart", async () => {
      const f = fixture();
      await f.runner.prepare(f.executable);
      await f.runner.configure({ permissionMode: "plan" }, f.runner.snapshot().revision);
      expect(f.runner.optionsSnapshot.settings.permissionMode).toBe("plan");
      await f.runner.configure({ permissionMode: "default" }, f.runner.snapshot().revision);
      expect(f.runner.optionsSnapshot.settings.permissionMode).toBe("default");
      await f.runner.retireIfInactive();
      const restarted = await f.runner.prepare(f.executable);
      expect(restarted.settings.permissionMode).toBe("default");
      const launches = f.frames().filter((frame) => frame.args);
      expect(launches).toHaveLength(2);
      expect(launches[1].args.slice(-2)).toEqual(["--permission-mode", "default"]);
    });

    it("confirms explicitly selected startup settings after initialization", async () => {
      const f = fixture("ordinary", {
        model: "fixture-model",
        effort: "high",
        permissionMode: "acceptEdits",
      });
      expect(f.runner.optionsSnapshot.settingsAcknowledged).toBe(false);
      expect(f.runner.optionsSnapshot.settings.permissionMode).toBeNull();
      await expect(f.runner.prepare(f.executable)).resolves.toMatchObject({
        settings: { model: "fixture-model", effort: "high", permissionMode: "acceptEdits" },
        settingsAcknowledged: true,
      });
    });

    it.each([
      ["new", true],
      ["resumed", false],
    ] as const)(
      "carries explicit max effort into the %s worker's first turn",
      async (_name, fresh) => {
        const f = fixture("hold-startup-effort", { model: "fixture-model", effort: "max" }, fresh);
        const turnId = randomUUID();
        await f.runner.send(
          f.executable,
          "Ask the synthetic model",
          turnId,
          f.runner.snapshot().revision,
        );
        const { args } = f.frames()[0];
        expect(args[0]).toBe(`${fresh ? "--session-id" : "--resume"}=${f.runner.sessionId}`);
        expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4)).toEqual([
          "--model",
          "fixture-model",
          "--effort",
          "max",
        ]);
        expect(f.runner.snapshot()).toMatchObject({ status: "running", turnId });
        expect(f.runner.optionsSnapshot).toMatchObject({
          settings: { model: "fixture-model", effort: "max" },
          settingsAcknowledged: true,
        });
      },
    );

    it.each(["timeout", "wrong-id"])(
      "keeps uncertain settings blocked on %s instead of claiming success",
      async (mode) => {
        const f = fixture(mode, { controlTimeoutMs: 1500 });
        await f.runner.prepare(f.executable);
        await expect(
          f.runner.configure({ permissionMode: "acceptEdits" }, f.runner.snapshot().revision),
        ).rejects.toThrow();
        expect(f.runner.snapshot().status).toBe("outcome-unknown");
        expect(f.runner.optionsSnapshot.settingsAcknowledged).toBe(false);
        await expect.poll(() => f.runner.hasWorker).toBe(false);
      },
    );

    it("steers in the same turn with a distinct input identity and next priority", async () => {
      const f = fixture("steer");
      const turnId = randomUUID();
      const steerId = randomUUID();
      await f.runner.send(f.executable, "start", turnId, 0);
      const revision = f.runner.snapshot().revision;
      let dispatches = 0;
      await f.runner.steer("focus on this", steerId, turnId, revision, () => dispatches++);
      await expect.poll(() => f.runner.snapshot().status).toBe("idle");
      expect(f.frames().filter((frame) => frame.type === "user")).toMatchObject([
        { uuid: turnId, message: { content: "start" } },
        { uuid: steerId, priority: "next", message: { content: "focus on this" } },
      ]);
      expect(f.runner.snapshot().turnId).toBe(turnId);
      expect(f.results).toHaveLength(1);
      expect(f.results[0]?.turnId).toBe(turnId);
      expect(dispatches).toBe(1);
      await expect(
        f.runner.steer("duplicate", steerId, turnId, f.runner.snapshot().revision),
      ).rejects.toThrow();
    });

    it.each([
      { mode: "steer-rollover", expected: "idle" },
      { mode: "steer-rollover-gap", expected: "idle" },
      { mode: "steer-rollover-batch", expected: "idle", secondSteer: true },
      { mode: "steer-rollover-mismatch", expected: "outcome-unknown" },
      {
        mode: "steer-rollover-partial-result-omits-first",
        expected: "outcome-unknown",
        secondSteer: true,
        recoverable: true,
      },
      {
        mode: "steer-rollover-partial-result-omits-last",
        expected: "outcome-unknown",
        secondSteer: true,
        recoverable: true,
      },
      {
        mode: "steer-rollover-partial-result-omits-all",
        expected: "outcome-unknown",
        secondSteer: true,
        recoverable: true,
      },
      ...["duplicate", "malformed", "foreign"].map((reason) => ({
        mode: `steer-rollover-partial-result-${reason}`,
        expected: "outcome-unknown",
        secondSteer: true,
      })),
      {
        mode: "steer-rollover-missing-start-stream",
        expected: "outcome-unknown",
        recoverable: true,
      },
      { mode: "steer-rollover-missing-start-stream-unbound", expected: "outcome-unknown" },
      { mode: "steer-rollover-missing-start-stream-foreign", expected: "outcome-unknown" },
      { mode: "steer-rollover-unrelated", expected: "outcome-unknown" },
      { mode: "steer-rollover-unattributed", expected: "outcome-unknown" },
      { mode: "steer-rollover-cancelled", expected: "outcome-unknown" },
    ])(
      "binds the next native response to the dispatched steer UUID ($mode)",
      async ({ mode, expected, secondSteer, recoverable }) => {
        const f = fixture(mode);
        const turnId = randomUUID();
        const steerId = randomUUID();
        await f.runner.send(f.executable, "start", turnId, f.runner.snapshot().revision);
        const streaming = await f.waitForSnapshot(
          (snapshot) => snapshot.streamText === "First reply",
        );
        expect(streaming).toMatchObject({ status: "running", turnId, turnOrigin: "host" });
        const finished = f.waitForSnapshot(
          (snapshot) =>
            snapshot.status === "outcome-unknown" ||
            (snapshot.status === "idle" && f.results.length === 2),
        );
        let dispatches = 0;
        await f.runner.steer(
          "include this next",
          steerId,
          turnId,
          streaming.revision,
          () => dispatches++,
        );
        const secondSteerId = randomUUID();
        if (secondSteer)
          await f.runner.steer(
            "add this too",
            secondSteerId,
            turnId,
            f.runner.snapshot().revision,
            () => dispatches++,
          );
        if (mode === "steer-rollover-gap") {
          const waiting = await f.waitForSnapshot((snapshot) => snapshot.status === "starting");
          expect(waiting).toMatchObject({ turnId, sendEnabled: false, stopEnabled: false });
          expect(f.runner.retireIfInactive()).toBeNull();
          await expect(
            f.runner.send(f.executable, "would interleave", randomUUID(), waiting.revision),
          ).rejects.toThrow("Claude session is busy");
          f.releaseRollover();
        }
        const snapshot = await finished;
        expect(snapshot.status).toBe(expected);
        expect(f.frames().filter((frame) => frame.type === "user")).toMatchObject([
          { uuid: turnId, message: { content: "start" } },
          { uuid: steerId, priority: "next", message: { content: "include this next" } },
          ...(secondSteer
            ? [{ uuid: secondSteerId, priority: "next", message: { content: "add this too" } }]
            : []),
        ]);
        expect(dispatches).toBe(secondSteer ? 2 : 1);

        const [firstReply, nextReply] = f.nativeReplyIds;
        const completed = [{ turnId, success: true }];
        const replies = [{ itemId: firstReply, replyText: "First reply" }];
        const deltas = [{ type: "text-delta", turnId, text: "First reply" }];
        if (expected === "idle") {
          completed.push({ turnId: steerId, success: true });
          replies.push({ itemId: nextReply, replyText: "Second reply" });
          deltas.push({ type: "text-delta", turnId: steerId, text: "Second reply" });
          expect(snapshot).toMatchObject({ turnId: steerId, turnOrigin: "host", reason: null });
          expect(f.runner.hasWorker).toBe(true);
          if (secondSteer) expect(f.results[1]?.steeringIds).toEqual([secondSteerId]);
        } else {
          expect(snapshot.reason).toMatch(/^claude-unrequested-turn:/);
          expect(snapshot.sendEnabled).toBe(false);
          expect(snapshot.steeringRecovery).toBeUndefined();
          if (mode.startsWith("steer-rollover-partial-result")) {
            expect(snapshot.stopEnabled).toBe(false);
            expect(snapshot.pendingSteeringIds).toEqual([steerId, secondSteerId]);
            deltas.push({ type: "text-delta", turnId: steerId, text: "Second reply" });
          }
          await f.runner.shutdown();
          if (recoverable)
            expect(f.runner.snapshot().steeringRecovery).toEqual({
              version: 1,
              inputIds: secondSteer ? [steerId, secondSteerId] : [steerId],
            });
          else expect(f.runner.snapshot().steeringRecovery).toBeUndefined();
        }
        expect(f.results).toMatchObject(completed);
        expect(f.observations).toMatchObject(replies);
        expect(f.events.filter((event) => event.type === "text-delta")).toEqual(deltas);
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "publishes steering cleanup proof only after a successful end-process retry",
      async () => {
        const f = fixture("steer-rollover-missing-start-stream");
        const opener = randomUUID();
        const steer = randomUUID();
        await f.runner.send(f.executable, "start", opener, f.runner.snapshot().revision);
        await f.waitForSnapshot((snapshot) => snapshot.streamText === "First reply");
        const enteredCleanup = Promise.withResolvers<void>();
        const firstCleanup = Promise.withResolvers<void>();
        const cleanup = vi
          .spyOn(MacOwnedProcessTree.prototype, "terminate")
          .mockImplementationOnce(() => {
            enteredCleanup.resolve();
            return firstCleanup.promise;
          });
        try {
          const failed = f.waitForSnapshot(
            (snapshot) =>
              snapshot.reason?.startsWith("Claude process cleanup unconfirmed") === true,
          );
          await f.runner.steer("next", steer, opener, f.runner.snapshot().revision);
          await enteredCleanup.promise;
          const sharedFailure = expect(f.runner.shutdown()).rejects.toThrow(
            "Claude process cleanup unconfirmed",
          );
          firstCleanup.reject(new Error("fixture owned process tree could not be verified"));
          await sharedFailure;
          expect(await failed).toMatchObject({
            status: "outcome-unknown",
            pendingSteeringIds: [steer],
          });
          expect(f.runner.hasWorker).toBe(true);
          expect(f.runner.canEndOwnedProcess).toBe(true);
          expect(f.runner.cleanupError).toBe(
            "Claude process cleanup unconfirmed: fixture owned process tree could not be verified",
          );
          expect(f.runner.snapshot().steeringRecovery).toBeUndefined();
        } finally {
          firstCleanup.resolve();
          cleanup.mockRestore();
        }
        const beforeRetry = f.runner.snapshot();
        const frames = f.frames();
        const results = [...f.results];
        // The end-process control calls shutdown on the same owned runner.
        await f.runner.shutdown();
        expect(f.runner.hasWorker).toBe(false);
        expect(f.runner.cleanupError).toBeNull();
        expect(f.runner.canEndOwnedProcess).toBe(false);
        expect(f.runner.snapshot()).toMatchObject({
          status: "outcome-unknown",
          sendEnabled: false,
          revision: beforeRetry.revision + 1,
          pendingSteeringIds: [steer],
          steeringRecovery: { version: 1, inputIds: [steer] },
        });
        expect(f.results).toEqual(results);
        expect(f.frames()).toEqual(frames);
      },
    );

    it("bounds an unresolved steering gap once and cancels the deadline on native progress", () => {
      const first = vi.fn();
      const second = vi.fn();
      const deadline = new ClaudeSteeringDeadline();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        deadline.watch(true, first);
        vi.advanceTimersByTime(CLAUDE_STEERING_START_TIMEOUT_MS - 1);
        deadline.watch(true, first);
        expect(first).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(first).toHaveBeenCalledOnce();

        deadline.watch(false, first);
        deadline.watch(true, second);
        deadline.watch(false, second);
        vi.advanceTimersByTime(CLAUDE_STEERING_START_TIMEOUT_MS);
        expect(second).not.toHaveBeenCalled();
      } finally {
        deadline.clear();
        vi.useRealTimers();
      }
    });

    it.each(["silent", "completed-only"])(
      "keeps both steers unconfirmed when the CLI never starts them (%s)",
      async (mode) => {
        const f = fixture(`steer-rollover-no-start-${mode}`);
        const first = randomUUID();
        const steers = [randomUUID(), randomUUID()];
        await f.runner.send(f.executable, "start", first, f.runner.snapshot().revision);
        await f.waitForSnapshot((snapshot) => snapshot.streamText === "First reply");
        let expire: (() => void) | undefined;
        const deadline = vi
          .spyOn(ClaudeSteeringDeadline.prototype, "watch")
          .mockImplementation((waiting, onTimeout) => {
            expire = waiting ? (expire ?? onTimeout) : undefined;
          });
        try {
          for (const [index, id] of steers.entries())
            await f.runner.steer(`next ${index}`, id, first, f.runner.snapshot().revision);
          const waiting = await f.waitForSnapshot(() =>
            f.runner.optionsSnapshot.commands.some(({ name }) => name === "fixture:steer-boundary"),
          );
          expect(waiting).toMatchObject({
            status: "starting",
            turnId: first,
            sendEnabled: false,
            stopEnabled: false,
            pendingSteeringIds: steers,
          });
          expect(f.runner.hasWorker).toBe(true);
          expect(expire).toBeTypeOf("function");
          expire!();
          const unsettled = f.runner.snapshot();
          expect(unsettled).toMatchObject({
            status: "outcome-unknown",
            turnId: first,
            sendEnabled: false,
            stopEnabled: false,
            pendingSteeringIds: steers,
          });
          expect(unsettled.reason).toMatch(/^claude-steering-start-unconfirmed(?::|$)/);
          await expect(
            f.runner.send(f.executable, "would overtake", randomUUID(), unsettled.revision),
          ).rejects.toThrow();
          expect(f.results).toMatchObject([{ turnId: first, success: true }]);
          expect(
            f
              .frames()
              .filter((frame) => frame.type === "user")
              .map(({ uuid }) => uuid),
          ).toEqual([first, ...steers]);
        } finally {
          deadline.mockRestore();
        }
      },
    );

    it.each(["ordinary", "error", "aborted"])(
      "retains the native result aggregate separately from context usage (%s)",
      async (mode) => {
        const f = fixture(mode);
        const id = randomUUID();
        await f.runner.send(f.executable, "one turn", id, 0);
        await expect.poll(() => f.results.length).toBe(1);
        expect(f.results[0]).toMatchObject({
          turnId: id,
          success: mode === "ordinary",
          usage: { input_tokens: 19, output_tokens: 11, cache_read_input_tokens: 23 },
          costUsd: 0.012,
        });
        expect(f.runner.snapshot().tokenUsage).toEqual({ input_tokens: 7 });
        if (mode === "aborted") expect(f.runner.snapshot().lastOutcome).toBe("cancelled");
      },
    );

    it("keeps a fork lazy and binds native parent, target and cutoff on first launch", async () => {
      const parent = randomUUID();
      const cutoff = randomUUID();
      const f = fixture("ordinary", { forkSourceNativeId: parent, forkCutoff: cutoff });
      expect(f.runner.hasWorker).toBe(false);
      await f.runner.send(f.executable, "fork continuation", randomUUID(), 0);
      await expect.poll(() => f.runner.snapshot().status).toBe("idle");
      expect(f.frames()[0].args).toEqual(
        expect.arrayContaining([
          `--resume=${parent}`,
          "--fork-session",
          `--session-id=${f.runner.sessionId}`,
          `--resume-session-at=${cutoff}`,
        ]),
      );
      await f.runner.retireIfInactive();
      await f.runner.send(f.executable, "same fork", randomUUID(), f.runner.snapshot().revision);
      await expect.poll(() => f.runner.snapshot().status).toBe("idle");
      const launches = f.frames().filter((frame) => frame.args);
      expect(launches).toHaveLength(2);
      expect(launches[1].args).toContain(`--resume=${f.runner.sessionId}`);
      expect(launches[1].args).not.toContain("--fork-session");
    });

    it("settles a usage-limit result while a foreground task is still listed", async () => {
      const f = fixture("foreground-limit");
      const requestId = randomUUID();
      const completed = f.waitForResult(requestId);
      await f.runner.send(f.executable, "run a foreground tool", requestId, 0);
      await completed;
      const idle = await f.waitForSnapshot((state) => state.status === "idle");
      expect(idle).toMatchObject({
        turnId: requestId,
        lastOutcome: "failed",
        sendEnabled: true,
        reason: "claude-usage-limit: Synthetic 5-hour limit reached",
        terminalResult: { turnId: requestId, success: false, subtype: "success" },
      });
      expect(f.runner.state.usageLimit).toMatchObject({
        kind: "five-hour",
        resetsAt: 1_800_000_000_000,
      });
      expect(f.runner.state.foregroundTasks.size).toBe(0);
      const nextId = randomUUID();
      const nextCompleted = f.waitForResult(nextId);
      await f.runner.send(f.executable, "next task", nextId, idle.revision);
      await nextCompleted;
      expect(f.results.map(({ turnId, success }) => [turnId, success])).toEqual([
        [requestId, false],
        [nextId, true],
      ]);
      expect(f.frames().filter((frame) => frame.args)).toHaveLength(1);
    });

    it("reads the final failed result before confirming the writer's exit", async () => {
      const f = fixture("foreground-result-and-exit");
      const requestId = randomUUID();
      const completed = f.waitForResult(requestId);
      await f.runner.send(f.executable, "run a foreground tool", requestId, 0);
      await completed;
      const idle = await f.waitForSnapshot(
        (state) => state.status === "idle" && !f.runner.hasWorker,
      );
      expect(idle).toMatchObject({
        turnId: requestId,
        sendEnabled: true,
        lastOutcome: "failed",
        terminalResult: { turnId: requestId, success: false },
      });
      expect(idle).not.toHaveProperty("exitedForegroundTurnId");
      expect(f.results).toHaveLength(1);
    });

    it.skipIf(process.platform !== "darwin")(
      "refuses a new send before changing turn identity while the previous writer closes",
      async () => {
        const f = fixture("foreground-result-and-exit");
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const terminate = MacOwnedProcessTree.prototype.terminate;
        const cleanup = vi
          .spyOn(MacOwnedProcessTree.prototype, "terminate")
          .mockImplementationOnce(async function (this: MacOwnedProcessTree, ...args) {
            entered.resolve();
            await finish.promise;
            return terminate.apply(this, args);
          });
        const first = randomUUID();
        const next = randomUUID();
        const dispatch = vi.fn();
        const completed = f.waitForResult(first);
        try {
          await f.runner.send(f.executable, "run a foreground tool", first, 0);
          await completed;
          await entered.promise;
          const closing = f.runner.snapshot();
          expect(closing).toMatchObject({
            turnId: first,
            sendEnabled: false,
            lastOutcome: "failed",
          });
          await expect(
            f.runner.send(f.executable, "must not be dispatched", next, closing.revision, dispatch),
          ).rejects.toBeInstanceOf(ClaudeUndispatchedError);
          expect(dispatch).not.toHaveBeenCalled();
          expect(f.runner.snapshot()).toMatchObject({
            turnId: first,
            terminalResult: { turnId: first, success: false },
          });
          const closed = f.waitForSnapshot((row) => row.sendEnabled && !f.runner.hasWorker);
          finish.resolve();
          expect(await closed).toMatchObject({
            turnId: first,
            lastOutcome: "failed",
            terminalResult: { turnId: first, success: false },
          });
          expect(
            f
              .frames()
              .filter((row) => row.type === "user")
              .map(({ uuid }) => uuid),
          ).toEqual([first]);
          expect(f.results.map(({ turnId }) => turnId)).toEqual([first]);
        } finally {
          finish.resolve();
          cleanup.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([false, true])(
      "retains the quota result after real macOS process.exit while tree proof is absent (descendant: %s)",
      async (descendant) => {
        const control = descendant ? await fixtureDescendantControl() : undefined;
        const f = fixture(
          descendant ? "foreground-limit-native-exit-descendant" : "foreground-limit-native-exit",
          {},
          true,
          control?.port,
        );
        f.expectUnconfirmedCleanup();
        const terminate = MacOwnedProcessTree.prototype.terminate;
        const cleanup = vi
          .spyOn(MacOwnedProcessTree.prototype, "terminate")
          .mockImplementationOnce(async function (this: MacOwnedProcessTree, ...args) {
            if (args[0].exitCode === null && args[0].signalCode === null)
              await once(args[0], "close");
            return terminate.apply(this, args);
          });
        const first = randomUUID();
        const completed = f.waitForResult(first);
        const unresolvedOwner = f.waitForSnapshot(
          (row) => row.reason?.startsWith("Claude process cleanup unconfirmed") === true,
        );
        try {
          await f.runner.send(f.executable, "run a foreground tool", first, 0);
          await completed;
          const snapshot = await unresolvedOwner;
          expect(snapshot).toMatchObject({
            turnId: first,
            sendEnabled: false,
            lastOutcome: "failed",
            terminalResult: { turnId: first, success: false },
          });
          expect(f.runner.state.usageLimit).toMatchObject({
            kind: "five-hour",
            resetsAt: 1_800_000_000_000,
          });
          expect(f.runner.hasWorker).toBe(true);
          expect(snapshot.steeringRecovery).toBeUndefined();
          await expect(
            f.runner.send(
              f.executable,
              "must not start a replacement",
              randomUUID(),
              snapshot.revision,
            ),
          ).rejects.toBeInstanceOf(ClaudeUndispatchedError);
          expect(f.results).toHaveLength(1);
          expect(f.frames().filter((row) => row.args)).toHaveLength(1);
          if (control) {
            expect((await control.connected).destroyed).toBe(false);
            expect(await control.stop()).toBe("stopped");
          }
        } finally {
          cleanup.mockRestore();
        }
      },
      15_000,
    );

    it.each([true, false])(
      "keeps an unstarted steering input separate from its opener on writer exit (opener completed: %s)",
      async (completed) => {
        const f = fixture(
          completed ? "steer-rollover-exit-before-start" : "steer-rollover-exit-with-open-opener",
        );
        const first = randomUUID();
        const next = randomUUID();
        const ready = f.waitForSnapshot((snapshot) => snapshot.streamText === "First reply");
        await f.runner.send(f.executable, "opener", first, 0);
        await ready;
        const exited = f.waitForSnapshot((row) => row.steeringRecovery !== undefined);
        await f.runner.steer("next input", next, first, f.runner.snapshot().revision);
        const snapshot = await exited;
        expect(snapshot).toMatchObject({
          turnId: completed ? first : "",
          status: "outcome-unknown",
          reason: "claude-steering-start-unconfirmed",
          lastOutcome: completed ? "succeeded" : null,
          terminalResult: completed ? { turnId: first, success: true } : null,
          pendingSteeringIds: [next],
          steeringRecovery: { version: 1, inputIds: [next] },
        });
        expect(snapshot.exitedForegroundTurnId).toBe(completed ? undefined : first);
        expect(f.results.map(({ turnId }) => turnId)).toEqual(completed ? [first] : []);
        expect(
          f
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid),
        ).toEqual([first, next]);
        expect(f.runner.hasWorker).toBe(false);
      },
    );

    it("releases a foreground turn after verified process exit without confirming its receipt", async () => {
      const f = fixture("foreground-exit");
      const requestId = randomUUID();
      await f.runner.send(f.executable, "run a foreground tool", requestId, 0);
      const idle = await f.waitForSnapshot((state) => state.exitedForegroundTurnId === requestId);
      expect(idle).toMatchObject({
        status: "idle",
        turnId: "",
        sendEnabled: true,
        stopEnabled: false,
        lastOutcome: null,
        terminalResult: null,
      });
      expect(f.runner.hasWorker).toBe(false);
      expect(f.runner.state.foregroundTasks.size).toBe(0);
      expect(f.results).toEqual([]);

      const nextId = randomUUID();
      const nextCompleted = f.waitForResult(nextId);
      await f.runner.send(f.executable, "new input", nextId, idle.revision);
      await nextCompleted;
      expect(f.runner.snapshot()).not.toHaveProperty("exitedForegroundTurnId");
      expect(f.results.map(({ turnId }) => turnId)).toEqual([nextId]);
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map(({ uuid }) => uuid),
      ).toEqual([requestId, nextId]);
    });

    it("does not infer completion or usage totals when CLI output closes without a native result", async () => {
      const f = fixture("missing-result");
      await f.runner.send(f.executable, "unfinished", randomUUID(), 0);
      const unknown = await f.waitForSnapshot((snapshot) => snapshot.status === "outcome-unknown");
      expect(unknown.terminalResult).toBeNull();
      expect(f.results).toEqual([]);
      expect(unknown.sendEnabled).toBe(false);
      await f.runner.shutdown();
      expect(f.runner.hasWorker).toBe(false);
    });
  },
);
