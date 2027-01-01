import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
import { LEAD_DEFAULTS, LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import { claudeWorkerControlInput } from "../../../packages/backend/src/agents/claude/claude-host-control-input";
import { recordClaudeWriterCleanup } from "../../../packages/backend/src/agents/claude/claude-writer-cleanup";
import { readClaudeManagedCompletion } from "../../../packages/backend/src/agents/claude/claude-terminal-turn-evidence";
import * as macSystem from "../../../packages/backend/src/mac-boot-identity";
import * as macOwnedProcesses from "../../../packages/backend/src/mac-owned-process-tree";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { withPersonStop } from "../../../packages/backend/src/sessions/person-stop";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../src/test/deferred";
import { ClaudeHostScheduler } from "../electron/main/web/claude-scheduler";
import { ClaudeAutomaticReconciliation } from "../../../packages/backend/src/agents/claude/claude-automatic-reconciliation";
import { ClaudeDurableJobs } from "../../../packages/backend/src/agents/claude/claude-durable-jobs";
import {
  ClaudeManagedReadOwner,
  ClaudeHostControlPreflightError,
  type ClaudeContinuationOptions,
} from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { projectClaudeQueue } from "../../../packages/backend/src/agents/claude/claude-host-state-projection";
import { ClaudeBridgeReportStore } from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import { ClaudeManagedRunnerProcess } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { ClaudeStartupDiscovery } from "../../../packages/backend/src/agents/claude/claude-startup-discovery";
import * as claudeRunnerSpawn from "../../../packages/backend/src/agents/claude/claude-runner-spawn";
import * as claudeSendTrace from "../../../packages/backend/src/agents/claude/claude-send-trace";
import type { ClaudeConversationPublisher } from "../../../packages/backend/src/agents/claude/claude-reconciliation-state";
import {
  ClaudeOwnershipCache,
  ClaudeSessionOwnerProbe,
} from "../../../packages/backend/src/agents/claude/claude-session-owner";
import { captureClaudeTranscriptMark } from "../../../packages/backend/src/agents/claude/claude-input-delivery";
import * as sessionLogs from "../../../packages/backend/src/session-log-reader";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  observeManagedCommandResolutions,
  openManagedLedger,
  retainManagedLedgerReaders,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import {
  localRuntimeTracePaths,
  parseLocalRuntimeTraceRow,
} from "../../../packages/backend/src/local-runtime-trace";
import { AUTO_CONTINUE_TEXT } from "../../../packages/backend/src/usage-limit";
import type { BackendStore } from "../../../packages/backend/src/store";
import type { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { Commands } from "../../../packages/backend/src/commands";
import type { ClaudeTerminalHandoverSource } from "../../../packages/backend/src/agents/claude/claude-bridge";
import { createClaudeBridgeFixture } from "./fixtures/claude-bridge";
import { workerObserver } from "../../../packages/backend/src/orchestration-worker-observer";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const writerCleanupSendScenarios = [
  { id: "writer-cleanup-same-device", origin: "same-device" },
  { id: "writer-cleanup-other-turn", origin: "another-device" },
  { id: "writer-cleanup-other-turn", origin: "project-agent" },
  { id: "writer-cleanup-restart", origin: "same-device" },
  { id: "writer-cleanup-fork", origin: "same-device" },
];

function writerCleanupSendExpectation(scenario: string) {
  const { scenarios } = JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/runtime-protocol/test/fixtures/send-admission-scenarios.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    scenarios: Array<{
      id: string;
      expected: { nativeInputs: number; outcome: string; reason: string | null };
    }>;
  };
  const expected = scenarios.find(({ id }) => id === scenario)?.expected;
  if (!expected) throw new Error(`Missing shared send scenario: ${scenario}`);
  return expected;
}

type AutoHandoverObservations = {
  preflight: "auto" | "default" | null;
  resumed: "auto" | "default" | null;
  preflightModel?: string;
};

function fixture(
  version = "2.1.286",
  handshakeDelayMs = 0,
  mode = "ordinary",
  publish?: (live: Record<string, unknown>) => void,
  backgroundTasks = false,
  autoHandover?: AutoHandoverObservations,
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-claude-owner-parity-")));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const bin = path.join(root, "bin");
  for (const directory of [workspace, home, config, bin]) mkdirSync(directory, { mode: 0o700 });
  const log = path.join(root, "frames.jsonl");
  const resultGate = path.join(root, "release-result");
  const transcript = (id: string) => path.join(config, `${id}.jsonl`);
  writeFileSync(
    path.join(bin, "claude"),
    `#!${process.execPath}\n${String.raw`
const fs = require('node:fs'); const crypto = require('node:crypto');
const log = value => fs.appendFileSync(process.env.PARITY_LOG, JSON.stringify(value)+'\n');
const send = value => process.stdout.write(JSON.stringify(value)+'\n');
const mode = process.env.PARITY_MODE;
const lifecycle = (command_uuid, state) => send({type:'command_lifecycle', command_uuid, state});
const result = (ids=[]) => send({type:'result',subtype:'success',
  ...(mode==='missing-usage'?{}:{usage:{input_tokens:10,output_tokens:5}}),modelUsage:{'fixture-model':{contextWindow:100}},
  ...(ids.length?{user_message_uuid:ids.at(-1),user_message_uuids:ids}:{}),
});
const afterInputGate = (uuid, ready) => {
 const gate = process.env.PARITY_RESULT_GATE + '.' + uuid;
 const release = () => {
  if(!fs.existsSync(gate)) return;
  watching.close();
  ready();
 };
 const watching = fs.watch(require('node:path').dirname(gate),{persistent:false},release);
 fs.writeFileSync(gate+'.ready','ready');
 release();
};
// Close the stream with a live root so the host can capture and reap its whole process tree.
const finishWithoutResult = uuid => afterInputGate(uuid, () => process.stdout.end());
let firstSteerTurn;
const args = process.argv.slice(2);
const autoHandover = JSON.parse(process.env.PARITY_AUTO_HANDOVER || 'null');
const resumed = args.some(arg=>arg.startsWith('--resume='));
const sessionCatalog = mode==='long-context-model' ? [
 {value:'opus',resolvedModel:'claude-opus-5-5',displayName:'Opus',supportedEffortLevels:['max']},
] : mode==='session-model-catalog' ? [
 {value:args.includes('--no-session-persistence')?'claude-fable-5-2':'fable',
  resolvedModel:'claude-fable-5-2',displayName:'Fable 5.2',supportedEffortLevels:['high','max']},
] : undefined;
const startupPermission = process.env.PARITY_MODE==='startup-ack-permission-mismatch' ? 'default'
  : autoHandover?.[resumed?'resumed':'preflight'] ?? undefined;
log({args,...(autoHandover?{cwd:process.cwd(),config:process.env.CLAUDE_CONFIG_DIR}:{})});
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const frame=JSON.parse(line); log(frame);
 if(frame.type==='control_request') {
  // Keep the owned root alive so real tree cleanup can be confirmed after stdout closes.
  if(frame.request.subtype==='initialize' && process.env.PARITY_MODE==='close-initialize') { fs.closeSync(1); return; }
  if(frame.request.subtype==='initialize' && process.env.PARITY_MODE==='initialize-rejected') {
   send({type:'control_response',response:{subtype:'error',request_id:frame.request_id,error:'Synthetic failed initialization'}});
   return;
  }
  if(frame.request.subtype==='initialize' && process.env.PARITY_MODE==='reset-init-failure' &&
     fs.readFileSync(process.env.PARITY_LOG,'utf8').trim().split('\n').filter(line=>JSON.parse(line).args).length>1) {
   send({type:'control_response',response:{subtype:'error',request_id:frame.request_id,error:'Synthetic failed initialization'}});
   return;
  }
  if(frame.request.subtype==='initialize' && mode==='schedule-revision' && resumed)
   afterInputGate('schedule-revision', () => send({type:'system',subtype:'status',status:null}));
  if(frame.request.subtype==='initialize' && process.env.PARITY_MODE==='model-alias')
   send({type:'system',subtype:'init',model:'fixture-actual-model',permissionMode:'plan'});
  if(frame.request.subtype==='initialize' && sessionCatalog)
   send({type:'system',subtype:'init',model:mode==='long-context-model'?'claude-opus-5-5[1m]':'claude-fable-5-2',permissionMode:'plan'});
  if(frame.request.subtype==='initialize' && process.env.PARITY_MODE==='startup-permission-mismatch')
   send({type:'system',subtype:'init',model:'fixture-model',permissionMode:'default'});
  if(frame.request.subtype==='initialize' && process.env.PARITY_MODE==='inherited-plan')
   send({type:'system',subtype:'init',model:'fixture-model',permissionMode:'plan'});
  if(frame.request.subtype==='get_settings' && autoHandover) {
   const model = (!resumed && autoHandover.preflightModel) || 'fixture-model';
   send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{applied:{model,effort:'medium'}}}});
   return;
  }
  if(mode==='drop-effort-ack' && frame.request.subtype==='apply_flag_settings') return;
  setTimeout(()=>send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:
   frame.request.subtype==='initialize'?{models:sessionCatalog ?? (process.env.PARITY_MODE==='model-alias'
    ? [{value:'fixture-alias',resolvedModel:'fixture-actual-model',displayName:'Fixture',supportedEffortLevels:['low','high']}]
    : [{value:'fixture-model',displayName:'Fixture',supportedEffortLevels:['low','high']},
       ...(['effort-models','stage-next-settings'].includes(process.env.PARITY_MODE)?[{value:'fixture-low-model',displayName:'Low effort fixture',supportedEffortLevels:['low']}]:[])]),commands:[{name:'fixture-skill',description:'Project fixture'},{name:'not-installed'}],
    current_permission_mode:startupPermission}:{}}}),frame.request.subtype==='initialize'?Number(process.env.PARITY_INIT_DELAY):0);
 } else if(frame.type==='user') {
  if(mode==='completed-opener-steer-exit' && frame.priority) {
   lifecycle(frame.uuid,'queued');
   result([firstSteerTurn]);
   lifecycle(firstSteerTurn,'completed');
   finishWithoutResult(frame.uuid);
   return;
  }
  const assistant=crypto.randomUUID();
  const file=process.env.CLAUDE_CONFIG_DIR+'/'+frame.session_id+'.jsonl';
  const previous=fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.type==='assistant').at(-1)?.uuid:undefined;
  const delayTranscript = mode==='queue-append-late-history' && previous !== undefined;
  const appendUser = () => fs.appendFileSync(file, JSON.stringify({type:'user',uuid:frame.uuid,parentUuid:previous,sessionId:frame.session_id,cwd:process.cwd(),timestamp:new Date().toISOString(),message:frame.message})+'\n');
  if(!delayTranscript) appendUser();
  if(mode==='writer-cleanup-admission' && frame.message.content==='Unfinished native turn') {
   finishWithoutResult(frame.uuid);
   return;
  }
  if(mode==='writer-cleanup-self-exit' && frame.message.content==='Unfinished native turn') {
   afterInputGate(frame.uuid, () => process.exit(1));
   return;
  }
  if(mode==='foreground-queue-exit' && frame.message.content==='Run a queued foreground tool') {
   send({type:'assistant',parent_tool_use_id:null,message:{id:assistant,model:'fixture-model',
     content:[{type:'tool_use',id:'toolu_foreground',name:'Bash',input:{command:'echo fixture'}}]}});
   send({type:'system',subtype:'task_started',task_type:'local_bash',task_id:'foreground-task',
     tool_use_id:'toolu_foreground',is_backgrounded:false});
   finishWithoutResult(frame.uuid);
   return;
  }
  if(mode==='completed-opener-steer-exit') {
   lifecycle(frame.uuid,'queued');
   firstSteerTurn=frame.uuid;
   lifecycle(frame.uuid,'started');
   return;
  }
  const steering = mode==='steer' || mode==='steer-rollover';
  const gatedTurn = mode === 'turn-control-gate' || mode === 'turn-control-stream';
  if(gatedTurn) {
   lifecycle(frame.uuid,'queued');
   if(frame.priority) {
    afterInputGate(frame.uuid, () => {});
    return;
   }
   lifecycle(frame.uuid,'started');
  }
  if(mode==='steer-exit') {
   lifecycle(frame.uuid,'queued');
   if(!frame.priority) {
    lifecycle(frame.uuid,'started');
    return;
   }
   const gate = process.env.PARITY_RESULT_GATE+'.'+frame.uuid;
   const exit = () => {
    if(!fs.existsSync(gate)) return;
    watcher.close();
    process.stdout.end();
   };
   const watcher = fs.watch(require('node:path').dirname(gate),{persistent:false},exit);
   fs.writeFileSync(gate+'.ready','ready');
   exit();
   return;
  }
  if(steering) {
   lifecycle(frame.uuid,'queued');
   if(!frame.priority) {
    firstSteerTurn=frame.uuid;
    lifecycle(frame.uuid,'started');
    return;
   }
   if(mode==='steer-rollover') {
    result([firstSteerTurn]);
    lifecycle(firstSteerTurn,'completed');
   }
   lifecycle(frame.uuid,'started');
  }
  const inputs = mode==='steer'?[firstSteerTurn,frame.uuid]:mode==='steer-rollover'||gatedTurn?[frame.uuid]:[];
  if(inputs.length) send({type:'system',subtype:'status',status:'requesting',user_message_uuids:inputs});
  const appendReply = () => fs.appendFileSync(file, JSON.stringify({type:'assistant',uuid:assistant,parentUuid:frame.uuid,sessionId:frame.session_id,cwd:process.cwd(),timestamp:new Date().toISOString(),message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'Synthetic complete'}]}})+'\n');
  if(!delayTranscript) appendReply();
  send({type:'assistant',uuid:assistant,parent_tool_use_id:null,message:{id:assistant,model:'fixture-model',usage:{input_tokens:10},content:[]}});
  const finish=()=>{
   if(delayTranscript) { appendUser(); appendReply(); }
   result(inputs);
   for(const uuid of inputs) lifecycle(uuid,'completed');
  };
  if(mode==='turn-control-stream') afterInputGate('stream-'+frame.uuid, () => {
   send({type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_delta',index:0,
     delta:{type:'text_delta',text:'Synthetic streamed progress'}}});
  });
  if(['queue-append','queue-append-late-history'].includes(mode)||gatedTurn) afterInputGate(frame.uuid, finish);
  else if(mode==='steer-rollover') {
   const gate = process.env.PARITY_RESULT_GATE;
   const release = () => {
    if(!fs.existsSync(gate)) return;
    watching.close();
    finish();
   };
   const watching = fs.watch(require('node:path').dirname(gate),{persistent:false},release);
   release();
  } else if(['steer','stage-next-settings'].includes(mode)) { const timer=setInterval(()=>{if(fs.existsSync(process.env.PARITY_RESULT_GATE)){clearInterval(timer);finish();}},10).unref(); } else finish();
  if (mode === 'fenced-cleanup') afterInputGate(frame.uuid, () => process.stdout.end());
 }
});
`}`,
    { mode: 0o700 },
  );
  const environment = {
    PATH: bin,
    HOME: home,
    CLAUDE_CONFIG_DIR: config,
    XDG_DATA_HOME: path.join(home, "data"),
    PARITY_LOG: log,
    PARITY_INIT_DELAY: String(handshakeDelayMs),
    PARITY_MODE: mode,
    PARITY_RESULT_GATE: resultGate,
    ...(autoHandover ? { PARITY_AUTO_HANDOVER: JSON.stringify(autoHandover) } : {}),
  };
  let externalOwner: string | null = null;
  let observeProcessTable: ((signal?: AbortSignal) => void) | undefined;
  const commands = {
    run: vi.fn(async (command: string, args: string[], options?: { signal?: AbortSignal }) => {
      if (command === "/bin/ps") {
        expect(args).toEqual(["-axo", "pid=,pgid=,lstart=,command="]);
        observeProcessTable?.(options?.signal);
        // Model only this fixture's owner; process-wide ps parsing has dedicated coverage.
        if (externalOwner) process.kill(process.pid, 0);
        return {
          success: true,
          bytes: Buffer.from(
            externalOwner
              ? `${process.pid} ${process.pid} Mon Oct 19 00:00:00 2026 node fixture-owner\n`
              : "",
          ),
        };
      }
      if (args[0] === "agents") {
        expect(args).toEqual(["agents", "--json"]);
        return {
          success: true,
          bytes: Buffer.from(
            JSON.stringify(
              externalOwner
                ? [{ sessionId: externalOwner, pid: process.pid, kind: "interactive" }]
                : [],
            ),
          ),
        };
      }
      if (args[0] === "auth") {
        expect(args).toEqual(["auth", "status", "--json"]);
        return { success: true, exitCode: 0, bytes: Buffer.from('{"loggedIn":true}') };
      }
      expect(args).toEqual(["--version"]);
      return { success: true, bytes: Buffer.from(`${version} (Claude Code)\n`) };
    }),
  } as unknown as Commands;
  const indexed = new Map<
    string,
    { agent: string; workspace_id: string; sidechain: boolean; availability: "readable" }
  >();
  let registeredRoot = workspace;
  const store = {
    workspacePath: (id: string) => {
      if (id !== "workspace") throw new Error("Workspace does not exist");
      return registeredRoot;
    },
    listWorkspaces: () => [{ id: "workspace", name: "Fixture" }],
    sessions: {
      id: (_agent: string, id: string) => id,
      get: (id: string) => indexed.get(id),
      identitySalt: () => "fixture-salt",
    },
  } as unknown as BackendStore;
  const nativeEvents = vi.fn<SessionReaders["eventsForNative"]>();
  const observe = <T>(_nativeId: string, _workspace: string, read: () => T) => read();
  const sessions = {
    observeClaudeNativeLookup: observe,
    observeClaudeWorkspaceLookup: observe,
    withVerifiedClaudeReadSource<T>(
      id: string,
      read: (source: ReturnType<SessionReaders["verifiedClaudeReadSource"]>) => T,
    ) {
      return read((this as unknown as SessionReaders).verifiedClaudeReadSource(id));
    },
    eventsForNative: nativeEvents,
    verifiedClaudeControlTarget: transcript,
    verifiedClaudeReadSource: (id: string) => ({
      nativeId: id,
      workspaceId: "workspace",
      workspace,
      transcript: transcript(id),
    }),
    claudeControlWorkspace: () => workspace,
    list: async () => ({ sessions: [...indexed.keys()].map((id) => ({ native_ref: id })) }),
  } as unknown as SessionReaders;
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const attributionChanged = vi.fn();
  const capabilitiesInvalidated = vi.fn();
  const queueInvalidated = vi.fn();
  const conversationPublished = vi.fn<ClaudeConversationPublisher>();
  const closedOwners = new WeakSet<ClaudeManagedReadOwner>();
  const closeOwner = async (owner: ClaudeManagedReadOwner) => {
    if (closedOwners.has(owner)) return;
    closedOwners.add(owner);
    await owner.shutdown();
  };
  const makeOwner = (
    retainedTerminalUsage?: ClaudeContinuationOptions["retainedTerminalUsage"],
    terminalHandover?: ClaudeContinuationOptions["terminalHandover"],
    maintenanceIntervalMs?: number,
  ) => {
    const owner = new ClaudeManagedReadOwner(
      store,
      sessions,
      commands,
      root,
      environment,
      randomUUID(),
      {
        publish: (id, type, payload, live) => {
          conversationPublished(id, type, payload, live);
          if (publish && type === "state") publish(structuredClone(live));
          if (
            type === "invalidate" &&
            Array.isArray(payload.domains) &&
            payload.domains.includes("queue")
          )
            queueInvalidated(id);
          if (
            type === "invalidate" &&
            Array.isArray(payload.domains) &&
            payload.domains.includes("capabilities")
          )
            capabilitiesInvalidated(id, payload);
        },
        alias: () => {},
        attributionChanged,
      },
      {
        backgroundTasks: () => backgroundTasks,
        retainedTerminalUsage,
        terminalHandover,
        maintenanceIntervalMs,
      },
    );
    cleanups.push(() => closeOwner(owner));
    return owner;
  };
  const frames = (): Array<Record<string, any>> =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  return {
    root,
    workspace,
    attributionChanged,
    capabilitiesInvalidated,
    queueInvalidated,
    conversationPublished,
    nativeEvents,
    transcript,
    makeOwner,
    closeOwner,
    owner: makeOwner(),
    frames,
    observeProcessTable: (observe: typeof observeProcessTable) => {
      observeProcessTable = observe;
    },
    waitForResultGate: (turnId: string) => {
      const ready = deferred<void>();
      const mark = `${resultGate}.${turnId}.ready`;
      const observe = () => {
        if (!existsSync(mark)) return;
        watcher.close();
        ready.resolve();
      };
      const watcher = watch(root, { persistent: false }, observe);
      cleanups.push(() => watcher.close());
      observe();
      return ready.promise;
    },
    releaseResult: (turnId?: string) =>
      writeFileSync(turnId ? `${resultGate}.${turnId}` : resultGate, "go"),
    setExternalOwner: (id: string | null) => {
      externalOwner = id;
    },
    replaceWorkspaceRoot() {
      registeredRoot = path.join(root, "replacement-workspace");
      mkdirSync(registeredRoot);
    },
    indexNative: (settings?: { model: string; permissionMode: string }) => {
      const id = randomUUID();
      indexed.set(id, {
        agent: "claude-code",
        workspace_id: "workspace",
        sidechain: false,
        availability: "readable",
      });
      const user = randomUUID();
      writeFileSync(
        transcript(id),
        [
          {
            type: "user",
            uuid: user,
            parentUuid: null,
            sessionId: id,
            cwd: workspace,
            message: { role: "user", content: "Existing native turn" },
          },
          {
            type: "assistant",
            uuid: randomUUID(),
            parentUuid: user,
            sessionId: id,
            cwd: workspace,
            message: {
              role: "assistant",
              ...(settings ? { model: settings.model } : {}),
              stop_reason: "end_turn",
              content: [{ type: "text", text: "Existing native reply" }],
            },
          },
          ...(settings
            ? [{ type: "permission-mode", sessionId: id, permissionMode: settings.permissionMode }]
            : []),
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      return id;
    },
  };
}

async function create(owner: ClaudeManagedReadOwner, fields: Record<string, unknown> = {}) {
  return (await owner.request({
    operation: "create",
    workspaceId: "workspace",
    requestId: randomUUID(),
    deviceId: "browser-device-a",
    ...fields,
  })) as Record<string, any>;
}
async function control(
  owner: ClaudeManagedReadOwner,
  id: string,
  operation: string,
  fields: Record<string, unknown> = {},
) {
  const live = await owner.live(id, true);
  return (await owner.request({
    operation,
    sessionId: id,
    deviceId: "browser-device-a",
    requestId: randomUUID(),
    runtimeBootId: owner.bootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    ...fields,
  })) as Record<string, any>;
}
function receiptPhase(dataDir: string, requestId: string) {
  return withManagedLedgerReader(
    dataDir,
    (database) =>
      (
        database.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(requestId) as
          | { phase: string }
          | undefined
      )?.phase,
  );
}
async function prepareSettings(owner: ClaudeManagedReadOwner, id: string) {
  return owner.request({
    operation: "settings-prepare",
    sessionId: id,
    deviceId: "browser-device-a",
    runtimeBootId: owner.bootId,
    expectedRevision: (await owner.live(id, true)).revision,
    experimentalEnabled: true,
  });
}

function seedInterruptedOrdinarySend(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  nativeId: string,
  warmId: string,
  requestId: string,
  afterShutdown: boolean,
) {
  const recordPath = path.join(f.root, "claude-managed", `${sessionId}.json`);
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  if (afterShutdown) {
    record.snapshot = {
      ...record.snapshot,
      status: "outcome-unknown",
      reason: "control-outcome-unconfirmed",
      turnId: requestId,
      turnOrigin: "host",
      sendEnabled: false,
      stopEnabled: false,
      terminalResult: undefined,
    };
    writeFileSync(recordPath, JSON.stringify(record));
  }
  const ledger = openManagedLedger(f.root)!;
  try {
    const warm = ledger
      .prepare("SELECT device_id, evidence FROM managed_commands WHERE request_id=?")
      .get(warmId) as { device_id: string; evidence: string };
    const evidence = {
      ...JSON.parse(warm.evidence),
      claimedAt: Date.now(),
      transcriptMark: captureClaudeTranscriptMark(f.transcript(nativeId), nativeId),
      inputFingerprint: createHash("sha256").update("missing native input").digest("hex"),
    };
    expect(evidence).toMatchObject({ runtimeBootId: f.owner.bootId, transcriptMark: { nativeId } });
    claimManagedCommand(f.root, requestId, sessionId, "ordinary-input", warm.device_id, evidence);
    dispatchManagedCommand(f.root, requestId);
    return warm.device_id;
  } finally {
    ledger.close();
  }
}
async function start(owner: ClaudeManagedReadOwner, id: string) {
  await control(owner, id, "send", { text: "Initialize the session" });
  await expect.poll(async () => (await owner.live(id, true)).status).toBe("idle");
}
async function next(owner: ClaudeManagedReadOwner, id: string) {
  const list = (await owner.request({ operation: "schedule-list", sessionId: id })) as {
    sessions: Array<Record<string, any>>;
  };
  return list.sessions[0]!;
}
function registerScheduleReportLead(
  owner: ClaudeManagedReadOwner,
  sessionId: string,
  deviceId: string,
) {
  new LeadRegistry(owner.dataDir, owner.bootId).create({
    sessionId,
    deviceId,
    scope: { ...LEAD_DEFAULTS, workspaceIds: ["workspace"], policies: [] },
    createdAt: new Date().toISOString(),
    paused: false,
    reason: null,
  });
}
async function prepare(owner: ClaudeManagedReadOwner, id: string) {
  const selected = await next(owner, id);
  expect(selected.next).not.toBeNull();
  return (await owner.request({
    operation: "schedule-prepare",
    sessionId: id,
    itemId: selected.next.itemId,
    requestId: selected.next.requestId,
    deviceId: selected.next.deviceId,
    runtimeBootId: owner.bootId,
    expectedRevision: selected.revision,
  })) as Record<string, any>;
}
async function dispatch(owner: ClaudeManagedReadOwner, permit: Record<string, any>) {
  const { accepted: _accepted, expiresAt: _expiresAt, ...value } = permit;
  return owner.request({ operation: "schedule-dispatch", ...value });
}

async function workerReviewFixture(f: ReturnType<typeof fixture>, worker: string) {
  const lead = "indexed-session";
  const author = "review-author";
  const nativeControl = vi.fn<LaneHost["control"]>((value) =>
    f.owner.request(claudeWorkerControlInput(value)),
  );
  const authority = new OrchestrationService(
    f.root,
    f.owner.bootId,
    {
      control: nativeControl,
      live: async (id) =>
        id === worker
          ? f.owner.live(id, true)
          : {
              status: id === lead ? "running" : "idle",
              sendEnabled: id !== lead,
              runtimeBootId: f.owner.bootId,
            },
      events: async () => [],
      session: (id) =>
        [lead, worker, author].includes(id)
          ? {
              agent: id === author ? "codex" : "claude-code",
              workspaceId: "workspace",
              title: null,
            }
          : null,
      managed: async () => true,
      workspaces: () => [{ id: "workspace", name: "Fixture" }],
    },
    (id) => id === lead,
  );
  cleanups.push(() => authority.close());
  f.owner.observeWorkers(workerObserver(() => authority));
  await authority.assignWorkers({
    sessionId: lead,
    deviceId: "desktop-local",
    workspaceId: "workspace",
    workers: [worker, author],
  });
  const [reviewer, writer] = authority.status(lead)!.lanes;
  const brief = {
    reviewer: reviewer!.name,
    author: writer!.name,
    subject: "Synthetic review",
    text: "Check the fixture",
  };
  return { lead, authority, nativeControl, brief };
}

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "Claude remote owner parity (synthetic offline CLI)",
  () => {
    it.each(["managed", "terminal"] as const)(
      "sends a review from a running %s lead exactly once",
      async (side) => {
        const f = fixture();
        const { sessionId } = await create(f.owner);
        const { lead, authority, nativeControl, brief } = await workerReviewFixture(f, sessionId);
        let result;
        if (side === "terminal") {
          const bridgeCleanups: Array<() => Promise<void>> = [];
          cleanups.push(async () => {
            for (const cleanup of bridgeCleanups.reverse()) await cleanup();
          });
          const terminal = await createClaudeBridgeFixture(bridgeCleanups)(1000, {
            tools: (id) => authority.leadToolSpecs(id),
            call: (id, name, input) => authority.call(id, name, input),
          });
          await terminal.post("/v1/commands", {
            afterCommandId: null,
            waitMs: 0,
            leadTools: true,
            leadWorkerReview: true,
          });
          const reply = await terminal.post("/v1/lead-call", {
            name: "worker_review",
            input: brief,
          });
          expect(reply.status).toBe(200);
          result = reply.body;
        } else result = await authority.call(lead, "worker_review", brief);
        expect(JSON.parse(result.text)).toMatchObject({ accepted: true });
        await authority.catchUp();
        await authority.catchUp();
        expect(nativeControl).toHaveBeenCalledOnce();
        const input = nativeControl.mock.calls[0]![0];
        expect(input).toMatchObject({ operation: "send", sessionId });
        expect(
          f
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid),
        ).toEqual([input.requestId]);
      },
    );

    it.each([
      [true, "auto-turn-limit"],
      [true, "auto-turn-runaway"],
      [false, "auto-turn-limit"],
      [false, "auto-turn-runaway"],
    ] as const)(
      "uses the same lead pause rule for reviewing with Claude %s: %s",
      async (claude, reason) => {
        const f = fixture();
        const { sessionId } = await create(f.owner);
        const { lead, authority, nativeControl, brief } = await workerReviewFixture(f, sessionId);
        authority.registry.update(lead, (current) => {
          current.scope.maxAutoTurns = 5;
        });
        const review = claude
          ? brief
          : { ...brief, reviewer: brief.author, author: brief.reviewer };
        const { exchange, accepted } = JSON.parse(
          (await authority.call(lead, "worker_review", review)).text,
        );
        expect(accepted).toBe(true);
        if (!claude)
          nativeControl.mockResolvedValueOnce({ accepted: true, controlOutcome: "accepted" });
        authority.pause(lead, reason);
        await authority.catchUp();

        if (reason === "auto-turn-limit") {
          expect(nativeControl).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              sessionId: claude ? sessionId : "review-author",
              operation: "send",
            }),
            undefined,
            undefined,
            expect.any(Function),
          );
        } else {
          expect(nativeControl).not.toHaveBeenCalled();
          expect((await authority.overview(lead))?.reviews).toMatchObject([
            { exchange, status: "paused" },
          ]);
        }
        expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(
          claude && reason === "auto-turn-limit" ? 1 : 0,
        );
      },
    );

    it.each([
      "deliver",
      "cancel",
      "remove",
      "revoke",
      "auto-turn-limit",
      "auto-turn-runaway",
      "pause and resume after scheduled mark",
    ] as const)("checks a review again before scheduled stdin: %s", async (outcome) => {
      const f = fixture("2.1.286", 0, "turn-control-gate");
      const { sessionId } = await create(f.owner);
      const { lead, authority, nativeControl, brief } = await workerReviewFixture(f, sessionId);
      const busy = randomUUID();
      await control(f.owner, sessionId, "send", { requestId: busy, text: "Current turn" });
      await f.waitForResultGate(busy);
      const { exchange } = JSON.parse((await authority.call(lead, "worker_review", brief)).text);
      await authority.catchUp();
      expect(nativeControl).toHaveBeenCalledOnce();
      const input = nativeControl.mock.calls[0]![0];
      expect(input).toMatchObject({ operation: "queue-add", sessionId });
      const queued = readControlReceipt(f.root, {
        requestId: String(input.requestId),
        deviceId: "desktop-local",
      });
      expect(queued).toMatchObject({
        status: "accepted",
        ack: { queuedSubmission: { id: expect.any(String) } },
      });
      const queueId = (queued as { ack: { queuedSubmission: { id: string } } }).ack.queuedSubmission
        .id;
      await expect(
        control(f.owner, sessionId, "queue-update", {
          queuedSubmissionId: queueId,
          text: "Edited review request",
        }),
      ).resolves.toMatchObject({ accepted: true });
      f.releaseResult(busy);
      await expect.poll(async () => (await f.owner.live(sessionId, true)).status).toBe("idle");
      const permit = await prepare(f.owner, sessionId);
      if (outcome === "auto-turn-limit" || outcome === "auto-turn-runaway") {
        authority.registry.update(lead, (current) => {
          current.scope.maxAutoTurns = 5;
        });
        authority.pause(lead, outcome);
      }
      if (outcome === "cancel")
        await authority.call(lead, "worker_review", { exchange, cancel: true });
      else if (outcome === "remove") authority.removeWorker(lead, sessionId);
      else if (outcome === "revoke")
        authority.registry.update(lead, (current) => {
          current.deviceId = "replacement-device";
        });
      let committed = 0;
      const exec = DatabaseSync.prototype.exec;
      let dispatchDatabase: DatabaseSync | undefined;
      const observer =
        outcome === "pause and resume after scheduled mark"
          ? vi
              .spyOn(DatabaseSync.prototype, "exec")
              .mockImplementation(function (this: DatabaseSync, sql) {
                if (
                  sql === "BEGIN IMMEDIATE" &&
                  !dispatchDatabase &&
                  new Error().stack?.includes("dispatchManagedCommand")
                )
                  dispatchDatabase = this;
                exec.call(this, sql);
                if (this !== dispatchDatabase || sql !== "COMMIT") return;
                committed++;
                authority.registry.update(lead, (current) => {
                  current.paused = true;
                  current.reason = "user-paused";
                });
                authority.registry.update(lead, (current) => {
                  current.paused = false;
                  current.reason = null;
                });
              })
          : undefined;
      const sent = await dispatch(f.owner, permit).finally(() => observer?.mockRestore());
      if (observer) expect(committed).toBe(1);
      const shouldDeliver = outcome === "deliver" || outcome === "auto-turn-limit";
      if (shouldDeliver) {
        expect(sent).toMatchObject({ accepted: true });
        await f.waitForResultGate(permit.requestId);
        const review = async () =>
          JSON.parse((await authority.call(lead, "worker_review", { exchange })).text);
        await expect.poll(async () => (await review()).status).toBe("running");
        f.releaseResult(permit.requestId);
        await expect.poll(async () => (await f.owner.live(sessionId, true)).status).toBe("idle");
      } else {
        expect.soft(sent).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        if (observer && (sent as { accepted?: boolean })?.accepted) {
          await f.waitForResultGate(permit.requestId);
          f.releaseResult(permit.requestId);
        }
      }
      expect(
        f
          .frames()
          .filter(({ type }) => type === "user")
          .map(({ uuid }) => uuid),
      ).toEqual(shouldDeliver ? [busy, permit.requestId] : [busy]);
    });

    it("traces cold and warm sends without logging session or input data", async () => {
      const f = fixture();
      const { sessionId } = await create(f.owner);
      const trace = startLocalRuntimeDiagnostics(f.root);
      try {
        for (const text of ["private cold input", "private warm input"]) {
          await expect(control(f.owner, sessionId, "send", { text })).resolves.toMatchObject({
            accepted: true,
          });
          await expect.poll(async () => (await f.owner.live(sessionId, true)).status).toBe("idle");
        }
      } finally {
        await trace.close();
      }
      const [traceFile] = localRuntimeTracePaths(f.root);
      const contents = readFileSync(traceFile!, "utf8");
      expect(contents).not.toContain(sessionId);
      expect(contents).not.toContain("private");
      expect(contents).not.toContain(f.workspace);
      const timings = contents
        .trim()
        .split("\n")
        .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)))
        .filter((row) => row?.kind === "claude-send-timing");
      expect(timings.map((row) => row.spawned)).toEqual([true, false]);
      for (const timing of timings) {
        expect(timing.ownershipMs).toBeGreaterThan(0);
        expect(timing.stdinMs).toBeGreaterThan(0);
        expect(timing.receiptMs).toBeGreaterThan(0);
        expect(timing.retireReason).toBeNull();
      }
      expect(timings[0]!.spawnMs).toBeGreaterThan(0);
      expect(timings[0]!.initializeMs).toBeGreaterThan(0);
      expect(timings[1]).toMatchObject({ spawnMs: 0, initializeMs: 0, getSettingsMs: 0 });
    });

    it.each(["stable", "replacement", "late owner"] as const)(
      "reuses cold send discovery for the original input anchor with a %s transcript",
      async (change) => {
        const f = fixture();
        const { sessionId, sourceSessionId } = await create(f.owner);
        await start(f.owner, sessionId);
        await f.owner.shutdown();
        const owner = f.makeOwner();
        const file = f.transcript(sourceSessionId);
        const original = readFileSync(file);
        const originalMark = captureClaudeTranscriptMark(file, sourceSessionId);
        const locate = vi.spyOn(owner.sessions, "verifiedClaudeControlTarget");
        const check = ClaudeSessionOwnerProbe.prototype.check;
        let changed = false;
        vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(async function (
          this: ClaudeSessionOwnerProbe,
          ...args
        ) {
          if (!changed && locate.mock.calls.length === 3 && change !== "stable") {
            changed = true;
            if (change === "late owner")
              return { kind: "interactive", source: "ps", pid: process.pid };
            const replacement = `${file}.replacement`;
            writeFileSync(replacement, original, { mode: 0o600 });
            renameSync(replacement, file);
          }
          return check.apply(this, args);
        });
        const spawn = claudeRunnerSpawn.spawnClaudeRunner;
        const lookupsAtSpawn: Array<unknown[]> = [];
        vi.spyOn(claudeRunnerSpawn, "spawnClaudeRunner").mockImplementation((...args) => {
          lookupsAtSpawn.push(...locate.mock.calls);
          return spawn(...args);
        });
        const requestId = randomUUID();
        const result = await control(owner, sessionId, "send", { requestId, text: "Cold resume" });
        const evidence = withManagedLedgerReader(f.root, (database) => {
          const row = database
            .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
            .get(requestId);
          return JSON.parse(String(row?.evidence));
        });
        expect(evidence.transcriptMark).toEqual(originalMark);
        const nativeInputs = () =>
          f.frames().filter((frame) => frame.type === "user" && frame.uuid === requestId);
        if (change === "late owner") {
          expect(result).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: "claude-owner-busy",
          });
          expect(lookupsAtSpawn).toEqual([]);
          expect(nativeInputs()).toEqual([]);
          return;
        }
        expect(result).toMatchObject({ accepted: true });
        // A new content digest also verifies the locator after reading; a cache hit does not.
        expect(lookupsAtSpawn).toEqual(
          Array.from({ length: change === "stable" ? 3 : 5 }, () => [sourceSessionId, f.workspace]),
        );
        if (change === "replacement")
          expect(captureClaudeTranscriptMark(file, sourceSessionId)?.ino).not.toBe(
            originalMark?.ino,
          );
        await expect.poll(nativeInputs).toHaveLength(1);
        await expect.poll(async () => (await owner.live(sessionId, true)).status).toBe("idle");
      },
    );

    it.each(["idle", "external", "unavailable"] as const)(
      "supplements the pre-claim send owner check and admits only a proved idle writer (%s)",
      async (outcome) => {
        const f = fixture();
        const { sessionId, sourceSessionId } = await create(f.owner);
        await start(f.owner, sessionId);
        const live = await f.owner.live(sessionId, true);
        const requestId = randomUUID();
        let failed = false;
        let supplements = 0;
        f.observeProcessTable((signal) => {
          if (!failed) {
            failed = true;
            if (outcome === "external") f.setExternalOwner(sourceSessionId);
            throw Object.assign(new Error("busy"), { code: "EAGAIN" });
          }
          if (signal) {
            supplements++;
            expect(receiptPhase(f.root, requestId)).toBeUndefined();
            if (outcome === "unavailable")
              throw Object.assign(new Error("busy"), { code: "EAGAIN" });
          }
        });
        const input = {
          operation: "send",
          sessionId,
          deviceId: "browser-device-a",
          requestId,
          runtimeBootId: f.owner.bootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Supplement fixtures",
        };
        const result = await f.owner.request(input);
        expect(failed).toBe(true);
        expect(supplements).toBe(1);
        if (outcome === "idle") expect(result).toMatchObject({ accepted: true });
        else
          expect(result).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: outcome === "external" ? "claude-owner-busy" : "claude-owner-check-unavailable",
          });
        expect(receiptPhase(f.root, requestId)).toBe("resolved");
        await expect(f.owner.request(input)).resolves.toEqual(result);
        expect(supplements).toBe(1);
        await expect
          .poll(() =>
            f.frames().filter((frame) => frame.type === "user" && frame.uuid === requestId),
          )
          .toHaveLength(outcome === "idle" ? 1 : 0);
      },
    );

    function handoverFixture(
      mode = "inherited-plan",
      permissionMode = "plan",
      autoHandover?: AutoHandoverObservations,
      publish?: (live: Record<string, unknown>) => void,
    ) {
      const f = fixture(
        autoHandover ? "2.1.332" : "2.1.331",
        0,
        mode,
        publish,
        false,
        autoHandover,
      );
      const id = f.indexNative({ model: "fixture-model", permissionMode });
      const source: ClaudeTerminalHandoverSource = {
        target: {
          sessionId: id,
          nativeId: id,
          workspaceId: "workspace",
          workspace: f.workspace,
          registeredWorkspace: f.workspace,
        },
        bindingId: randomUUID(),
        reason: null,
        revision: 23,
        reports: [{ id: randomUUID(), text: "Result from the same assigned Worker" }],
      };
      const terminal = { ...source, leaseId: randomUUID(), revision: 17, turnId: randomUUID() };
      const bridge = {
        terminalHandoverSource: vi.fn(() => source),
        remoteTerminalExitSource: vi.fn(() => terminal),
        requestTerminalExit: vi.fn(
          async (_source, _requestId, _deviceId, _commandId, dispatched: () => void) => {
            dispatched();
            f.setExternalOwner(null);
            source.reason = null;
            return { controlOutcome: "unknown" };
          },
        ),
        confirmRemoteTerminalExit: vi.fn(),
        finishTerminalHandover: vi.fn(),
      };
      const take = (body: Record<string, unknown>) =>
        f.owner.adoptTerminal(
          {
            sessionId: id,
            runtimeBootId: f.owner.bootId,
            experimentalEnabled: true,
            ...body,
          },
          bridge,
          () => "lead-owner",
        );
      const registerForeground = () => {
        const directory = path.join(path.dirname(f.transcript(id)), "sessions");
        mkdirSync(directory);
        writeFileSync(
          path.join(directory, `${process.pid}.json`),
          JSON.stringify({
            pid: process.pid,
            sessionId: id,
            kind: "interactive",
            pidDomain: process.platform,
            procStart: "Mon Oct 19 00:00:00 2026",
          }),
        );
        f.setExternalOwner(id);
        source.reason = "claude-owner-busy";
      };
      const remoteRequest = () => ({
        operation: "handover-terminal",
        deviceId: "paired-browser",
        requestId: randomUUID(),
        expectedRevision: terminal.revision,
        turnId: terminal.turnId,
        confirmed: true,
      });
      return { ...f, id, source, terminal, bridge, take, registerForeground, remoteRequest };
    }

    it.each([
      "legacy",
      "no-fence",
      "exited",
      "descendant-live",
      "unknown-proof",
      "pending",
      "pending-during-probe",
      "external",
      "changed-record",
    ] as const)(
      "recovers an adopted Worker only with fenced writer exit evidence (%s)",
      async (scenario) => {
        const locked =
          !["no-fence", "exited"].includes(scenario) &&
          (scenario !== "legacy" || process.platform !== "darwin");
        const f = handoverFixture();
        const { id } = f;
        await expect(
          f.owner.adoptExitedTerminal(
            id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(true);
        const completedId = randomUUID();
        await expect(
          control(f.owner, id, "send", { requestId: completedId, text: "A prior native input" }),
        ).resolves.toMatchObject({ accepted: true });
        await expect
          .poll(() => f.owner.live(id, true))
          .toMatchObject({
            status: "idle",
            terminalResult: { turnId: completedId, success: true },
            lastOutcome: "succeeded",
          });
        await f.owner.shutdown();
        const file = f.transcript(id);
        const nativeRows = readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        for (const row of nativeRows)
          if (row.uuid === completedId || row.parentUuid === completedId)
            row.entrypoint = "sdk-cli";
        writeFileSync(file, nativeRows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        await expect(readClaudeManagedCompletion(file, id, completedId)).resolves.toBeTruthy();
        const recordFile = path.join(f.root, "claude-managed", id + ".json");
        const record = JSON.parse(readFileSync(recordFile, "utf8"));
        expect(record).toMatchObject({
          adopted: true,
          released: false,
          snapshot: { terminalResult: { turnId: completedId, success: true } },
        });
        const cleanSnapshot = record.snapshot;
        const reopened = f.makeOwner(undefined, undefined, 60_000);
        const frames = f.frames().filter(({ type }) => type === "user");
        expect(frames.map(({ uuid }) => uuid)).toEqual([completedId]);
        const lead = randomUUID();
        const session: LaneHost["session"] = (sessionId) =>
          [lead, id].includes(sessionId)
            ? { agent: "claude-code", workspaceId: "workspace", title: null }
            : null;
        const role = projectAgentRoleAdapters({
          session,
          claude: reopened,
          web: async () => {
            throw new Error("wrong provider");
          },
          antigravityEnabled: false,
        });
        const nativeControl = vi.fn<LaneHost["control"]>((value) =>
          reopened.request(claudeWorkerControlInput(value)),
        );
        const authority = new OrchestrationService(
          f.root,
          reopened.bootId,
          {
            control: nativeControl,
            live: (sid) =>
              reopened.request({
                operation: "live",
                sessionId: sid,
                experimentalEnabled: true,
              }) as Promise<Record<string, unknown>>,
            events: async () => [],
            session,
            projectAgentRole: (sid, kind, live) =>
              sid === lead
                ? Promise.resolve({ executionSide: "agentkib", toolsReady: true })
                : role(sid, kind, live),
            workspaces: () => [{ id: "workspace", name: "Fixture" }],
          },
          (sid) => sid === lead,
        );
        cleanups.push(() => authority.close());
        await authority.assignWorkers({
          sessionId: lead,
          deviceId: "desktop-local",
          workspaceId: "workspace",
          workers: [id],
        });
        const worker = authority.status(lead)!.lanes[0]!.name;
        record.snapshot = {
          ...cleanSnapshot,
          status: "outcome-unknown",
          sendEnabled: false,
          stopEnabled: false,
          revision: 25345,
          reason:
            scenario === "no-fence" ? null : "Claude process cleanup unconfirmed: synthetic reaper",
        };
        const evidence: macOwnedProcesses.MacOwnedExitEvidence = [
          [23, "1", "12"],
          [24, "2", "24"],
        ];
        if (scenario !== "legacy" && scenario !== "no-fence")
          recordClaudeWriterCleanup(record, {
            cleanupEvidence: evidence,
            cleanupExitObservation: null,
            isRetiring: false,
          });
        if (scenario === "unknown-proof") record.writerCleanup.version = 99;
        const observeExit = vi
          .spyOn(macOwnedProcesses, "macOwnedExitConfirmed")
          .mockImplementation((value) => value !== undefined && scenario !== "descendant-live");
        writeFileSync(recordFile, JSON.stringify(record));
        if (scenario === "external") f.setExternalOwner(id);
        const addPending = () =>
          claimManagedCommand(f.root, randomUUID(), id, "inflight", "desktop-local", {
            operation: "send",
            workspaceId: "workspace",
            executionMode: "claude-managed",
            runtimeBootId: reopened.bootId,
          });
        if (scenario === "pending") addPending();
        if (scenario === "changed-record" || scenario === "pending-during-probe") {
          const existingCheck = ClaudeSessionOwnerProbe.prototype.check;
          let changed = false;
          vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(async function (
            this: ClaudeSessionOwnerProbe,
            ...args
          ) {
            const result = await existingCheck.apply(this, args);
            if (!changed && observeExit.mock.calls.some(([value]) => value !== undefined)) {
              changed = true;
              if (scenario === "pending-during-probe") addPending();
              else {
                const different = JSON.parse(readFileSync(recordFile, "utf8"));
                different.terminalHandoverInstanceId = randomUUID();
                writeFileSync(recordFile, JSON.stringify(different));
              }
            }
            return result;
          });
        }
        const live = await reopened.request({
          operation: "live",
          sessionId: id,
          experimentalEnabled: true,
        });
        expect(live).not.toHaveProperty("writerCleanup");
        if (locked) {
          expect(live).toMatchObject({
            status: "outcome-unknown",
            sendEnabled: false,
            stopEnabled: false,
            terminalResult: { turnId: completedId, success: true },
            lastOutcome: "succeeded",
            reconciliation: { phase: "unconfirmed" },
          });
          const denied = await authority.call(lead, "worker_send", {
            worker,
            text: "Do not dispatch B",
          });
          expect(JSON.parse(denied.text)).toEqual({
            accepted: false,
            reason: "control-outcome-unconfirmed",
            controlOutcome: "not-dispatched",
          });
          expect(nativeControl).not.toHaveBeenCalled();
          const list = await authority.call(lead, "worker_list", {});
          expect(JSON.parse(list.text).workers[0]).toMatchObject({ status: "outcome-unknown" });
          expect(await reopened.capabilities(id, true)).toMatchObject({
            features: { settings: { available: false }, "recovery-fork": { available: true } },
          });
          const requestId = randomUUID();
          const deviceId = "browser-device-a";
          expect(
            await control(reopened, id, "send", { requestId, text: "Do not dispatch C" }),
          ).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: "control-outcome-unconfirmed",
          });
          expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
            status: "not-dispatched",
          });
          expect(await reopened.projectAgentControlRefusal(id)).toBe("control-outcome-unconfirmed");

          expect(JSON.parse(readFileSync(recordFile, "utf8")).snapshot).toMatchObject({
            revision: 25345,
            status: "outcome-unknown",
            turnId: completedId,
          });
          expect(f.frames().filter(({ type }) => type === "user")).toEqual(frames);
        } else {
          expect(live).toMatchObject({
            status: "idle",
            sendEnabled: true,
            terminalResult: { turnId: completedId, success: true },
            lastOutcome: "succeeded",
          });
          expect(JSON.parse(readFileSync(recordFile, "utf8")).snapshot).toMatchObject({
            status: "idle",
            turnId: completedId,
          });
          expect(await reopened.projectAgentControlRefusal(id)).toBeUndefined();
          expect((await reopened.capabilities(id, true)).features).toMatchObject({
            settings: { available: true },
            release: { available: true },
          });
          expect(f.frames().filter(({ type }) => type === "user")).toEqual(frames);
          expect(
            JSON.parse(
              (await authority.call(lead, "worker_send", { worker, text: "Next input" })).text,
            ),
          ).toMatchObject({ controlOutcome: "accepted" });
          expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(2);
          if (scenario === "exited") {
            await expect.poll(async () => (await reopened.live(id, true)).status).toBe("idle");
            await expect(
              reopened.request({
                operation: "release",
                sessionId: id,
                deviceId: "desktop-local",
                requestId: randomUUID(),
                runtimeBootId: reopened.bootId,
                expectedRevision: (await reopened.live(id, true)).revision,
              }),
            ).resolves.toMatchObject({ accepted: true, controlOutcome: "accepted" });
            expect(JSON.parse(readFileSync(recordFile, "utf8"))).toMatchObject({ released: true });
          }
        }
      },
    );

    const cleanupBridgeScenarios = [
      "captured tree",
      "same boot",
      "new boot",
      "different Mac",
      "pending receipt",
      "stale proof",
      "stale proof from another Mac",
    ];
    it.each(cleanupBridgeScenarios)(
      "keeps a recovered foreground terminal on the normal bridge path (%s)",
      async (scenario) => {
        const original = { machine: "a".repeat(64), boot: "b".repeat(64) };
        const system = vi.spyOn(macSystem, "macBootIdentity").mockReturnValue(original);
        const exit = vi.spyOn(macOwnedProcesses, "macOwnedExitConfirmed").mockReturnValue(false);
        const f = handoverFixture();
        const { id } = f;
        await expect(
          f.owner.adoptExitedTerminal(
            id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(true);
        await f.owner.shutdown();
        const file = path.join(f.root, "claude-managed", id + ".json");
        const record = JSON.parse(readFileSync(file, "utf8"));
        record.snapshot = {
          ...record.snapshot,
          status: "outcome-unknown",
          reason: "Claude process cleanup unconfirmed: owned root exited before frozen capture",
          sendEnabled: false,
          stopEnabled: false,
        };
        const staleProof = scenario.startsWith("stale proof");
        if (scenario === "captured tree" || staleProof) {
          recordClaudeWriterCleanup(record, {
            cleanupEvidence: [[23, "1", "12"]],
            cleanupExitObservation: null,
            isRetiring: false,
          });
          exit.mockImplementation((proof) => Array.isArray(proof));
        }
        const oldProof = record.writerCleanup;
        const firstBoot = staleProof
          ? {
              machine:
                scenario === "stale proof from another Mac" ? "d".repeat(64) : original.machine,
              boot: "e".repeat(64),
            }
          : original;
        if (staleProof) {
          record.snapshot.revision++;
          system.mockReturnValue(firstBoot);
        }
        writeFileSync(file, JSON.stringify(record));
        f.registerForeground();
        vi.spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess").mockResolvedValue({
          pid: process.pid,
          start: "Fri Nov 30 05:00:00 2099",
        });
        const claim = {
          source: "reconnect" as const,
          instanceId: randomUUID(),
          bindingId: f.source.bindingId,
          assertAuthorized: vi.fn(),
        };
        const accept = vi.fn();
        const reconnect = (owner: ClaudeManagedReadOwner) =>
          owner.acquireNativeTerminal(f.source.target, claim, accept);
        const first = f.makeOwner(undefined, undefined, 60_000);
        const before = f.frames();
        if (scenario === "captured tree") {
          await expect(reconnect(first)).resolves.toBeUndefined();
        } else {
          await expect(reconnect(first)).rejects.toThrow("held:writer-unconfirmed");
          expect(accept).not.toHaveBeenCalled();
          expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
            released: false,
            writerCleanup:
              scenario === "stale proof from another Mac"
                ? oldProof
                : { version: 1, system: firstBoot },
          });
          if (scenario === "stale proof") {
            const saved = JSON.parse(readFileSync(file, "utf8")).writerCleanup;
            expect(saved.scope).not.toBe(oldProof.scope);
            expect(saved.identities).toEqual(oldProof.identities);
          }
          const features = (await first.capabilities(id, true)).features;
          expect(features).not.toHaveProperty("writer-cleanup-restart");
          expect(features).not.toHaveProperty("end-process");
          expect((await first.capabilities(id, false)).features).not.toHaveProperty(
            "writer-cleanup-restart",
          );
          await first.shutdown();
          if (scenario !== "same boot")
            system.mockReturnValue({
              machine: scenario === "different Mac" ? "d".repeat(64) : firstBoot.machine,
              boot: "c".repeat(64),
            });
          const next = f.makeOwner(undefined, undefined, 60_000);
          if (scenario === "pending receipt")
            claimManagedCommand(f.root, randomUUID(), id, "inflight", "desktop-local", {
              operation: "send",
              workspaceId: "workspace",
              executionMode: "claude-managed",
              runtimeBootId: first.bootId,
            });
          if (scenario === "new boot" || scenario === "stale proof")
            await expect(reconnect(next)).resolves.toBeUndefined();
          else await expect(reconnect(next)).rejects.toThrow("held:writer-unconfirmed");
          if (scenario !== "same boot")
            expect((await next.capabilities(id, true)).features).not.toHaveProperty(
              "writer-cleanup-restart",
            );
        }
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (["captured tree", "new boot", "stale proof"].includes(scenario)) {
          expect(accept).toHaveBeenCalledExactlyOnceWith(true);
          expect(saved).toMatchObject({ released: true, terminalReturn: "terminal" });
          expect(saved).not.toHaveProperty("writerCleanup");
        } else {
          expect(accept).not.toHaveBeenCalled();
          expect(saved).toMatchObject({ released: false, snapshot: { status: "outcome-unknown" } });
        }
        expect(f.frames()).toEqual(before);
      },
    );

    it("keeps the writer fence while the verified foreground lead receives tools and reports", async () => {
      const original = { machine: "a".repeat(64), boot: "b".repeat(64) };
      const system = vi.spyOn(macSystem, "macBootIdentity").mockReturnValue(original);
      vi.spyOn(macOwnedProcesses, "macOwnedExitConfirmed").mockReturnValue(false);
      const f = handoverFixture();
      const { id } = f;
      await expect(
        f.owner.adoptExitedTerminal(
          id,
          f.bridge,
          () => "lead-owner",
          () => true,
        ),
      ).resolves.toBe(true);
      await f.owner.shutdown();
      const file = path.join(f.root, "claude-managed", id + ".json");
      const record = JSON.parse(readFileSync(file, "utf8"));
      record.snapshot = {
        ...record.snapshot,
        status: "outcome-unknown",
        reason: "Claude process cleanup unconfirmed: owned root exited before frozen capture",
        sendEnabled: false,
        stopEnabled: false,
      };
      writeFileSync(file, JSON.stringify(record));
      f.registerForeground();
      const native = { pid: process.pid, start: "Fri Nov 30 05:00:00 2099" };
      const foreground = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess")
        .mockResolvedValue(native);
      const owner = f.makeOwner(undefined, undefined, 60_000);
      const before = readFileSync(f.transcript(id));
      const claim = {
        source: "reconnect" as const,
        instanceId: randomUUID(),
        bindingId: f.source.bindingId,
        assertAuthorized: vi.fn(),
      };
      const accept =
        vi.fn<
          (
            returned?: boolean,
            verify?: (assertCurrent: () => void, upgrade: boolean) => Promise<boolean>,
          ) => void
        >();
      const attach = (allowed: boolean) =>
        owner.acquireNativeTerminal(
          f.source.target,
          { ...claim, allowLeadOnly: () => allowed },
          accept,
        );
      await expect(attach(false)).rejects.toThrow("held:writer-unconfirmed");
      foreground.mockRejectedValueOnce(new Error("claude-owner-busy"));
      await expect(attach(true)).rejects.toThrow("claude-owner-busy");
      foreground.mockResolvedValueOnce(undefined);
      await expect(attach(true)).rejects.toThrow("held:terminal-unverified");
      expect(accept).not.toHaveBeenCalled();

      system.mockClear();
      await expect(attach(true)).resolves.toBeUndefined();
      expect(system).not.toHaveBeenCalled();
      expect(foreground).toHaveBeenLastCalledWith(id, undefined, null, f.workspace, true);
      const [returned, verify] = accept.mock.calls[0]!;
      expect(returned).toBeUndefined();
      expect(verify).toBeTypeOf("function");
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        released: false,
        snapshot: { status: "outcome-unknown", sendEnabled: false },
      });
      await expect(
        owner.request({
          operation: "send",
          sessionId: id,
          requestId: randomUUID(),
          deviceId: "lead-owner",
          runtimeBootId: owner.bootId,
          expectedRevision: (await owner.live(id, true)).revision,
          experimentalEnabled: true,
          text: "Host input must not reach the transcript",
        }),
      ).resolves.toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      const save = vi.fn((reports) => ({ moved: new Set(reports), remaining: false }));
      expect(owner.drainReturnedReports(id, save)).toBe(false);
      expect(save).not.toHaveBeenCalled();
      expect(owner.drainReturnedReports(id, save, true)).toBe(false);
      expect(save).toHaveBeenCalledWith(
        f.source.reports.map((report) => ({ ...report, mergedIds: [] })),
      );
      expect(owner.queuedReports(id)).toBe(0);
      const reports = f.source.reports;
      expect(() =>
        owner.restoreTerminalReports(
          { ...f.source.target, workspaceId: "different" },
          "lead-owner",
          reports,
        ),
      ).toThrow("unverified-session-identity");
      expect(owner.queuedReports(id)).toBe(0);
      expect(owner.restoreTerminalReports(f.source.target, "lead-owner", reports)).toBe(true);
      expect(owner.restoreTerminalReports(f.source.target, "lead-owner", reports)).toBe(true);
      expect(owner.queuedReports(id)).toBe(1);
      expect(owner.ownedTerminalReportIds(id)).toEqual(new Set(reports.map(({ id }) => id)));

      foreground.mockResolvedValueOnce({ ...native, pid: native.pid + 1 });
      await expect(verify!(claim.assertAuthorized, true)).rejects.toThrow(
        "held:terminal-unverified",
      );
      await expect(verify!(claim.assertAuthorized, true)).resolves.toBe(false);
      expect(readFileSync(f.transcript(id))).toEqual(before);

      system.mockReturnValue({ ...original, boot: "c".repeat(64) });
      await expect(verify!(claim.assertAuthorized, true)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        released: true,
        terminalReturn: "terminal",
      });
      expect(accept).toHaveBeenCalledTimes(1);
      expect(readFileSync(f.transcript(id))).toEqual(before);
    });

    it.each(["work only", "work and receipt", "competing lease", "claimed only"])(
      "returns lead tools when a dispatched report alone blocks terminal handback (%s)",
      async (scenario) => {
        const f = handoverFixture();
        const { id, source, owner: previous } = f;
        const host = new ClaudeHostStateStore(f.root, previous.bootId);
        await expect(
          previous.adoptExitedTerminal(
            id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(true);
        const work = host.read(id).work[0]!;
        host.claim(id, work.id, work.deviceId);
        if (scenario !== "claimed only") host.dispatched(id, work.id);
        if (scenario === "work and receipt" || scenario === "competing lease") {
          const lease = scenario === "competing lease";
          claimManagedCommand(f.root, work.requestId, id, "former hosted report", work.deviceId, {
            executionMode: "claude-managed",
            operation: lease ? "release" : "send",
            ...(lease ? {} : { workKind: "report" }),
            workspaceId: source.target.workspaceId,
            runtimeBootId: previous.bootId,
          });
          dispatchManagedCommand(f.root, work.requestId);
        }
        const waiting = { id: randomUUID(), text: "Worker report queued behind the old dispatch" };
        const canAttach = scenario === "work only" || scenario === "work and receipt";
        if (canAttach) host.addReport(id, work.deviceId, waiting.text, waiting.id);
        await previous.shutdown();
        const owner = f.makeOwner(undefined, undefined, 60_000);
        f.registerForeground();
        const foreground = vi
          .spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess")
          .mockResolvedValue({ pid: process.pid, start: "Fri Nov 30 05:00:00 2099" });
        const transcript = f.transcript(id);
        const before = readFileSync(transcript, "utf8");
        const stored = host.peek(id);
        const receipt = () =>
          readControlReceipt(f.root, { requestId: work.requestId, deviceId: work.deviceId });
        const beforeReceipt = receipt();
        const claim = {
          source: "reconnect" as const,
          bindingId: source.bindingId,
          instanceId: randomUUID(),
          assertAuthorized: vi.fn(),
          allowLeadOnly: () => true,
        };
        const accept =
          vi.fn<
            (
              returned?: boolean,
              verify?: (current: () => void, upgrade: boolean) => Promise<boolean>,
            ) => void
          >();
        const attach = () => owner.acquireNativeTerminal(source.target, claim, accept);

        if (scenario === "competing lease") {
          await expect(attach()).rejects.toThrow("held:lease-pending");
          expect(accept).not.toHaveBeenCalled();
        } else if (scenario === "claimed only") {
          await expect(attach()).rejects.toThrow("held:input-pending");
          expect(accept).not.toHaveBeenCalled();
        } else {
          await expect(attach()).resolves.toBeUndefined();
          const [returned, verify] = accept.mock.calls[0]!;
          expect(returned).toBeUndefined();
          expect(foreground).toHaveBeenLastCalledWith(id, undefined, null, f.workspace, true);
          await expect(verify!(claim.assertAuthorized, true)).resolves.toBe(false);
          const currentHost = new ClaudeHostStateStore(f.root, owner.bootId);
          const inFlight = currentHost.read(id).work.filter(({ id }) => id === work.id);
          expect(inFlight).toMatchObject([{ requestId: work.requestId, status: "unknown" }]);
          const transfer = vi.fn((reports) => ({ moved: new Set(reports), remaining: false }));
          expect(owner.drainReturnedReports(id, transfer, true)).toBe(false);
          expect(transfer).toHaveBeenCalledExactlyOnceWith([{ ...waiting, mergedIds: [] }]);
          expect(currentHost.peek(id)?.work).toEqual(inFlight);
          expect(owner.managedWorkspace(id)).toBe(source.target.workspaceId);
          expect(accept).toHaveBeenCalledOnce();
          if (scenario === "work only") {
            currentHost.complete(id, work.requestId, { success: true, usage: null });
            await expect(verify!(claim.assertAuthorized, true)).resolves.toBe(true);
            expect(owner.managedWorkspace(id)).toBeNull();
          }
        }
        if (!canAttach) expect(host.peek(id)).toEqual(stored);
        expect(receipt()).toEqual(beforeReceipt);
        expect(readFileSync(transcript, "utf8")).toBe(before);
        expect(f.frames()).toEqual([]);
      },
    );

    it.each(["delivered", "not-dispatched"] as const)(
      "retries the tools-only handback without replaying the unresolved managed report (%s)",
      async (outcome) => {
        const f = handoverFixture();
        const { id, source } = f;
        const report = source.reports[0]!;
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        await expect(
          f.owner.adoptExitedTerminal(
            id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(true);
        const work = host.read(id).work[0]!;
        expect(work).toMatchObject({
          kind: "report",
          status: "pending",
          workerReportIds: [report.id],
        });
        host.claim(id, work.id, work.deviceId);
        claimManagedCommand(
          f.root,
          work.requestId,
          id,
          "controlled report dispatch",
          work.deviceId,
          {
            operation: "send",
            executionMode: "claude-managed",
            workKind: "report",
            workspaceId: source.target.workspaceId,
            runtimeBootId: f.owner.bootId,
            transcriptMark: captureClaudeTranscriptMark(f.transcript(id), id),
          },
        );
        host.dispatched(id, work.id);
        dispatchManagedCommand(f.root, work.requestId);
        await f.owner.shutdown();

        const recordPath = path.join(f.root, "claude-managed", id + ".json");
        const record = JSON.parse(readFileSync(recordPath, "utf8"));
        record.snapshot = {
          ...record.snapshot,
          status: "outcome-unknown",
          reason: "Claude process cleanup unconfirmed: owned root exited before frozen capture",
          sendEnabled: false,
          stopEnabled: false,
        };
        const system = { machine: "a".repeat(64), boot: "b".repeat(64) };
        vi.spyOn(macSystem, "macBootIdentity").mockReturnValue(system);
        const exit = vi.spyOn(macOwnedProcesses, "macOwnedExitConfirmed").mockReturnValue(false);
        recordClaudeWriterCleanup(record, {
          cleanupEvidence: [[23, "1", "12"]],
          cleanupExitObservation: null,
          isRetiring: false,
        });
        writeFileSync(recordPath, JSON.stringify(record));
        f.registerForeground();
        vi.spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess").mockResolvedValue({
          pid: process.pid,
          start: "Fri Nov 30 05:00:00 2099",
        });
        const owner = f.makeOwner(undefined, undefined, 60_000);
        const restartedHost = new ClaudeHostStateStore(f.root, owner.bootId);
        const accept =
          vi.fn<
            (
              returned?: boolean,
              verify?: (current: () => void, upgrade: boolean) => Promise<boolean>,
            ) => void
          >();
        const claim = {
          source: "reconnect" as const,
          bindingId: source.bindingId,
          instanceId: randomUUID(),
          assertAuthorized: vi.fn(),
          allowLeadOnly: () => true,
        };
        const lookup = () =>
          readControlReceipt(f.root, {
            requestId: work.requestId,
            deviceId: work.deviceId,
          });
        await owner.acquireNativeTerminal(source.target, claim, accept);
        const [returned, verify] = accept.mock.calls[0]!;
        expect(returned).toBeUndefined();
        expect(verify).toBeTypeOf("function");
        expect(restartedHost.read(id).work).toMatchObject([{ id: work.id, status: "unknown" }]);
        const saved = readFileSync(recordPath, "utf8");
        const transcript = f.transcript(id);
        const before = readFileSync(transcript, "utf8");
        const held = restartedHost.peek(id);
        const queue = new ClaudeBridgeReportStore(path.join(f.root, "return-bridge"));
        const drain = (toolsOnly = false) =>
          owner.drainReturnedReports(
            id,
            (reports) => queue.importReturned(source.bindingId, reports, true),
            toolsOnly,
          );

        expect(drain(true)).toBe(false);
        expect(queue.queue(source.bindingId)).toEqual([]);
        await expect(verify!(claim.assertAuthorized, true)).resolves.toBe(false);
        await expect(verify!(claim.assertAuthorized, true)).resolves.toBe(false);
        expect(readFileSync(recordPath, "utf8")).toBe(saved);
        expect(readFileSync(transcript, "utf8")).toBe(before);
        expect(restartedHost.peek(id)).toEqual(held);
        expect(lookup()).toMatchObject({ status: "unknown", ack: null });
        expect(accept).toHaveBeenCalledTimes(1);
        expect(f.frames()).toEqual([]);

        if (outcome === "delivered") {
          appendFileSync(
            transcript,
            JSON.stringify({
              type: "user",
              uuid: work.requestId,
              sessionId: id,
              cwd: f.workspace,
              entrypoint: "sdk-cli",
              message: { role: "user", content: report.text },
            }) + "\n",
          );
          await expect(owner.receipt(lookup(), work.deviceId)).resolves.toMatchObject({
            status: "accepted",
            ack: { reconciled: true, requestId: work.requestId },
          });
        } else {
          finishManagedCommand(f.root, work.requestId, {
            accepted: false,
            controlOutcome: "not-dispatched",
            requestId: work.requestId,
            sessionId: id,
          });
        }

        exit.mockReturnValue(true);
        await expect(verify!(claim.assertAuthorized, true)).resolves.toBe(true);
        expect(accept).toHaveBeenCalledTimes(1);
        const released = JSON.parse(readFileSync(recordPath, "utf8"));
        expect(released).toMatchObject({ released: true, terminalReturn: "terminal" });
        expect(released).not.toHaveProperty("writerCleanup");
        const handback = restartedHost.peek(id)?.work[0];
        expect(handback).toMatchObject({
          id: work.id,
          status: outcome === "delivered" ? "succeeded" : "pending",
          workerReportIds: [report.id],
        });
        if (outcome === "not-dispatched") expect(handback?.requestId).not.toBe(work.requestId);
        expect(drain()).toBe(false);
        expect(drain()).toBe(false);
        const returnedReports = queue.queue(source.bindingId);
        expect(returnedReports).toEqual(outcome === "delivered" ? [] : [report]);
        queue.acknowledge(source.bindingId, returnedReports);
        expect(queue.queue(source.bindingId)).toEqual([]);
        expect(owner.queuedReports(id)).toBe(0);
        expect(lookup()).toMatchObject({ status: outcome === "delivered" ? "accepted" : outcome });
        expect(f.frames()).toEqual([]);
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "automatically settles a resident Claude writer after a captured native tree exits",
      async () => {
        const turnId = randomUUID();
        const persistedFence = deferred<void>();
        const publishedStates: Record<string, unknown>[] = [];
        const f = handoverFixture("fenced-cleanup", "default", undefined, (live) => {
          publishedStates.push(live);
          if (
            live.status === "outcome-unknown" &&
            String(live.reason).includes("fixture late reap")
          )
            persistedFence.resolve();
        });
        await expect(
          f.owner.adoptExitedTerminal(
            f.id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(true);
        const terminate = macOwnedProcesses.MacOwnedProcessTree.prototype.terminate;
        vi.spyOn(
          macOwnedProcesses.MacOwnedProcessTree.prototype,
          "terminate",
        ).mockImplementationOnce(async function (
          this: macOwnedProcesses.MacOwnedProcessTree,
          ...args
        ) {
          await terminate.apply(this, args);
          throw new Error("fixture late reap");
        });
        await expect(
          control(f.owner, f.id, "send", { requestId: turnId, text: "Native completed input" }),
        ).resolves.toMatchObject({ accepted: true });
        await f.waitForResultGate(turnId);
        await expect
          .poll(() => f.owner.live(f.id, true))
          .toMatchObject({ status: "idle", terminalResult: { success: true } });
        f.releaseResult(turnId);
        await persistedFence.promise;
        const recordFile = path.join(f.root, "claude-managed", f.id + ".json");
        expect(JSON.parse(readFileSync(recordFile, "utf8"))).toMatchObject({
          writerCleanup: { version: 2, root: expect.any(Array), identities: [expect.any(Array)] },
          snapshot: { status: "outcome-unknown", terminalResult: { turnId, success: true } },
        });
        // Let the host's scheduled check run without a live request or a second user input.
        await expect
          .poll(() => publishedStates.at(-1), { timeout: 12_000 })
          .toMatchObject({ status: "idle", sendEnabled: true, lastOutcome: "succeeded" });
        await expect(
          f.owner.request({ operation: "live", sessionId: f.id, experimentalEnabled: true }),
        ).resolves.toMatchObject({
          status: "idle",
          sendEnabled: true,
          terminalResult: { turnId, success: true },
          lastOutcome: "succeeded",
        });
        expect(JSON.parse(readFileSync(recordFile, "utf8"))).not.toHaveProperty("writerCleanup");
        expect(
          f
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid),
        ).toEqual([turnId]);
      },
      20_000,
    );

    it
      .skipIf(process.platform !== "darwin")
      .each(["idle", "background", "unreadable", "remainder"] as const)(
      "checks a self-exited writer after a host restart with %s ownership",
      async (observed) => {
        const fenced = deferred<void>();
        const f = handoverFixture("writer-cleanup-self-exit", "default", undefined, (live) => {
          if (String(live.reason).includes("owned root exited before frozen capture"))
            fenced.resolve();
        });
        const { id } = f;
        await expect(
          f.owner.adoptExitedTerminal(
            id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(true);
        const requestId = randomUUID();
        const record = () =>
          JSON.parse(readFileSync(path.join(f.root, "claude-managed", id + ".json"), "utf8"));
        await expect(
          control(f.owner, id, "send", { requestId, text: "Unfinished native turn" }),
        ).resolves.toMatchObject({ accepted: true });
        await f.waitForResultGate(requestId);
        const attached = record().writerCleanup;
        expect(attached).toMatchObject({
          version: 2,
          root: expect.any(Array),
          launch: expect.any(String),
        });
        expect(attached).not.toHaveProperty("fencedAt");
        f.releaseResult(requestId);
        await fenced.promise;
        expect(record().writerCleanup).toMatchObject({
          ...attached,
          fencedAt: expect.any(Number),
        });
        expect(record().writerCleanup).not.toHaveProperty("identities");
        // The input's outcome is still unknown. Settle only its command fence, as a
        // prior receipt lookup can, so this fixture exercises the writer fence alone.
        finishManagedCommand(f.root, requestId, {
          accepted: false,
          completed: false,
          controlOutcome: "unknown",
          requestId,
          sessionId: id,
        });
        await expect(f.closeOwner(f.owner)).rejects.toThrow(
          "Claude managed runner shutdown failed",
        );
        const owner = f.makeOwner();
        const remainder = [1234, "1796890000", "452"] as const;
        const scan = vi.spyOn(macOwnedProcesses, "macOwnedGroupRemainders");
        let resumedProbe = false;
        if (observed === "remainder") scan.mockReturnValue([[...remainder]]);
        const check = ClaudeSessionOwnerProbe.prototype.check;
        vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(
          async function (this: ClaudeSessionOwnerProbe, nativeId, ownedPid, share) {
            if (nativeId === id && ownedPid === null && observed === "background")
              return { kind: "background", pid: 1234, source: "ps" };
            if (
              nativeId === id &&
              ownedPid === null &&
              observed === "unreadable" &&
              !resumedProbe &&
              share &&
              Object.keys(share).length === 0
            )
              throw new Error("claude-owner-check-unavailable");
            return check.call(this, nativeId, ownedPid, share);
          },
        );
        const locked = record().snapshot;
        await expect(
          owner.restartWorker(
            {
              sessionId: id,
              requestId: randomUUID(),
              deviceId: "desktop-local",
              workspaceId: "workspace",
              runtimeBootId: owner.bootId,
              expectedRevision: locked.revision,
              experimentalEnabled: true,
              turnId: requestId,
            },
            vi.fn(),
            vi.fn(),
          ),
        ).resolves.toMatchObject({ accepted: false, reason: "control-outcome-unconfirmed" });
        const live = await owner.request({
          operation: "live",
          sessionId: id,
          experimentalEnabled: true,
        });
        const { features } = await owner.capabilities(id, true);
        expect(features).not.toHaveProperty("writer-cleanup-restart");
        if (observed === "idle") {
          expect(live).toMatchObject({ status: "idle", sendEnabled: true });
          expect(record()).not.toHaveProperty("writerCleanup");
        } else if (observed === "remainder") {
          expect(live).toMatchObject({ status: "outcome-unknown", sendEnabled: false });
          expect(features).toMatchObject({ "end-process": { available: true } });
          const endId = randomUUID();
          const stop = vi
            .spyOn(macOwnedProcesses, "stopMacOwnedGroupRemainders")
            .mockImplementation(() => scan.mockReturnValue([]));
          const end = {
            operation: "reconcile",
            sessionId: id,
            deviceId: "desktop-local",
            requestId: endId,
            endOwnedProcess: true,
            runtimeBootId: owner.bootId,
            expectedRevision: (live as Record<string, unknown>).revision,
          };
          const response = await owner.request(end);
          expect(response).toMatchObject({ accepted: true, reconciled: true });
          expect(await owner.request(end)).toEqual(response);
          expect(stop).toHaveBeenCalledExactlyOnceWith(attached.root, [remainder]);
          expect(record()).not.toHaveProperty("writerCleanup");
        } else {
          expect(live).toMatchObject({
            status: "outcome-unknown",
            sendEnabled: false,
            ownershipReason:
              observed === "background"
                ? "claude-background-session-running"
                : "claude-owner-check-unavailable",
          });
          expect(record().writerCleanup).toMatchObject(attached);
          if (observed === "unreadable") {
            expect(features).toMatchObject({
              reconcile: { available: true, reason: "state-unknown" },
            });
            resumedProbe = true;
            await expect(
              owner.request({
                operation: "reconcile",
                sessionId: id,
                deviceId: "desktop-local",
                requestId: randomUUID(),
              }),
            ).resolves.toMatchObject({ accepted: true, reconciled: true });
            expect(record()).not.toHaveProperty("writerCleanup");
          }
        }
        expect(
          f
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid),
        ).toEqual([requestId]);
      },
      15_000,
    );

    it.skipIf(process.platform !== "darwin").each(writerCleanupSendScenarios)(
      "checks old send admission after writer cleanup ($id, $origin)",
      async ({ id: scenario, origin }) => {
        const f = handoverFixture("writer-cleanup-admission", "default");
        const { id } = f;
        const deviceId = "browser-device-a";
        const priorDevice = origin === "another-device" ? "browser-device-b" : deviceId;
        await expect(
          f.owner.adoptExitedTerminal(
            id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(true);
        const shown = await f.owner.live(id, true);
        expect(shown).toMatchObject({ status: "idle", sendEnabled: true });
        const priorId = randomUUID();
        if (origin === "project-agent") {
          const registry = new LeadRegistry(f.root, f.owner.bootId);
          const leadId = randomUUID();
          const laneId = randomUUID();
          const createdAt = new Date().toISOString();
          registry.registerWorkers(
            leadId,
            () => [
              {
                id: laneId,
                name: "worker-1",
                sessionId: id,
                workspaceId: "workspace",
                agent: "claude-code",
                policyId: null,
                title: null,
                createdAt,
                reportedTurns: [],
                lastReport: null,
              },
            ],
            null,
            () => ({
              sessionId: leadId,
              deviceId: priorDevice,
              createdAt,
              paused: false,
              reason: null,
              scope: { ...LEAD_DEFAULTS, workspaceIds: ["workspace"], policies: [] },
            }),
          );
          registry.rememberWorkerTask(leadId, laneId, priorId);
        }
        const terminate = macOwnedProcesses.MacOwnedProcessTree.prototype.terminate;
        vi.spyOn(
          macOwnedProcesses.MacOwnedProcessTree.prototype,
          "terminate",
        ).mockImplementationOnce(async function (
          this: macOwnedProcesses.MacOwnedProcessTree,
          ...args
        ) {
          await terminate.apply(this, args);
          throw new Error("fixture late reap of unfinished turn");
        });
        const exitProof = vi
          .spyOn(macOwnedProcesses, "macOwnedExitConfirmed")
          .mockReturnValue(false);
        const previousSend = {
          operation: "send",
          sessionId: id,
          deviceId: priorDevice,
          requestId: priorId,
          runtimeBootId: f.owner.bootId,
          expectedRevision: shown.revision,
          experimentalEnabled: true,
          text: "Unfinished native turn",
        };
        await expect(
          f.owner.request(
            origin === "project-agent" ? claudeWorkerControlInput(previousSend) : previousSend,
          ),
        ).resolves.toMatchObject({ accepted: true });
        await f.waitForResultGate(priorId);
        const running = await f.owner.live(id, true);
        expect(running).toMatchObject({ status: "running", turnId: priorId });
        expect(Number(running.revision)).toBeGreaterThan(Number(shown.revision));
        f.releaseResult(priorId);
        const recordFile = path.join(f.root, "claude-managed", id + ".json");
        const readRecord = () => JSON.parse(readFileSync(recordFile, "utf8"));
        await expect.poll(readRecord).toMatchObject({
          writerCleanup: { version: 2, root: expect.any(Array), identities: [expect.any(Array)] },
          snapshot: { status: "outcome-unknown", turnId: priorId },
        });
        finishManagedCommand(f.root, priorId, {
          accepted: false,
          completed: false,
          controlOutcome: "unknown",
          requestId: priorId,
          sessionId: id,
        });
        const priorReceipt = readControlReceipt(f.root, {
          requestId: priorId,
          deviceId: priorDevice,
        });
        expect(priorReceipt).toMatchObject({ found: true, status: "unknown" });
        const nativeInputs = () =>
          f
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid);
        expect(nativeInputs()).toEqual([priorId]);

        const locked = readRecord();
        let owner = f.owner;
        if (scenario === "writer-cleanup-fork") {
          const fork = await control(owner, id, "fork");
          expect(fork).toMatchObject({ accepted: true, forkSourceSessionId: id });
          expect(fork.sessionId).not.toBe(id);
          expect(readRecord()).toMatchObject({
            writerCleanup: locked.writerCleanup,
            snapshot: { status: "outcome-unknown", turnId: priorId },
          });
        } else {
          if (scenario === "writer-cleanup-restart") {
            await owner.shutdown();
            owner = f.makeOwner();
            expect(owner.bootId).not.toBe(f.owner.bootId);
          }
          exitProof.mockRestore();
          // Run the real host's reconciliation in the same boot, or from its saved proof.
          const recoveredLive = await owner.request({
            operation: "live",
            sessionId: id,
            experimentalEnabled: true,
          });
          expect(recoveredLive).toMatchObject({ status: "idle", sendEnabled: true, turnId: null });
          expect(Number(recoveredLive.revision)).toBeGreaterThan(Number(shown.revision));
          const recovered = readRecord();
          expect(recovered).not.toHaveProperty("writerCleanup");
          expect(recovered).toMatchObject({
            nativeId: locked.nativeId,
            workspaceId: locked.workspaceId,
            createdAt: locked.createdAt,
            terminalHandover: locked.terminalHandover,
            snapshot: { status: "idle", turnId: null, terminalResult: null },
          });
          expect(recovered.completedRequests).not.toContain(priorId);
        }
        expect(nativeInputs()).toEqual([priorId]);

        const requestId = randomUUID();
        const send = () =>
          owner.request({
            operation: "send",
            sessionId: id,
            requestId,
            deviceId,
            runtimeBootId: f.owner.bootId,
            expectedRevision: shown.revision,
            experimentalEnabled: true,
            text: "A new request from the old view",
          });
        const receipt = () => readControlReceipt(f.root, { requestId, deviceId });
        // The standalone writer recovery PR still uses exact revision checks. Once the
        // semantic admission contract is available, the same host replay consumes its table.
        const semanticAdmission = shown.sendAdmissionVersion === 1;
        const response = await send().catch((error: unknown) => {
          if (semanticAdmission || scenario !== "writer-cleanup-restart") throw error;
          // Before #682 the runtime refused an old boot before it could save a receipt.
          expect(error).toMatchObject({ message: "invalid-managed-control" });
          return null;
        });
        if (response === null) {
          expect(receipt()).toMatchObject({ found: false });
          expect(nativeInputs()).toEqual([priorId]);
        } else {
          const expected = semanticAdmission
            ? writerCleanupSendExpectation(scenario)
            : {
                nativeInputs: 0,
                outcome: "not-dispatched",
                reason:
                  scenario === "writer-cleanup-fork"
                    ? "control-outcome-unconfirmed"
                    : scenario === "writer-cleanup-restart"
                      ? "stale-runtime-boot"
                      : "stale-Claude-revision",
              };
          expect(response).toMatchObject({
            accepted: expected.outcome === "accepted",
            controlOutcome: expected.outcome,
            ...(expected.reason && { error: expected.reason }),
          });
          expect(receipt()).toMatchObject({
            found: true,
            sessionId: id,
            operation: "send",
            status: expected.outcome,
            ...(expected.reason && { ack: { error: expected.reason } }),
          });
          await expect
            .poll(nativeInputs)
            .toEqual([priorId, ...(expected.nativeInputs === 1 ? [requestId] : [])]);
        }
        if (scenario === "writer-cleanup-fork")
          expect(readRecord().writerCleanup).toEqual(locked.writerCleanup);
        expect(readControlReceipt(f.root, { requestId: priorId, deviceId: priorDevice })).toEqual(
          priorReceipt,
        );
      },
      20_000,
    );

    it.each(["send", "queue-add"] as const)(
      "publishes the automatic takeover before admitting %s at the new revision",
      async (operation) => {
        const updates: Record<string, unknown>[] = [];
        const f = handoverFixture("inherited-plan", "plan", undefined, (live) =>
          updates.push(live),
        );
        const before = await f.owner.live(f.id, true);
        expect(before.revision).toBe(0);
        expect(
          await f.owner.adoptExitedTerminal(
            f.id,
            f.bridge,
            () => "lead-owner",
            () => true,
          ),
        ).toBe(true);
        expect(updates).toEqual([
          expect.objectContaining({
            sessionId: f.id,
            revision: expect.any(Number),
            execution: { owner: "agentkib", observed: false, confidence: "inferred" },
            sendEnabled: true,
          }),
        ]);
        expect(Number(updates[0]?.revision)).toBeGreaterThan(0);
        const input = {
          operation,
          sessionId: f.id,
          requestId: randomUUID(),
          deviceId: "agentkib-local-owner",
          runtimeBootId: f.owner.bootId,
          expectedRevision: 0,
          experimentalEnabled: true,
          text: "Continue from the terminal",
        };
        if (operation === "send") {
          const refusal = {
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            error: "binding-changed",
            requestId: input.requestId,
            sessionId: f.id,
            runtimeBootId: f.owner.bootId,
          };
          await expect(f.owner.request(input)).resolves.toEqual(refusal);
          await expect(f.owner.request(input)).resolves.toEqual(refusal);
          expect(f.frames()).toEqual([]);
          expect(await f.owner.live(f.id, true)).toMatchObject({
            revision: updates[0]!.revision,
            execution: { owner: "agentkib" },
            sendEnabled: true,
          });
        } else {
          await expect(f.owner.request(input)).rejects.toThrow("stale-Claude-revision");
        }
        const current = {
          ...input,
          requestId: randomUUID(),
          expectedRevision: updates[0]!.revision,
        };
        await expect(f.owner.request(current)).resolves.toMatchObject({ accepted: true });
        await expect(f.owner.request(current)).resolves.toMatchObject({ accepted: true });
        const frames = f.frames().filter(({ type }) => type === "user");
        expect(frames.map(({ uuid }) => uuid)).toEqual(
          operation === "send" ? [current.requestId] : [],
        );
      },
    );

    it("keeps sending available on automatic takeover retries until the terminal reconnects", async () => {
      const f = handoverFixture();
      const run = () =>
        f.owner.adoptExitedTerminal(
          f.id,
          f.bridge,
          () => "lead-owner",
          () => true,
        );
      const original = vi.spyOn(f.owner, "adoptTerminal");
      async function refuseAfterReadingLive(firstAttempt: boolean) {
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        original.mockImplementationOnce(async () => {
          entered.resolve();
          await finish.promise;
          throw new Error("session-managed-by-another-runtime");
        });
        const attempt = run();
        try {
          await entered.promise;
          expect(await f.owner.live(f.id, true)).toMatchObject({
            status: firstAttempt ? "starting" : "idle",
            sendEnabled: !firstAttempt,
          });
        } finally {
          finish.resolve();
          expect(await attempt).toBe(false);
        }
        expect(await f.owner.live(f.id, true)).toMatchObject({ status: "idle", sendEnabled: true });
      }
      await refuseAfterReadingLive(true);
      await refuseAfterReadingLive(false);
      Object.assign(f.source, { lastLeaseId: randomUUID() });
      await refuseAfterReadingLive(true);
      Object.assign(f.source, { bindingId: randomUUID() });
      await refuseAfterReadingLive(true);
      expect(original).toHaveBeenCalledTimes(4);
    });

    it("refuses the old takeover revision after another device starts a turn", async () => {
      const f = handoverFixture("inherited-plan");
      expect(
        await f.owner.adoptExitedTerminal(
          f.id,
          f.bridge,
          () => "lead-owner",
          () => true,
        ),
      ).toBe(true);
      const first = await control(f.owner, f.id, "send", { text: "The paired person's input" });
      expect(first.accepted).toBe(true);
      const stale = await control(f.owner, f.id, "send", {
        deviceId: "agentkib-local-owner",
        expectedRevision: 0,
        text: "A stale preview",
      }).catch((error: Error) => ({ error: error.message }));
      expect(stale).not.toMatchObject({ accepted: true });
      expect(
        f
          .frames()
          .filter(({ type }) => type === "user")
          .map(({ uuid }) => uuid),
      ).toEqual([first.requestId]);
    });

    it("rechecks delegation immediately before committing automatic terminal adoption", async () => {
      const f = handoverFixture();
      let eligible = true;
      f.bridge.terminalHandoverSource
        .mockReturnValueOnce(f.source)
        .mockReturnValueOnce(f.source)
        .mockImplementationOnce(() => {
          eligible = false;
          return f.source;
        });
      const take = () =>
        f.owner.adoptExitedTerminal(
          f.id,
          f.bridge,
          () => "lead-owner",
          () => eligible,
        );
      await expect(take()).resolves.toBe(false);
      expect(f.owner.managedWorkspace(f.id)).toBeNull();
      expect(f.owner.queuedReports(f.id)).toBe(0);
      expect(f.bridge.finishTerminalHandover).not.toHaveBeenCalled();
      expect(f.attributionChanged).not.toHaveBeenCalled();
      expect(f.queueInvalidated).not.toHaveBeenCalled();

      eligible = true;
      await expect(take()).resolves.toBe(true);
      expect(f.owner.queuedReports(f.id)).toBe(1);
      expect(f.queueInvalidated).toHaveBeenCalledExactlyOnceWith(f.id);
      expect(f.bridge.finishTerminalHandover).toHaveBeenCalledOnce();
      expect(f.attributionChanged).toHaveBeenCalledOnce();
    });

    it.each(["control-outcome-unconfirmed", "claude-terminal-report-unconfirmed"])(
      "leaves the terminal queue intact while %s, then retries automatically",
      async (reason) => {
        const f = handoverFixture();
        const take = () =>
          f.owner.adoptExitedTerminal(
            f.id,
            f.bridge,
            () => "lead-owner",
            () => true,
          );
        f.source.reason = reason;
        await expect(take()).resolves.toBe(false);
        expect(f.owner.managedWorkspace(f.id)).toBeNull();
        expect(f.bridge.finishTerminalHandover).not.toHaveBeenCalled();
        f.source.reason = null;
        await expect(take()).resolves.toBe(true);
        expect(f.owner.queuedReports(f.id)).toBe(1);
      },
    );

    it.each(["verified", "unconfirmed", "binding-changed"])(
      "settles offered reports inside the normal automatic takeover (%s)",
      async (scenario) => {
        const f = handoverFixture();
        f.source.reason = "claude-terminal-report-unconfirmed";
        const reconcile = vi.fn(async (_id, verifyNoOwner: () => Promise<void>) => {
          await verifyNoOwner();
          if (scenario === "binding-changed")
            f.bridge.terminalHandoverSource.mockReturnValue({
              ...f.source,
              bindingId: randomUUID(),
              reason: null,
            });
          else if (scenario === "verified") f.source.reason = null;
        });
        const bridge = { ...f.bridge, reconcileManagedReports: reconcile };
        const success = scenario === "verified";
        await expect(
          f.owner.adoptExitedTerminal(
            f.id,
            bridge,
            () => "lead-owner",
            () => true,
          ),
        ).resolves.toBe(success);
        expect(reconcile).toHaveBeenCalledExactlyOnceWith(f.id, expect.any(Function), true);
        expect(f.owner.queuedReports(f.id)).toBe(success ? 1 : 0);
        expect(f.bridge.finishTerminalHandover).toHaveBeenCalledTimes(success ? 1 : 0);
        expect(f.frames()).toEqual([]);
      },
    );

    it("withholds managed settings while a resumed terminal has not rejoined the bridge", async () => {
      const f = handoverFixture();
      await expect(
        f.owner.adoptExitedTerminal(
          f.id,
          f.bridge,
          () => "lead-owner",
          () => true,
        ),
      ).resolves.toBe(true);
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      const previous = {
        model: "claude-haiku-5-5",
        effort: "high",
        permissionMode: "plan",
      } as const;
      host.update(f.id, (state) => {
        state.settings = previous;
        state.lastConfirmedOptions = {
          options: { models: [], commands: [], settings: previous },
          selection: previous,
          permissionMode: "plan",
        };
      });
      expect(await f.owner.settingsState(f.id)).toMatchObject({ current: previous });

      f.setExternalOwner(f.id);
      const observed = f.makeOwner();
      const unknown = { current: {}, applicationStatus: "unknown" };
      const live = await observed.live(f.id, true);
      expect(live).toMatchObject({
        execution: { owner: "external" },
        settings: unknown,
        permission: { mode: null },
      });
      expect(live.settings).toEqual({ available: false, ...unknown });
      const settings = await observed.settingsState(f.id);
      expect(settings).toMatchObject({ available: false, ...unknown });
      expect(settings.current).toEqual({});
      expect(settings).not.toHaveProperty("selected");
      expect(host.read(f.id).settings).toEqual(previous);
    });

    it("keeps a manual release until a verified foreground terminal has come and gone", async () => {
      const f = handoverFixture();
      f.source.lastLeaseId = randomUUID();
      const take = () =>
        f.owner.adoptExitedTerminal(
          f.id,
          f.bridge,
          () => "lead-owner",
          () => true,
        );
      await expect(take()).resolves.toBe(true);
      expect((await f.owner.live(f.id)).activities).toMatchObject([
        { event: "terminal-auto-adopted", kind: "terminal", status: "completed" },
      ]);
      expect(f.attributionChanged).toHaveBeenCalledOnce();
      const original = await f.owner.live(f.id, true);
      expect(original.queueAppendScope).toMatch(/^[a-f0-9]{64}$/);

      await expect(
        f.owner.request({
          operation: "release",
          sessionId: f.id,
          deviceId: "desktop-local",
          requestId: randomUUID(),
          runtimeBootId: f.owner.bootId,
          expectedRevision: original.revision,
        }),
      ).resolves.toMatchObject({ accepted: true });
      expect(f.attributionChanged).toHaveBeenCalledTimes(2);
      await expect(take()).resolves.toBe(false);
      expect(f.owner.managedWorkspace(f.id)).toBeNull();

      f.source.lastLeaseId = randomUUID();
      await expect(take()).resolves.toBe(false);
      f.registerForeground();
      const foreground = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess")
        .mockResolvedValue({ pid: process.pid, start: "Fri Nov 30 05:00:00 2099" });
      const accept = vi.fn();
      await f.owner.acquireNativeTerminal(
        f.source.target,
        {
          source: "reconnect",
          instanceId: randomUUID(),
          bindingId: f.source.bindingId,
          assertAuthorized: () => undefined,
        },
        accept,
      );
      expect(accept).toHaveBeenCalledExactlyOnceWith(true);
      await expect(take()).resolves.toBe(false);
      expect(f.attributionChanged).toHaveBeenCalledTimes(2);
      foreground.mockRestore();
      f.setExternalOwner(null);
      f.source.reason = null;
      await expect(take()).resolves.toBe(true);
      expect(f.owner.managedWorkspace(f.id)).toBe("workspace");
      expect(f.attributionChanged).toHaveBeenCalledTimes(3);
      const current = await f.owner.live(f.id, true);
      expect(current.queueAppendScope).toMatch(/^[a-f0-9]{64}$/);
      expect(current.queueAppendScope).not.toBe(original.queueAppendScope);
      const requestId = randomUUID();
      await expect(
        control(f.owner, f.id, "queue-add", {
          requestId,
          expectedQueueAppendScope: original.queueAppendScope,
          text: "Do not append to an ownership cycle",
        }),
      ).rejects.toThrow("stale-Claude-revision");
      expect(readControlReceipt(f.root, { requestId, deviceId: "browser-device-a" })).toMatchObject(
        {
          status: "not-dispatched",
        },
      );
      expect(
        new ClaudeHostStateStore(f.root, f.owner.bootId)
          .read(f.id)
          .work.filter((work) => work.kind === "queue"),
      ).toEqual([]);
    });

    it("hands off on the first detached send, keeping the original request and terminal settings", async () => {
      const f = handoverFixture();
      const owner = f.makeOwner(undefined, {
        source: f.bridge.terminalHandoverSource,
        finish: f.bridge.finishTerminalHandover,
        reportOwner: () => "lead-owner",
      });
      const before = await owner.live(f.id, true);
      const request = {
        operation: "send",
        sessionId: f.id,
        deviceId: "desktop-local",
        requestId: randomUUID(),
        runtimeBootId: owner.bootId,
        expectedRevision: before.revision,
        experimentalEnabled: true,
        text: "Continue with the message I typed",
      };
      const host = new ClaudeHostStateStore(f.root, owner.bootId);
      const original = host.read(f.id);
      const missing = { ...request, requestId: randomUUID(), text: undefined };
      const refusal = {
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        error: "control_preflight_rejected",
        requestId: missing.requestId,
        sessionId: f.id,
        runtimeBootId: owner.bootId,
      };
      await expect(owner.request(missing)).resolves.toEqual(refusal);
      await expect(owner.request(missing)).resolves.toEqual(refusal);
      expect(owner.managedWorkspace(f.id)).toBeNull();
      expect(host.read(f.id)).toEqual(original);
      expect(f.bridge.finishTerminalHandover).not.toHaveBeenCalled();
      expect(f.frames()).toEqual([]);
      acquirePortableFileLease(path.join(f.root, "claude-managed", `${f.id}.lock`))();

      f.bridge.terminalHandoverSource
        .mockReturnValueOnce(f.source)
        .mockReturnValueOnce({ ...f.source, bindingId: randomUUID() });
      await expect(owner.request({ ...request, requestId: randomUUID() })).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "claude-terminal-handover-unavailable",
      });
      expect(owner.managedWorkspace(f.id)).toBeNull();
      expect(host.read(f.id)).toEqual(original);
      expect(f.bridge.finishTerminalHandover).not.toHaveBeenCalled();

      f.setExternalOwner(f.id);
      expect(await owner.request(request)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "claude-owner-busy",
      });
      expect(f.frames()).toEqual([]);
      expect(f.bridge.finishTerminalHandover).not.toHaveBeenCalled();

      f.setExternalOwner(null);
      const retry = { ...request, requestId: randomUUID() };
      const sent = await owner.request(retry);
      expect(sent).toMatchObject({ accepted: true, requestId: retry.requestId });
      expect(await owner.request(retry)).toEqual(sent);
      await expect.poll(async () => (await owner.live(f.id, true)).status).toBe("idle");
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(f.bridge.requestTerminalExit).not.toHaveBeenCalled();
      expect(f.bridge.finishTerminalHandover).toHaveBeenCalledOnce();
      expect(await owner.live(f.id, true)).toMatchObject({ sourceSessionId: f.id });
      expect(host.read(f.id)).toMatchObject({
        settings: { model: "fixture-model", permissionMode: "plan" },
        work: [{ id: f.source.reports[0]!.id, kind: "report", deviceId: "lead-owner" }],
      });
    });

    it("adopts only after terminal ownership ends and keeps the same native ID, settings and reports", async () => {
      const f = handoverFixture();
      const { id, owner } = f;
      const before = await owner.live(id, true);
      const request = {
        operation: "adopt-terminal",
        deviceId: "desktop-local",
        requestId: randomUUID(),
        expectedRevision: before.revision,
      };
      f.setExternalOwner(id);
      // The bridge already disconnected, but its native process is still alive.
      await expect(f.take(request)).rejects.toThrow("claude-owner-busy");
      expect(owner.managedWorkspace(id)).toBeNull();
      expect(f.frames()).toEqual([]);
      f.setExternalOwner(null);
      // A model selected at exit need not be the model that ran the final main-thread turn.
      f.source.model = "model-selected-at-exit";
      await expect(f.take({ ...request, deviceId: "paired-browser" })).rejects.toThrow(
        "invalid-claude-terminal-handover",
      );
      expect(f.attributionChanged).not.toHaveBeenCalled();
      const accepted = await f.take(request);
      expect(accepted).toMatchObject({ accepted: true, sessionId: id, controlOutcome: "accepted" });
      expect(await f.take(request)).toEqual(accepted);
      expect(f.attributionChanged).toHaveBeenCalledOnce();
      expect(f.bridge.finishTerminalHandover).toHaveBeenCalledOnce();
      expect(f.frames()).toEqual([]);
      expect(owner.managedWorkspace(id)).toBe("workspace");
      expect(await owner.live(id, true)).toMatchObject({ sourceSessionId: id, sessionId: id });
      const host = new ClaudeHostStateStore(f.root, owner.bootId);
      expect(host.read(id)).toMatchObject({
        settings: { model: "fixture-model", permissionMode: "plan" },
        work: [
          {
            id: f.source.reports[0]!.id,
            kind: "report",
            deviceId: "lead-owner",
            input: f.source.reports[0]!.text,
          },
        ],
      });
      await control(owner, id, "send", { text: "Continue manually" });
      expect(f.frames().find((frame) => frame.args)?.args).toEqual(
        expect.arrayContaining([
          `--resume=${id}`,
          "--model",
          "fixture-model",
          "--permission-mode",
          "plan",
        ]),
      );
    });

    it("leaves an occupied managed queue untouched until it observes the terminal exit", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      try {
        const finished = deferred<void>();
        const f = handoverFixture("inherited-plan", "plan", undefined, (live) => {
          if (live.status === "idle" && live.lastOutcome === "succeeded") finished.resolve();
        });
        const { id, owner } = f;
        registerScheduleReportLead(owner, id, "lead-owner");
        const before = await owner.live(id, true);
        await expect(
          f.take({
            operation: "adopt-terminal",
            deviceId: "desktop-local",
            requestId: randomUUID(),
            expectedRevision: before.revision,
          }),
        ).resolves.toMatchObject({ accepted: true, sessionId: id });
        const host = new ClaudeHostStateStore(f.root, owner.bootId);
        const pending = host.peek(id)!;
        expect(pending.work).toMatchObject([
          { id: f.source.reports[0]!.id, kind: "report", status: "pending" },
        ]);

        // Warm the cached ownership check with the now-reopened terminal, without running the scheduler.
        f.setExternalOwner(id);
        const started = Date.now() + 3_000;
        vi.setSystemTime(started);
        expect(await owner.live(id, true)).toMatchObject({
          status: "idle",
          ownershipReason: "claude-owner-busy",
          schedule: { paused: false },
        });
        const commands = vi.mocked(owner.commands.run);
        commands.mockClear();

        const database = openManagedLedger(f.root, true)!;
        const scheduler = new ClaudeHostScheduler((request) => owner.request(request));
        const unregister = scheduler.register({
          owns: (deviceId) => deviceId === "lead-owner",
          authorize: async () => {},
          reserve: () => true,
          release: () => {},
          settled: async () => {},
        });
        try {
          database.exec(`
            CREATE TABLE test_host_writes(count INTEGER NOT NULL);
            INSERT INTO test_host_writes VALUES (0);
            CREATE TRIGGER count_host_write AFTER UPDATE ON claude_host_states
            BEGIN UPDATE test_host_writes SET count = count + 1; END;
          `);
          const countWrites = () =>
            Number(database.prepare("SELECT count FROM test_host_writes").get()?.count);
          for (let second = 1; second <= 60; second++) {
            vi.setSystemTime(started + second * 1_000);
            await scheduler.tick();
          }
          expect(commands.mock.calls.filter(([command]) => command === "/bin/ps")).toHaveLength(20);
          expect(commands.mock.calls.filter(([, args]) => args[0] === "agents")).toHaveLength(20);
          expect(countWrites()).toBe(0);
          expect(host.peek(id)).toEqual(pending);
          expect(f.frames()).toEqual([]);

          f.setExternalOwner(null);
          vi.setSystemTime(started + 61_000);
          await scheduler.tick();
          expect(countWrites()).toBe(0);
          expect(f.frames()).toEqual([]);

          vi.setSystemTime(started + 63_000);
          await scheduler.tick();
          await finished.promise;
          await scheduler.tick();
          expect(countWrites()).toBeGreaterThan(0);
          expect(host.peek(id)?.work[0]).toMatchObject({ status: "succeeded" });
          expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
        } finally {
          unregister();
          database.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("requires explicit remote confirmation and verified process exit, then schedules one continuation", async () => {
      const f = handoverFixture();
      const { id, owner, terminal } = f;
      const request = {
        operation: "handover-terminal",
        deviceId: "paired-browser",
        requestId: randomUUID(),
        expectedRevision: terminal.revision,
        turnId: terminal.turnId,
        confirmed: true,
      };
      await expect(f.take({ ...request, confirmed: false })).rejects.toThrow(
        "invalid-claude-terminal-handover",
      );
      await expect(f.take(request)).rejects.toThrow("claude-terminal-foreground-unconfirmed");
      f.registerForeground();
      await expect(f.take({ ...request, turnId: randomUUID() })).rejects.toThrow(
        "stale-Claude-revision",
      );
      f.source.model = "model-selected-before-transfer";
      f.bridge.requestTerminalExit.mockImplementationOnce(
        async (_source, _requestId, _deviceId, _commandId, dispatched) => {
          dispatched();
          f.setExternalOwner(null);
          f.source.model = undefined;
          f.source.reason = null;
          return { controlOutcome: "unknown" };
        },
      );
      const accepted = await f.take(request);
      expect(accepted).toMatchObject({ accepted: true, sessionId: id });
      expect(await f.take(request)).toEqual(accepted);
      expect(f.bridge.requestTerminalExit).toHaveBeenCalledOnce();
      expect(f.bridge.confirmRemoteTerminalExit).toHaveBeenCalledOnce();
      expect(Number((await owner.live(id, true)).revision)).toBeGreaterThan(f.source.revision);
      const state = new ClaudeHostStateStore(f.root, owner.bootId).read(id);
      expect(state.settings.model).toBe("model-selected-before-transfer");
      const work = state.work;
      expect(work.map(({ kind, deviceId }) => ({ kind, deviceId }))).toEqual([
        { kind: "queue", deviceId: "paired-browser" },
        { kind: "report", deviceId: "lead-owner" },
      ]);
      expect(work[0]?.input).toMatch(/ask for it again without assuming any decision/);
      const permit = await prepare(owner, id);
      expect(permit.requestId).toBe(work[0]?.requestId);
      expect(await dispatch(owner, permit)).toMatchObject({ accepted: true });
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(f.frames().find((frame) => frame.type === "user")?.session_id).toBe(id);
      await expect
        .poll(async () => (await next(owner, id)).next)
        .toMatchObject({
          kind: "report",
          deviceId: "lead-owner",
        });
    });

    it("continues an exited terminal lead using its confirmed native auto mode", async () => {
      const f = handoverFixture("ordinary", "auto", { preflight: "auto", resumed: "auto" });
      await expect(
        f.owner.adoptExitedTerminal(
          f.id,
          f.bridge,
          () => "lead-owner",
          () => true,
        ),
      ).resolves.toBe(true);
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      expect(f.owner.queuedReports(f.id)).toBe(1);

      await expect(
        control(f.owner, f.id, "send", { text: "Continue the project" }),
      ).resolves.toMatchObject({ accepted: true });
      const frames = f.frames();
      expect(frames.find((frame) => frame.args?.includes(`--resume=${f.id}`))).toMatchObject({
        args: expect.arrayContaining(["--model", "fixture-model", "--permission-mode", "auto"]),
        cwd: f.workspace,
        config: path.dirname(f.transcript(f.id)),
      });
      expect(frames.filter((frame) => frame.type === "user")).toMatchObject([
        { session_id: f.id, message: { content: "Continue the project" } },
      ]);
      expect(f.bridge.requestTerminalExit).not.toHaveBeenCalled();
      expect(f.bridge.finishTerminalHandover).toHaveBeenCalledOnce();
      expect(await f.owner.settingsState(f.id)).toMatchObject({
        current: { model: "fixture-model", effort: "medium", permissionMode: "auto" },
      });
      const state = new ClaudeHostStateStore(f.root, f.owner.bootId).read(f.id);
      expect(state).toMatchObject({
        settings: { model: "fixture-model", permissionMode: "auto" },
        work: [{ id: f.source.reports[0]!.id, status: "pending" }],
      });
    });

    it("probes auto with the native configuration before asking the terminal to exit", async () => {
      const f = handoverFixture("ordinary", "auto", { preflight: "auto", resumed: "auto" });
      const originalTranscript = readFileSync(f.transcript(f.id), "utf8");
      f.registerForeground();
      let beforeExit: ReturnType<typeof f.frames> = [];
      f.bridge.requestTerminalExit.mockImplementationOnce(
        async (_source, _requestId, _deviceId, _commandId, dispatched) => {
          beforeExit = f.frames();
          expect(readFileSync(f.transcript(f.id), "utf8")).toBe(originalTranscript);
          dispatched();
          f.setExternalOwner(null);
          f.source.reason = null;
          return { controlOutcome: "unknown" };
        },
      );
      const request = f.remoteRequest();
      await expect(f.take(request)).resolves.toMatchObject({ accepted: true });
      expect(f.queueInvalidated).toHaveBeenCalledExactlyOnceWith(f.id);
      expect(beforeExit).toMatchObject([
        {
          args: expect.arrayContaining([
            "--no-session-persistence",
            "--model",
            "fixture-model",
            "--permission-mode",
            "auto",
          ]),
          cwd: f.workspace,
          config: path.dirname(f.transcript(f.id)),
        },
        { type: "control_request", request: { subtype: "initialize" } },
        { type: "control_request", request: { subtype: "get_settings" } },
      ]);
      expect(beforeExit[0]!.args).not.toContain(`--resume=${f.id}`);
      expect(f.bridge.requestTerminalExit).toHaveBeenCalledOnce();
      expect(f.bridge.confirmRemoteTerminalExit).toHaveBeenCalledOnce();
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);

      const permit = await prepare(f.owner, f.id);
      await expect(dispatch(f.owner, permit)).resolves.toMatchObject({ accepted: true });
      const frames = f.frames();
      expect(frames.find((frame) => frame.args?.includes(`--resume=${f.id}`))).toMatchObject({
        args: expect.arrayContaining(["--model", "fixture-model", "--permission-mode", "auto"]),
        cwd: f.workspace,
        config: path.dirname(f.transcript(f.id)),
      });
      expect(frames.filter((frame) => frame.type === "user")).toMatchObject([{ session_id: f.id }]);
      expect(f.owner.queuedReports(f.id)).toBe(1);
    });

    it.each(["default", null] as const)(
      "keeps the terminal and its reports if the auto preflight reports %s",
      async (preflight) => {
        const f = handoverFixture("ordinary", "auto", { preflight, resumed: "auto" });
        f.registerForeground();
        const originalTranscript = readFileSync(f.transcript(f.id), "utf8");
        const originalReports = structuredClone(f.source.reports);
        await expect(f.take(f.remoteRequest())).resolves.toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "claude-terminal-handover-permission-unconfirmed",
        });
        expect(f.frames()).toContainEqual(
          expect.objectContaining({
            type: "control_request",
            request: expect.objectContaining({ subtype: "initialize" }),
          }),
        );
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
        expect(f.bridge.requestTerminalExit).not.toHaveBeenCalled();
        expect(f.bridge.finishTerminalHandover).not.toHaveBeenCalled();
        expect(f.owner.managedWorkspace(f.id)).toBeNull();
        expect(f.source.reports).toEqual(originalReports);
        expect(readFileSync(f.transcript(f.id), "utf8")).toBe(originalTranscript);
      },
    );

    it("does not exit the terminal if the auto probe uses a different model", async () => {
      const f = handoverFixture("ordinary", "auto", {
        preflight: "auto",
        resumed: "auto",
        preflightModel: "other-model",
      });
      f.registerForeground();
      await expect(f.take(f.remoteRequest())).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(f.bridge.requestTerminalExit).not.toHaveBeenCalled();
      expect(f.bridge.finishTerminalHandover).not.toHaveBeenCalled();
      expect(f.owner.managedWorkspace(f.id)).toBeNull();
    });

    it.each(["default", null] as const)(
      "keeps the first continuation and report pending when resumed auto reports %s",
      async (resumed) => {
        const f = handoverFixture("ordinary", "auto", { preflight: "auto", resumed });
        f.registerForeground();
        const originalTranscript = readFileSync(f.transcript(f.id), "utf8");
        await expect(f.take(f.remoteRequest())).resolves.toMatchObject({ accepted: true });
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        const { work: pending } = host.read(f.id);
        expect(pending).toMatchObject([
          { kind: "queue", status: "pending", deviceId: "paired-browser" },
          {
            kind: "report",
            status: "pending",
            id: f.source.reports[0]!.id,
            deviceId: "lead-owner",
          },
        ]);

        const permit = await prepare(f.owner, f.id);
        const outcome = await dispatch(f.owner, permit);
        expect(outcome).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: "claude-terminal-handover-permission-unconfirmed",
        });
        expect(
          readControlReceipt(f.root, { requestId: permit.requestId, deviceId: permit.deviceId }),
        ).toMatchObject({ status: "not-dispatched", ack: outcome });
        expect(host.read(f.id).work).toEqual(pending);
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
        expect(readFileSync(f.transcript(f.id), "utf8")).toBe(originalTranscript);
      },
    );

    it.each(["dontAsk", "bypassPermissions"])(
      "keeps %s unavailable for terminal handover",
      async (permissionMode) => {
        const f = handoverFixture("ordinary", permissionMode);
        const live = await f.owner.live(f.id, true);
        await expect(f.owner.terminalHandoverAvailability(f.id, live, f.source)).resolves.toEqual({
          available: false,
          reason: "claude-terminal-handover-permission-unconfirmed",
        });
        expect(f.frames()).toEqual([]);
      },
    );

    it("adopts a stopped terminal without model evidence and finds a later native model", async () => {
      const f = handoverFixture();
      const transcript = f.transcript(f.id);
      writeFileSync(
        transcript,
        readFileSync(transcript, "utf8").replace(
          '"model":"fixture-model"',
          '"model":"<synthetic>"',
        ),
      );
      await expect(f.take(f.remoteRequest())).rejects.toThrow(
        "claude-terminal-handover-model-unconfirmed",
      );
      const live = await f.owner.live(f.id, true);
      await expect(f.owner.terminalHandoverAvailability(f.id, live, f.source)).resolves.toEqual({
        available: true,
      });
      await expect(f.owner.terminalHandoverModel(f.source)).resolves.toBeUndefined();

      const prior = readFileSync(transcript, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .findLast((row) => row.type === "assistant");
      const promptId = randomUUID();
      const next = [
        {
          type: "user",
          uuid: promptId,
          parentUuid: prior.uuid,
          message: { role: "user", content: "A new main-thread prompt" },
        },
        {
          type: "assistant",
          uuid: randomUUID(),
          parentUuid: promptId,
          message: {
            role: "assistant",
            model: "observed-native-model",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Native model observation" }],
          },
        },
      ];
      appendFileSync(
        transcript,
        next
          .map((row) =>
            JSON.stringify({
              ...row,
              sessionId: f.id,
              cwd: f.workspace,
            }),
          )
          .join("\n") + "\n",
      );
      await expect(f.owner.terminalHandoverAvailability(f.id, live, f.source)).resolves.toEqual({
        available: true,
      });
      await expect(f.owner.terminalHandoverModel(f.source)).resolves.toBe("observed-native-model");
      expect(f.bridge.requestTerminalExit).not.toHaveBeenCalled();
    });

    it("uses verified terminal capacity on the first imported live read without starting a worker", async () => {
      const f = fixture();
      const id = f.indexNative();
      const timestamp = "2026-11-16T15:22:30.667Z";
      const row = (postTokens: number, updatedAt: string) =>
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          compactMetadata: { postTokens },
          sessionId: id,
          cwd: f.workspace,
          timestamp: updatedAt,
        }) + "\n";
      const afterCompaction = JSON.stringify({
        type: "progress",
        sessionId: id,
        data: "x".repeat(192 * 1024),
      });
      writeFileSync(f.transcript(id), row(24606, timestamp) + afterCompaction + "\n", {
        flag: "a",
      });
      const retained: NonNullable<ClaudeContinuationOptions["retainedTerminalUsage"]> = (
        sessionId,
        source,
        observation,
        readEarlier,
      ) => {
        if (sessionId !== id || source.nativeId !== id) return undefined;
        expect(source).toMatchObject({ workspace: f.workspace, workspaceId: "workspace" });
        const usage = observation.usage.available ? observation.usage : readEarlier?.().usage;
        return usage?.updatedAt === timestamp ? { ...usage, contextWindow: 1000000 } : undefined;
      };
      const owner = f.makeOwner(retained);
      expect(await owner.live(id)).toMatchObject({
        usage: { historical: true, usedTokens: 24606, contextWindow: 1000000 },
      });
      expect(await owner.request({ operation: "usage", sessionId: id })).toMatchObject({
        historical: true,
        usedTokens: 24606,
        contextWindow: 1000000,
      });
      writeFileSync(f.transcript(id), row(8100, "2026-11-17T00:00:00Z"), { flag: "a" });
      const live = await owner.live(id);
      expect(live.usage).toMatchObject({ historical: true, usedTokens: 8100 });
      expect(live.usage).not.toHaveProperty("contextWindow");
      expect(f.frames()).toEqual([]);
    });

    it.each([
      "usage display",
      "confirmed setting",
      "completed turn",
      "new owner",
      "workspace replacement",
    ] as const)("validates Claude settings observed before a %s", async (change) => {
      const f = fixture();
      const id = f.indexNative({ model: "fixture-model", permissionMode: "default" });
      if (change !== "usage display") await start(f.owner, id);
      const observed = await f.owner.settingsState(id);
      const submit = () =>
        control(f.owner, id, "settings", {
          permissionMode: "plan",
          expectedRevision: observed.revision,
        });
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      if (change === "usage display") {
        const appendUsage = (postTokens: number, timestamp: string) =>
          appendFileSync(
            f.transcript(id),
            JSON.stringify({
              type: "system",
              subtype: "compact_boundary",
              compactMetadata: { postTokens },
              sessionId: id,
              cwd: f.workspace,
              timestamp,
            }) + "\n",
          );
        const date = new Date();
        appendUsage(100, date.toISOString());
        expect(await f.owner.request({ operation: "usage", sessionId: id })).toMatchObject({
          usedTokens: 100,
        });
        appendUsage(200, new Date(date.getTime() + 1000).toISOString());
        expect(await f.owner.request({ operation: "usage", sessionId: id })).toMatchObject({
          usedTokens: 200,
        });
        expect(await submit()).toMatchObject({ accepted: true });
        expect(host.read(id).settings).toMatchObject({ permissionMode: "plan" });
        return;
      }
      if (change === "confirmed setting") {
        expect(
          await control(f.owner, id, "settings", { permissionMode: "acceptEdits" }),
        ).toMatchObject({
          accepted: true,
        });
      } else if (change === "completed turn") {
        const sent = await control(f.owner, id, "send", { text: "A newer fixture turn" });
        expect(sent).toMatchObject({ accepted: true });
        await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      } else if (change === "new owner") {
        expect(
          await f.owner.request({
            operation: "release",
            sessionId: id,
            requestId: randomUUID(),
            deviceId: "browser-device-a",
            runtimeBootId: f.owner.bootId,
            expectedRevision: (await f.owner.live(id, true)).revision,
          }),
        ).toMatchObject({ accepted: true });
        f.setExternalOwner(id);
        expect(await f.owner.live(id, true, true)).toMatchObject({
          executionLocation: "external",
        });
      } else f.replaceWorkspaceRoot();
      const controls = f
        .frames()
        .filter(({ request }) => request?.subtype === "apply_flag_settings");
      const refusal = { accepted: false, controlOutcome: "not-dispatched" };
      if (change === "new owner") await expect(submit()).resolves.toMatchObject(refusal);
      else if (change === "workspace replacement")
        await expect(submit()).rejects.toThrow("session-workspace-mismatch");
      else await expect(submit()).rejects.toMatchObject({ result: refusal });
      expect(
        f.frames().filter(({ request }) => request?.subtype === "apply_flag_settings"),
      ).toEqual(controls);
      expect(host.read(id).settings.permissionMode).not.toBe("plan");
    });

    it("reads a scoped new-session catalog without persisting a session, then sends with the explicit choice", async () => {
      const f = fixture("2.1.286", 20, "effort-models");
      expect(await f.owner.request({ operation: "options" })).toMatchObject({
        available: true,
        models: [],
      });
      await expect(
        f.owner.request({ operation: "options", workspaceId: "unregistered" }),
      ).rejects.toThrow("Workspace does not exist");
      expect(f.frames()).toEqual([]);
      const request = { operation: "options", workspaceId: "workspace" };
      const [catalog, duplicate] = await Promise.all([
        f.owner.request(request),
        f.owner.request(request),
      ]);
      expect(duplicate).toEqual(catalog);
      expect(await f.owner.request(request)).toEqual(catalog);
      expect(catalog).toMatchObject({
        available: true,
        models: [
          { id: "fixture-model", name: "Fixture", efforts: ["low", "high"] },
          { id: "fixture-low-model", name: "Low effort fixture", efforts: ["low"] },
        ],
      });
      expect(catalog).not.toHaveProperty("defaults");
      expect(f.frames()).toEqual([
        {
          args: expect.arrayContaining([
            "--no-session-persistence",
            "--safe-mode",
            "--strict-mcp-config",
            "--tools",
            "",
            "--no-chrome",
          ]),
        },
        expect.objectContaining({
          type: "control_request",
          request: { subtype: "initialize", hooks: null },
        }),
      ]);
      expect(existsSync(path.join(f.root, "claude-managed"))).toBe(false);

      const selection = {
        requestId: randomUUID(),
        model: "FIXTURE-LOW-MODEL",
        effort: "low",
        verifyStartupModel: true,
      };
      const created = await create(f.owner, selection);
      expect(created).toMatchObject({ accepted: true });
      // Create rechecks the scoped catalog but still has not sent a user turn.
      expect(f.frames()).toHaveLength(4);
      expect(await create(f.owner, selection)).toMatchObject({ sessionId: created.sessionId });
      expect(f.frames()).toHaveLength(4);
      expect(
        await control(f.owner, created.sessionId, "send", { text: "First turn" }),
      ).toMatchObject({
        accepted: true,
      });
      await expect
        .poll(async () => (await f.owner.live(created.sessionId, true)).status)
        .toBe("idle");
      const [launch, handshake, user] = f.frames().slice(4);
      expect(launch?.args).not.toContain("--no-session-persistence");
      expect(
        launch?.args.slice(launch.args.indexOf("--model"), launch.args.indexOf("--model") + 2),
      ).toEqual(["--model", "fixture-low-model"]);
      expect(
        launch?.args.slice(launch.args.indexOf("--effort"), launch.args.indexOf("--effort") + 2),
      ).toEqual(["--effort", "low"]);
      expect(handshake?.request.subtype).toBe("initialize");
      expect(user).toMatchObject({ type: "user", session_id: created.sourceSessionId });
    });

    it("keeps the new-session catalog optional when the native handshake fails", async () => {
      const f = fixture("2.1.286", 0, "initialize-rejected");
      expect(
        await f.owner.request({ operation: "options", workspaceId: "workspace" }),
      ).toMatchObject({ available: true, models: [] });
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      const requestId = randomUUID();
      expect(
        await create(f.owner, { model: "fixture-model", verifyStartupModel: true, requestId }),
      ).toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        requestId,
        reason: "claude-startup-models-unavailable",
      });
      expect(existsSync(path.join(f.root, "claude-managed"))).toBe(false);
      expect(await create(f.owner)).toMatchObject({ accepted: true });
    });

    it.each([
      ["removed-model", "low", "unsupported-model"],
      ["fixture-low-model", "high", "unsupported-effort"],
    ])("rejects stale startup settings %s / %s before creating", async (model, effort, reason) => {
      const f = fixture("2.1.286", 0, "effort-models");
      const requestId = randomUUID();
      expect(
        await create(f.owner, { model, effort, requestId, verifyStartupModel: true }),
      ).toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        requestId,
        reason,
      });
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      expect(existsSync(path.join(f.root, "claude-managed"))).toBe(false);
    });

    it("does not initialize the catalog before the advanced Claude CLI version", async () => {
      const f = fixture("2.1.285");
      expect(
        await f.owner.request({ operation: "options", workspaceId: "workspace" }),
      ).toMatchObject({ available: true, models: [], permissionModes: [] });
      expect(await f.owner.capabilities(f.indexNative(), true)).toMatchObject({
        features: { "goal-draft": { available: false } },
      });
      expect(f.frames()).toEqual([]);
    });

    it("reads idle settings without a worker and discovers options through an isolated catalogue", async () => {
      const f = fixture();
      const created = await create(f.owner);
      for (let i = 0; i < 3; i++) {
        expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
          available: true,
          current: { model: null },
          models: [],
        });
        expect(await f.owner.live(created.sessionId, true)).toMatchObject({
          status: "idle",
          executionLocation: null,
        });
      }
      expect(f.frames()).toEqual([]);
      expect(await prepareSettings(f.owner, created.sessionId)).toMatchObject({
        current: { model: null },
        models: [{ id: "fixture-model" }],
        applicationStatus: "pending",
      });
      expect(f.frames().filter((frame) => frame.type === "control_request")).toHaveLength(1);
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      const database = openManagedLedger(f.root)!;
      try {
        expect(
          database
            .prepare("SELECT COUNT(*) AS count FROM managed_commands WHERE phase<>'resolved'")
            .get(),
        ).toEqual({ count: 0 });
      } finally {
        database.close();
      }
    });

    it.each(["create", "fork"])(
      "reads the model catalogue for %s without restoring that native session",
      async (kind) => {
        const states: Array<Record<string, unknown>> = [];
        const f = fixture("2.1.286", 0, "ordinary", (state) => states.push(state));
        const created =
          kind === "create"
            ? await create(f.owner)
            : await control(f.owner, f.indexNative(), "fork");
        expect(f.attributionChanged).toHaveBeenCalledOnce();
        states.length = 0;
        expect(await prepareSettings(f.owner, created.sessionId)).toMatchObject({
          applicationStatus: "pending",
          models: [{ id: "fixture-model" }],
        });
        expect(states).toEqual([]);
        expect(await f.owner.live(created.sessionId, true)).toMatchObject({
          status: "idle",
          sendEnabled: true,
          executionLocation: null,
        });
        expect(f.attributionChanged).toHaveBeenCalledOnce();
        const launches = f.frames().filter((frame) => frame.args);
        expect(launches).toHaveLength(1);
        expect(launches[0]!.args).toContain("--no-session-persistence");
        expect(launches[0]!.args).not.toContain(`--resume=${created.sourceSessionId}`);
        expect(launches[0]!.args).not.toContain(`--session-id=${created.sourceSessionId}`);
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      },
    );

    it.each(["initialize-rejected", "close-initialize"])(
      "keeps the target session idle when its isolated catalogue fails (%s)",
      async (mode) => {
        const states: Array<Record<string, unknown>> = [];
        const f = fixture("2.1.286", 0, mode, (state) => states.push(state));
        const created = await create(f.owner);
        await expect(prepareSettings(f.owner, created.sessionId)).rejects.toThrow();
        expect(states).toEqual([]);
        expect(await f.owner.live(created.sessionId, true)).toMatchObject({
          status: "idle",
          sendEnabled: true,
          executionLocation: null,
        });
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
        const database = openManagedLedger(f.root)!;
        try {
          expect(
            database
              .prepare("SELECT COUNT(*) AS count FROM managed_commands WHERE phase<>'resolved'")
              .get(),
          ).toEqual({ count: 0 });
        } finally {
          database.close();
        }
      },
    );

    it("does not publish catalogue initialization as a target session state change", async () => {
      const publish = vi.fn(() => {
        throw new Error("Unexpected target-state publication");
      });
      const f = fixture("2.1.286", 0, "ordinary", publish);
      const created = await create(f.owner);
      expect(await prepareSettings(f.owner, created.sessionId)).toMatchObject({
        available: true,
        models: [{ id: "fixture-model" }],
      });
      expect(publish).not.toHaveBeenCalled();
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
    });

    it("keeps native sends fenced when an external owner appears during catalogue preparation", async () => {
      const f = fixture("2.1.286", 150);
      const created = await create(f.owner);
      const pending = prepareSettings(f.owner, created.sessionId);
      const result = pending.catch((error: unknown) => error);
      await expect
        .poll(() => f.frames().some((frame) => frame.request?.subtype === "initialize"))
        .toBe(true);
      f.setExternalOwner(created.sourceSessionId);
      expect(await result).toMatchObject({
        available: true,
        writable: { model: { available: true } },
      });
      expect(await f.owner.live(created.sessionId, true)).toMatchObject({
        sendEnabled: false,
        executionLocation: "external",
        ownershipReason: "claude-owner-busy",
      });
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
    });

    it.each(["queue-add", "settings"] as const)(
      "retains an unresolved %s receipt without fencing independent settings preparation",
      async (operation) => {
        const f = fixture();
        const created = await create(f.owner);
        const catalogReady = Promise.withResolvers<void>();
        const finishCatalog = Promise.withResolvers<void>();
        const prepareNative = ClaudeManagedRunnerProcess.prototype.prepare;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "prepare").mockImplementation(
          async function (this: ClaudeManagedRunnerProcess, executable) {
            const result = await prepareNative.call(this, executable);
            if (this.options.catalogOnly === true) {
              catalogReady.resolve();
              await finishCatalog.promise;
            }
            return result;
          },
        );
        const result = prepareSettings(f.owner, created.sessionId).catch((error: unknown) => error);
        await Promise.race([
          catalogReady.promise,
          result.then(() => {
            throw new Error("Settings returned before the catalog was ready");
          }),
        ]);
        const requestId = randomUUID();
        const deviceId = "browser-device-b";
        try {
          claimManagedCommand(f.root, requestId, created.sessionId, "host mutation", deviceId, {
            operation,
          });
          dispatchManagedCommand(f.root, requestId);
        } finally {
          finishCatalog.resolve();
        }
        expect(await result).toMatchObject({ available: true });
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          status: "unknown",
          ack: null,
        });
        const live = await f.owner.live(created.sessionId, true);
        expect(live).toMatchObject({ status: "idle", sendEnabled: true });
        expect(live.reason).not.toBe("control-outcome-unconfirmed");
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      },
    );

    it("persists confirmed setting options across a host restart without relaunching the CLI", async () => {
      const f = fixture("2.1.286", 0, "inherited-plan");
      const created = await create(f.owner);
      await start(f.owner, created.sessionId);
      await f.owner.shutdown();
      const before = f.frames();
      const restored = f.makeOwner();
      for (let i = 0; i < 3; i++) {
        expect(await restored.settingsState(created.sessionId)).toMatchObject({
          current: { model: "fixture-model", permissionMode: "plan" },
          selected: { model: null, permissionMode: null },
          models: [{ id: "fixture-model" }],
          applicationStatus: "confirmed",
        });
        expect(await restored.live(created.sessionId, true)).toMatchObject({
          executionLocation: null,
          permission: { mode: "plan", previous: true },
        });
      }
      expect(f.frames()).toEqual(before);
      expect(await prepareSettings(restored, created.sessionId)).toMatchObject({
        models: [{ id: "fixture-model" }],
        writable: { model: { available: true }, effort: { available: true } },
      });
      expect(f.frames()).toEqual(before);
    });

    it("preserves the inherited long-context model and stages an explicit choice despite an old settings receipt", async () => {
      const f = fixture("2.1.333", 0, "long-context-model");
      const { sessionId } = await create(f.owner);
      await start(f.owner, sessionId);
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      host.update(sessionId, (state) => {
        state.nativeHandoverModel = {
          generation: 1,
          evidence: { turnId: randomUUID(), model: "claude-opus-5-5" },
        };
      });
      const oldRequestId = randomUUID();
      const deviceId = "browser-device-b";
      claimManagedCommand(f.root, oldRequestId, sessionId, "old settings", deviceId, {
        operation: "settings",
        executionMode: "claude-managed",
      });
      dispatchManagedCommand(f.root, oldRequestId);
      const frames = f.frames();

      expect(await f.owner.settingsState(sessionId)).toMatchObject({
        current: { model: "claude-opus-5-5" },
        selected: { model: null },
        writable: { effort: { available: false, reason: "native-model-unconfirmed" } },
      });
      await expect(
        control(f.owner, sessionId, "settings", { effort: "max" }),
      ).rejects.toMatchObject({
        result: { controlOutcome: "not-dispatched", error: "native-model-unconfirmed" },
      });
      expect(f.frames()).toEqual(frames);
      expect(host.read(sessionId).settings).toEqual({});

      const staged = await control(f.owner, sessionId, "settings", {
        model: "opus",
        effort: "max",
      });
      expect(staged).toMatchObject({
        accepted: true,
        appliesTo: "next-turn",
        settings: { model: "opus", effort: "max" },
        revision: (await f.owner.live(sessionId, true)).revision,
      });
      expect(f.frames()).toEqual(frames);
      expect(readControlReceipt(f.root, { requestId: oldRequestId, deviceId })).toMatchObject({
        status: "unknown",
      });
      await start(f.owner, sessionId);
      const launch = f
        .frames()
        .filter(({ args }) => args)
        .at(-1)!.args;
      expect(launch).toEqual(expect.arrayContaining(["--model", "opus", "--effort", "max"]));
    });

    async function effortHandover(mode = "effort-models") {
      const f = fixture("2.1.333", 0, mode);
      const send = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
      const settings = { model: "fixture-model", effort: "low" };
      const { sessionId } = await create(f.owner, settings);
      await start(f.owner, sessionId);
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      host.update(sessionId, (state) => {
        state.nativeHandoverModel = {
          generation: 1,
          evidence: { turnId: randomUUID(), model: settings.model },
        };
      });
      const controls = () =>
        f.frames().filter((frame) => frame.request?.subtype === "apply_flag_settings");
      const launches = () => f.frames().filter((frame) => frame.args);
      return {
        ...f,
        sessionId,
        host,
        settings,
        runner: send.mock.contexts[0]!,
        controls,
        launches,
      };
    }

    it.each(["next send", "native wake", "after restart"] as const)(
      "applies a confirmed idle handover's effort to its current process (%s)",
      async (scenario) => {
        const f = await effortHandover();
        const pid = f.runner.processId;
        expect(pid).not.toBeNull();
        if (scenario === "native wake") f.runner.state.pendingWakes = 1;
        const changed = await control(f.owner, f.sessionId, "settings", { effort: "high" });
        expect(changed).toMatchObject({
          accepted: true,
          completed: true,
          settings: { ...f.settings, effort: "high" },
        });
        expect(changed).not.toHaveProperty("appliesTo");
        expect(f.host.read(f.sessionId).settings).toEqual({ ...f.settings, effort: "high" });
        expect(f.controls()).toMatchObject([
          { request: { subtype: "apply_flag_settings", settings: { effortLevel: "high" } } },
        ]);
        expect(f.runner.optionsSnapshot.settings.effort).toBe("high");
        expect(f.runner.processId).toBe(pid);
        expect(f.launches()).toHaveLength(1);

        if (scenario === "native wake") {
          expect(f.runner.state.pendingWakes).toBe(1);
          return;
        }
        if (scenario === "after restart") {
          await f.owner.shutdown();
          await start(f.makeOwner(), f.sessionId);
          expect(f.launches()).toHaveLength(2);
          expect(f.launches()[1]!.args).toEqual(
            expect.arrayContaining(["--model", f.settings.model, "--effort", "high"]),
          );
        } else {
          await start(f.owner, f.sessionId);
          expect(f.runner.processId).toBe(pid);
          expect(f.launches()).toHaveLength(1);
        }
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(2);
        expect(f.controls()).toHaveLength(1);
      },
    );

    it.each([
      "model",
      "model and effort",
      "pending selection",
      "permission",
      "clear effort",
      "defaults",
    ] as const)("preserves the existing handover setting route for %s", async (scenario) => {
      const f = await effortHandover();
      if (scenario === "pending selection")
        f.host.update(f.sessionId, (state) => {
          state.settings.permissionMode = "plan";
        });
      const fields = {
        model: { model: "fixture-low-model" },
        "model and effort": { model: "fixture-model", effort: "high" },
        "pending selection": { effort: "high" },
        permission: { permissionMode: "plan" },
        "clear effort": { effort: null },
        defaults: { resetDefaults: true },
      }[scenario];
      const result = await control(f.owner, f.sessionId, "settings", fields);
      expect(result).toMatchObject({ accepted: true });
      expect(f.controls()).toEqual([]);
      if (
        scenario === "model" ||
        scenario === "model and effort" ||
        scenario === "pending selection"
      ) {
        expect(result).toMatchObject({ appliesTo: "next-turn" });
        expect(f.launches()).toHaveLength(1);
        await start(f.owner, f.sessionId);
        expect(f.launches()).toHaveLength(2);
      } else if (scenario === "permission") {
        expect(
          f.frames().filter((frame) => frame.request?.subtype === "set_permission_mode"),
        ).toMatchObject([{ request: { mode: "plan" } }]);
        expect(f.launches()).toHaveLength(1);
      } else {
        expect(f.host.read(f.sessionId).settings.effort).toBeUndefined();
        if (scenario === "defaults") expect(f.host.read(f.sessionId).settings).toEqual({});
      }
    });

    it.each([
      "running",
      "compacting",
      "missing initialization",
      "unsupported effort",
      "no process",
    ] as const)(
      "does not apply effort to the current process when there is %s",
      async (scenario) => {
        const f = await effortHandover();
        const change = () =>
          control(f.owner, f.sessionId, "settings", {
            effort: scenario === "unsupported effort" ? "max" : "high",
          });
        if (scenario === "running") {
          f.runner.state.status = "running";
          await expect(change()).resolves.toMatchObject({ accepted: true, appliesTo: "next-turn" });
          f.runner.state.status = "idle";
        } else if (scenario === "no process") {
          await expect(f.runner.retireIfInactive()).resolves.toBe(true);
          await expect(change()).resolves.toMatchObject({ accepted: true });
          expect(f.launches()).toHaveLength(1);
        } else {
          if (scenario === "compacting") f.runner.state.activity = "compacting";
          if (scenario === "missing initialization") f.runner.state.initialized = false;
          await expect(change()).rejects.toMatchObject({
            result: { accepted: false, controlOutcome: "not-dispatched" },
          });
          expect(f.host.read(f.sessionId).settings).toEqual(f.settings);
        }
        expect(f.controls()).toEqual([]);
      },
    );

    it("keeps the stored effort and retires the process when the native effort ACK is lost", async () => {
      const f = await effortHandover("drop-effort-ack");
      const fireTimeout = deferred<() => void>();
      const setTimer = globalThis.setTimeout;
      const timers = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation((callback, ms, ...args) => {
          const timer = setTimer(callback, ms, ...args);
          if (ms === 30_000)
            fireTimeout.resolve(() => {
              clearTimeout(timer);
              callback(...args);
            });
          return timer;
        });
      const requestId = randomUUID();
      const failure = control(f.owner, f.sessionId, "settings", {
        requestId,
        effort: "high",
      }).catch((error: unknown) => error);
      await expect.poll(f.controls).toHaveLength(1);
      (await fireTimeout.promise)();
      timers.mockRestore();
      expect(await failure).toMatchObject({ message: "Claude control acknowledgement timed out" });
      await expect.poll(() => f.runner.hasWorker).toBe(false);
      expect(f.host.read(f.sessionId).settings).toEqual(f.settings);
      expect(readControlReceipt(f.root, { requestId, deviceId: "browser-device-a" })).toMatchObject(
        { status: "unknown" },
      );

      await start(f.owner, f.sessionId);
      expect(f.launches()[1]!.args).toEqual(expect.arrayContaining(["--effort", "low"]));
      expect(f.controls()).toHaveLength(1);
    });

    it.each(["retired", "restarted"])(
      "stages settings after a completed turn when its worker is %s without restoring it",
      async (lifecycle) => {
        const f = fixture();
        const sends = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
        const created = await create(f.owner);
        await start(f.owner, created.sessionId);
        const recordFile = path.join(f.root, "claude-managed", `${created.sessionId}.json`);
        expect(JSON.parse(readFileSync(recordFile, "utf8")).snapshot.revision).toBeGreaterThan(0);
        let owner = f.owner;
        if (lifecycle === "retired") {
          const runner = sends.mock.contexts[0]!;
          await expect(runner.retireIfInactive()).resolves.toBe(true);
          expect(runner.hasWorker).toBe(false);
        } else {
          await owner.shutdown();
          owner = f.makeOwner();
        }
        const before = f.frames().length;
        const live = await owner.live(created.sessionId, true);
        const hostRevision = new ClaudeHostStateStore(f.root, owner.bootId).read(
          created.sessionId,
        ).revision;
        expect(live.revision).toBeGreaterThan(hostRevision);
        await prepareSettings(owner, created.sessionId);
        const settings = { model: "fixture-model", effort: "high", permissionMode: "plan" };
        expect(await control(owner, created.sessionId, "settings", settings)).toMatchObject({
          accepted: true,
          settings,
        });
        expect(await owner.settingsState(created.sessionId)).toMatchObject({
          selected: settings,
          applicationStatus: "pending",
        });
        expect(f.frames().slice(before)).toEqual([]);
        expect(await owner.live(created.sessionId, true)).toMatchObject({
          status: "idle",
          executionLocation: null,
          sendEnabled: true,
        });
        await start(owner, created.sessionId);
        const launch = f
          .frames()
          .filter((frame) => frame.args)
          .at(-1)!;
        expect(launch.args).toContain(`--resume=${created.sourceSessionId}`);
        for (const [flag, value] of [
          ["--model", "fixture-model"],
          ["--effort", "high"],
          ["--permission-mode", "plan"],
        ])
          expect(launch.args[launch.args.indexOf(flag) + 1]).toBe(value);
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(2);
      },
    );

    it("keeps the initialized session catalog through retirement even when the workspace catalog differs", async () => {
      const f = fixture("2.1.332", 0, "session-model-catalog");
      const send = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
      const created = await create(f.owner);
      const id = created.sessionId;
      const full = "claude-fable-5-2";
      const alias = "fable";
      expect(await prepareSettings(f.owner, id)).toMatchObject({
        models: [{ id: full, resolvedModel: full, efforts: ["high", "max"] }],
      });
      expect(await control(f.owner, id, "settings", { model: alias, effort: "max" })).toMatchObject(
        { accepted: true, settings: { model: full, effort: "max" } },
      );
      await start(f.owner, id);
      expect(await f.owner.settingsState(id)).toMatchObject({
        models: [{ id: alias, resolvedModel: full, efforts: ["high", "max"] }],
      });
      await expect(send.mock.contexts[0]!.retireIfInactive()).resolves.toBe(true);
      const before = f.frames();
      expect(await f.owner.settingsState(id)).toMatchObject({
        models: [{ id: alias, resolvedModel: full, efforts: ["high", "max"] }],
        writable: { model: { available: true }, effort: { available: true } },
      });
      expect(await prepareSettings(f.owner, id)).toMatchObject({
        models: [{ id: alias, resolvedModel: full }],
      });
      for (const model of [full, alias]) {
        expect(await control(f.owner, id, "settings", { model, effort: "max" })).toMatchObject({
          accepted: true,
          settings: { model: alias, effort: "max" },
        });
      }
      await expect(
        control(f.owner, id, "settings", { model: "claude-fable-5-1", effort: "max" }),
      ).rejects.toMatchObject({
        result: { accepted: false, controlOutcome: "not-dispatched", error: "unsupported-model" },
      });
      expect(f.frames()).toEqual(before);
      await start(f.owner, id);
      const launch = f
        .frames()
        .slice(before.length)
        .find((frame) => frame.args);
      expect(launch?.args).toContain(`--resume=${created.sourceSessionId}`);
      expect(
        launch?.args?.slice(launch.args.indexOf("--model"), launch.args.indexOf("--model") + 2),
      ).toEqual(["--model", alias]);
      expect(
        launch?.args?.slice(launch.args.indexOf("--effort"), launch.args.indexOf("--effort") + 2),
      ).toEqual(["--effort", "max"]);
    });

    it("does not overwrite settings changed while an imported session reads the catalog", async () => {
      const f = fixture();
      const id = f.indexNative();
      const ready = deferred<void>();
      const release = deferred<void>();
      const native = ClaudeManagedRunnerProcess.prototype.prepare;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "prepare").mockImplementation(
        async function (this: ClaudeManagedRunnerProcess, executable) {
          const result = await native.call(this, executable);
          if (this.options.catalogOnly === true) {
            ready.resolve();
            await release.promise;
          }
          return result;
        },
      );
      const pending = control(f.owner, id, "settings", { model: "fixture-model" }).catch(
        (error: unknown) => error,
      );
      await Promise.race([
        ready.promise,
        pending.then(() => {
          throw new Error("Settings returned before the catalog was ready");
        }),
      ]);
      const state = new ClaudeHostStateStore(f.root, f.owner.bootId);
      try {
        state.update(id, (state) => {
          state.settings = { permissionMode: "acceptEdits" };
        });
      } finally {
        release.resolve();
      }
      const rejected = await pending;
      expect(rejected).toBeInstanceOf(ClaudeHostControlPreflightError);
      expect((rejected as Error).message).toBe("stale-Claude-revision");
      expect(state.read(id).settings).toEqual({ permissionMode: "acceptEdits" });
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
    });

    it("rejects stale preparation but reads an external session catalogue without restoring it", async () => {
      const states: Array<Record<string, unknown>> = [];
      const f = fixture("2.1.303", 0, "ordinary", (state) => states.push(state));
      const created = await create(f.owner);
      await expect(
        f.owner.request({
          operation: "settings-prepare",
          sessionId: created.sessionId,
          deviceId: "browser-device-a",
          runtimeBootId: "stale-boot",
          expectedRevision: 0,
          experimentalEnabled: true,
        }),
      ).rejects.toThrow("invalid-managed-settings-prepare");
      f.setExternalOwner(created.sourceSessionId);
      expect(await prepareSettings(f.owner, created.sessionId)).toMatchObject({
        available: true,
        models: [{ id: "fixture-model" }],
      });
      expect(f.frames().filter((frame) => frame.args)).toHaveLength(1);
      expect(f.frames().find((frame) => frame.args)!.args).toContain("--no-session-persistence");
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      expect(states.some((state) => state.status === "idle" && state.sendEnabled === true)).toBe(
        false,
      );
      expect(await f.owner.live(created.sessionId, true)).toMatchObject({ status: "idle" });
    });
    it.each([
      { released: false, partial: false },
      { released: true, partial: false },
      { released: false, partial: true },
    ])(
      "forks an occupied native source read-only and runs only the fresh child (released=$released, partial=$partial)",
      async ({ released, partial }) => {
        const f = fixture();
        const source = f.indexNative();
        if (released) {
          await start(f.owner, source);
          await f.owner.request({
            operation: "release",
            sessionId: source,
            requestId: randomUUID(),
            deviceId: "browser-device-a",
            runtimeBootId: f.owner.bootId,
            expectedRevision: (await f.owner.live(source, true)).revision,
          });
        }
        const complete = readFileSync(f.transcript(source), "utf8");
        const cutoff = JSON.parse(complete.trim().split("\n").at(-1)!).uuid;
        if (partial)
          writeFileSync(
            f.transcript(source),
            complete +
              JSON.stringify({
                type: "user",
                uuid: randomUUID(),
                parentUuid: cutoff,
                sessionId: source,
                cwd: f.workspace,
                message: { role: "user", content: "Native turn still running" },
              }) +
              "\n",
          );
        const before = readFileSync(f.transcript(source), "utf8");
        const previousFrames = f.frames().length;
        f.setExternalOwner(source);
        await expect
          .poll(() => f.owner.live(source, true), { timeout: 5000, interval: 100 })
          .toMatchObject({
            sendEnabled: false,
            ownershipReason: "claude-owner-busy",
          });
        expect(f.owner.catalogContinuation(source)).toMatchObject({
          status: "idle",
          executionLocation: "external",
          ownershipReason: "claude-owner-busy",
        });
        const fork = await control(f.owner, source, "fork");
        expect(fork).toMatchObject({ accepted: true, forkSourceSessionId: source });
        expect(fork.sourceSessionId).not.toBe(source);
        expect(f.frames()).toHaveLength(previousFrames);
        expect(readFileSync(f.transcript(source), "utf8")).toBe(before);
        expect(
          JSON.parse(
            readFileSync(path.join(f.root, "claude-managed", `${fork.sessionId}.json`), "utf8"),
          ),
        ).toMatchObject({
          nativeId: fork.sourceSessionId,
          fresh: true,
          released: false,
          forkSourceNativeId: source,
          forkCutoff: cutoff,
        });
        expect(
          await control(f.owner, fork.sessionId, "send", { text: "Continue the child" }),
        ).toMatchObject({ accepted: true });
        await expect
          .poll(async () => (await f.owner.live(fork.sessionId, true)).status)
          .toBe("idle");
        const launches = f
          .frames()
          .slice(previousFrames)
          .filter((frame) => frame.args);
        expect(launches).toHaveLength(1);
        expect(launches[0]!.args).toEqual(
          expect.arrayContaining([
            `--resume=${source}`,
            "--fork-session",
            `--session-id=${fork.sourceSessionId}`,
            `--resume-session-at=${cutoff}`,
          ]),
        );
        expect(readFileSync(f.transcript(source), "utf8")).toBe(before);
        expect(await f.owner.live(source, true)).toMatchObject({
          ownershipReason: "claude-owner-busy",
        });
      },
      10_000,
    );
    it("restores a native session within the original send receipt and replays without resending", async () => {
      const f = fixture();
      const id = f.indexNative();
      await expect(f.owner.request({ operation: "adopt", sessionId: id })).rejects.toThrow(
        "unsupported-Claude-managed-operation:adopt",
      );
      expect(existsSync(path.join(f.root, "claude-managed", `${id}.json`))).toBe(false);
      expect(f.frames()).toEqual([]);
      expect(f.attributionChanged).not.toHaveBeenCalled();
      const request = {
        operation: "send",
        sessionId: id,
        requestId: randomUUID(),
        deviceId: "browser-device-a",
        runtimeBootId: f.owner.bootId,
        expectedRevision: (await f.owner.live(id, true)).revision,
        experimentalEnabled: true,
        text: "Continue automatically",
      };
      expect(await Promise.all([f.owner.request(request), f.owner.request(request)])).toEqual([
        expect.objectContaining({ accepted: true }),
        expect.objectContaining({ accepted: true }),
      ]);
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      expect(await f.owner.request(request)).toMatchObject({ accepted: true });
      expect(f.attributionChanged).toHaveBeenCalledOnce();
      expect(
        JSON.parse(readFileSync(path.join(f.root, "claude-managed", `${id}.json`), "utf8")),
      ).toMatchObject({ nativeId: id, adopted: true, released: false });
      expect(f.frames().find((frame) => frame.args)!.args).toContain(`--resume=${id}`);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      const db = openManagedLedger(f.root)!;
      try {
        expect(
          (
            db
              .prepare("SELECT evidence,request_id FROM managed_commands WHERE session_id=?")
              .all(id) as Array<{ evidence: string; request_id: string }>
          ).map((row) => ({
            operation: JSON.parse(row.evidence).operation,
            request_id: row.request_id,
          })),
        ).toEqual([{ operation: "send", request_id: request.requestId }]);
      } finally {
        db.close();
      }
    });
    it("stages settings for an idle native session without resuming it before the first send", async () => {
      const states: Array<Record<string, unknown>> = [];
      const f = fixture("2.1.286", 0, "ordinary", (state) => states.push(state));
      const id = f.indexNative();
      const originalTranscript = readFileSync(f.transcript(id), "utf8");
      const managedRecord = path.join(f.root, "claude-managed", `${id}.json`);
      expect(await f.owner.capabilities(id, true)).toMatchObject({
        features: {
          settings: { available: true },
          "settings-state": { available: true },
          resources: { available: true },
          attachments: { available: true },
          goal: { available: false },
          "goal-draft": { available: true },
          "goal-set": { available: false },
        },
      });
      expect(await f.owner.capabilities(id, false)).toMatchObject({
        features: { "goal-draft": { available: false } },
      });
      expect(await f.owner.settingsState(id)).toMatchObject({
        current: { model: null },
        models: [],
      });
      expect(f.frames()).toEqual([]);

      expect(await prepareSettings(f.owner, id)).toMatchObject({
        current: { model: null },
        applicationStatus: "pending",
        models: [{ id: "fixture-model" }],
        writable: { model: { available: true }, permissionMode: { available: true } },
      });
      const settings = { model: "fixture-model", effort: "high", permissionMode: "plan" };
      const request = {
        operation: "settings",
        sessionId: id,
        deviceId: "browser-device-a",
        requestId: randomUUID(),
        runtimeBootId: f.owner.bootId,
        expectedRevision: (await f.owner.live(id, true)).revision,
        experimentalEnabled: true,
        ...settings,
      };
      const receipt = await f.owner.request(request);
      expect(receipt).toMatchObject({
        requestId: request.requestId,
        controlOutcome: "accepted",
        completed: true,
        settings,
      });
      expect(states).toEqual([
        expect.objectContaining({
          sessionId: id,
          status: "idle",
          sendEnabled: true,
          revision: Number(request.expectedRevision) + 1,
        }),
      ]);
      expect(await f.owner.request(request)).toEqual(receipt);
      await expect(
        f.owner.request({ ...request, requestId: randomUUID(), permissionMode: "acceptEdits" }),
      ).rejects.toThrow("stale-Claude-revision");
      expect(await f.owner.settingsState(id)).toMatchObject({
        selected: settings,
        current: { model: null },
        applicationStatus: "pending",
      });
      expect(existsSync(managedRecord)).toBe(false);
      expect(readFileSync(f.transcript(id), "utf8")).toBe(originalTranscript);
      const launchesBeforeSend = f.frames().filter((frame) => frame.args);
      expect(launchesBeforeSend).toHaveLength(1);
      expect(launchesBeforeSend[0]!.args).toContain("--no-session-persistence");
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(0);

      expect(
        await control(f.owner, id, "send", { text: "Continue with staged settings" }),
      ).toMatchObject({
        accepted: true,
      });
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      expect(await f.owner.capabilities(id, true)).toMatchObject({
        features: { "goal-draft": { available: false }, "goal-set": { available: true } },
      });
      const launch = f
        .frames()
        .filter((frame) => frame.args)
        .at(-1)!;
      expect(launch.args).toContain(`--resume=${id}`);
      for (const [option, selected] of [
        ["--model", settings.model],
        ["--effort", settings.effort],
        ["--permission-mode", settings.permissionMode],
      ]) {
        expect(launch.args[launch.args.indexOf(option) + 1]).toBe(selected);
      }
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });
    it.each(["indexed", "retired", "restarted"])(
      "stages local controls and resources under an external owner without restoring the %s session",
      async (lifecycle) => {
        const states: Array<Record<string, unknown>> = [];
        const f = fixture("2.1.286", 0, "ordinary", (state) => states.push(state));
        const sends = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
        let owner = f.owner;
        let id: string;
        let nativeId: string;
        if (lifecycle === "indexed") {
          id = f.indexNative();
          nativeId = id;
        } else {
          const created = await create(owner);
          id = created.sessionId;
          nativeId = created.sourceSessionId;
          await start(owner, id);
          if (lifecycle === "retired")
            await expect(sends.mock.contexts[0]!.retireIfInactive()).resolves.toBe(true);
          else {
            await owner.shutdown();
            owner = f.makeOwner();
          }
        }
        const skill = path.join(f.workspace, ".claude", "skills", "fixture-skill");
        mkdirSync(skill, { recursive: true });
        writeFileSync(path.join(skill, "SKILL.md"), "Offline project instruction");
        f.setExternalOwner(nativeId);
        const previousTranscript = readFileSync(f.transcript(nativeId), "utf8");
        const before = f.frames().length;
        // Preparation refreshes ownership; display observations may still cache the prior worker.
        await prepareSettings(owner, id);
        expect(await owner.capabilities(id, true)).toMatchObject({
          features: {
            send: { available: false },
            stop: { available: false },
            approve: { available: false },
            settings: { available: true },
            resources: { available: true },
            attachments: { available: true },
            "goal-draft": { available: true },
            "goal-set": { available: false },
            "goal-resume": { available: false },
          },
        });
        expect(await owner.capabilities(id, false)).toMatchObject({
          features: { settings: { available: false }, "goal-draft": { available: false } },
        });
        expect(await prepareSettings(owner, id)).toMatchObject({
          models: [{ id: "fixture-model" }],
          writable: {
            model: { available: true },
            effort: { available: true },
            permissionMode: { available: true },
          },
        });
        expect(await owner.request({ operation: "resources", sessionId: id })).toMatchObject({
          skills: [{ id: "fixture-skill" }],
        });
        expect(await owner.capabilities(id, true)).toMatchObject({
          commands: [{ name: "fixture-skill" }, { name: "not-installed" }],
        });
        const settings = { model: "fixture-model", effort: "high", permissionMode: "plan" };
        expect(await control(owner, id, "settings", settings)).toMatchObject({
          accepted: true,
          settings,
        });
        expect(states.at(-1)).toMatchObject({
          sendEnabled: false,
          executionLocation: "external",
          settings: { selected: settings, applicationStatus: "pending" },
        });
        expect(await owner.settingsState(id)).toMatchObject({
          selected: settings,
          applicationStatus: "pending",
        });
        expect(
          await control(owner, id, "send", { text: "Not dispatched to the external owner" }),
        ).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: "claude-owner-busy",
        });
        await expect(
          control(owner, id, "goal-set", { goal: { objective: "Do not run" } }),
        ).rejects.toThrow();
        const extra = f.frames().slice(before);
        expect(extra.filter((frame) => frame.type === "user")).toEqual([]);
        const launches = extra.filter((frame) => frame.args);
        expect(launches).toHaveLength(lifecycle === "indexed" ? 1 : 0);
        if (lifecycle === "indexed")
          expect(launches[0]!.args).toContain("--no-session-persistence");
        expect(extra.some((frame) => frame.args?.includes(`--resume=${nativeId}`))).toBe(false);
        expect(readFileSync(f.transcript(nativeId), "utf8")).toBe(previousTranscript);
        if (lifecycle === "indexed")
          expect(existsSync(path.join(f.root, "claude-managed", `${id}.json`))).toBe(false);
      },
    );

    it("keeps external drafts usable while an unrelated receipt remains unknown", async () => {
      const f = fixture();
      const id = f.indexNative();
      f.setExternalOwner(id);
      const unknown = randomUUID();
      claimManagedCommand(f.root, unknown, id, "unconfirmed original send", "browser-device-a", {
        operation: "send",
      });
      dispatchManagedCommand(f.root, unknown);
      expect(await f.owner.capabilities(id, true)).toMatchObject({
        features: {
          settings: { available: true },
          resources: { available: true },
          attachments: { available: true },
          "goal-draft": { available: true },
          send: { available: false },
        },
      });
      expect(await f.owner.settingsState(id)).toMatchObject({
        writable: { permissionMode: { available: true } },
      });
      await expect(prepareSettings(f.owner, id)).resolves.toMatchObject({ available: true });
      await expect(
        f.owner.request({ operation: "resources", sessionId: id }),
      ).resolves.toMatchObject({ available: true });
      expect(f.frames().filter((row) => row.type === "user")).toEqual([]);
    });

    it("reads live usage and resource context from a sparse 1 GiB native transcript", async () => {
      const f = fixture();
      const id = f.indexNative();
      const file = f.transcript(id);
      truncateSync(file, 1024 ** 3);
      f.setExternalOwner(id);
      const appendUsage = (tokens: number) =>
        appendFileSync(
          file,
          "\n" +
            JSON.stringify({
              type: "assistant",
              sessionId: id,
              message: { model: "fixture-model", usage: { input_tokens: tokens } },
            }) +
            "\n",
        );
      appendUsage(123);
      expect(await f.owner.live(id, true)).toMatchObject({
        usage: { available: true, usedTokens: 123 },
      });
      appendUsage(456);
      expect(await f.owner.live(id, true)).toMatchObject({
        usage: { available: true, usedTokens: 456 },
      });
      expect(await f.owner.request({ operation: "context", sessionId: id })).toMatchObject({
        available: true,
        cwd: f.workspace,
      });
      expect(await f.owner.request({ operation: "resources", sessionId: id })).toMatchObject({
        available: true,
      });
      expect(f.frames()).toEqual([]);
    });

    it("rechecks external draft identity after its isolated catalogue read", async () => {
      const f = fixture("2.1.286", 150);
      const id = f.indexNative();
      f.setExternalOwner(id);
      const original = f.owner.sessions.verifiedClaudeReadSource.bind(f.owner.sessions);
      let changed = false;
      const moved = path.join(f.workspace, "other");
      mkdirSync(moved);
      vi.spyOn(f.owner.sessions, "verifiedClaudeReadSource").mockImplementation((sessionId) => ({
        ...original(sessionId),
        ...(changed ? { workspace: moved } : {}),
      }));
      const pending = prepareSettings(f.owner, id).catch((error: unknown) => error);
      await expect
        .poll(() => f.frames().some((frame) => frame.request?.subtype === "initialize"))
        .toBe(true);
      changed = true;
      expect(((await pending) as Error).message).toBe("unverified-session-identity");
      expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
    });

    it.each(["manual", "scheduled", "after restarting the host"])(
      "stages Claude settings for the next %s send without changing the active turn",
      async (admission) => {
        const f = fixture("2.1.286", 0, "stage-next-settings");
        const initial = { model: "fixture-model", effort: "high", permissionMode: "default" };
        const selected = {
          model: "fixture-low-model",
          effort: "low",
          permissionMode: "acceptEdits",
        };
        const { sessionId: id, sourceSessionId: nativeId } = await create(f.owner, initial);
        expect(await control(f.owner, id, "send", { text: "Active turn" })).toMatchObject({
          accepted: true,
        });
        const running = await f.owner.live(id, true);
        expect(running).toMatchObject({ status: "running", sendEnabled: false });
        expect(await f.owner.capabilities(id, true)).toMatchObject({
          features: { settings: { available: true } },
        });
        expect(await f.owner.settingsState(id)).toMatchObject({
          writable: {
            model: { available: true },
            effort: { available: true },
            permissionMode: { available: true },
          },
        });
        const update = { ...selected, requestId: randomUUID(), expectedRevision: running.revision };
        const receipt = await control(f.owner, id, "settings", update);
        expect(receipt).toMatchObject({ accepted: true, completed: true, appliesTo: "next-turn" });
        expect(await control(f.owner, id, "settings", update)).toEqual(receipt);
        await expect(
          control(f.owner, id, "settings", { ...update, requestId: randomUUID() }),
        ).rejects.toThrow("stale-Claude-revision");
        expect(await f.owner.live(id, true)).toMatchObject({
          turnId: running.turnId,
          status: "running",
          settings: { current: initial, selected, applicationStatus: "pending" },
        });
        const before = f.frames();
        expect(before.filter((frame) => frame.args)).toHaveLength(1);
        expect(before.filter((frame) => frame.type === "control_request")).toMatchObject([
          { request: { subtype: "initialize" } },
        ]);
        if (admission === "scheduled")
          await control(f.owner, id, "queue-add", { text: "Queued turn" });
        f.releaseResult();
        await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
        expect(await f.owner.settingsState(id)).toMatchObject({
          current: initial,
          selected,
          applicationStatus: "pending",
        });
        let owner = f.owner;
        if (admission === "after restarting the host") {
          await owner.shutdown();
          owner = f.makeOwner();
          expect(await owner.settingsState(id)).toMatchObject({
            current: initial,
            selected,
            applicationStatus: "pending",
          });
        }
        const nextTurn =
          admission === "scheduled"
            ? await dispatch(owner, await prepare(owner, id))
            : await control(owner, id, "send", { text: "Next turn" });
        expect(nextTurn).toMatchObject({ accepted: true });
        await expect.poll(async () => (await owner.live(id, true)).status).toBe("idle");
        const launches = f.frames().filter((frame) => frame.args);
        expect(launches).toHaveLength(2);
        expect(launches[1]?.args).toEqual(
          expect.arrayContaining([
            `--resume=${nativeId}`,
            "--model",
            selected.model,
            "--effort",
            selected.effort,
            "--permission-mode",
            selected.permissionMode,
          ]),
        );
        expect(await owner.settingsState(id)).toMatchObject({
          selected,
          applicationStatus: "confirmed",
        });
        expect(
          f
            .frames()
            .filter((frame) => frame.type === "user")
            .map((frame) => frame.session_id),
        ).toEqual([nativeId, nativeId]);
      },
    );

    it("returns the native revision at commit when it advances during settings verification", async () => {
      const f = fixture("2.1.333", 0, "stage-next-settings");
      const { sessionId: id } = await create(f.owner, { model: "fixture-model" });
      const send = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
      expect(await control(f.owner, id, "send", { text: "Active turn" })).toMatchObject({
        accepted: true,
      });
      const runner = send.mock.contexts[0] as ClaudeManagedRunnerProcess;
      const before = await f.owner.live(id, true);
      const revision = runner.snapshot().revision;
      const discovery = vi
        .spyOn(ClaudeStartupDiscovery.prototype, "read")
        .mockImplementationOnce(async () => {
          runner.state.frame({ type: "system", subtype: "status", status: null });
          return { ...runner.optionsSnapshot, autoPermissionAvailable: true };
        });
      const receipt = await control(f.owner, id, "settings", { permissionMode: "auto" });
      expect(discovery).toHaveBeenCalledOnce();
      expect(runner.snapshot().revision).toBeGreaterThan(revision);
      const after = await f.owner.live(id, true);
      expect(after).toMatchObject({ status: "running", turnId: before.turnId });
      expect(receipt).toMatchObject({
        appliesTo: "next-turn",
        revision: after.revision,
        settings: { permissionMode: "auto" },
      });
    });

    it.skipIf(process.platform !== "darwin")(
      "keeps running settings unavailable when the worker can start its own turns",
      async () => {
        const f = fixture("2.1.322", 0, "stage-next-settings", undefined, true);
        const { sessionId: id } = await create(f.owner, { model: "fixture-model" });
        expect(await control(f.owner, id, "send", { text: "Active turn" })).toMatchObject({
          accepted: true,
        });
        expect(await f.owner.capabilities(id, true)).toMatchObject({
          features: { settings: { available: false } },
        });
        await expect(control(f.owner, id, "settings", { effort: "low" })).rejects.toThrow(
          "session-busy",
        );
        expect(await f.owner.settingsState(id)).toMatchObject({
          selected: { model: "fixture-model", effort: null },
        });
        expect(f.frames().filter((frame) => frame.args)).toHaveLength(1);
      },
    );

    it("creates under the real browser device, persists selections without a user frame, and rejects malformed identities", async () => {
      const f = fixture();
      const requestId = randomUUID();
      const created = await create(f.owner, {
        requestId,
        model: "fixture-model",
        effort: "high",
        permissionMode: "plan",
      });
      expect(f.frames()).toEqual([]);
      expect((await f.owner.live(created.sessionId, true)).settings).toMatchObject({
        selected: { model: "fixture-model", effort: "high", permissionMode: "plan" },
        current: { model: null },
        applicationStatus: "pending",
      });
      await prepareSettings(f.owner, created.sessionId);
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        selected: { model: "fixture-model", effort: "high", permissionMode: "plan" },
        current: { model: null },
        models: [{ id: "fixture-model" }],
        applicationStatus: "pending",
      });
      expect(f.frames().some((frame) => frame.type === "user")).toBe(false);
      const db = openManagedLedger(f.root)!;
      try {
        expect(
          db.prepare("SELECT device_id FROM managed_commands WHERE request_id=?").get(requestId),
        ).toEqual({ device_id: "browser-device-a" });
        expect(db.prepare("SELECT COUNT(*) AS count FROM managed_sessions").get()).toEqual({
          count: 0,
        });
      } finally {
        db.close();
      }
      await expect(create(f.owner, { deviceId: "bad/device" })).rejects.toThrow(
        "invalid-managed-create",
      );
      await expect(create(f.owner, { requestId, deviceId: "browser-device-b" })).rejects.toThrow(
        "request-id-reused-with-different-input",
      );
    });

    it("applies settings only after native ACK and resets by preparing a process with no override flags", async () => {
      const f = fixture();
      const created = await create(f.owner);
      await start(f.owner, created.sessionId);
      await control(f.owner, created.sessionId, "settings", {
        model: "fixture-model",
        effort: "high",
        permissionMode: "plan",
        publicInputHash: "a".repeat(64),
      });
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        current: { model: "fixture-model", effort: "high", permissionMode: "plan" },
        applicationStatus: "confirmed",
        writable: { restoreDefaults: { available: true } },
      });
      await control(f.owner, created.sessionId, "settings", { resetDefaults: true });
      const lastArgs = f
        .frames()
        .filter((frame) => frame.args)
        .at(-1)!.args as string[];
      expect(lastArgs).not.toContain("--model");
      expect(lastArgs).not.toContain("--effort");
      expect(lastArgs).not.toContain("--permission-mode");
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        current: { effort: null, permissionMode: null },
        selected: { model: null, effort: null, permissionMode: null },
        applicationStatus: "confirmed",
      });
    });

    it("does not adopt or schedule a continuation after the terminal refuses remote exit", async () => {
      const f = handoverFixture();
      f.registerForeground();
      f.bridge.requestTerminalExit.mockImplementationOnce(
        async (_source, _requestId, _deviceId, _commandId, dispatched) => {
          dispatched();
          return { controlOutcome: "not-dispatched" };
        },
      );
      const request = {
        operation: "handover-terminal",
        deviceId: "paired-browser",
        requestId: randomUUID(),
        expectedRevision: f.terminal.revision,
        turnId: f.terminal.turnId,
        confirmed: true,
      };
      const result = await f.take(request);
      expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(await f.take(request)).toEqual(result);
      expect(f.bridge.requestTerminalExit).toHaveBeenCalledOnce();
      expect(f.bridge.confirmRemoteTerminalExit).not.toHaveBeenCalled();
      expect(f.owner.managedWorkspace(f.id)).toBeNull();
      expect(f.frames()).toEqual([]);
    });

    it.each(["send", "explicit", "pending report"] as const)(
      "admits later sends after refused terminal exit and %s takeover",
      async (takeover) => {
        const completions = new Map<string, () => void>();
        const f = handoverFixture("inherited-plan", "plan", undefined, (live) => {
          if (live.status === "idle" && typeof live.turnId === "string")
            completions.get(live.turnId)?.();
        });
        await f.owner.shutdown();
        const { id, bridge, source, terminal } = f;
        terminal.revision = takeover === "send" ? 8 : 440;
        source.revision = terminal.revision + 1;
        if (takeover !== "pending report") source.reports = [];
        const leadOwner = () => "lead-owner";
        const owner = f.makeOwner(undefined, {
          source: bridge.terminalHandoverSource,
          reportOwner: leadOwner,
          finish: bridge.finishTerminalHandover,
        });
        const take = (request: Record<string, unknown>) =>
          owner.adoptTerminal(
            {
              sessionId: id,
              runtimeBootId: owner.bootId,
              experimentalEnabled: true,
              ...request,
            },
            bridge,
            leadOwner,
          );
        f.registerForeground();
        bridge.requestTerminalExit.mockImplementationOnce(
          async (_source, _requestId, _deviceId, _commandId, dispatched) => {
            dispatched();
            return { controlOutcome: "not-dispatched" };
          },
        );
        await expect(
          take({ ...f.remoteRequest(), deviceId: "browser-device-a" }),
        ).resolves.toMatchObject({
          controlOutcome: "not-dispatched",
          reason: "claude-terminal-exit-refused",
        });
        expect(owner.managedWorkspace(id)).toBeNull();

        f.setExternalOwner(null);
        source.reason = null;
        if (takeover === "explicit") {
          await expect(
            take({
              operation: "adopt-terminal",
              deviceId: "desktop-local",
              requestId: randomUUID(),
              expectedRevision: (await owner.live(id, true)).revision,
            }),
          ).resolves.toMatchObject({ accepted: true });
        } else if (takeover === "pending report") {
          registerScheduleReportLead(owner, id, leadOwner());
          await expect(owner.adoptExitedTerminal(id, bridge, leadOwner, () => true)).resolves.toBe(
            true,
          );
          const permit = await prepare(owner, id);
          const reportEnded = Promise.withResolvers<void>();
          completions.set(permit.requestId, reportEnded.resolve);
          await expect(dispatch(owner, permit)).resolves.toMatchObject({ accepted: true });
          await reportEnded.promise;
        }

        const old = await owner.live(id, true);
        const send = async (text: string, expectedRevision: unknown) => {
          const requestId = randomUUID();
          const completion = Promise.withResolvers<void>();
          completions.set(requestId, completion.resolve);
          const input = {
            operation: "send",
            sessionId: id,
            deviceId: "paired-browser",
            requestId,
            runtimeBootId: owner.bootId,
            expectedRevision,
            experimentalEnabled: true,
            text,
          };
          const result = await owner.request(input);
          expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
          await completion.promise;
          await expect(owner.request(input)).resolves.toEqual(result);
          expect(
            f.frames().filter(({ type, uuid }) => type === "user" && uuid === requestId),
          ).toHaveLength(1);
        };
        await send("First personal input after takeover", old.revision);
        const managed = await owner.live(id, true);
        expect(managed).toMatchObject({ sendAdmissionVersion: 1, executionMode: "claude-managed" });
        if (takeover === "send") {
          expect(Number(managed.revision)).toBeLessThan(terminal.revision);
          await expect(
            control(owner, id, "send", {
              expectedRevision: terminal.revision,
              text: "Do not use the old terminal view",
            }),
          ).resolves.toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
          expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(1);
        }
        await send("Second personal input after takeover", managed.revision);
        if (takeover === "send") {
          const current = await owner.live(id, true);
          expect(Number(current.revision)).toBeGreaterThan(terminal.revision);
          await expect(
            control(owner, id, "send", {
              expectedRevision: terminal.revision,
              text: "Do not dispatch the old terminal view after the managed clock has passed it",
            }),
          ).resolves.toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: "binding-changed",
          });
          expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(2);
        }
        await expect(
          control(owner, id, "send", {
            expectedRevision: managed.revision,
            text: "Do not dispatch a stale view across another device's turn",
          }),
        ).resolves.toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: "turn-interleaved",
        });
        expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(
          takeover === "pending report" ? 3 : 2,
        );
      },
    );

    it.each(["startup-permission-mismatch", "startup-ack-permission-mismatch"])(
      "does not dispatch the first adopted turn if Claude reports a different permission mode (%s)",
      async (mode) => {
        const f = handoverFixture(mode);
        const live = await f.owner.live(f.id, true);
        await expect(
          f.take({
            operation: "adopt-terminal",
            deviceId: "desktop-local",
            requestId: randomUUID(),
            expectedRevision: live.revision,
          }),
        ).resolves.toMatchObject({ accepted: true });
        const sent = await control(f.owner, f.id, "send", { text: "Preserve plan permission" });
        expect(sent).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: "claude-terminal-handover-permission-unconfirmed",
        });
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      },
    );

    it.each([
      "report during verification",
      "report during exit",
      "other device pause",
      "settings",
      "authorization",
      "ledger write failure",
      "exit failure",
    ])("checks concurrent activity during native default restoration (%s)", async (change) => {
      const turnId = randomUUID();
      const finished = deferred<void>();
      const publications: Record<string, unknown>[] = [];
      const f = handoverFixture("inherited-plan", "plan", undefined, (live) => {
        publications.push(live);
        if (live.status === "idle" && live.turnId === turnId) finished.resolve();
      });
      const initial = await f.owner.live(f.id, true);
      expect(
        await f.take({
          operation: "adopt-terminal",
          deviceId: "desktop-local",
          requestId: randomUUID(),
          expectedRevision: initial.revision,
        }),
      ).toMatchObject({ accepted: true });
      let runner: ClaudeManagedRunnerProcess | undefined;
      const send = ClaudeManagedRunnerProcess.prototype.send;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(function (
        this: ClaudeManagedRunnerProcess,
        ...args
      ) {
        runner = this;
        return send.apply(this, args);
      });
      expect(
        await control(f.owner, f.id, "send", {
          requestId: turnId,
          text: "Finish the opening turn",
        }),
      ).toMatchObject({
        accepted: true,
      });
      await finished.promise;
      expect(runner?.hasWorker).toBe(true);
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      const otherDevice = "other-device";
      if (change === "other device pause")
        await control(f.owner, f.id, "queue-add", { deviceId: otherDevice, text: "Device B task" });
      const beforeRevision = Number((await f.owner.live(f.id, true)).revision);
      const before = host.read(f.id);
      expect(before.settings.model).toBe("fixture-model");

      const entered = deferred<void>();
      const release = deferred<void>();
      const wait = async () => {
        entered.resolve();
        await release.promise;
      };
      if (change === "report during verification") {
        const verifyEmpty = ClaudeDurableJobs.prototype.verifyEmpty;
        vi.spyOn(ClaudeDurableJobs.prototype, "verifyEmpty").mockImplementationOnce(
          async function (this: ClaudeDurableJobs) {
            await wait();
            return verifyEmpty.call(this);
          },
        );
      } else {
        const shutdown = runner!.shutdown.bind(runner);
        vi.spyOn(runner!, "shutdown").mockImplementationOnce(async () => {
          await wait();
          if (change === "exit failure") throw new Error("Claude process cleanup unconfirmed");
          await shutdown();
        });
      }
      const resetRequestId = randomUUID();
      const resetting = control(f.owner, f.id, "settings", {
        resetDefaults: true,
        requestId: resetRequestId,
      });
      const reportId = randomUUID();
      let pausing: Promise<unknown> | undefined;
      const keepsReport = change.startsWith("report") || change === "other device pause";
      try {
        await Promise.race([
          entered.promise,
          resetting.then(() => {
            throw new Error("Settings reset finished before the retirement barrier");
          }),
        ]);
        publications.length = 0;
        if (change === "settings")
          host.update(f.id, (state) => {
            state.settings.effort = "low";
          });
        if (change === "authorization")
          await f.owner.request({ operation: "schedule-invalidate", deviceId: "browser-device-a" });
        if (change === "ledger write failure")
          vi.spyOn(ClaudeHostStateStore.prototype, "command").mockImplementationOnce(() => {
            throw new Error("fixture settings ledger write failed");
          });
        if (keepsReport) {
          f.owner.queueReport(f.id, "lead-owner", "A concurrent Worker report", reportId);
          // Invalidating a different device is independent of the requesting device.
          await f.owner.request({ operation: "schedule-invalidate", deviceId: otherDevice });
        }
        if (change === "other device pause") {
          // The session permit is invalidated synchronously while the pause itself waits behind A.
          pausing = f.owner.request({
            operation: "schedule-pause",
            sessionId: f.id,
            deviceId: otherDevice,
            requestId: randomUUID(),
            runtimeBootId: f.owner.bootId,
            reason: "authorization-revoked",
          });
        }
      } finally {
        release.resolve();
      }

      if (keepsReport) {
        await pausing;
        const receipt = await resetting;
        expect(receipt).toMatchObject({ accepted: true, completed: true });
        expect(receipt).not.toHaveProperty("revision");
        const after = host.read(f.id);
        expect(after.settings.model).toBeUndefined();
        expect(
          after.work.filter(({ workerReportIds }) => workerReportIds?.includes(reportId)),
        ).toEqual([expect.objectContaining({ status: "pending" })]);
        if (pausing)
          expect(after).toMatchObject({
            paused: true,
            work: expect.arrayContaining([
              expect.objectContaining({ deviceId: otherDevice, status: "pending" }),
            ]),
          });
        expect(publications).toHaveLength(1);
      } else {
        await expect(resetting).rejects.toMatchObject({
          message:
            change === "settings"
              ? "stale-Claude-revision"
              : change === "authorization"
                ? "authorization-changed"
                : change === "ledger write failure"
                  ? "fixture settings ledger write failed"
                  : "Claude process cleanup unconfirmed",
          result: {
            accepted: false,
            controlOutcome: "not-dispatched",
            ...(change === "authorization" && { reason: "authorization-changed" }),
          },
        });
        expect(
          readControlReceipt(f.root, { requestId: resetRequestId, deviceId: "browser-device-a" }),
        ).toMatchObject({
          status: "not-dispatched",
          operation: "settings",
          sessionId: f.id,
          requestId: resetRequestId,
        });
        expect(host.read(f.id).settings).toEqual(
          change === "settings" ? { ...before.settings, effort: "low" } : before.settings,
        );
        if (change !== "exit failure") {
          const current = await f.owner.live(f.id, true);
          expect(publications).toEqual([
            expect.objectContaining({ revision: current.revision, executionLocation: null }),
          ]);
          expect(Number(current.revision)).toBeGreaterThan(beforeRevision);
        } else expect(publications).toEqual([]);
      }
      expect(runner?.hasWorker).toBe(change === "exit failure");
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).toEqual([turnId]);
    });

    it("applies effort to a resolved inherited model without selecting model or permissions", async () => {
      const f = fixture("2.1.286", 0, "model-alias");
      const created = await create(f.owner);
      await start(f.owner, created.sessionId);
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        current: { model: "fixture-actual-model", permissionMode: "plan" },
        selected: { model: null, permissionMode: null },
        models: [{ id: "fixture-alias", resolvedModel: "fixture-actual-model" }],
      });
      await control(f.owner, created.sessionId, "settings", { effort: "high" });
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        current: { model: "fixture-actual-model", effort: "high", permissionMode: "plan" },
        selected: { model: null, effort: "high", permissionMode: null },
      });
      expect(f.frames().filter((frame) => frame.request?.subtype === "set_model")).toEqual([]);
      expect(
        f.frames().filter((frame) => frame.request?.subtype === "set_permission_mode"),
      ).toEqual([]);
    });

    it.each(["fixture-actual-model", "FIXTURE-ALIAS", "Fixture-Actual-Model"])(
      "takes /model %s as the listed alias it names",
      async (typed) => {
        const f = fixture("2.1.286", 0, "model-alias");
        const created = await create(f.owner);
        await start(f.owner, created.sessionId);
        await control(f.owner, created.sessionId, "settings", { model: typed });
        expect(
          f
            .frames()
            .filter((frame) => frame.request?.subtype === "set_model")
            .map((frame) => frame.request.model),
        ).toEqual(["fixture-alias"]);
        expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
          selected: { model: "fixture-alias" },
          applicationStatus: "confirmed",
        });
        expect(
          new ClaudeHostStateStore(f.root, f.owner.bootId).read(created.sessionId).settings,
        ).toEqual({ model: "fixture-alias" });
      },
    );

    it("still restores defaults when the request also names an unlisted model", async () => {
      const f = fixture();
      const created = await create(f.owner, { model: "fixture-model", effort: "high" });
      const reset = await control(f.owner, created.sessionId, "settings", {
        resetDefaults: true,
        model: "no-such-model",
      });
      expect(reset).not.toHaveProperty("revision");
      expect(
        new ClaudeHostStateStore(f.root, f.owner.bootId).read(created.sessionId).settings,
      ).toEqual({});
    });

    it.each([
      ["a model Claude Code does not list", { model: "no-such-model" }, "unsupported-model"],
      [
        "an effort the model does not support",
        { model: "fixture-low-model", effort: "high" },
        "unsupported-effort",
      ],
      ["an effort level that does not exist", { effort: "turbo" }, "unsupported-effort"],
    ])("names %s in the receipt and changes nothing", async (_case, fields, reason) => {
      const f = fixture("2.1.286", 0, "effort-models");
      const created = await create(f.owner, { model: "fixture-model" });
      const before = new ClaudeHostStateStore(f.root, f.owner.bootId).read(
        created.sessionId,
      ).settings;
      const error = await control(f.owner, created.sessionId, "settings", fields).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ClaudeHostControlPreflightError);
      expect((error as ClaudeHostControlPreflightError).result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: reason,
      });
      expect(
        f
          .frames()
          .filter((frame) =>
            ["set_model", "apply_flag_settings"].includes(String(frame.request?.subtype)),
          ),
      ).toEqual([]);
      expect(
        new ClaudeHostStateStore(f.root, f.owner.bootId).read(created.sessionId).settings,
      ).toEqual(before);
    });

    it("clears only the effort selection when switching to a model with incompatible effort", async () => {
      const f = fixture("2.1.286", 0, "effort-models");
      const created = await create(f.owner, {
        model: "fixture-model",
        effort: "high",
        permissionMode: "plan",
      });
      await start(f.owner, created.sessionId);
      await control(f.owner, created.sessionId, "settings", {
        model: "fixture-low-model",
        effort: null,
      });
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        current: { model: "fixture-low-model", effort: null, permissionMode: "plan" },
        selected: { model: "fixture-low-model", effort: null, permissionMode: "plan" },
      });
      expect(
        new ClaudeHostStateStore(f.root, f.owner.bootId).read(created.sessionId).settings,
      ).toEqual({
        model: "fixture-low-model",
        permissionMode: "plan",
      });
      const controls = f.frames().filter((frame) => frame.type === "control_request");
      expect(controls.map((frame) => frame.request.subtype)).toEqual(["initialize", "initialize"]);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      await f.owner.shutdown();
      const restored = f.makeOwner();
      await start(restored, created.sessionId);
      const args = f
        .frames()
        .filter((frame) => frame.args)
        .at(-1)!.args as string[];
      expect(args).not.toContain("--effort");
      expect(args[args.indexOf("--model") + 1]).toBe("fixture-low-model");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");
    });

    it("blocks clearing effort when the replacement runner initialization is unconfirmed", async () => {
      const f = fixture("2.1.286", 0, "reset-init-failure");
      const created = await create(f.owner, {
        model: "fixture-model",
        effort: "high",
        permissionMode: "plan",
      });
      await start(f.owner, created.sessionId);
      const requestId = randomUUID();
      await expect(
        control(f.owner, created.sessionId, "settings", {
          requestId,
          effort: null,
        }),
      ).rejects.toThrow();
      expect(await f.owner.live(created.sessionId, true)).toMatchObject({
        status: "outcome-unknown",
        settings: { applicationStatus: "pending" },
      });
      expect(
        new ClaudeHostStateStore(f.root, f.owner.bootId).read(created.sessionId).settings,
      ).toEqual({
        model: "fixture-model",
        effort: "high",
        permissionMode: "plan",
      });
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });

    it("keeps native inherited permission separate from selection when only the model changes", async () => {
      const f = fixture("2.1.286", 0, "inherited-plan");
      const created = await create(f.owner);
      await start(f.owner, created.sessionId);
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        current: { permissionMode: "plan" },
        selected: { permissionMode: null },
        defaults: { permissionMode: null },
        applicationStatus: "confirmed",
      });
      await control(f.owner, created.sessionId, "settings", { model: "fixture-model" });
      expect(await f.owner.settingsState(created.sessionId)).toMatchObject({
        current: { model: "fixture-model", permissionMode: "plan" },
        selected: { model: "fixture-model", permissionMode: null },
      });
      expect(
        f.frames().filter((frame) => frame.request?.subtype === "set_permission_mode"),
      ).toEqual([]);
      await control(f.owner, created.sessionId, "settings", { permissionMode: "acceptEdits" });
      const before = f
        .frames()
        .filter((frame) => frame.request?.subtype === "set_permission_mode").length;
      await control(f.owner, created.sessionId, "settings", { effort: "high" });
      expect(
        f.frames().filter((frame) => frame.request?.subtype === "set_permission_mode"),
      ).toHaveLength(before);
    });

    it.each(["startup-permission-mismatch", "startup-ack-permission-mismatch"])(
      "keeps a first message unsent when Claude reports a different startup permission (%s)",
      async (mode) => {
        const f = fixture("2.1.332", 0, mode);
        const { sessionId: id } = await create(f.owner, { permissionMode: "plan" });
        const requestId = randomUUID();
        const sent = await control(f.owner, id, "send", { requestId, text: "Keep this draft" });
        expect(sent).toMatchObject({
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          error: "create-permission-unconfirmed",
        });
        expect(f.frames().find((frame) => frame.args)?.args).toEqual(
          expect.arrayContaining(["--permission-mode", "plan"]),
        );
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
        expect(
          readControlReceipt(f.root, { requestId, deviceId: "browser-device-a" }),
        ).toMatchObject({
          status: "not-dispatched",
          ack: sent,
        });
      },
    );

    it("queues a Worker task once when the running Claude turn ends after its snapshot", async () => {
      const firstTurnId = randomUUID();
      const firstFinished = deferred<void>();
      const queuedFinished = deferred<void>();
      let queuedTurnId: string | undefined;
      const f = fixture("2.1.286", 0, "queue-append", (live) => {
        if (live.status !== "idle") return;
        if (live.turnId === firstTurnId) firstFinished.resolve();
        if (queuedTurnId && live.turnId === queuedTurnId) queuedFinished.resolve();
      });
      const { sessionId } = await create(f.owner);
      const { lead, authority, nativeControl, brief } = await workerReviewFixture(f, sessionId);
      await control(f.owner, sessionId, "send", { requestId: firstTurnId, text: "First turn" });
      await f.waitForResultGate(firstTurnId);
      const running = await f.owner.live(sessionId, true);
      expect(running.status).toBe("running");
      expect(running.queueAppendScope).toMatch(/^[a-f0-9]{64}$/);

      nativeControl.mockImplementationOnce(async (request) => {
        expect(request).toMatchObject({
          operation: "queue-add",
          expectedRevision: running.revision,
        });
        f.releaseResult(firstTurnId);
        await firstFinished.promise;
        const idle = await f.owner.live(sessionId, true);
        expect(Number(idle.revision)).toBeGreaterThan(Number(running.revision));
        expect(idle.queueAppendScope).toBe(running.queueAppendScope);
        return f.owner.request(claudeWorkerControlInput(request));
      });

      const response = await authority.call(lead, "worker_send", {
        worker: brief.reviewer,
        text: "Worker follow-up",
      });
      expect(JSON.parse(response.text), response.text).toMatchObject({
        accepted: true,
        operation: "queue-add",
      });
      expect(nativeControl).toHaveBeenCalledTimes(1);
      const [request] = nativeControl.mock.calls[0]!;
      const readQueue = () => new ClaudeHostStateStore(f.root, f.owner.bootId).read(sessionId).work;
      expect(readQueue()).toMatchObject([
        { originRequestId: request.requestId, status: "pending" },
      ]);
      await f.owner.request(claudeWorkerControlInput(request));
      expect(readQueue()).toHaveLength(1);
      const permit = await prepare(f.owner, sessionId);
      queuedTurnId = permit.requestId;
      expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true });
      await f.waitForResultGate(permit.requestId);
      f.releaseResult(permit.requestId);
      await queuedFinished.promise;
      expect((await next(f.owner, sessionId)).next).toBeNull();
      expect(
        f
          .frames()
          .filter(({ type }) => type === "user")
          .map(({ uuid }) => uuid),
      ).toEqual([firstTurnId, permit.requestId]);
    });

    it.each([
      [undefined, "workspace", "stale-Claude-revision"],
      ["unregistered-owner-reason", "workspace", "stale-Claude-revision"],
      ["claude-owner-busy", "workspace", "claude-owner-busy"],
      ["claude-owner-check-unavailable", "workspace", "claude-owner-check-unavailable"],
      ["control-outcome-unconfirmed", "workspace", "control-outcome-unconfirmed"],
      ["claude-owner-busy", "other-workspace", "workspace-not-allowed"],
    ] as const)(
      "refuses a managed Worker queue-add without the original queue scope (reason %s, workspace %s)",
      async (reason, workspaceId, expectedReason) => {
        const f = fixture("2.1.286", 0, "queue-append");
        const { sessionId } = await create(f.owner);
        const { lead, authority, nativeControl, brief } = await workerReviewFixture(f, sessionId);
        const firstTurnId = randomUUID();
        await control(f.owner, sessionId, "send", { requestId: firstTurnId, text: "First turn" });
        await f.waitForResultGate(firstTurnId);
        const live = f.owner.live.bind(f.owner);
        expect(await live(sessionId, true)).toMatchObject({ status: "running" });
        vi.spyOn(f.owner, "live").mockImplementation(async (...args) => ({
          ...(await live(...args)),
          queueAppendScope: null,
          sendEnabled: false,
          reason,
          workspaceId,
        }));
        const diagnostics = startLocalRuntimeDiagnostics(f.root);
        const response = await authority
          .call(lead, "worker_send", { worker: brief.reviewer, text: "Keep out of the queue" })
          .finally(() => diagnostics.close());
        const result = JSON.parse(response.text);
        expect(result, JSON.stringify(result)).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: expectedReason,
        });
        if (workspaceId === "workspace") {
          expect(result.requestId).toEqual(expect.any(String));
          const receipt = await authority.call(lead, "worker_read", {
            worker: brief.reviewer,
            requestId: result.requestId,
          });
          expect(JSON.parse(receipt.text), receipt.text).toMatchObject({
            worker: brief.reviewer,
            receipt: { requestId: result.requestId, controlOutcome: "not-dispatched" },
          });
          const trace = readFileSync(localRuntimeTracePaths(f.root)[0]!, "utf8");
          expect(trace).toContain('"check":"queue-scope-unavailable"');
          expect(trace).not.toContain(result.requestId);
        } else {
          expect(result).not.toHaveProperty("requestId");
        }
        expect(nativeControl).not.toHaveBeenCalled();
        expect(new ClaudeHostStateStore(f.root, f.owner.bootId).read(sessionId).work).toEqual([]);
      },
    );

    it.each(["pause", "remove"] as const)(
      "refuses scoped Worker queue-add if the Lead takes action to %s before admission",
      async (action) => {
        const f = fixture("2.1.286", 0, "queue-append");
        const { sessionId } = await create(f.owner);
        const { lead, authority, nativeControl, brief } = await workerReviewFixture(f, sessionId);
        const firstTurnId = randomUUID();
        await control(f.owner, sessionId, "send", { requestId: firstTurnId, text: "First turn" });
        await f.waitForResultGate(firstTurnId);
        const running = await f.owner.live(sessionId, true);
        expect(running.queueAppendScope).toMatch(/^[a-f0-9]{64}$/);
        nativeControl.mockImplementationOnce((request) => {
          expect(request.expectedQueueAppendScope).toBe(running.queueAppendScope);
          if (action === "pause") authority.pause(lead);
          else authority.removeWorker(lead, sessionId);
          return f.owner.request(claudeWorkerControlInput(request));
        });
        const result = JSON.parse(
          (
            await authority.call(lead, "worker_send", {
              worker: brief.reviewer,
              text: "Keep out of the queue",
            })
          ).text,
        );
        expect(result, JSON.stringify(result)).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "delegation-paused",
        });
        expect(nativeControl).toHaveBeenCalledTimes(1);
        expect(new ClaudeHostStateStore(f.root, f.owner.bootId).read(sessionId).work).toEqual([]);
        expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(1);
      },
    );

    it.each(["published", "publication failed"] as const)(
      "keeps a later queued turn claimed until its user row is published: %s",
      async (publication) => {
        const firstTurnId = randomUUID();
        const firstFinished = deferred<void>();
        const f = fixture("2.1.286", 0, "queue-append-late-history", (live) => {
          if (live.status === "idle" && live.turnId === firstTurnId) firstFinished.resolve();
        });
        const { sessionId, sourceSessionId } = await create(f.owner);
        await control(f.owner, sessionId, "send", { requestId: firstTurnId, text: "First turn" });
        await f.waitForResultGate(firstTurnId);
        const content = "Next queued message";
        await control(f.owner, sessionId, "queue-add", { text: content });
        f.releaseResult(firstTurnId);
        await firstFinished.promise;

        const permit = await prepare(f.owner, sessionId);
        const readHistory = () => f.owner.events(sessionId, null, 20, false);
        const canonical = {
          id: permit.requestId,
          kind: "user-message" as const,
          timestamp: new Date().toISOString(),
          content,
          tool_name: null,
          tool_status: null,
          duration_ms: null,
          attachment_count: 0,
          truncated: false,
        };
        const first = { ...canonical, id: firstTurnId, content: "First turn" };
        const firstPage = { events: [first], next_cursor: null, warnings: [] };
        f.nativeEvents.mockResolvedValue(firstPage);
        expect(await readHistory()).toEqual(firstPage);
        const beforeStdin = deferred<void>();
        const allowStdin = deferred<void>();
        const writeStdin = claudeSendTrace.writeClaudeStdin;
        vi.spyOn(claudeSendTrace, "writeClaudeStdin").mockImplementation(async (...args) => {
          const [, data, user] = args;
          if (user && JSON.parse(data.toString()).uuid === permit.requestId) {
            beforeStdin.resolve();
            await allowStdin.promise;
          }
          return writeStdin(...args);
        });
        const queue = () => f.owner.request({ operation: "queue-list", sessionId });
        const itemId = permit.itemId;
        f.conversationPublished.mockClear();
        if (publication === "publication failed")
          f.conversationPublished.mockImplementation((_id, type, payload) => {
            if (type === "item-upsert" && payload.id === permit.requestId)
              throw new Error("Synthetic publication failure");
          });
        let unpublishedVersion: string | null = null;
        const originalTranscript = readFileSync(f.transcript(sourceSessionId), "utf8");
        const sending = dispatch(f.owner, permit);
        try {
          await Promise.race([
            beforeStdin.promise,
            sending.then(() => {
              throw new Error("Dispatch finished before the stdin gate");
            }),
          ]);
          const recentPage = { events: [], next_cursor: "older", warnings: [] };
          f.nativeEvents.mockResolvedValue(recentPage);
          expect(await readHistory()).toEqual(recentPage);
          unpublishedVersion = await f.owner.historyVersion(sessionId);
          expect(unpublishedVersion).toEqual(expect.any(String));
          // The public route is serialized with dispatch. Inspect the same projection while
          // stdin is held, and read the public route again after the dispatch can finish.
          const hostState = new ClaudeHostStateStore(f.root, f.owner.bootId).read(sessionId);
          expect(hostState.work).toContainEqual(
            expect.objectContaining({ id: itemId, status: "dispatched" }),
          );
          expect(projectClaudeQueue(hostState, false, firstTurnId)).toMatchObject({
            data: [{ id: itemId, status: "claimed", actions: { steer: { available: false } } }],
          });
          expect(
            f.conversationPublished.mock.calls.some(
              ([, , payload]) => payload.id === permit.requestId,
            ),
          ).toBe(false);
        } finally {
          allowStdin.resolve();
          await sending;
        }
        expect(await sending).toMatchObject({ accepted: true });
        await f.waitForResultGate(permit.requestId);

        const events = f.conversationPublished.mock.calls;
        const inputIndex = events.findIndex(
          ([, type, payload]) => type === "item-upsert" && payload.id === permit.requestId,
        );
        expect(inputIndex).toBeGreaterThanOrEqual(0);
        expect(events[inputIndex]?.[2]).toMatchObject({ kind: "user-message", content });
        const queueNotifications = events.flatMap(([, type, payload], index) =>
          type === "invalidate" &&
          Array.isArray(payload.domains) &&
          payload.domains.includes("queue")
            ? [index]
            : [],
        );
        expect(queueNotifications.some((index) => index < inputIndex)).toBe(true);
        expect(queueNotifications.some((index) => index > inputIndex)).toBe(
          publication === "published",
        );
        expect(await queue()).toMatchObject({
          data: [{ id: itemId, status: publication === "published" ? "dispatched" : "claimed" }],
        });
        expect(readFileSync(f.transcript(sourceSessionId), "utf8")).toBe(originalTranscript);
        const publishedVersion = await f.owner.historyVersion(sessionId);
        if (publication === "published") {
          expect(publishedVersion).not.toBe(unpublishedVersion);
          const reply = {
            ...canonical,
            id: randomUUID(),
            kind: "agent-message" as const,
            content: "Native reply",
            turn_id: permit.requestId,
          };
          f.nativeEvents.mockResolvedValue({
            events: [first, reply],
            next_cursor: null,
            warnings: [],
          });
          expect(await readHistory()).toMatchObject({
            events: [first, expect.objectContaining({ id: permit.requestId, content }), reply],
            next_cursor: null,
          });
          expect(await f.owner.events(sessionId, null, 20)).toEqual({
            events: [first, reply],
            next_cursor: null,
            warnings: [],
          });
          f.nativeEvents.mockResolvedValue({
            events: [first, canonical, reply],
            next_cursor: null,
            warnings: [],
          });
          expect(await readHistory()).toEqual({
            events: [first, canonical, reply],
            next_cursor: null,
            warnings: [],
          });
        } else expect(publishedVersion).toBe(unpublishedVersion);
        f.releaseResult(permit.requestId);
      },
    );

    it("appends to the same managed queue when a turn has advanced the live revision", async () => {
      const firstTurnId = randomUUID();
      const firstFinished = deferred<void>();
      const queuedFinished = deferred<void>();
      let queuedTurnId: string | undefined;
      const f = fixture("2.1.286", 0, "queue-append", (live) => {
        if (live.status !== "idle") return;
        if (live.turnId === firstTurnId) firstFinished.resolve();
        if (queuedTurnId && live.turnId === queuedTurnId) queuedFinished.resolve();
      });
      const { sessionId } = await create(f.owner);
      const idle = await f.owner.live(sessionId, true);
      await control(f.owner, sessionId, "send", { requestId: firstTurnId, text: "First turn" });
      await f.waitForResultGate(firstTurnId);
      const running = await f.owner.live(sessionId, true);
      expect(running.status).toBe("running");
      expect(Number(running.revision)).toBeGreaterThan(Number(idle.revision));
      expect(idle.queueAppendScope).toMatch(/^[a-f0-9]{64}$/);
      expect(running.queueAppendScope).toBe(idle.queueAppendScope);

      const baseRequest = {
        operation: "queue-add",
        sessionId,
        deviceId: "browser-device-a",
        runtimeBootId: f.owner.bootId,
        expectedRevision: idle.revision,
        experimentalEnabled: true,
        text: "Follow-up input",
      };
      const request = {
        ...baseRequest,
        requestId: randomUUID(),
        expectedQueueAppendScope: idle.queueAppendScope,
      };
      await expect(f.owner.request({ ...baseRequest, requestId: randomUUID() })).rejects.toThrow(
        "stale-Claude-revision",
      );
      await expect(
        f.owner.request({
          ...request,
          requestId: randomUUID(),
          expectedQueueAppendScope: "a".repeat(64),
          expectedRevision: running.revision,
        }),
      ).rejects.toThrow("stale-Claude-revision");
      const result = await f.owner.request(request);
      expect(result).toMatchObject({
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
        requestId: request.requestId,
        runtimeBootId: f.owner.bootId,
        sessionId,
      });
      expect(await f.owner.request(request)).toEqual(result);
      await expect(f.owner.request({ ...request, text: "Different input" })).rejects.toThrow(
        "request-id-reused-with-different-input",
      );
      await expect(
        f.owner.request({ ...request, requestId: randomUUID(), runtimeBootId: randomUUID() }),
      ).resolves.toMatchObject({ controlOutcome: "not-dispatched", error: "stale-runtime-boot" });
      const state = new ClaudeHostStateStore(f.root, f.owner.bootId).read(sessionId);
      expect(state.work).toMatchObject([
        { input: "Follow-up input", originRequestId: request.requestId, status: "pending" },
      ]);
      await expect(
        f.owner.request({
          ...baseRequest,
          operation: "queue-delete",
          requestId: randomUUID(),
          queuedSubmissionId: state.work[0].id,
        }),
      ).rejects.toThrow("stale-Claude-revision");
      const inputs = () =>
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map(({ uuid, message }) => ({ uuid, content: message.content }));
      const firstInput = { uuid: firstTurnId, content: "First turn" };
      expect(inputs()).toEqual([firstInput]);
      f.releaseResult(firstTurnId);
      await firstFinished.promise;

      const permit = await prepare(f.owner, sessionId);
      queuedTurnId = permit.requestId;
      expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true });
      await f.waitForResultGate(permit.requestId);
      f.releaseResult(permit.requestId);
      await queuedFinished.promise;
      await expect(dispatch(f.owner, permit)).rejects.toThrow();
      expect((await next(f.owner, sessionId)).next).toBeNull();
      expect(inputs()).toEqual([
        firstInput,
        { uuid: permit.requestId, content: "Follow-up input" },
      ]);
    });

    it("pauses queued input before native dispatch if the pairing was revoked during admission", async () => {
      const f = fixture();
      const { sessionId } = await create(f.owner);
      const before = await f.owner.live(sessionId, true);
      const deviceId = "browser-device-a";
      let currentPairing = true;
      const invoke = vi.fn((request: Record<string, unknown>) => f.owner.request(request));
      const scheduler = new ClaudeHostScheduler(invoke);
      const unregister = scheduler.register({
        owns: (id) => currentPairing && id === deviceId,
        authorize: async () => {},
        reserve: () => true,
        release: () => {},
        settled: async () => {},
      });
      const checking = deferred<void>();
      const resume = deferred<void>();
      const check = ClaudeSessionOwnerProbe.prototype.check;
      vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementationOnce(async function (
        this: ClaudeSessionOwnerProbe,
        ...args
      ) {
        checking.resolve();
        await resume.promise;
        return check.apply(this, args);
      });
      const pending = f.owner.request({
        operation: "queue-add",
        sessionId,
        deviceId,
        requestId: randomUUID(),
        runtimeBootId: f.owner.bootId,
        expectedRevision: before.revision,
        expectedQueueAppendScope: before.queueAppendScope,
        experimentalEnabled: true,
        text: "Keep a revoked pairing out of the CLI",
      });
      try {
        await Promise.race([
          checking.promise,
          pending.then(() => {
            throw new Error("Queue mutation did not wait for ownership");
          }),
        ]);
        currentPairing = false;
        await scheduler.invalidate(deviceId, "device-revoked");
        resume.resolve();
        await expect(pending).resolves.toMatchObject({ accepted: true, completed: false });
        await scheduler.tick();
        expect(invoke.mock.calls.map(([request]) => request.operation)).toContain("schedule-pause");
        expect(invoke.mock.calls.map(([request]) => request.operation)).not.toContain(
          "schedule-dispatch",
        );
        expect(new ClaudeHostStateStore(f.root, f.owner.bootId).read(sessionId)).toMatchObject({
          paused: true,
          reason: "authorization-revoked",
          work: [{ originDeviceId: deviceId, status: "pending" }],
        });
        expect(f.frames().filter(({ type }) => type === "user")).toEqual([]);
      } finally {
        resume.resolve();
        unregister();
        await pending.catch(() => undefined);
      }
    });

    it("rejects an original managed queue append after a native owner takes over in the same workspace", async () => {
      const firstTurnId = randomUUID();
      const finished = deferred<void>();
      const f = fixture("2.1.286", 0, "ordinary", (live) => {
        if (live.status === "idle" && live.turnId === firstTurnId) finished.resolve();
      });
      const { sessionId, sourceSessionId } = await create(f.owner);
      const original = await f.owner.live(sessionId, true);
      expect(original.queueAppendScope).toMatch(/^[a-f0-9]{64}$/);
      await control(f.owner, sessionId, "send", {
        requestId: firstTurnId,
        text: "First turn",
      });
      await finished.promise;

      f.setExternalOwner(sourceSessionId);
      await expect(
        f.owner.request({
          operation: "queue-add",
          sessionId,
          deviceId: "browser-device-a",
          runtimeBootId: f.owner.bootId,
          expectedRevision: original.revision,
          expectedQueueAppendScope: original.queueAppendScope,
          requestId: randomUUID(),
          experimentalEnabled: true,
          text: "Do not switch owners",
        }),
      ).rejects.toThrow("stale-Claude-revision");
      expect(await f.owner.live(sessionId, true)).toMatchObject({
        workspaceId: original.workspaceId,
        executionMode: "claude-managed",
        executionLocation: "external",
        queueAppendScope: null,
      });
      expect(new ClaudeHostStateStore(f.root, f.owner.bootId).read(sessionId).work).toEqual([]);
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });

    it("prepares queued input without a user frame and dispatches exactly once with original receipt settlement", async () => {
      const f = fixture();
      const created = await create(f.owner);
      const requestId = randomUUID();
      const add = await control(f.owner, created.sessionId, "queue-add", {
        text: "queued input",
        requestId,
        publicInputHash: "b".repeat(64),
      });
      expect(add).toMatchObject({ completed: false, publicInputHash: "b".repeat(64) });
      const permit = await prepare(f.owner, created.sessionId);
      expect(f.frames().some((frame) => frame.type === "user")).toBe(false);
      expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true });
      await expect
        .poll(async () => (await f.owner.live(created.sessionId, true)).status)
        .toBe("idle");
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(
        await f.owner.receipt({
          found: true,
          executionMode: "claude-managed",
          sessionId: created.sessionId,
          requestId,
          operation: "queue-add",
          ack: add,
        }),
      ).toMatchObject({ completionObserved: true, publicInputHash: "b".repeat(64) });
      await expect(dispatch(f.owner, permit)).rejects.toThrow();
      expect((await next(f.owner, created.sessionId)).next).toBeNull();
    });

    it.each([
      { phase: "prepare", reason: "unsupported-model", resume: "settings" },
      { phase: "dispatch", reason: "unsupported-effort", resume: "queue-resume" },
    ])(
      "persists a $reason schedule refusal during $phase until $resume",
      async ({ phase, reason, resume }) => {
        const completed = deferred<void>();
        const f = fixture("2.1.286", 0, "ordinary", (live) => {
          if (live.lastOutcome === "succeeded") completed.resolve();
        });
        const { sessionId } = await create(f.owner);
        const queued = await control(f.owner, sessionId, "queue-add", { text: "Scheduled input" });
        const itemId = queued.queuedSubmission.id;
        if (phase === "prepare") {
          const runner = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "prepare");
          runner.mockRejectedValueOnce(new Error(reason));
          await expect(prepare(f.owner, sessionId)).rejects.toThrow(reason);
          runner.mockRestore();
        } else {
          const permit = await prepare(f.owner, sessionId);
          const runner = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
          runner.mockRejectedValueOnce(new Error(reason));
          await expect(dispatch(f.owner, permit)).resolves.toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: reason,
          });
          runner.mockRestore();
          const { permitId, requestId, deviceId } = permit;
          await expect(
            f.owner.request({
              operation: "schedule-recover",
              sessionId,
              itemId,
              requestId,
              deviceId,
              permitId,
              runtimeBootId: f.owner.bootId,
            }),
          ).resolves.toEqual({ status: "not-dispatched" });
        }

        expect(await next(f.owner, sessionId)).toMatchObject({ paused: true, reason, next: null });
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
        await f.owner.shutdown();
        const reopened = f.makeOwner();
        const now = Date.now();
        const clock = vi.spyOn(Date, "now");
        for (const elapsed of [0, 5_000, 120_000, 600_000]) {
          clock.mockReturnValue(now + elapsed);
          expect(await next(reopened, sessionId)).toMatchObject({
            paused: true,
            reason,
            next: null,
          });
        }
        clock.mockRestore();
        await control(
          reopened,
          sessionId,
          resume,
          resume === "settings" ? { model: "fixture-model" } : {},
        );
        expect(await next(reopened, sessionId)).toMatchObject({ paused: false, next: { itemId } });
        expect(await dispatch(reopened, await prepare(reopened, sessionId))).toMatchObject({
          accepted: true,
        });
        await completed.promise;
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
        expect((await next(reopened, sessionId)).next).toBeNull();
      },
    );

    it.each(["pending", "prepared"] as const)(
      "persists a desktop workspace refusal only for the current pending attempt (%s)",
      async (phase) => {
        const completed = deferred<void>();
        const f = fixture("2.1.286", 0, "turn-control-gate", (live) => {
          if (live.lastOutcome === "succeeded") completed.resolve();
        });
        const { sessionId } = await create(f.owner);
        const queued = await control(f.owner, sessionId, "queue-add", { text: "Scheduled input" });
        const { itemId, requestId, deviceId } = (await next(f.owner, sessionId)).next;
        expect(itemId).toBe(queued.queuedSubmission.id);
        const refusal = {
          operation: "schedule-pause-refusal",
          sessionId,
          runtimeBootId: f.owner.bootId,
          itemId,
          requestId,
          deviceId,
          reason: "workspace_not_authorized",
        };
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        const unchanged = host.peek(sessionId);
        await expect(f.owner.request({ ...refusal, runtimeBootId: randomUUID() })).rejects.toThrow(
          "invalid-schedule-request",
        );
        for (const mismatch of [
          { itemId: randomUUID() },
          { requestId: randomUUID() },
          { deviceId: "browser-device-b" },
          { reason: "session-busy" },
        ]) {
          await expect(f.owner.request({ ...refusal, ...mismatch })).resolves.toEqual({
            accepted: false,
          });
        }
        expect(host.peek(sessionId)).toEqual(unchanged);

        if (phase === "prepared") {
          const permit = await prepare(f.owner, sessionId);
          await expect(f.owner.request(refusal)).resolves.toEqual({ accepted: false });
          expect(host.peek(sessionId)).toMatchObject({
            paused: false,
            work: [{ id: itemId, requestId, status: "claimed" }],
          });
          const { permitId } = permit;
          await expect(
            f.owner.request({ ...refusal, operation: "schedule-recover", permitId }),
          ).resolves.toEqual({ status: "not-dispatched" });
          await expect(f.owner.request(refusal)).resolves.toEqual({ accepted: true });
          await expect(dispatch(f.owner, permit)).rejects.toThrow("schedule-permit-unavailable");
        } else {
          await expect(f.owner.request(refusal)).resolves.toEqual({ accepted: true });
        }

        expect(host.peek(sessionId)).toMatchObject({
          paused: true,
          reason: refusal.reason,
          work: [{ id: itemId, requestId, deviceId, status: "pending" }],
        });
        expect(f.frames().filter(({ type }) => type === "user")).toEqual([]);
        await f.owner.shutdown();
        const reopened = f.makeOwner();
        expect(await next(reopened, sessionId)).toMatchObject({
          paused: true,
          reason: refusal.reason,
          next: null,
        });
        await control(reopened, sessionId, "queue-resume");
        expect(await next(reopened, sessionId)).toMatchObject({ next: { itemId } });
        const resumed = await prepare(reopened, sessionId);
        expect(await dispatch(reopened, resumed)).toMatchObject({ accepted: true });
        await f.waitForResultGate(resumed.requestId);
        await expect(
          reopened.request({
            ...refusal,
            runtimeBootId: reopened.bootId,
            requestId: resumed.requestId,
          }),
        ).resolves.toEqual({ accepted: false });
        expect(await reopened.live(sessionId, true)).toMatchObject({ status: "running" });
        f.releaseResult(resumed.requestId);
        await completed.promise;
        expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(1);
      },
    );

    it("keeps a temporary schedule refusal pending without a persistent pause", async () => {
      const f = fixture();
      const { sessionId } = await create(f.owner);
      const queued = await control(f.owner, sessionId, "queue-add", { text: "Scheduled input" });
      const runner = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "prepare");
      runner.mockRejectedValueOnce(new Error("session-busy"));
      await expect(prepare(f.owner, sessionId)).rejects.toThrow("session-busy");
      runner.mockRestore();
      expect(await next(f.owner, sessionId)).toMatchObject({
        paused: false,
        reason: null,
        next: { itemId: queued.queuedSubmission.id },
      });
    });

    it("invalidates prepared permits synchronously and preserves the original author without resume confirmation", async () => {
      const f = fixture();
      const created = await create(f.owner);
      await control(f.owner, created.sessionId, "queue-add", {
        text: "never silently adopt another author",
      });
      const permit = await prepare(f.owner, created.sessionId);
      f.owner.invalidateSchedulePermits(created.sessionId, "browser-device-a");
      await expect(dispatch(f.owner, permit)).rejects.toThrow();
      expect(f.frames().some((frame) => frame.type === "user")).toBe(false);
      await control(f.owner, created.sessionId, "queue-pause");
      expect(
        await control(f.owner, created.sessionId, "queue-resume", { deviceId: "browser-device-b" }),
      ).toMatchObject({ accepted: true });
      expect((await next(f.owner, created.sessionId)).next).toMatchObject({
        deviceId: "browser-device-a",
        originDeviceId: "browser-device-a",
      });
    });

    it("resumes queued work after restart without reopening deleted files or asking for confirmation", async () => {
      const completed = deferred<void>();
      const f = fixture("2.1.286", 0, "ordinary", (live) => {
        if (live.lastOutcome === "succeeded") completed.resolve();
      });
      const created = await create(f.owner);
      const id = created.sessionId;
      const file = path.join(f.workspace, "context.txt");
      writeFileSync(file, "Frozen context");
      const live = await f.owner.live(id, true);
      const request = {
        operation: "queue-add",
        sessionId: id,
        deviceId: "browser-device-a",
        requestId: randomUUID(),
        runtimeBootId: f.owner.bootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Use context",
        resourceRefs: [{ kind: "file", relativePath: "context.txt" }],
        publicInputHash: "c".repeat(64),
      };
      const original = await f.owner.request(request);
      rmSync(file);
      await f.owner.shutdown();
      const restarted = f.makeOwner();
      expect(await restarted.request({ ...request, runtimeBootId: restarted.bootId })).toEqual(
        original,
      );
      expect(await next(restarted, id)).toMatchObject({
        paused: false,
        next: { kind: "queue", deviceId: "browser-device-a" },
      });
      await expect(
        restarted.request({ ...request, runtimeBootId: restarted.bootId, text: "different" }),
      ).rejects.toThrow("request-id-reused-with-different-input");
      const permit = await prepare(restarted, id);
      expect(await dispatch(restarted, permit)).toMatchObject({ accepted: true });
      await completed.promise;
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      expect(JSON.stringify(f.frames().find((frame) => frame.type === "user"))).toContain(
        "Frozen context",
      );
    });

    it.each(["owner-opened-elsewhere", "released"] as const)(
      "reuses a busy %s observation, then verifies ownership before dispatch",
      async (pause) => {
        const finished = deferred<void>();
        const f = fixture("2.1.286", 0, "ordinary", (live) => {
          if (live.lastOutcome === "succeeded") finished.resolve();
        });
        const { sessionId, sourceSessionId } = await create(f.owner);
        const text = "Keep this input during the external ownership check";
        const queued = await control(f.owner, sessionId, "queue-add", { text });
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        host.pause(sessionId, pause);
        f.setExternalOwner(sourceSessionId);
        const probe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        try {
          expect(await f.owner.live(sessionId, true, true)).toMatchObject({ sendEnabled: false });
          const prior = probe.mock.calls.length;
          for (const elapsed of [0, 1_000, 2_000]) {
            clock.mockReturnValue(now + elapsed);
            expect(await next(f.owner, sessionId)).toMatchObject({
              ownershipBlocked: true,
              paused: true,
              next: null,
            });
          }
          expect(probe).toHaveBeenCalledTimes(prior);
          expect(host.peek(sessionId)?.reason).toBe(pause);
          expect(f.frames().filter(({ type }) => type === "user")).toEqual([]);

          f.setExternalOwner(null);
          clock.mockReturnValue(now + 3_001);
          expect(await next(f.owner, sessionId)).toMatchObject({
            ownershipBlocked: false,
            paused: false,
            next: { itemId: queued.queuedSubmission.id, kind: "queue" },
          });
          expect(probe).toHaveBeenCalledTimes(prior + 2);
          expect(host.peek(sessionId)?.reason).toBeNull();
        } finally {
          clock.mockRestore();
          probe.mockRestore();
        }
        const permit = await prepare(f.owner, sessionId);
        expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true });
        await finished.promise;
        expect(f.frames().filter(({ type }) => type === "user")).toHaveLength(1);
      },
    );

    it("bounds resource references, rejects escapes, and only advertises initialized project skills", async () => {
      const f = fixture();
      const created = await create(f.owner);
      const id = created.sessionId;
      writeFileSync(path.join(f.root, "outside.txt"), "private");
      symlinkSync(path.join(f.root, "outside.txt"), path.join(f.workspace, "escape.txt"));
      await expect(
        control(f.owner, id, "queue-add", {
          text: "x",
          resourceRefs: [{ kind: "file", relativePath: "../outside.txt" }],
        }),
      ).rejects.toThrow("invalid-resource-path");
      await expect(
        control(f.owner, id, "queue-add", {
          text: "x",
          resourceRefs: [{ kind: "file", relativePath: "escape.txt" }],
        }),
      ).rejects.toThrow("resource-outside-workspace");
      linkSync(path.join(f.root, "outside.txt"), path.join(f.workspace, "hardlink.txt"));
      await expect(
        control(f.owner, id, "queue-add", {
          text: "x",
          resourceRefs: [{ kind: "file", relativePath: "hardlink.txt" }],
        }),
      ).rejects.toThrow("resource-file-unavailable");
      const nested = path.join(f.workspace, "real-directory");
      mkdirSync(nested);
      writeFileSync(path.join(nested, "context.txt"), "nested");
      symlinkSync(nested, path.join(f.workspace, "alias-directory"));
      await expect(
        control(f.owner, id, "queue-add", {
          text: "x",
          resourceRefs: [{ kind: "file", relativePath: "alias-directory/context.txt" }],
        }),
      ).rejects.toThrow("resource-outside-workspace");
      const skill = path.join(f.workspace, ".claude", "skills", "fixture-skill");
      mkdirSync(skill, { recursive: true });
      writeFileSync(path.join(skill, "SKILL.md"), "Fixture instruction");
      expect(await f.owner.request({ operation: "resources", sessionId: id })).toMatchObject({
        skills: [],
      });
      await control(f.owner, id, "settings", { permissionMode: "plan" });
      await start(f.owner, id);
      const resources = (await f.owner.request({
        operation: "resources",
        sessionId: id,
      })) as Record<string, any>;
      expect(resources.skills).toEqual([
        {
          id: "fixture-skill",
          name: "fixture-skill",
          description: "Project fixture",
          available: true,
        },
      ]);
      await expect(
        control(f.owner, id, "queue-add", {
          text: "x",
          resourceRefs: [{ kind: "skill", id: "not-installed" }],
        }),
      ).rejects.toThrow("resource-skill-unavailable");
    });

    it.each([false, true])(
      "validates a rename before host or native writes (history=%s)",
      async (history) => {
        const f = fixture();
        const created = await create(f.owner);
        if (history) {
          await control(f.owner, created.sessionId, "send", { text: "native history" });
          await expect
            .poll(async () => (await f.owner.live(created.sessionId, true)).status)
            .toBe("idle");
        }
        const transcript = f.transcript(created.sourceSessionId);
        const before = history ? readFileSync(transcript, "utf8") : null;
        const host = new ClaudeHostStateStore(f.root);
        const title = host.read(created.sessionId).title;
        for (const name of ["   ", "invalid\nname", "invalid\u007fname", "字".repeat(171)]) {
          const requestId = randomUUID();
          await expect(
            control(f.owner, created.sessionId, "rename", { requestId, name }),
          ).rejects.toThrow("invalid-session-name");
          expect(host.read(created.sessionId).title).toBe(title);
          expect(
            readControlReceipt(f.root, { requestId, deviceId: "browser-device-a" }),
          ).toMatchObject({ status: "not-dispatched" });
        }
        if (history) expect(readFileSync(transcript, "utf8")).toBe(before);
        else expect(existsSync(transcript)).toBe(false);
      },
    );

    it("rejects a hard-linked native transcript before claiming or writing a rename", async () => {
      const f = fixture();
      const created = await create(f.owner);
      await control(f.owner, created.sessionId, "send", { text: "native history" });
      await expect
        .poll(async () => (await f.owner.live(created.sessionId, true)).status)
        .toBe("idle");
      const transcript = f.transcript(created.sourceSessionId);
      const backup = path.join(f.root, "history-backup.jsonl");
      linkSync(transcript, backup);
      const before = readFileSync(backup, "utf8");
      const requestId = randomUUID();
      await expect(
        control(f.owner, created.sessionId, "rename", { requestId, name: "Must not touch backup" }),
      ).rejects.toBeInstanceOf(ClaudeHostControlPreflightError);
      expect(readFileSync(transcript, "utf8")).toBe(before);
      expect(readFileSync(backup, "utf8")).toBe(before);
      expect(readControlReceipt(f.root, { requestId, deviceId: "browser-device-a" })).toMatchObject(
        {
          status: "not-dispatched",
        },
      );
      rmSync(backup);
      expect(
        await control(f.owner, created.sessionId, "rename", { name: "Safe native title" }),
      ).toMatchObject({ accepted: true });
    });

    it("renames a large managed conversation in AgentKib without changing the native history", async () => {
      const turnId = randomUUID();
      const finished = Promise.withResolvers<void>();
      const f = fixture("2.1.286", 0, "ordinary", (live) => {
        if (live.turnId === turnId && live.status === "idle") finished.resolve();
      });
      const { sessionId, sourceSessionId } = await create(f.owner);
      expect(
        await control(f.owner, sessionId, "send", { requestId: turnId, text: "Native turn" }),
      ).toMatchObject({ accepted: true });
      await finished.promise;
      const transcript = f.transcript(sourceSessionId);
      const nativeTurn = readFileSync(transcript, "utf8");
      truncateSync(transcript, 300 * 1024 ** 2);
      appendFileSync(transcript, "\n" + nativeTurn);
      const before = statSync(transcript, { bigint: true });
      const frames = f.frames();
      expect(await f.owner.capabilities(sessionId, true)).toMatchObject({
        features: { rename: { available: true } },
      });

      const rename = {
        operation: "rename",
        sessionId,
        deviceId: "browser-device-a",
        requestId: randomUUID(),
        runtimeBootId: f.owner.bootId,
        expectedRevision: (await f.owner.live(sessionId, true)).revision,
        experimentalEnabled: true,
        name: "Only in AgentKib",
      };
      const result = await f.owner.request(rename);
      expect(result).toMatchObject({ accepted: true, name: rename.name });
      expect(await f.owner.request(rename)).toEqual(result);
      expect(
        readControlReceipt(f.root, { requestId: rename.requestId, deviceId: rename.deviceId }),
      ).toMatchObject({ status: "accepted" });
      expect(f.owner.catalog()).toContainEqual(expect.objectContaining({ title: rename.name }));
      const after = statSync(transcript, { bigint: true });
      expect([after.ino, after.size, after.mtimeNs, after.ctimeNs]).toEqual([
        before.ino,
        before.size,
        before.mtimeNs,
        before.ctimeNs,
      ]);
      expect(f.frames()).toEqual(frames);
      await f.owner.shutdown();
      expect(f.makeOwner().catalog()).toContainEqual(
        expect.objectContaining({ title: rename.name }),
      );
    });

    it("renames native history with a verified custom-title row and forks lazily from a completed assistant boundary", async () => {
      const f = fixture();
      const created = await create(f.owner);
      const id = created.sessionId;
      await control(f.owner, id, "send", { text: "synthetic turn" });
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      await control(f.owner, id, "rename", { name: "Renamed" });
      const history = readFileSync(f.transcript(created.sourceSessionId));
      expect(history.toString("utf8")).toContain(
        JSON.stringify({
          type: "custom-title",
          customTitle: "Renamed",
          sessionId: created.sourceSessionId,
        }),
      );
      // The append-only verification must preserve the persisted content digest.
      const proof = JSON.parse(
        readFileSync(path.join(f.root, "claude-managed", `${id}.json`), "utf8"),
      );
      expect(proof.fingerprint).toBe(
        createHash("sha256")
          .update(JSON.stringify([created.sourceSessionId.toLowerCase(), f.workspace]))
          .update(history)
          .digest("hex"),
      );
      const before = f.frames().length;
      const fork = await control(f.owner, id, "fork");
      expect(f.frames()).toHaveLength(before);
      expect(fork.sessionId).not.toBe(id);
      await control(f.owner, fork.sessionId, "send", { text: "fork turn" });
      await expect.poll(async () => (await f.owner.live(fork.sessionId, true)).status).toBe("idle");
      const forkArgs = f
        .frames()
        .filter((frame) => frame.args)
        .at(-1)!.args as string[];
      expect(forkArgs).toContain("--fork-session");
      expect(forkArgs.some((value) => value.startsWith("--resume-session-at="))).toBe(true);
      await control(f.owner, fork.sessionId, "settings", { resetDefaults: true });
      const resumed = f
        .frames()
        .filter((frame) => frame.args)
        .at(-1)!.args as string[];
      expect(resumed).not.toContain("--fork-session");
      expect(resumed).toContain(`--resume=${fork.sourceSessionId}`);
    });

    it.each([false, true])(
      "offers safe recovery after a restart with unconfirmed process cleanup (prior result=%s)",
      async (priorResult) => {
        const f = handoverFixture();
        const { id } = f;
        const beforeHandover = await f.owner.live(id, true);
        await expect(
          f.take({
            operation: "adopt-terminal",
            deviceId: "desktop-local",
            requestId: randomUUID(),
            expectedRevision: beforeHandover.revision,
          }),
        ).resolves.toMatchObject({ accepted: true });
        await f.owner.shutdown();

        const file = f.transcript(id);
        const [inputRow, assistantRow] = readFileSync(file, "utf8").trim().split("\n");
        const input = JSON.parse(inputRow!);
        const cutoff = JSON.parse(assistantRow!).uuid;
        const turnId = randomUUID();
        const unfinished = JSON.stringify({
          ...input,
          uuid: turnId,
          parentUuid: priorResult ? cutoff : null,
          message: { role: "user", content: "Interrupted input" },
        });
        const history = [...(priorResult ? [inputRow, assistantRow] : []), unfinished].join("\n");
        writeFileSync(file, history + "\n");
        const recordFile = path.join(f.root, "claude-managed", id + ".json");
        const record = JSON.parse(readFileSync(recordFile, "utf8"));
        record.snapshot = {
          ...record.snapshot,
          status: "outcome-unknown",
          reason: "Claude process cleanup unconfirmed: fixture",
          turnId,
          sendEnabled: false,
        };
        writeFileSync(recordFile, JSON.stringify(record));

        const restarted = f.makeOwner();
        const before = f.frames();
        const beforeEnd = await restarted.live(id, true);
        const features = (await restarted.capabilities(id, true)).features;
        expect(features).toMatchObject({ fork: { available: priorResult } });
        expect(features).not.toHaveProperty("end-process");
        const endRequestId = randomUUID();
        const deviceId = "desktop-local";
        await expect(
          restarted.request({
            operation: "reconcile",
            sessionId: id,
            requestId: endRequestId,
            deviceId,
            runtimeBootId: restarted.bootId,
            expectedRevision: beforeEnd.revision,
            endOwnedProcess: true,
          }),
        ).rejects.toThrow("claude-owner-check-unavailable");
        expect(readControlReceipt(f.root, { requestId: endRequestId, deviceId })).toMatchObject({
          found: false,
        });
        expect(readFileSync(recordFile, "utf8")).toBe(JSON.stringify(record));
        const requestId = randomUUID();
        const forkFile = path.join(f.root, "claude-managed", requestId + ".json");
        if (priorResult) {
          expect(features).toMatchObject({ "recovery-fork": { available: true } });
          expect(await control(restarted, id, "fork", { requestId })).toMatchObject({
            accepted: true,
            sessionId: requestId,
            forkSourceSessionId: id,
          });
          expect(JSON.parse(readFileSync(forkFile, "utf8"))).toMatchObject({
            nativeId: requestId,
            forkSourceNativeId: id,
            forkCutoff: cutoff,
          });
        } else {
          expect(features).not.toHaveProperty("recovery-fork");
          await expect(control(restarted, id, "fork", { requestId })).rejects.toThrow(
            "fork-cutoff-unavailable",
          );
          expect(existsSync(forkFile)).toBe(false);
        }
        expect(readFileSync(file, "utf8")).toBe(history + "\n");
        expect(await restarted.live(id, true)).toMatchObject({ status: "outcome-unknown" });
        expect(f.frames()).toEqual(before);
        if (!priorResult) {
          const fresh = await create(restarted);
          expect(fresh.sessionId).not.toBe(id);
          await expect(
            control(restarted, fresh.sessionId, "send", { text: "Independent continuation" }),
          ).resolves.toMatchObject({ accepted: true });
          expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
          expect(readFileSync(file, "utf8")).toBe(history + "\n");
          expect(readFileSync(recordFile, "utf8")).toBe(JSON.stringify(record));
        }
      },
    );

    it("commits an accepted send without waiting for a second ownership read", async () => {
      const f = fixture();
      const { sessionId } = await create(f.owner);
      const requestId = randomUUID();
      const readStarted = deferred<void>();
      const releaseRead = deferred<void>();
      let written = false;
      const nativeSend = ClaudeManagedRunnerProcess.prototype.send;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(async function (
        this: ClaudeManagedRunnerProcess,
        ...args
      ) {
        await nativeSend.apply(this, args);
        written = true;
      });
      const read = ClaudeOwnershipCache.prototype.reason;
      vi.spyOn(ClaudeOwnershipCache.prototype, "reason").mockImplementation(async function (
        this: ClaudeOwnershipCache,
        ...args
      ) {
        if (written && args[1] === sessionId) {
          readStarted.resolve();
          await releaseRead.promise;
        }
        return read.apply(this, args);
      });
      const send = control(f.owner, sessionId, "send", {
        requestId,
        text: "Persist the acknowledged native input",
      });
      try {
        const first = await Promise.race([send, readStarted.promise.then(() => "read before ack")]);
        expect(first).toMatchObject({ accepted: true, controlOutcome: "accepted", requestId });
        expect(written).toBe(true);
        expect(
          readControlReceipt(f.root, { requestId, deviceId: "browser-device-a" }),
        ).toMatchObject({ status: "accepted" });
      } finally {
        releaseRead.resolve();
        await send;
      }
    });

    it.each([false, true])(
      "preserves a lazy fork through release and the next send (restart=%s)",
      async (restart) => {
        const f = fixture();
        const created = await create(f.owner);
        await control(f.owner, created.sessionId, "send", { text: "parent turn" });
        await expect
          .poll(async () => (await f.owner.live(created.sessionId, true)).status)
          .toBe("idle");
        const fork = await control(f.owner, created.sessionId, "fork");
        const metadata = JSON.parse(
          readFileSync(path.join(f.root, "claude-managed", `${fork.sessionId}.json`), "utf8"),
        );
        const before = f.frames().length;
        await f.owner.request({
          operation: "release",
          sessionId: fork.sessionId,
          requestId: randomUUID(),
          deviceId: "browser-device-a",
          runtimeBootId: f.owner.bootId,
          expectedRevision: (await f.owner.live(fork.sessionId, true)).revision,
        });
        let owner = f.owner;
        if (restart) {
          await owner.shutdown();
          owner = f.makeOwner();
        }
        expect(f.frames()).toHaveLength(before);
        expect(await owner.live(fork.sessionId, true)).toMatchObject({
          schedule: { paused: false, reason: null },
        });
        const starting = deferred<void>();
        const release = deferred<void>();
        const nativeSend = ClaudeManagedRunnerProcess.prototype.send;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(
          async function (this: ClaudeManagedRunnerProcess, ...args) {
            starting.resolve();
            await release.promise;
            await nativeSend.apply(this, args);
          },
        );
        const sending = control(owner, fork.sessionId, "send", { text: "child continuation" });
        try {
          await Promise.race([
            starting.promise,
            sending.then(() => {
              throw new Error("The send returned before the resumed runner started");
            }),
          ]);
          expect(await owner.live(fork.sessionId, true)).toMatchObject({
            schedule: { paused: false, reason: null },
          });
        } finally {
          release.resolve();
          expect(await sending).toMatchObject({ accepted: true });
        }
        await expect.poll(async () => (await owner.live(fork.sessionId, true)).status).toBe("idle");
        expect(new ClaudeHostStateStore(f.root, owner.bootId).read(fork.sessionId)).toMatchObject({
          paused: false,
          reason: null,
        });
        expect(
          f
            .frames()
            .filter((frame) => frame.args)
            .at(-1)!.args,
        ).toEqual(
          expect.arrayContaining([
            `--resume=${created.sourceSessionId}`,
            "--fork-session",
            `--session-id=${fork.sourceSessionId}`,
            `--resume-session-at=${metadata.forkCutoff}`,
          ]),
        );
      },
    );

    it("validates the unstarted fork metadata before its first send", async () => {
      const f = fixture();
      const created = await create(f.owner);
      await start(f.owner, created.sessionId);
      const fork = await control(f.owner, created.sessionId, "fork");
      await f.owner.request({
        operation: "release",
        sessionId: fork.sessionId,
        requestId: randomUUID(),
        deviceId: "browser-device-a",
        runtimeBootId: f.owner.bootId,
        expectedRevision: (await f.owner.live(fork.sessionId, true)).revision,
      });
      const before = f.frames();
      const file = path.join(f.root, "claude-managed", `${fork.sessionId}.json`);
      const metadata = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...metadata, forkCutoff: undefined }));
      await expect(control(f.owner, fork.sessionId, "send", { text: "Child" })).rejects.toThrow(
        "invalid-Claude-metadata",
      );
      expect(f.frames()).toEqual(before);
    });

    it.skipIf(process.platform !== "darwin")(
      "keeps a dispatched queue item for reconciliation when the writer exits without a result",
      async () => {
        const exited = deferred<void>();
        const f = fixture("2.1.332", 0, "foreground-queue-exit", (live) => {
          if (live.exitedForegroundTurnId) exited.resolve();
        });
        const { sessionId } = await create(f.owner);
        const queued = await control(f.owner, sessionId, "queue-add", {
          text: "Run a queued foreground tool",
        });
        const remaining = await control(f.owner, sessionId, "queue-add", { text: "Keep waiting" });
        const permit = await prepare(f.owner, sessionId);
        const { requestId, deviceId } = permit;
        const read = () => readControlReceipt(f.root, { requestId, deviceId });
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        const work = () => host.read(sessionId).work;
        expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true, completed: false });
        await f.waitForResultGate(requestId);
        expect(work()).toMatchObject([
          { id: queued.queuedSubmission.id, requestId, status: "dispatched" },
          { id: remaining.queuedSubmission.id, status: "pending" },
        ]);
        f.releaseResult(requestId);
        await exited.promise;
        expect(await f.owner.receipt(read(), deviceId)).toMatchObject({
          requestId,
          status: "accepted",
          completionObserved: false,
        });
        expect(work()).toMatchObject([
          { id: queued.queuedSubmission.id, requestId, status: "unknown" },
          { id: remaining.queuedSubmission.id, status: "pending" },
        ]);
        expect((await next(f.owner, sessionId)).next).toBeNull();

        expect(
          await f.owner.request({
            operation: "reconcile",
            sessionId,
            requestId: randomUUID(),
            deviceId,
          }),
        ).toMatchObject({ reconciled: true });
        expect(work()).toMatchObject([
          { id: queued.queuedSubmission.id, requestId, status: "cancelled" },
          { id: remaining.queuedSubmission.id, status: "pending" },
        ]);
        expect(
          f
            .frames()
            .filter((frame) => frame.type === "user")
            .map((frame) => frame.uuid),
        ).toEqual([requestId]);
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "reconciles a queued opener and an unstarted steer separately after writer exit",
      async () => {
        const exited = deferred<void>();
        const f = fixture("2.1.332", 0, "steer-exit", (live) => {
          if (live.reason === "control-outcome-unconfirmed") exited.resolve();
        });
        const { sessionId } = await create(f.owner);
        const queued = await control(f.owner, sessionId, "queue-add", { text: "Queue the opener" });
        const remaining = await control(f.owner, sessionId, "queue-add", { text: "Wait in queue" });
        const permit = await prepare(f.owner, sessionId);
        const { requestId: opener, deviceId } = permit;
        const steer = randomUUID();
        const record = () =>
          JSON.parse(
            readFileSync(path.join(f.root, "claude-managed", `${sessionId}.json`), "utf8"),
          );
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        const work = () => host.read(sessionId).work;
        const receipt = (requestId: string) => readControlReceipt(f.root, { requestId, deviceId });
        expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true, completed: false });
        expect(
          await control(f.owner, sessionId, "steer", {
            requestId: steer,
            turnId: opener,
            text: "Queue a steer in the current turn",
          }),
        ).toMatchObject({ accepted: true, completed: false });
        await f.waitForResultGate(steer);
        expect(work()).toMatchObject([
          { id: queued.queuedSubmission.id, requestId: opener, status: "dispatched" },
          { id: remaining.queuedSubmission.id, status: "pending" },
        ]);
        f.releaseResult(steer);
        await exited.promise;

        expect(record()).toMatchObject({
          completedRequests: [],
          snapshot: {
            exitedForegroundTurnId: opener,
            turnId: "",
            terminalResult: null,
            pendingSteeringIds: [steer],
            steeringRecovery: { version: 1, inputIds: [steer] },
          },
        });
        expect(work()).toMatchObject([
          { id: queued.queuedSubmission.id, requestId: opener, status: "unknown" },
          { id: remaining.queuedSubmission.id, status: "pending" },
        ]);
        expect((await next(f.owner, sessionId)).next).toBeNull();
        expect(receipt(opener)).toMatchObject({ status: "accepted", completionObserved: false });
        expect(receipt(steer)).toMatchObject({ status: "accepted", completionObserved: false });

        expect(
          await f.owner.request({
            operation: "reconcile",
            sessionId,
            requestId: randomUUID(),
            deviceId,
          }),
        ).toMatchObject({ reconciled: true });
        expect(work()).toMatchObject([
          { id: queued.queuedSubmission.id, requestId: opener, status: "cancelled" },
          { id: remaining.queuedSubmission.id, status: "pending" },
        ]);
        expect(receipt(opener)).toMatchObject({ status: "accepted", completionObserved: false });
        expect(receipt(steer)).toMatchObject({ status: "unknown", completionObserved: false });
        expect(record().completedRequests).toEqual([]);
        expect(
          f
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid),
        ).toEqual([opener, steer]);
      },
    );

    it.skipIf(process.platform !== "darwin").each(["steer", "queue-steer"])(
      "retains the accepted %s until reconciliation when its opener finishes before exit",
      async (operation) => {
        const exited = deferred<void>();
        const f = fixture("2.1.332", 0, "completed-opener-steer-exit", (live) => {
          if (live.reason === "control-outcome-unconfirmed") exited.resolve();
        });
        const { sessionId } = await create(f.owner);
        const openerId = randomUUID();
        const requestId = randomUUID();
        const deviceId = "browser-device-a";
        const text = "Wait for the next turn";
        await control(f.owner, sessionId, "send", { requestId: openerId, text: "Open a turn" });
        const input =
          operation === "steer"
            ? { turnId: openerId, text }
            : {
                queuedSubmissionId: (await control(f.owner, sessionId, "queue-add", { text }))
                  .queuedSubmission.id,
              };
        expect(await control(f.owner, sessionId, operation, { requestId, ...input })).toMatchObject(
          {
            accepted: true,
            completed: false,
          },
        );
        await f.waitForResultGate(requestId);
        f.releaseResult(requestId);
        await exited.promise;
        const metadata = () =>
          JSON.parse(
            readFileSync(path.join(f.root, "claude-managed", `${sessionId}.json`), "utf8"),
          );
        const read = (id: string) => readControlReceipt(f.root, { requestId: id, deviceId });
        expect(metadata()).toMatchObject({
          completedRequests: [openerId],
          snapshot: {
            terminalResult: { turnId: openerId, success: true },
            pendingSteeringIds: [requestId],
            steeringRecovery: { version: 1, inputIds: [requestId] },
          },
        });
        expect(await f.owner.receipt(read(openerId), deviceId)).toMatchObject({
          status: "accepted",
          completionObserved: true,
        });
        expect(read(requestId)).toMatchObject({
          operation,
          status: "accepted",
          completionObserved: false,
        });
        expect(readControlReceipt(f.root, { requestId, deviceId: "browser-device-b" })).toEqual({
          found: false,
          requestId,
        });

        expect(
          await f.owner.request({
            operation: "reconcile",
            sessionId,
            requestId: randomUUID(),
            deviceId,
          }),
        ).toMatchObject({ reconciled: true });
        expect(read(requestId)).toMatchObject({
          operation,
          status: "unknown",
          completionObserved: false,
        });
        expect(metadata().completedRequests).toEqual([openerId]);
        expect(
          f
            .frames()
            .filter((frame) => frame.type === "user")
            .map((frame) => frame.uuid),
        ).toEqual([openerId, requestId]);
      },
    );

    it.each(["stop", "steer", "approve", "answer"])(
      "settles %s as not dispatched when no runner is registered",
      async (operation) => {
        const { owner, frames, root } = fixture();
        const { sessionId } = await create(owner);
        const deviceId = "browser-device-a";
        const requestId = randomUUID();
        const request = {
          operation,
          sessionId,
          deviceId,
          requestId,
          runtimeBootId: owner.bootId,
          expectedRevision: (await owner.live(sessionId, true)).revision,
          experimentalEnabled: true,
          turnId: randomUUID(),
          ...(operation === "steer" ? { text: "No active turn" } : {}),
          ...(operation === "approve" ? { approvalId: "fixture-approval", decision: "allow" } : {}),
          ...(operation === "answer"
            ? { questionId: "fixture-question", answers: { Choice: ["A"] } }
            : {}),
        };
        const declined = await owner.request(request);
        expect(declined).toMatchObject({
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          error: "session-runner-unavailable",
          requestId,
        });
        expect(await owner.request(request)).toEqual(declined);
        expect(readControlReceipt(root, { requestId, deviceId })).toMatchObject({
          operation,
          requestId,
          status: "not-dispatched",
        });
        expect(frames()).toEqual([]);
      },
    );

    it("steers the same turn once using a revision from before its streamed output", async () => {
      const turnId = randomUUID();
      const advanced = deferred<void>();
      const f = fixture("2.1.332", 0, "turn-control-stream", (live) => {
        if (live.turnId === turnId && live.streamText === "Synthetic streamed progress")
          advanced.resolve();
      });
      const { sessionId } = await create(f.owner);
      await control(f.owner, sessionId, "send", { requestId: turnId, text: "Open a turn" });
      await f.waitForResultGate(turnId);
      const before = await f.owner.live(sessionId, true);
      expect(before).toMatchObject({ status: "running", turnId });
      f.releaseResult(`stream-${turnId}`);
      await advanced.promise;
      const after = await f.owner.live(sessionId, true);
      expect(after).toMatchObject({ status: "running", turnId });
      expect(Number(after.revision)).toBeGreaterThan(Number(before.revision));

      const deviceId = "browser-device-a";
      const request = {
        operation: "steer",
        sessionId,
        deviceId,
        runtimeBootId: f.owner.bootId,
        expectedRevision: before.revision,
        experimentalEnabled: true,
        turnId,
        text: "Join the current turn",
      };
      for (const invalid of [
        { turnId: randomUUID() },
        { expectedRevision: Number(after.revision) + 1 },
      ]) {
        const requestId = randomUUID();
        expect(await f.owner.request({ ...request, ...invalid, requestId })).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: "stale-Claude-revision",
          requestId,
        });
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          status: "not-dispatched",
        });
      }
      const requestId = randomUUID();
      const command = { ...request, requestId };
      const accepted = await f.owner.request(command);
      expect(accepted).toMatchObject({ accepted: true, controlOutcome: "accepted", requestId });
      await f.waitForResultGate(requestId);
      expect(await f.owner.request(command)).toEqual(accepted);
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).toEqual([turnId, requestId]);
    });

    it.each(["stop", "steer"])(
      "refuses %s for a different turn before native dispatch",
      async (operation) => {
        const f = fixture("2.1.332", 0, "turn-control-gate");
        const { sessionId } = await create(f.owner);
        const turnId = randomUUID();
        await control(f.owner, sessionId, "send", { requestId: turnId, text: "Open a turn" });
        await f.waitForResultGate(turnId);
        const frames = f.frames();
        const deviceId = "browser-device-a";
        const requestId = randomUUID();
        const target = randomUUID();
        const result = await control(f.owner, sessionId, operation, {
          deviceId,
          requestId,
          turnId: target,
          ...(operation === "steer" ? { text: "Input for a different turn" } : {}),
        });
        expect(result).toMatchObject({
          accepted: false,
          completed: false,
          requestId,
          controlOutcome: "not-dispatched",
        });
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          requestId,
          status: "not-dispatched",
        });
        expect(f.frames()).toEqual(frames);
        expect(await f.owner.live(sessionId, true)).toMatchObject({ status: "running", turnId });
      },
    );

    it.each(["stale-runtime-boot", "session-unavailable"])(
      "records %s refusals before dispatch without claiming any native operation",
      async (reason) => {
        const f = fixture();
        const { sessionId } = await create(f.owner);
        const { revision } = await f.owner.live(sessionId, true);
        const runtimeBootId = reason === "stale-runtime-boot" ? randomUUID() : f.owner.bootId;
        if (reason === "session-unavailable") await f.owner.shutdown();
        const deviceId = "browser-device-a";
        const turnId = randomUUID();
        const operations = [
          { operation: "stop", turnId },
          { operation: "steer", turnId, text: "Not dispatched" },
          { operation: "approve", turnId, approvalId: "fixture-approval", decision: "allow" },
          {
            operation: "answer",
            turnId,
            questionId: "fixture-question",
            answers: { Choice: ["A"] },
          },
          { operation: "settings", permissionMode: "plan" },
          { operation: "queue-add", text: "No queue mutation" },
        ];
        for (const operation of operations) {
          const requestId = randomUUID();
          const request = {
            ...operation,
            deviceId,
            requestId,
            sessionId,
            expectedRevision: revision,
            runtimeBootId,
            experimentalEnabled: true,
          };
          const declined = await f.owner.request(request);
          expect(declined).toMatchObject({
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            error: reason,
            requestId,
            runtimeBootId,
          });
          expect(await f.owner.request(request)).toEqual(declined);
          expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
            status: "not-dispatched",
            operation: operation.operation,
            requestId,
          });
        }
        expect(f.frames()).toEqual([]);
      },
    );

    const nativeWriteOperations = process.platform === "darwin" ? ["stop", "steer"] : ["steer"];
    it.each(nativeWriteOperations)(
      "refuses %s when the intended turn finishes before the worker write",
      async (operation) => {
        const spawn = claudeRunnerSpawn.spawnClaudeRunner;
        let child: ReturnType<typeof spawn> | undefined;
        vi.spyOn(claudeRunnerSpawn, "spawnClaudeRunner").mockImplementation((...args) => {
          child = spawn(...args);
          return child;
        });
        const turnId = randomUUID();
        const finished = deferred<void>();
        const f = fixture(
          "2.1.332",
          0,
          "turn-control-gate",
          (live) => {
            if (live.status === "idle" && live.turnId === turnId) finished.resolve();
          },
          true,
        );
        const { sessionId } = await create(f.owner);
        await control(f.owner, sessionId, "send", { requestId: turnId, text: "Open a turn" });
        await f.waitForResultGate(turnId);
        const frames = f.frames();
        const worker = child!;
        const ready = worker.ready;
        const writeEntered = deferred<void>();
        const releaseWrite = deferred<void>();
        Object.defineProperty(worker, "ready", {
          configurable: true,
          get() {
            writeEntered.resolve();
            return releaseWrite.promise;
          },
        });
        const deviceId = "browser-device-a";
        const requestId = randomUUID();
        const pending = control(f.owner, sessionId, operation, {
          deviceId,
          requestId,
          turnId,
          ...(operation === "steer" ? { text: "Join the original turn" } : {}),
        });
        let phaseBeforeWrite: ReturnType<typeof receiptPhase>;
        try {
          await Promise.race([
            writeEntered.promise,
            pending.then(() => {
              throw new Error("The control completed before reaching the write gate");
            }),
          ]);
          phaseBeforeWrite = receiptPhase(f.root, requestId);
          f.releaseResult(turnId);
          await finished.promise;
        } finally {
          Object.defineProperty(worker, "ready", {
            configurable: true,
            writable: true,
            value: ready,
          });
          releaseWrite.resolve();
        }
        expect(await pending).toMatchObject({
          accepted: false,
          completed: false,
          requestId,
          controlOutcome: "not-dispatched",
        });
        expect(phaseBeforeWrite).not.toBe("dispatched");
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          requestId,
          status: "not-dispatched",
        });
        expect(f.frames()).toEqual(frames);
        expect(await f.owner.live(sessionId, true)).toMatchObject({ status: "idle", turnId });
      },
    );

    it("keeps an ordinary steer unknown when its worker write is observed but acknowledgement is lost", async () => {
      const f = fixture("2.1.332", 0, "turn-control-gate");
      const { sessionId } = await create(f.owner);
      const turnId = randomUUID();
      await control(f.owner, sessionId, "send", { requestId: turnId, text: "Open a turn" });
      await f.waitForResultGate(turnId);
      const deviceId = "browser-device-a";
      const requestId = randomUUID();
      const steer = ClaudeManagedRunnerProcess.prototype.steer;
      let phaseAfterWrite: ReturnType<typeof receiptPhase>;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "steer").mockImplementationOnce(
        async function (...args) {
          await steer.apply(this, args);
          await f.waitForResultGate(requestId);
          phaseAfterWrite = receiptPhase(f.root, requestId);
          throw new Error("Synthetic lost steering acknowledgement");
        },
      );
      const request = {
        operation: "steer",
        sessionId,
        deviceId,
        requestId,
        expectedRevision: (await f.owner.live(sessionId, true)).revision,
        runtimeBootId: f.owner.bootId,
        experimentalEnabled: true,
        turnId,
        text: "Join the original turn",
      };
      const result = await f.owner.request(request);
      expect(result).toMatchObject({
        accepted: false,
        completed: false,
        requestId,
        controlOutcome: "unknown",
      });
      expect(phaseAfterWrite).toBe("dispatched");
      await expect(f.owner.request({ ...request, runtimeBootId: randomUUID() })).rejects.toThrow(
        "invalid-managed-control",
      );
      expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
        requestId,
        status: "unknown",
      });
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.uuid),
      ).toEqual([turnId, requestId]);
    });

    it("steers a pending queue entry into the current turn once and keeps the remaining order", async () => {
      const f = fixture("2.1.286", 0, "steer");
      const { sessionId: id } = await create(f.owner);
      const turnId = randomUUID();
      await control(f.owner, id, "send", { requestId: turnId, text: "First input" });
      const a = await control(f.owner, id, "queue-add", { text: "Keep waiting" });
      const b = await control(f.owner, id, "queue-add", { text: "Join current turn" });
      const c = await control(f.owner, id, "queue-add", { text: "Keep waiting afterwards" });
      const request = {
        operation: "queue-steer",
        sessionId: id,
        requestId: randomUUID(),
        deviceId: "browser-device-a",
        runtimeBootId: f.owner.bootId,
        experimentalEnabled: true,
        expectedRevision: (await f.owner.live(id, true)).revision,
        queuedSubmissionId: b.queuedSubmission.id,
      };
      expect(await f.owner.capabilities(id, true)).toMatchObject({
        features: { "queue-steer": { available: true } },
      });
      await expect(f.owner.request({ ...request, deviceId: "browser-device-b" })).rejects.toThrow(
        "queue-item-unavailable",
      );
      request.requestId = randomUUID();
      request.expectedRevision = (await f.owner.live(id, true)).revision;
      const accepted = await f.owner.request(request);
      expect(accepted).toMatchObject({ accepted: true, completed: false });
      await expect(f.owner.request(request)).resolves.toEqual(accepted);
      await expect(
        f.owner.request({ ...request, queuedSubmissionId: a.queuedSubmission.id }),
      ).rejects.toThrow("request-id-reused-with-different-input");
      const queue = await f.owner.request({ operation: "queue-list", sessionId: id });
      expect(queue.data).toMatchObject([
        { id: a.queuedSubmission.id },
        { id: c.queuedSubmission.id },
      ]);
      await expect.poll(() => f.frames().filter((frame) => frame.type === "user").length).toBe(2);
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .at(-1),
      ).toMatchObject({
        uuid: request.requestId,
        priority: "next",
        message: { content: "Join current turn" },
      });
      f.releaseResult();
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      expect(
        await f.owner.receipt(
          readControlReceipt(f.root, { requestId: request.requestId, deviceId: request.deviceId }),
        ),
      ).toMatchObject({ operation: "queue-steer", completionObserved: true });
    });

    it("keeps an interrupted queue-steer receipt unknown without scheduling the item again", async () => {
      const f = fixture("2.1.286", 0, "steer");
      const { sessionId: id } = await create(f.owner);
      await control(f.owner, id, "send", { text: "First input" });
      const original = await control(f.owner, id, "queue-add", { text: "Move into this turn" });
      const remaining = await control(f.owner, id, "queue-add", { text: "Keep waiting" });
      const requestId = randomUUID();
      const deviceId = "browser-device-a";
      const steer = vi
        .spyOn(ClaudeManagedRunnerProcess.prototype, "steer")
        .mockImplementationOnce(async (_content, _requestId, _turn, _revision, beforeDispatch) => {
          beforeDispatch?.();
          throw new Error("synthetic lost write acknowledgement");
        });
      await expect(
        control(f.owner, id, "queue-steer", {
          requestId,
          queuedSubmissionId: original.queuedSubmission.id,
        }),
      ).rejects.toThrow("synthetic lost write acknowledgement");
      expect(steer).toHaveBeenCalledTimes(1);
      await f.owner.shutdown();
      const restarted = f.makeOwner();
      const receipt = () => readControlReceipt(f.root, { requestId, deviceId });
      const originalReceipt = receipt();
      expect(originalReceipt).toMatchObject({ operation: "queue-steer", status: "unknown" });
      expect(await restarted.request({ operation: "queue-list", sessionId: id })).toMatchObject({
        paused: false,
        requiresResume: false,
        data: [{ id: remaining.queuedSubmission.id, status: "pending" }],
      });
      expect(await next(restarted, id)).toMatchObject({
        paused: false,
        next: { itemId: remaining.queuedSubmission.id },
      });
      expect(receipt()).toEqual(originalReceipt);
      expect(
        f
          .frames()
          .filter((frame) => frame.type === "user")
          .map((frame) => frame.message.content),
      ).toEqual(["First input"]);
    });

    it("settles an input that started in the original turn and supports a fork after steering", async () => {
      const f = fixture("2.1.286", 0, "steer");
      const created = await create(f.owner);
      const id = created.sessionId;
      const turnId = randomUUID();
      await control(f.owner, id, "send", { requestId: turnId, text: "First input" });
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("running");
      const steerId = randomUUID();
      expect(
        await control(f.owner, id, "steer", {
          requestId: steerId,
          turnId,
          text: "Clarifying input",
        }),
      ).toMatchObject({ accepted: true });
      const receipt = () =>
        f.owner.receipt(
          readControlReceipt(f.root, { requestId: steerId, deviceId: "browser-device-a" }),
        );
      expect(await receipt()).toMatchObject({
        operation: "steer",
        status: "accepted",
        turnId,
        completionObserved: false,
      });
      f.releaseResult();
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      expect(await receipt()).toMatchObject({ operation: "steer", completionObserved: true });
      const submitted = readControlReceipt(f.root, {
        requestId: steerId,
        deviceId: "browser-device-a",
      });
      const otherInput = { ...submitted, requestId: randomUUID() };
      expect(await f.owner.receipt(otherInput)).toMatchObject({ completionObserved: false });
      expect(await f.owner.receipt({ ...otherInput, status: "unknown" })).toMatchObject({
        completionObserved: false,
      });
      expect(await control(f.owner, id, "fork")).toMatchObject({
        accepted: true,
        forkSourceSessionId: created.sourceSessionId,
      });
    });

    it.each(["steer", "queue-steer"])(
      "preserves a completed old %s receipt across upgrade only with native same-turn evidence",
      async (operation) => {
        const turnId = randomUUID();
        const requestId = randomUUID();
        const deviceId = "browser-device-a";
        const finished = Promise.withResolvers<void>();
        const f = fixture("2.1.332", 0, "steer", (live) => {
          if (live.status === "idle" && live.turnId === turnId) finished.resolve();
        });
        const { sessionId, sourceSessionId } = await create(f.owner);
        await control(f.owner, sessionId, "send", { requestId: turnId, text: "Initial input" });
        const text = "Same-turn input";
        const input =
          operation === "steer"
            ? { turnId, text }
            : {
                queuedSubmissionId: (await control(f.owner, sessionId, "queue-add", { text }))
                  .queuedSubmission.id,
              };
        await control(f.owner, sessionId, operation, { requestId, ...input });
        f.releaseResult();
        await finished.promise;
        await f.owner.shutdown();

        const file = path.join(f.root, "claude-managed", `${sessionId}.json`);
        const record = JSON.parse(readFileSync(file, "utf8"));
        record.completedRequests = [turnId];
        delete record.snapshot.terminalResult.steeringIds;
        delete record.snapshot.pendingSteeringIds;
        writeFileSync(file, JSON.stringify(record));
        const ledger = openManagedLedger(f.root)!;
        try {
          ledger
            .prepare(
              "UPDATE managed_commands SET result=json_remove(result,'$.completionObserved') WHERE request_id=?",
            )
            .run(requestId);
        } finally {
          ledger.close();
        }

        const tool = randomUUID();
        const toolResult = randomUUID();
        const attachment = randomUUID();
        const answer = randomUUID();
        const session = { sessionId: sourceSessionId, cwd: f.workspace, entrypoint: "sdk-cli" };
        const nativeHistory = (source: string, separateTurn: boolean) => {
          const sameTurn = {
            type: "attachment",
            uuid: attachment,
            parentUuid: toolResult,
            attachment: { type: "queued_command", commandMode: "prompt", source_uuid: source },
          };
          const nextTurn = {
            type: "user",
            uuid: source,
            parentUuid: toolResult,
            message: { role: "user", content: text },
          };
          writeFileSync(
            f.transcript(sourceSessionId),
            [
              { type: "user", uuid: turnId, message: { role: "user", content: "Initial input" } },
              {
                type: "assistant",
                uuid: tool,
                parentUuid: turnId,
                message: { role: "assistant", content: [{ type: "tool_use", id: "read-1" }] },
              },
              {
                type: "user",
                uuid: toolResult,
                parentUuid: tool,
                message: {
                  role: "user",
                  content: [{ type: "tool_result", tool_use_id: "read-1" }],
                },
              },
              separateTurn ? nextTurn : sameTurn,
              {
                type: "assistant",
                uuid: answer,
                parentUuid: separateTurn ? source : attachment,
                message: {
                  role: "assistant",
                  stop_reason: null,
                  content: [{ type: "text", text: "Done" }],
                },
              },
            ]
              .map((row) => JSON.stringify({ ...row, ...session }))
              .join("\n") + "\n",
          );
        };
        const restarted = f.makeOwner();
        const ledgerReceipt = () => readControlReceipt(f.root, { requestId, deviceId });
        const receipt = () => restarted.receipt(ledgerReceipt(), deviceId);
        expect(ledgerReceipt()).toMatchObject({ status: "accepted", completionObserved: false });

        nativeHistory(requestId, true);
        expect(await receipt()).toMatchObject({ completionObserved: false });
        await expect(control(restarted, sessionId, "fork")).rejects.toThrow(
          "fork-cutoff-unavailable",
        );
        nativeHistory(randomUUID(), false);
        expect(await receipt()).toMatchObject({ completionObserved: false });
        await expect(control(restarted, sessionId, "fork")).rejects.toThrow(
          "fork-cutoff-unavailable",
        );

        nativeHistory(requestId, false);
        expect(await receipt()).toMatchObject({ completionObserved: true });
        expect(ledgerReceipt()).toMatchObject({ status: "accepted", completionObserved: true });
        const fork = await control(restarted, sessionId, "fork");
        const forkRecord = JSON.parse(
          readFileSync(path.join(f.root, "claude-managed", `${fork.sessionId}.json`), "utf8"),
        );
        expect(forkRecord.forkCutoff).toBe(answer);
        expect(
          f
            .frames()
            .filter((frame) => frame.type === "user")
            .map(({ uuid }) => uuid),
        ).toEqual([turnId, requestId]);
      },
    );

    it.each(["steer", "queue-steer"])(
      "keeps a %s receipt pending across the original result until the accepted input finishes",
      async (operation) => {
        const turnId = randomUUID();
        const requestId = randomUUID();
        let nativeStarted!: () => void;
        let nativeFinished!: () => void;
        const started = new Promise<void>((resolve) => {
          nativeStarted = resolve;
        });
        const finished = new Promise<void>((resolve) => {
          nativeFinished = resolve;
        });
        const f = fixture("2.1.332", 0, "steer-rollover", (live) => {
          if (live.turnId !== requestId) return;
          if (live.status === "running") nativeStarted();
          if (live.status === "idle") nativeFinished();
        });
        const { sessionId } = await create(f.owner);
        await control(f.owner, sessionId, "send", { requestId: turnId, text: "Initial input" });
        const text = "Accepted next input";
        const input =
          operation === "steer"
            ? { turnId, text }
            : {
                queuedSubmissionId: (await control(f.owner, sessionId, "queue-add", { text }))
                  .queuedSubmission.id,
              };
        expect(await control(f.owner, sessionId, operation, { requestId, ...input })).toMatchObject(
          {
            accepted: true,
            completed: false,
          },
        );
        const receipt = (id: string) =>
          f.owner.receipt(
            readControlReceipt(f.root, { requestId: id, deviceId: "browser-device-a" }),
          );
        await started;
        expect(await receipt(turnId)).toMatchObject({ completionObserved: true });
        expect(await receipt(requestId)).toMatchObject({
          operation,
          status: "accepted",
          completionObserved: false,
        });
        f.releaseResult();
        await finished;
        expect(await receipt(requestId)).toMatchObject({
          operation,
          status: "accepted",
          completionObserved: true,
        });
        expect(f.frames().filter((frame) => frame.type === "user")).toMatchObject([
          { uuid: turnId, message: { content: "Initial input" } },
          { uuid: requestId, priority: "next", message: { content: text } },
        ]);
      },
    );

    it.each(["person", "project agent"] as const)(
      "preserves the Claude Worker queue on a stop from the %s according to its source",
      async (source) => {
        const f = fixture("2.1.286", 0, "steer");
        const { sessionId } = await create(f.owner);
        const turn = randomUUID();
        await control(f.owner, sessionId, "send", { requestId: turn, text: "Running Worker" });
        expect(await f.owner.capabilities(sessionId, true)).toMatchObject({
          features: { "stop-pauses-queue": { available: true } },
        });
        const queued = await control(f.owner, sessionId, "queue-add", { text: "Next Worker task" });
        const request = { operation: "stop", sessionId, requestId: randomUUID(), turnId: turn };
        const stop = () => control(f.owner, sessionId, "stop", request);
        const result =
          source === "person"
            ? await withPersonStop(request, stop, f.owner.recordPersonStop)
            : await stop();
        expect(result).toMatchObject({ accepted: true });
        const schedule = await next(f.owner, sessionId);
        expect(schedule.next?.itemId ?? null).toBe(
          source === "person" ? null : queued.queuedSubmission.id,
        );
      },
    );

    it("does not mistake a successful natural language result for a completed goal", async () => {
      const f = fixture();
      const created = await create(f.owner);
      const id = created.sessionId;
      await control(f.owner, id, "goal-set", {
        goal: { objective: "Synthetic complete objective", tokenBudget: 100 },
      });
      const permit = await prepare(f.owner, id);
      await dispatch(f.owner, permit);
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      const state = new ClaudeHostStateStore(f.root, f.owner.bootId).read(id);
      expect(state.goal).toMatchObject({
        status: "paused",
        reason: "report-required",
        tokensUsed: 15,
      });
      expect((await next(f.owner, id)).next).toBeNull();
      await control(f.owner, id, "goal-set", {
        goal: { intent: "update", objective: "Same task at its known budget", tokenBudget: 15 },
      });
      expect(await f.owner.capabilities(id, true)).toMatchObject({
        features: { "goal-resume": { available: false, reason: "token-budget-exhausted" } },
      });
      await control(f.owner, id, "send", { text: "A manual follow up" });
      await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
      const args = f
        .frames()
        .filter((frame) => frame.args)
        .at(-1)!.args as string[];
      expect(args).not.toContain("--mcp-config");
    });

    it.each(["missing-usage", "cancelled"])(
      "keeps %s accounting gaps across budget edits and only resumes after explicit budget removal",
      async (mode) => {
        const f = fixture("2.1.286", 0, mode === "cancelled" ? "steer" : mode);
        const created = await create(f.owner);
        const id = created.sessionId;
        await control(f.owner, id, "goal-set", {
          goal: { objective: "Bounded task", tokenBudget: 100 },
        });
        const permit = await prepare(f.owner, id);
        await dispatch(f.owner, permit);
        if (mode === "cancelled") {
          await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("running");
          await control(f.owner, id, "stop", { turnId: permit.requestId });
        }
        await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
        const state = new ClaudeHostStateStore(f.root, f.owner.bootId);
        const before = state.read(id).goal!;
        expect(before).toMatchObject({ usageIncomplete: true, tokensUsed: 0 });
        expect(before.missingUsageStepIds).toContain(permit.itemId);
        expect(await f.owner.capabilities(id, true)).toMatchObject({
          features: { "goal-resume": { available: false, reason: "usage-unavailable" } },
        });
        await expect(control(f.owner, id, "goal-resume")).rejects.toThrow("usage-unavailable");
        await control(f.owner, id, "goal-set", {
          goal: { intent: "update", objective: "Revised bounded task" },
        });
        const updated = state.read(id).goal!;
        expect(updated.generation).not.toBe(before.generation);
        expect(updated).toMatchObject({
          tokenBudget: 100,
          tokensUsed: 0,
          elapsedMs: before.elapsedMs,
          usageIncomplete: true,
          status: "paused",
        });
        await control(f.owner, id, "goal-set", {
          goal: { intent: "update", objective: "Larger budget", tokenBudget: 1000 },
        });
        await expect(control(f.owner, id, "goal-resume")).rejects.toThrow("usage-unavailable");
        expect((await next(f.owner, id)).next).toBeNull();
        await control(f.owner, id, "goal-set", {
          goal: { intent: "update", objective: "Explicitly unbounded", tokenBudget: null },
        });
        await control(f.owner, id, "goal-resume");
        expect((await next(f.owner, id)).next).toMatchObject({
          kind: "goal",
          deviceId: "browser-device-a",
        });
        expect(state.read(id).goal).toMatchObject({
          tokenBudget: null,
          usageIncomplete: true,
          tokensUsed: 0,
        });
        await control(f.owner, id, "goal-set", {
          goal: { intent: "update", objective: "Bounded again", tokenBudget: 2000 },
        });
        expect((await next(f.owner, id)).next).toBeNull();
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      },
    );

    it("rejects attachment queue edits and attachment replacement while preserving a text item's original author", async () => {
      const f = fixture();
      const created = await create(f.owner);
      const id = created.sessionId;
      const attachmentRequestId = randomUUID();
      const attachment = await control(f.owner, id, "queue-add", {
        requestId: attachmentRequestId,
        input: [{ type: "text", text: "User attached file fixture" }],
      });
      const attachmentId = attachment.queuedSubmission.id;
      await expect(
        control(f.owner, id, "queue-update", {
          deviceId: "browser-device-b",
          queuedSubmissionId: attachmentId,
          text: "Replace pinned file",
        }),
      ).rejects.toThrow("queue-attachment-item-not-editable");
      const plain = await control(f.owner, id, "queue-add", { text: "Original text" });
      const plainId = plain.queuedSubmission.id;
      await expect(
        control(f.owner, id, "queue-update", {
          queuedSubmissionId: plainId,
          input: [{ type: "text", text: "Attachment input array" }],
        }),
      ).rejects.toThrow("queue-update-requires-text");
      await control(f.owner, id, "queue-update", {
        deviceId: "browser-device-b",
        queuedSubmissionId: plainId,
        text: "Edited text",
      });
      const state = new ClaudeHostStateStore(f.root, f.owner.bootId).read(id);
      expect(state.work.find((work) => work.id === plainId)).toMatchObject({
        input: "Edited text",
        deviceId: "browser-device-a",
        originDeviceId: "browser-device-a",
        requiresAttachments: false,
      });
      expect(state.work.find((work) => work.id === attachmentId)).toMatchObject({
        originRequestId: attachmentRequestId,
        deviceId: "browser-device-a",
        requiresAttachments: true,
      });
      expect(state.settledRequests).not.toContain(attachmentRequestId);
    });

    it("durably classifies rolled-back preflight rejection and preserves accepted receipts after a post-commit error", async () => {
      const f = fixture();
      const created = await create(f.owner);
      const id = created.sessionId;
      const request = {
        operation: "queue-add",
        sessionId: id,
        requestId: randomUUID(),
        deviceId: "browser-device-a",
        runtimeBootId: f.owner.bootId,
        expectedRevision: 9999,
        experimentalEnabled: true,
        text: "Stale input",
        publicInputHash: "d".repeat(64),
      };
      const error = await f.owner.request(request).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ClaudeHostControlPreflightError);
      expect((error as ClaudeHostControlPreflightError).result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "control-preflight-rejected",
        reason: "stale-Claude-revision",
        publicInputHash: "d".repeat(64),
      });
      expect(
        readControlReceipt(f.root, { requestId: request.requestId, deviceId: request.deviceId }),
      ).toMatchObject({ found: true, status: "not-dispatched" });
      expect(await f.owner.request(request)).toEqual(
        (error as ClaudeHostControlPreflightError).result,
      );
      const reused = await f.owner
        .request({ ...request, text: "Changed input" })
        .catch((caught: unknown) => caught);
      expect(reused).not.toBeInstanceOf(ClaudeHostControlPreflightError);
      expect(reused).toBeInstanceOf(Error);
      const original = ClaudeHostStateStore.prototype.command;
      const fault = vi
        .spyOn(ClaudeHostStateStore.prototype, "command")
        .mockImplementation(function (...args) {
          const result = original.apply(this, args);
          if (args[1].operation === "queue-add") throw new Error("synthetic post-commit crash");
          return result;
        });
      const committedId = randomUUID();
      const committedError = await control(f.owner, id, "queue-add", {
        requestId: committedId,
        text: "Committed input",
      }).catch((caught: unknown) => caught);
      fault.mockRestore();
      expect(committedError).not.toBeInstanceOf(ClaudeHostControlPreflightError);
      expect(
        readControlReceipt(f.root, { requestId: committedId, deviceId: request.deviceId }),
      ).toMatchObject({ found: true, status: "accepted" });
      expect(new ClaudeHostStateStore(f.root, f.owner.bootId).read(id).work).toHaveLength(1);
    });

    it("asks for a rescan when a scheduled candidate read fails", async () => {
      const f = fixture();
      const { sessionId } = await create(f.owner);
      await start(f.owner, sessionId);
      await control(f.owner, sessionId, "queue-add", { text: "Keep until the read recovers" });
      const failed = vi.spyOn(ClaudeHostStateStore.prototype, "read").mockImplementationOnce(() => {
        throw new Error("database is locked");
      });
      try {
        expect(await f.owner.request({ operation: "schedule-list" })).toEqual({
          sessions: [],
          skipped: true,
        });
        expect(failed).toHaveBeenCalled();
      } finally {
        failed.mockRestore();
      }
      expect(await f.owner.request({ operation: "schedule-list" })).toMatchObject({
        sessions: [{ sessionId, pending: true }],
      });
    });

    it("does not let another owner read-trigger recovery or claim scheduled work", async () => {
      const f = fixture();
      const sends = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
      const created = await create(f.owner);
      const id = created.sessionId;
      await start(f.owner, id);
      await expect(sends.mock.contexts[0]!.retireIfInactive()).resolves.toBe(true);
      await control(f.owner, id, "queue-add", { text: "Retain original owner" });
      await control(f.owner, id, "settings", { permissionMode: "plan" });
      const original = new ClaudeHostStateStore(f.root, f.owner.bootId).read(id);
      const second = f.makeOwner();
      expect(second.catalog()).toHaveLength(1);
      expect(await second.request({ operation: "schedule-list", sessionId: id })).toEqual({
        sessions: [],
        skipped: true,
      });
      await expect(second.request({ operation: "queue-list", sessionId: id })).rejects.toThrow(
        "session-managed-by-another-runtime",
      );
      await expect(
        second.request({
          operation: "rename",
          sessionId: id,
          deviceId: "browser-device-b",
          requestId: randomUUID(),
          runtimeBootId: second.bootId,
          expectedRevision: 0,
          experimentalEnabled: true,
          name: "Cannot steal",
        }),
      ).rejects.toThrow("session-managed-by-another-runtime");
      for (const operation of ["settings", "queue-add"] as const) {
        const requestId = randomUUID();
        const deviceId = "browser-device-b";
        const request = {
          operation,
          sessionId: id,
          requestId,
          deviceId,
          runtimeBootId: second.bootId,
          expectedRevision: 0,
          experimentalEnabled: true,
          ...(operation === "settings" ? { permissionMode: "plan" } : { text: "Cannot steal" }),
        };
        const reply = await second.request(request);
        expect(reply).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          requestId,
          error: "session-managed-by-another-runtime",
        });
        expect(await second.request(request)).toEqual(reply);
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          status: "not-dispatched",
          operation,
          requestId,
        });
      }
      expect(new ClaudeHostStateStore(f.root, f.owner.bootId).read(id)).toEqual(original);
    });

    it("releases the temporary settings lease without restoring an idle session", async () => {
      const f = fixture();
      const created = await create(f.owner);
      await f.owner.shutdown();
      const restored = f.makeOwner();
      await control(restored, created.sessionId, "settings", { permissionMode: "plan" });
      const second = f.makeOwner();
      expect(
        await control(second, created.sessionId, "settings", { permissionMode: "acceptEdits" }),
      ).toMatchObject({ accepted: true });
      expect(
        new ClaudeHostStateStore(f.root, second.bootId).read(created.sessionId).settings,
      ).toEqual({
        permissionMode: "acceptEdits",
      });
      expect(f.frames()).toEqual([]);
    });

    it.each(["expired permit", "changed revision echo"] as const)(
      "retries an undispatched queued input after a %s",
      async (failure) => {
        let complete!: () => void;
        const finished = new Promise<void>((resolve) => {
          complete = resolve;
        });
        const f = fixture("2.1.286", 0, "ordinary", (live) => {
          if (live.status === "idle" && live.lastOutcome === "succeeded") complete();
        });
        const { sessionId } = await create(f.owner);
        await control(f.owner, sessionId, "queue-add", { text: "Queued follow-up" });
        const permit = await prepare(f.owner, sessionId);
        const expired =
          failure === "expired permit"
            ? vi.spyOn(Date, "now").mockReturnValue(permit.expiresAt + 1)
            : undefined;
        try {
          await expect(
            dispatch(f.owner, {
              ...permit,
              expectedRevision: permit.expectedRevision + (expired ? 0 : 1),
            }),
          ).rejects.toThrow("schedule-permit-unavailable");
        } finally {
          expired?.mockRestore();
        }
        const { accepted: _accepted, expiresAt: _expiresAt, ...identity } = permit;
        await expect(
          f.owner.request({ ...identity, operation: "schedule-recover" }),
        ).resolves.toEqual({
          status: "not-dispatched",
        });
        expect(
          readControlReceipt(f.root, {
            requestId: identity.requestId,
            deviceId: identity.deviceId,
          }),
        ).toMatchObject({ found: false });
        expect(await next(f.owner, sessionId)).toMatchObject({
          paused: false,
          next: { itemId: permit.itemId, requestId: permit.requestId },
        });
        await expect(dispatch(f.owner, permit)).rejects.toThrow();
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(0);
        await expect(dispatch(f.owner, await prepare(f.owner, sessionId))).resolves.toMatchObject({
          accepted: true,
        });
        await finished;
        expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      },
    );

    it("restores a pending report stranded behind a stale scheduler pause on the first list", async () => {
      let complete!: () => void;
      const finished = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const f = fixture("2.1.286", 0, "ordinary", (live) => {
        if (live.status === "idle" && live.lastOutcome === "succeeded") complete();
      });
      const { sessionId } = await create(f.owner);
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      registerScheduleReportLead(f.owner, sessionId, "browser-device-a");
      host.addReport(sessionId, "browser-device-a", "Synthetic Worker result", randomUUID());
      const pending = host.read(sessionId).work[0]!;
      host.pause(sessionId, "scheduled-outcome-unknown");
      expect(
        readControlReceipt(f.root, { requestId: pending.requestId, deviceId: pending.deviceId }),
      ).toMatchObject({ found: false });
      await f.owner.shutdown();

      const restarted = f.makeOwner();
      expect(await next(restarted, sessionId)).toMatchObject({
        paused: false,
        next: { itemId: pending.id, requestId: pending.requestId, kind: "report" },
      });
      await expect(dispatch(restarted, await prepare(restarted, sessionId))).resolves.toMatchObject(
        {
          accepted: true,
        },
      );
      await finished;
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });

    it.each([
      ["revoked device", "schedule-permit-unavailable"],
      ["different idle turn", "stale-Claude-revision"],
      ["busy same turn", "session-busy"],
    ] as const)("rejects a prepared permit after %s", async (change, reason) => {
      const firstId = randomUUID();
      const done = deferred<void>();
      const f = fixture("2.1.286", 0, undefined, (live) => {
        if (live.status === "idle" && live.turnId === firstId) done.resolve();
      });
      const { sessionId } = await create(f.owner);
      await control(f.owner, sessionId, "send", {
        requestId: firstId,
        text: "Initialize the lead",
      });
      await done.promise;
      const deviceId = "browser-device-a";
      registerScheduleReportLead(f.owner, sessionId, deviceId);
      f.owner.queueReport(sessionId, deviceId, "One report", randomUUID());
      const captured = deferred<ClaudeManagedRunnerProcess>();
      const nativePrepare = ClaudeManagedRunnerProcess.prototype.prepare;
      const spy = vi
        .spyOn(ClaudeManagedRunnerProcess.prototype, "prepare")
        .mockImplementationOnce(function (this: ClaudeManagedRunnerProcess, executable) {
          captured.resolve(this);
          return nativePrepare.call(this, executable);
        });
      const permit = await prepare(f.owner, sessionId);
      const runner = await captured.promise;
      spy.mockRestore();
      if (change === "revoked device") {
        await f.owner.request({ operation: "schedule-invalidate", deviceId });
      } else {
        if (change === "different idle turn") runner.state.turnId = randomUUID();
        else runner.state.status = "running";
        runner.state.revision++;
      }
      const userInputs = () =>
        f
          .frames()
          .filter(({ type }) => type === "user")
          .map(({ uuid }) => uuid);
      if (change === "revoked device") {
        await expect(dispatch(f.owner, permit)).rejects.toThrow(reason);
        expect(userInputs()).toEqual([firstId]);
        return;
      }
      const refusal = {
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        error: reason,
        requestId: permit.requestId,
        sessionId,
        runtimeBootId: f.owner.bootId,
      };
      await expect(dispatch(f.owner, permit)).resolves.toEqual(refusal);
      expect(userInputs()).toEqual([firstId]);
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      expect(host.read(sessionId).work).toEqual([
        expect.objectContaining({
          id: permit.itemId,
          requestId: permit.requestId,
          status: "pending",
        }),
      ]);
      expect(host.read(sessionId).work[0]).not.toHaveProperty("dispatchedAt");
      await expect(dispatch(f.owner, permit)).rejects.toThrow("schedule-permit-unavailable");

      await expect(
        f.owner.request({
          operation: "schedule-recover",
          sessionId,
          itemId: permit.itemId,
          requestId: permit.requestId,
          deviceId,
          runtimeBootId: permit.runtimeBootId,
          permitId: permit.permitId,
        }),
      ).resolves.toEqual({ status: "not-dispatched" });
      const recovered = host.read(sessionId);
      expect(recovered).toMatchObject({ paused: false, reason: null });
      expect(recovered.automaticWorkFailures).toBeUndefined();
      expect(recovered.work).toEqual([
        expect.objectContaining({ id: permit.itemId, deviceId, status: "pending" }),
      ]);
      expect(recovered.work[0]!.requestId).not.toBe(permit.requestId);
      expect(readControlReceipt(f.root, { requestId: permit.requestId, deviceId })).toMatchObject({
        status: "not-dispatched",
        ack: refusal,
      });
      expect(userInputs()).toEqual([firstId]);

      runner.state.status = "idle";
      const retry = await prepare(f.owner, sessionId);
      expect(retry.requestId).toBe(recovered.work[0]!.requestId);
      await expect(dispatch(f.owner, retry)).resolves.toMatchObject({ accepted: true });
      await expect.poll(userInputs).toEqual([firstId, retry.requestId]);
    });

    it.each([
      ["report", "persisted before restart"],
      ["report", "queued after restart"],
      ["queue", "persisted before restart"],
      ["continue", "persisted before restart"],
      ["goal", "resumed after restart"],
    ] as const)(
      "dispatches recovered %s work once after an idle native frame advances the revision (%s)",
      async (kind, timing) => {
        const initialInput = randomUUID();
        const initialDone = deferred<void>();
        const workDone = deferred<void>();
        const advanced = deferred<void>();
        let workInput: string | undefined;
        let prepared: Record<string, unknown> | undefined;
        const f = fixture("2.1.286", 0, "schedule-revision", (live) => {
          if (live.status !== "idle") return;
          if (live.lastOutcome === "succeeded") {
            if (live.turnId === initialInput) initialDone.resolve();
            if (live.turnId === workInput) workDone.resolve();
          }
          if (
            prepared &&
            live.turnId === prepared.turnId &&
            Number(live.revision) > Number(prepared.revision)
          )
            advanced.resolve();
        });
        const { sessionId, sourceSessionId } = await create(f.owner);
        await control(f.owner, sessionId, "send", {
          requestId: initialInput,
          text: "First turn of the managed lead",
        });
        await initialDone.promise;
        const deviceId = "agentkib-local-owner";
        const text = {
          report: "Recovered Worker report",
          queue: "Recovered user input",
          continue: AUTO_CONTINUE_TEXT["claude-code"],
          goal: "Recovered goal objective",
        }[kind];
        const reportId = randomUUID();
        if (kind === "report") registerScheduleReportLead(f.owner, sessionId, deviceId);
        if (kind === "report" && timing === "persisted before restart")
          f.owner.queueReport(sessionId, deviceId, text, reportId);
        if (kind === "queue") await control(f.owner, sessionId, "queue-add", { deviceId, text });
        if (kind === "continue") {
          const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
          host.complete(sessionId, initialInput, {
            success: false,
            usage: null,
            deviceId,
            usageLimit: {
              kind: "five-hour",
              scope: null,
              message: "Synthetic rate limit",
              resetsAt: Date.now() + 60_000,
            },
          });
          const due = host.read(sessionId).usageLimit?.continueAt;
          expect(due).toEqual(expect.any(Number));
          expect(host.continueAfterLimit(sessionId, text, due!)).toBe("continued");
          expect(host.next(sessionId)).toMatchObject({ kind, status: "pending", input: text });
        }
        if (kind === "goal")
          await control(f.owner, sessionId, "goal-set", { deviceId, goal: { objective: text } });
        await f.owner.shutdown();

        const restarted = f.makeOwner();
        if (timing === "queued after restart")
          restarted.queueReport(sessionId, deviceId, text, reportId);
        if (kind === "goal") {
          expect(await next(restarted, sessionId)).toMatchObject({ next: null });
          expect(await restarted.live(sessionId, true)).toMatchObject({
            goal: { status: "paused", reason: "host-stopped" },
          });
          await control(restarted, sessionId, "goal-resume", { deviceId });
        }
        expect(await restarted.live(sessionId, true)).toMatchObject({ status: "idle" });
        expect(f.frames().filter(({ args }) => args)).toHaveLength(1);
        const listed = (await restarted.request({ operation: "schedule-list" })) as {
          sessions: Array<Record<string, any>>;
        };
        expect(listed.sessions).toHaveLength(1);
        const selected = listed.sessions[0]!;
        expect(selected).toMatchObject({
          sessionId,
          next: { kind, deviceId },
        });
        workInput = selected.next.requestId;
        const request = {
          operation: "schedule-prepare",
          sessionId,
          itemId: selected.next.itemId,
          requestId: workInput,
          deviceId,
          runtimeBootId: restarted.bootId,
          expectedRevision: selected.revision,
        };
        await expect(
          restarted.request({ ...request, expectedRevision: Number(selected.revision) + 1 }),
        ).rejects.toThrow("stale-Claude-revision");
        const permit = (await restarted.request(request)) as Record<string, any>;
        expect(permit).toMatchObject({ accepted: true });
        expect(f.frames().filter(({ args }) => args)).toHaveLength(2);
        await f.waitForResultGate("schedule-revision");
        prepared = await restarted.live(sessionId, true);
        expect(prepared).toMatchObject({
          status: "idle",
          executionLocation: "agentkib",
          revision: permit.expectedRevision,
        });
        f.releaseResult("schedule-revision");
        await advanced.promise;
        const afterFrame = await restarted.live(sessionId, true);
        expect(afterFrame).toMatchObject({
          status: "idle",
          turnId: prepared.turnId,
          executionLocation: prepared.executionLocation,
          queueAppendScope: prepared.queueAppendScope,
        });
        expect(afterFrame.revision).toBeGreaterThan(Number(prepared.revision));

        await expect(
          dispatch(restarted, { ...permit, expectedRevision: afterFrame.revision }),
        ).rejects.toThrow("schedule-permit-unavailable");
        await expect(dispatch(restarted, permit)).resolves.toMatchObject({ accepted: true });
        await workDone.promise;
        if (kind === "continue")
          expect(
            f.conversationPublished.mock.calls.some(
              ([id, type, item]) =>
                id === sessionId &&
                type === "item-upsert" &&
                item.id === workInput &&
                item.kind === "user-message",
            ),
          ).toBe(false);
        expect(await next(restarted, sessionId)).toMatchObject({ next: null });
        expect(await restarted.request({ operation: "schedule-list" })).toEqual({ sessions: [] });
        const frames = f.frames().filter(({ type }) => type === "user");
        const nativeContent = frames[1]?.message.content;
        if (kind === "goal") {
          expect(nativeContent).toContain(text);
          expect(nativeContent).toContain(`report_goal_step MCP tool for step ${permit.itemId}`);
        } else expect(nativeContent).toBe(text);
        const input = { type: "user", uuid: workInput, message: { content: nativeContent } };
        expect(frames).toMatchObject([{ uuid: initialInput }, input]);
        expect(
          readFileSync(f.transcript(sourceSessionId), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter(({ type }) => type === "user"),
        ).toMatchObject([{ uuid: initialInput }, input]);
      },
    );

    it("settles a cold receipt without an open window, a schedule read, or a running worker", async () => {
      const f = fixture();
      const pending = await create(f.owner);
      const untouched = await create(f.owner);
      const deviceId = "browser-device-a";
      const requestId = randomUUID();
      claimManagedCommand(f.root, requestId, pending.sessionId, "original-input", deviceId, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        runtimeBootId: f.owner.bootId,
      });
      dispatchManagedCommand(f.root, requestId);
      writeFileSync(
        f.transcript(pending.sourceSessionId),
        JSON.stringify({
          type: "user",
          uuid: requestId,
          entrypoint: "sdk-cli",
          sessionId: pending.sourceSessionId,
          message: { role: "user", content: "A synthetic input that reached Claude" },
        }) + "\n",
      );
      await f.owner.shutdown();
      const probe = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check");
      const retired = deferred<void>();
      const unsubscribe = observeManagedCommandResolutions(f.root, (resolved) => {
        if (resolved === requestId) retired.resolve();
      });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const restarted = f.makeOwner(undefined, undefined, 60_000);
      try {
        await vi.advanceTimersByTimeAsync(6_000);
        await retired.promise;
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          status: "accepted",
          completionObserved: false,
        });
        const probed = probe.mock.calls.map(([id]) => id);
        expect(probed).toContain(pending.sourceSessionId);
        expect(probed).not.toContain(untouched.sourceSessionId);
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      } finally {
        unsubscribe();
        vi.useRealTimers();
        await restarted.shutdown();
      }
    });

    it("retires a cold ordinary send missing from the native transcript without replay", async () => {
      const warm = deferred<void>();
      const f = fixture("2.1.332", 0, "ordinary", (live) => {
        if (live.status === "idle" && live.lastOutcome === "succeeded") warm.resolve();
      });
      const { sessionId, sourceSessionId } = await create(f.owner);
      const warmId = randomUUID();
      await control(f.owner, sessionId, "send", { requestId: warmId, text: "Warm up" });
      await warm.promise;
      await f.owner.shutdown();
      const requestId = randomUUID();
      const deviceId = seedInterruptedOrdinarySend(
        f,
        sessionId,
        sourceSessionId,
        warmId,
        requestId,
        true,
      );
      const receipt = () => readControlReceipt(f.root, { requestId, deviceId });
      expect(receipt()).toMatchObject({ status: "unknown", ack: null });

      const probes = [deferred<boolean>(), deferred<boolean>(), deferred<boolean>()];
      let attempt = 0;
      const start = ClaudeAutomaticReconciliation.prototype.start;
      vi.spyOn(ClaudeAutomaticReconciliation.prototype, "start").mockImplementation(
        function (this: ClaudeAutomaticReconciliation, reconcile, discover) {
          start.call(
            this,
            async (id, finalize) => {
              const settled = await reconcile(id, finalize);
              if (id === sessionId) probes[attempt++]?.resolve(finalize);
              return settled;
            },
            discover,
          );
        },
      );
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const restarted = f.makeOwner(undefined, undefined, 60_000);
      const release = retainManagedLedgerReaders(f.root);
      try {
        expect(restarted.bootId).not.toBe(f.owner.bootId);
        for (const [i, delay] of [5000, 10_000, 45_000].entries()) {
          await vi.advanceTimersByTimeAsync(delay + (i === 0 ? 1 : 0));
          expect(await probes[i]!.promise).toBe(i === 2);
          expect(receipt()).toMatchObject({
            status: "unknown",
            ack: i === 2 ? { accepted: false, recovery: "orphaned-claude-command" } : null,
          });
        }
        expect(
          await restarted.request({ operation: "live", sessionId, experimentalEnabled: true }),
        ).toMatchObject({ runtimeBootId: restarted.bootId, status: "idle", sendEnabled: true });
        expect(
          f
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ uuid }) => uuid),
        ).toEqual([warmId]);
      } finally {
        vi.useRealTimers();
        await restarted.shutdown();
        release();
      }
    });

    it.skipIf(process.platform === "win32")(
      "keeps live readable after a new send when a dispatched receipt remains and WAL sidecars change",
      async () => {
        const warmId = randomUUID();
        const anotherId = randomUUID();
        const warm = deferred<void>();
        const completed = deferred<void>();
        const f = fixture("2.1.332", 0, "ordinary", (live) => {
          if (live.status !== "idle" || live.lastOutcome !== "succeeded") return;
          if (live.turnId === warmId) warm.resolve();
          if (live.turnId === anotherId) completed.resolve();
        });
        const { sessionId, sourceSessionId } = await create(f.owner);
        await control(f.owner, sessionId, "send", { requestId: warmId, text: "Warm up" });
        await warm.promise;
        const oldId = randomUUID();
        const deviceId = seedInterruptedOrdinarySend(
          f,
          sessionId,
          sourceSessionId,
          warmId,
          oldId,
          false,
        );
        const release = retainManagedLedgerReaders(f.root);
        try {
          await expect(
            control(f.owner, sessionId, "send", { requestId: anotherId, text: "A new input" }),
          ).resolves.toMatchObject({ accepted: true, requestId: anotherId });
          await completed.promise;
          const ledgerFile = path.join(f.root, "codex-managed", "executions.sqlite");
          const checkpoint = openManagedLedger(f.root)!;
          checkpoint.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          checkpoint.close();
          const reader = withManagedLedgerReader(f.root, (database) => {
            database.prepare("PRAGMA table_info(managed_commands)").all();
            return database;
          })!;
          // Model the old live handle after an independent connection removed the sidecars.
          for (const suffix of ["-wal", "-shm"])
            renameSync(ledgerFile + suffix, `${ledgerFile}${suffix}.previous`);
          const staleRead = vi.spyOn(reader, "prepare").mockImplementation(() => {
            throw Object.assign(new Error("file is not a database"), { errcode: 26 });
          });
          await expect(
            f.owner.request({ operation: "live", sessionId, experimentalEnabled: true }),
          ).resolves.toMatchObject({ status: "idle", turnId: anotherId, sendEnabled: true });
          expect(staleRead).not.toHaveBeenCalled();
          expect(readControlReceipt(f.root, { requestId: oldId, deviceId })).toMatchObject({
            status: "unknown",
            ack: null,
          });
          expect(
            f
              .frames()
              .filter(({ type }) => type === "user")
              .map(({ uuid }) => uuid),
          ).toEqual([warmId, anotherId]);
        } finally {
          release();
        }
      },
    );

    it("finds an accepted queued input on cold startup and proves delivery from the transcript", async () => {
      const f = fixture();
      const { sessionId, sourceSessionId } = await create(f.owner);
      const deviceId = "browser-device-a";
      const requestId = randomUUID();
      const id = randomUUID();
      const current = new ClaudeHostStateStore(f.root, f.owner.bootId);
      current.update(sessionId, (state) =>
        state.work.push({
          id,
          requestId,
          deviceId,
          originDeviceId: deviceId,
          kind: "queue",
          status: "dispatched",
          input: "A synthetic queued input",
          requiresAttachments: false,
          createdAt: new Date().toISOString(),
          report: null,
          usage: null,
        }),
      );
      claimManagedCommand(f.root, requestId, sessionId, "original-input", deviceId, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        runtimeBootId: f.owner.bootId,
      });
      dispatchManagedCommand(f.root, requestId);
      finishManagedCommand(f.root, requestId, {
        requestId,
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
      });
      writeFileSync(
        f.transcript(sourceSessionId),
        JSON.stringify({
          type: "user",
          uuid: requestId,
          entrypoint: "sdk-cli",
          sessionId: sourceSessionId,
          message: { role: "user", content: "A synthetic queued input" },
        }) + "\n",
      );
      await f.owner.shutdown();
      const settled = deferred<void>();
      const retire = ClaudeHostStateStore.prototype.retireScheduleDispatchAfterReconcile;
      vi.spyOn(
        ClaudeHostStateStore.prototype,
        "retireScheduleDispatchAfterReconcile",
      ).mockImplementation(function (
        this: ClaudeHostStateStore,
        ...args: Parameters<typeof retire>
      ) {
        retire.apply(this, args);
        if (args[0] === sessionId) settled.resolve();
      });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const restarted = f.makeOwner(undefined, undefined, 60_000);
      try {
        await vi.advanceTimersByTimeAsync(6_000);
        await settled.promise;
        const host = new ClaudeHostStateStore(f.root, restarted.bootId);
        expect(host.peek(sessionId)).toMatchObject({
          paused: false,
          work: [{ id, requestId, status: "succeeded" }],
        });
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          status: "accepted",
          completionObserved: false,
        });
        expect(f.frames()).toEqual([]);
      } finally {
        vi.useRealTimers();
        await restarted.shutdown();
      }
    });

    it("holds a current-boot lease while another writer exists and restores sending after the automatic probe", async () => {
      const f = handoverFixture();
      const deviceId = "agentkib-local-owner";
      const { revision } = await f.owner.live(f.id, true);
      await expect(
        f.take({
          operation: "adopt-terminal",
          requestId: randomUUID(),
          deviceId,
          expectedRevision: revision,
        }),
      ).resolves.toMatchObject({ accepted: true });
      const leaseId = randomUUID();
      claimManagedCommand(f.root, leaseId, f.id, "interrupted release", deviceId, {
        operation: "release",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        runtimeBootId: f.owner.bootId,
      });
      dispatchManagedCommand(f.root, leaseId);
      f.setExternalOwner(f.id);
      const settled = deferred<void>();
      const unsubscribe = observeManagedCommandResolutions(f.root, (id) => {
        if (id === leaseId) settled.resolve();
      });
      try {
        const read = () =>
          f.owner.request({ operation: "live", sessionId: f.id, experimentalEnabled: true });
        expect(await read()).toMatchObject({ status: "outcome-unknown", sendEnabled: false });
        const receipt = () => readControlReceipt(f.root, { requestId: leaseId, deviceId });
        expect(receipt()).toMatchObject({ status: "unknown", ack: null });
        f.setExternalOwner(null);
        await settled.promise;
        expect(receipt()).toMatchObject({ status: "unknown", ack: { accepted: false } });
        expect(await read()).toMatchObject({ status: "idle", sendEnabled: true });
        expect(f.frames()).toEqual([]);
      } finally {
        unsubscribe();
      }
    }, 20_000);

    it("settles a committed release when the verified new terminal reconnects", async () => {
      const f = handoverFixture();
      const deviceId = "agentkib-local-owner";
      const { revision } = await f.owner.live(f.id, true);
      await expect(
        f.take({
          operation: "adopt-terminal",
          requestId: randomUUID(),
          deviceId,
          expectedRevision: revision,
        }),
      ).resolves.toMatchObject({ accepted: true });
      await expect(
        f.owner.request({
          operation: "release",
          sessionId: f.id,
          deviceId,
          requestId: randomUUID(),
          runtimeBootId: f.owner.bootId,
          expectedRevision: (await f.owner.live(f.id, true)).revision,
        }),
      ).resolves.toMatchObject({ accepted: true });
      const requestId = randomUUID();
      claimManagedCommand(f.root, requestId, f.id, "interrupted release", deviceId, {
        operation: "release",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        runtimeBootId: f.owner.bootId,
        nativeId: f.id,
      });
      dispatchManagedCommand(f.root, requestId);
      await f.owner.shutdown();
      f.registerForeground();
      const foreground = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess")
        .mockResolvedValue(undefined);
      const restarted = f.makeOwner(undefined, {
        source: f.bridge.terminalHandoverSource,
        finish: f.bridge.finishTerminalHandover,
        reportOwner: () => "lead-owner",
      });
      const accept = vi.fn();
      const acquire = () =>
        restarted.acquireNativeTerminal(
          f.source.target,
          {
            source: "reconnect",
            instanceId: randomUUID(),
            bindingId: f.source.bindingId,
            assertAuthorized: () => undefined,
          },
          accept,
        );
      const receipt = () => readControlReceipt(f.root, { requestId, deviceId });
      await expect(acquire()).rejects.toThrow("held:terminal-unverified");
      expect(accept).not.toHaveBeenCalled();
      expect(receipt()).toMatchObject({ status: "unknown", ack: null });
      foreground.mockResolvedValue({ pid: process.pid, start: "Fri Nov 30 05:00:00 2099" });
      await acquire();
      expect(accept).toHaveBeenCalledExactlyOnceWith(true);
      expect(receipt()).toMatchObject({ status: "accepted", ack: { requestId, accepted: true } });
      expect(f.frames()).toEqual([]);
    });

    it("keeps the unfinished queued opener separate from the pending steer on native exit", async () => {
      const exited = deferred<void>();
      const f = fixture("2.1.332", 0, "steer-exit", (live) => {
        if (
          live.steeringRecovery ||
          live.reason === "claude-steering-start-unconfirmed" ||
          live.reason === "control-outcome-unconfirmed"
        )
          exited.resolve();
      });
      const { sessionId } = await create(f.owner);
      await control(f.owner, sessionId, "queue-add", { text: "Open a scheduled turn" });
      const permit = await prepare(f.owner, sessionId);
      const { requestId: openerId } = permit;
      const steerId = randomUUID();
      const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
      expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true, completed: false });
      expect(
        await control(f.owner, sessionId, "steer", {
          requestId: steerId,
          turnId: openerId,
          text: "Pending steer",
        }),
      ).toMatchObject({ accepted: true, completed: false });
      await f.waitForResultGate(steerId);
      f.releaseResult(steerId);
      await exited.promise;
      const { snapshot } = JSON.parse(
        readFileSync(path.join(f.root, "claude-managed", `${sessionId}.json`), "utf8"),
      );
      expect(snapshot).toMatchObject({
        exitedForegroundTurnId: openerId,
        steeringRecovery: { version: 1, inputIds: [steerId] },
      });
      expect(host.read(sessionId).work).toMatchObject([{ requestId: openerId, status: "unknown" }]);
      const result = await f.owner.request({
        operation: "reconcile",
        sessionId,
        requestId: randomUUID(),
        deviceId: permit.deviceId,
      });
      expect(result).toMatchObject({ reconciled: true });
      expect(
        f
          .frames()
          .filter(({ type }) => type === "user")
          .map(({ uuid }) => uuid),
      ).toEqual([openerId, steerId]);
    });

    it("dispatches a new native turn once even when the previous receipt read reaches its deadline", async () => {
      const f = fixture();
      const { sessionId, sourceSessionId } = await create(f.owner);
      const deviceId = "browser-device-a";
      const oldId = randomUUID();
      const newId = randomUUID();
      const transcript = f.transcript(sourceSessionId);
      writeFileSync(transcript, "");
      const mark = captureClaudeTranscriptMark(transcript, sourceSessionId);
      expect(mark).toBeDefined();
      claimManagedCommand(f.root, oldId, sessionId, "previous input", deviceId, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        runtimeBootId: f.owner.bootId,
        transcriptMark: mark,
      });
      dispatchManagedCommand(f.root, oldId);
      appendFileSync(
        transcript,
        `${JSON.stringify({ type: "future", text: "x".repeat(2 * sessionLogs.SESSION_LOG_BLOCK_BYTES) })}\n`,
      );
      await f.owner.shutdown();
      const restarted = f.makeOwner();
      const { revision } = await restarted.live(sessionId, true);
      let now = 0;
      let reachedDeadline = false;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      const original = sessionLogs.openSessionLog;
      const reads = vi.spyOn(sessionLogs, "openSessionLog").mockImplementation(async (...args) => {
        const log = await original(...args);
        if (args[0] !== transcript) return log;
        return {
          ...log,
          readCurrent: async (...read) => {
            const result = await log.readCurrent(...read);
            reachedDeadline = true;
            now = 2_001;
            return result;
          },
        };
      });
      try {
        await expect(
          restarted.request({
            operation: "send",
            sessionId,
            requestId: newId,
            deviceId,
            runtimeBootId: restarted.bootId,
            expectedRevision: revision,
            experimentalEnabled: true,
            text: "Independent input after the bounded receipt check",
          }),
        ).resolves.toMatchObject({ accepted: true, requestId: newId });
      } finally {
        reads.mockRestore();
        clock.mockRestore();
      }
      expect(reachedDeadline).toBe(true);
      expect(readControlReceipt(f.root, { requestId: oldId, deviceId })).toMatchObject({
        status: "unknown",
        ack: { recovery: "orphaned-claude-command" },
      });
      expect(
        f
          .frames()
          .filter(({ type }) => type === "user")
          .map(({ uuid }) => uuid),
      ).toEqual([newId]);
    });

    it.each(["prepared", "dispatched"] as const)(
      "automatically reconciles an interrupted scheduled %s receipt without replay",
      async (phase) => {
        const f = fixture();
        const { sessionId } = await create(f.owner);
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        await control(f.owner, sessionId, "queue-add", { text: "Synthetic queued input" });
        const work = host.read(sessionId).work[0]!;
        host.claim(sessionId, work.id, work.deviceId);
        claimManagedCommand(f.root, work.requestId, sessionId, "schedule-proof", work.deviceId, {
          operation: "send",
          executionMode: "claude-managed",
          workspaceId: "workspace",
          runtimeBootId: f.owner.bootId,
        });
        host.dispatched(sessionId, work.id);
        if (phase === "dispatched") dispatchManagedCommand(f.root, work.requestId);
        host.pause(sessionId, "scheduled-outcome-unknown");
        await f.owner.shutdown();

        const restarted = f.makeOwner();
        expect(await next(restarted, sessionId)).toMatchObject({ paused: true, next: null });
        await expect(
          restarted.request({
            operation: "live",
            sessionId,
            experimentalEnabled: true,
          }),
        ).resolves.toMatchObject({ schedule: { paused: phase === "dispatched" } });
        if (phase === "dispatched")
          await expect(
            control(restarted, sessionId, "send", { text: "Independent next input" }),
          ).resolves.toMatchObject({ accepted: true });
        const schedule = await next(restarted, sessionId);
        expect(schedule.paused).toBe(phase === "dispatched");
        expect(
          readControlReceipt(f.root, { requestId: work.requestId, deviceId: work.deviceId }),
        ).toMatchObject({ status: phase === "prepared" ? "not-dispatched" : "unknown" });
        if (phase === "prepared") {
          expect(schedule.next).toMatchObject({ itemId: work.id });
          expect(schedule.next.requestId).not.toBe(work.requestId);
        } else {
          expect(schedule.next).toBeNull();
          expect(new ClaudeHostStateStore(f.root, restarted.bootId).read(sessionId)).toMatchObject({
            reason: "scheduled-input-unconfirmed",
            work: [{ id: work.id, outcomeUnconfirmed: true }],
          });
          expect(await restarted.request({ operation: "queue-list", sessionId })).toMatchObject({
            paused: true,
            requiresResume: true,
            unconfirmedItemIds: [work.id],
            data: [],
          });
        }
        const frames = f.frames().filter((frame) => frame.type === "user");
        expect(frames.map(({ uuid }) => uuid)).not.toContain(work.requestId);
      },
    );

    it.each([
      { scenario: "another writer still exists", reason: "writer-unconfirmed" },
      { scenario: "the owner probe throws", reason: "state-unknown" },
    ] as const)(
      "invalidates capabilities at both transitions and persists reconciliation when $scenario",
      async ({ reason }) => {
        const entered = deferred<void>();
        const continueProbe = deferred<void>();
        const unexpected = new Error("fixture owner probe failed unexpectedly");
        let gateNextProbe = false;
        let gated = false;
        const f = fixture("2.1.332", 0, "ordinary", (live) => {
          if (
            !gated &&
            (live.reconciliation as { phase?: unknown } | null)?.phase === "reconciling"
          )
            gateNextProbe = true;
        });
        const { sessionId, sourceSessionId } = await create(f.owner);
        const recordFile = path.join(f.root, "claude-managed", sessionId + ".json");
        const record = JSON.parse(readFileSync(recordFile, "utf8"));
        const deviceId = "browser-device-a";
        const turnId = randomUUID();
        record.snapshot = {
          ...record.snapshot,
          status: "outcome-unknown",
          reason: "control-outcome-unconfirmed",
          turnId,
          turnOrigin: "host",
          sendEnabled: false,
        };
        writeFileSync(recordFile, JSON.stringify(record));
        claimManagedCommand(f.root, turnId, sessionId, "abandoned input", deviceId, {
          operation: "send",
          executionMode: "claude-managed",
          workspaceId: "workspace",
          runtimeBootId: f.owner.bootId,
        });
        dispatchManagedCommand(f.root, turnId);
        await f.owner.shutdown();
        f.setExternalOwner(sourceSessionId);
        const owner = f.makeOwner();
        const read = (target = owner) =>
          target.request({ operation: "live", sessionId, experimentalEnabled: true });
        const before = (await read()) as Record<string, unknown>;
        const unchanged = {
          status: "idle",
          reason: before.reason,
          revision: before.revision,
        };
        expect(before).toMatchObject({ ...unchanged, reconciliation: { phase: "unconfirmed" } });
        f.capabilitiesInvalidated.mockClear();

        const originalProbe = ClaudeSessionOwnerProbe.prototype.check;
        const probe = vi
          .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
          .mockImplementation(async function (this: ClaudeSessionOwnerProbe, ...args) {
            if (gateNextProbe && args[0] === sourceSessionId) {
              gateNextProbe = false;
              gated = true;
              entered.resolve();
              await continueProbe.promise;
              if (reason === "state-unknown") throw unexpected;
            }
            return originalProbe.apply(this, args);
          });
        const request = { operation: "reconcile", sessionId, requestId: randomUUID(), deviceId };
        const lookup = (requestId: string) => readControlReceipt(f.root, { requestId, deviceId });
        const attempt = owner.request(request);
        try {
          await Promise.race([
            entered.promise,
            attempt.then(() => {
              throw new Error("reconcile did not reach the gated ownership probe");
            }),
          ]);
          expect(lookup(request.requestId)).toMatchObject({ found: true, operation: "reconcile" });
          expect(f.capabilitiesInvalidated).toHaveBeenCalledExactlyOnceWith(sessionId, {
            domains: ["capabilities"],
          });
          expect(await read()).toMatchObject({
            ...unchanged,
            reconciliation: { phase: "reconciling" },
            sendEnabled: false,
          });
          expect(
            await owner.request({
              operation: "capabilities",
              sessionId,
              experimentalEnabled: true,
            }),
          ).toMatchObject({
            features: {
              reconcile: { available: false },
            },
          });
          const duplicate = { ...request, requestId: randomUUID() };
          await expect(owner.request(duplicate)).rejects.toThrow("session-busy");
          expect(lookup(duplicate.requestId)).toMatchObject({ found: false });

          continueProbe.resolve();
          if (reason === "writer-unconfirmed")
            await expect(attempt).resolves.toMatchObject({
              reconciled: false,
              reason: "claude-owner-busy",
              live: { reconciliation: { phase: "unconfirmed" } },
            });
          else {
            await expect(attempt).rejects.toBe(unexpected);
            expect(lookup(request.requestId)).toMatchObject({ status: "unknown" });
          }
        } finally {
          continueProbe.resolve();
          await attempt.catch(() => undefined);
          probe.mockRestore();
        }

        const failed = { phase: "unconfirmed" };
        expect(await read()).toMatchObject({ ...unchanged, reconciliation: failed });
        expect(f.capabilitiesInvalidated.mock.calls).toEqual([
          [sessionId, { domains: ["capabilities"] }],
          [sessionId, { domains: ["capabilities"] }],
        ]);
        expect(await owner.capabilities(sessionId, true)).toMatchObject({
          features: { reconcile: { available: true } },
        });
        expect(lookup(turnId)).toMatchObject({
          status: "unknown",
          ack: null,
        });
        await owner.shutdown();
        const restarted = f.makeOwner();
        expect(await read(restarted)).toMatchObject({
          status: "idle",
          reconciliation: failed,
        });

        f.setExternalOwner(null);
        await expect(
          restarted.request({ ...request, requestId: randomUUID() }),
        ).resolves.toMatchObject({ reconciled: true, live: { reconciliation: null } });
        expect(await read(restarted)).toMatchObject({ status: "idle", reconciliation: null });
        expect(f.frames()).toEqual([]);
      },
    );

    it("scopes permit invalidation to its session while honoring device revocation during handshake", async () => {
      const f = fixture("2.1.286", 200);
      const first = await create(f.owner);
      const second = await create(f.owner);
      await control(f.owner, first.sessionId, "queue-add", { text: "A" });
      await control(f.owner, second.sessionId, "queue-add", { text: "B" });
      const pending = prepare(f.owner, second.sessionId);
      await expect
        .poll(() => f.frames().some((frame) => frame.request?.subtype === "initialize"))
        .toBe(true);
      await control(f.owner, first.sessionId, "queue-pause");
      const permit = await pending;
      expect(await dispatch(f.owner, permit)).toMatchObject({ accepted: true });
      await expect
        .poll(async () => (await f.owner.live(second.sessionId, true)).status)
        .toBe("idle");
      const third = await create(f.owner, { deviceId: "device-c" });
      await control(f.owner, third.sessionId, "queue-add", { deviceId: "device-c", text: "C" });
      const initializations = f
        .frames()
        .filter((frame) => frame.request?.subtype === "initialize").length;
      const revoked = prepare(f.owner, third.sessionId);
      const rejected = expect(revoked).rejects.toThrow("schedule-paused");
      await expect
        .poll(() => f.frames().filter((frame) => frame.request?.subtype === "initialize").length)
        .toBe(initializations + 1);
      f.owner.invalidateSchedulePermits(undefined, "device-c");
      await rejected;
      // The scheduler fences the pending item when its device loses permission.
      await f.owner.request({
        operation: "schedule-pause",
        sessionId: third.sessionId,
        deviceId: "device-c",
        requestId: randomUUID(),
        runtimeBootId: f.owner.bootId,
        reason: "authorization-revoked",
      });
      await expect(f.owner.live(third.sessionId, true)).resolves.toMatchObject({
        schedule: { paused: true, reason: "authorization-revoked" },
      });
      await expect(
        f.owner.request({ operation: "queue-list", sessionId: third.sessionId }),
      ).resolves.toMatchObject({
        paused: true,
        requiresResume: true,
        data: [{ status: "pending", deviceId: "device-c" }],
      });
      await expect(f.owner.live(second.sessionId, true)).resolves.toMatchObject({
        schedule: { paused: false, reason: null },
      });
      expect(f.frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });

    it("keeps actual external ownership separate from historical receipt uncertainty", async () => {
      const f = fixture();
      const created = await create(f.owner);
      const file = path.join(f.root, "claude-managed", `${created.sessionId}.json`);
      const record = JSON.parse(readFileSync(file, "utf8"));
      record.snapshot.status = "outcome-unknown";
      record.snapshot.reason = "synthetic unconfirmed request";
      writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
      f.setExternalOwner(created.sourceSessionId);
      expect(await f.owner.live(created.sessionId, true)).toMatchObject({
        status: "idle",
        ownershipReason: "claude-owner-busy",
      });
      const { features } = await f.owner.capabilities(created.sessionId, true);
      expect(features).not.toHaveProperty("end-process");
      expect(features).not.toHaveProperty("recovery-fork");
      expect(
        f.owner.catalog().find((row) => row.id === created.sessionId)?.continuation,
      ).toMatchObject({
        status: "idle",
        reason: "claude-owner-busy",
        ownershipReason: "claude-owner-busy",
      });
      expect(f.frames()).toEqual([]);
    });

    it.each(["independent-host-operation", "completing-send"] as const)(
      "keeps the observed turn running and settles only the matching receipt when %s is unresolved",
      async (kind) => {
        const f = fixture("2.1.286", 0, "steer");
        const created = await create(f.owner);
        const id = created.sessionId;
        const turnId = randomUUID();
        await control(f.owner, id, "send", {
          requestId: turnId,
          text: "Ongoing synthetic request",
        });
        await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("running");
        // This fixture starts its result gate on a priority clarification frame.
        await control(f.owner, id, "steer", {
          turnId,
          text: "Release through the synthetic result gate",
        });
        const unknownId = kind === "completing-send" ? turnId : randomUUID();
        if (kind === "independent-host-operation") {
          claimManagedCommand(
            f.root,
            unknownId,
            id,
            "synthetic host mutation",
            "browser-device-b",
            { operation: "queue-add" },
          );
          dispatchManagedCommand(f.root, unknownId);
        } else {
          const ledger = openManagedLedger(f.root)!;
          try {
            ledger
              .prepare(
                "UPDATE managed_commands SET phase='dispatched',result=NULL WHERE request_id=?",
              )
              .run(turnId);
          } finally {
            ledger.close();
          }
        }
        const lookup = () =>
          readControlReceipt(f.root, {
            requestId: unknownId,
            deviceId: kind === "completing-send" ? "browser-device-a" : "browser-device-b",
          });
        expect(lookup()).toMatchObject({ status: "unknown", ack: null });
        expect(await f.owner.live(id, true)).toMatchObject({
          status: "running",
          sendEnabled: false,
          stopEnabled: true,
          reason: null,
        });
        expect(f.owner.catalogContinuation(id)).toMatchObject({
          status: "running",
          executionLocation: "agentkib",
        });
        f.releaseResult();
        const metadata = () =>
          JSON.parse(readFileSync(path.join(f.root, "claude-managed", `${id}.json`), "utf8"));
        await expect.poll(() => metadata().snapshot.status).toBe("idle");
        expect(await f.owner.live(id, true)).toMatchObject({ status: "idle", reason: null });
        if (kind === "independent-host-operation") {
          expect(lookup()).toMatchObject({ status: "unknown", ack: null });
          finishManagedCommand(f.root, unknownId, {
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            requestId: unknownId,
            sessionId: id,
          });
        } else expect(lookup()).toMatchObject({ status: "accepted", completionObserved: true });
        expect(f.owner.catalogContinuation(id)).toMatchObject({
          status: "idle",
          executionLocation: "agentkib",
        });
        expect(f.owner.catalogContinuation(id)).not.toHaveProperty(
          "reason",
          "control-outcome-unconfirmed",
        );
      },
    );
    it.each(["unknown", "dispatched"] as const)(
      "offers Claude queue resume only after the %s dispatch is retired",
      async (status) => {
        const f = fixture();
        const { sessionId } = await create(f.owner);
        const original = await control(f.owner, sessionId, "queue-add", { text: "Previous input" });
        const nextInput =
          status === "unknown"
            ? await control(f.owner, sessionId, "queue-add", { text: "Next input" })
            : null;
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        host.pause(sessionId, status === "unknown" ? "scheduled-outcome-unknown" : "user-paused");
        const item = host.update(sessionId, (state) => {
          const work = state.work.find(({ id }) => id === original.queuedSubmission.id)!;
          work.status = status;
          return work;
        });

        expect(await f.owner.capabilities(sessionId, true)).toMatchObject({
          status: "idle",
          features: { "queue-resume": { available: false } },
        });
        await expect(control(f.owner, sessionId, "queue-resume")).rejects.toMatchObject({
          message: "control-outcome-unconfirmed",
          result: { controlOutcome: "not-dispatched" },
        });

        if (status === "dispatched") {
          expect(
            host.recoverScheduleDispatch(sessionId, {
              itemId: item.id,
              requestId: item.requestId,
              deviceId: item.deviceId,
            }),
          ).toBe("unknown");
        }
        host.retireScheduleDispatchAfterReconcile(sessionId);
        expect(host.read(sessionId)).toMatchObject({
          queueResumeRequired: true,
          work: [
            { id: item.id, status: "cancelled", outcomeUnconfirmed: true },
            ...(nextInput ? [{ id: nextInput.queuedSubmission.id, status: "pending" }] : []),
          ],
        });
        expect(await f.owner.capabilities(sessionId, true)).toMatchObject({
          features: { "queue-resume": { available: true } },
        });
        expect(await control(f.owner, sessionId, "queue-resume")).toMatchObject({
          accepted: true,
        });
        const resumed = host.read(sessionId);
        expect(resumed.queueResumeRequired).toBeUndefined();
        // Once the final dispatch is retired, an empty user pause has no work left to hold.
        expect(resumed.paused).toBe(false);
        expect(resumed.reason).toBeNull();
        expect(await next(f.owner, sessionId)).toMatchObject({
          next: nextInput ? { itemId: nextInput.queuedSubmission.id } : null,
        });
        expect(f.frames().filter((frame) => frame.type === "user")).toEqual([]);
      },
    );

    it.each(["writer-cleanup", "pending-lease"] as const)(
      "deletes only pending queue work during a Claude write lock (%s)",
      async (lock) => {
        const f = fixture("2.1.286");
        const { sessionId } = await create(f.owner);
        async function add(text: string) {
          return (await control(f.owner, sessionId, "queue-add", { text })).queuedSubmission.id;
        }
        const pending = await add("Remove this");
        const claimed = await add("Claim in progress");
        const dispatched = await add("Already dispatched");
        const unknown = await add("Outcome unconfirmed");
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        host.update(sessionId, (state) => {
          for (const work of state.work) {
            if (work.id === claimed) work.status = "claimed";
            if (work.id === dispatched) work.status = "dispatched";
            if (work.id === unknown) work.status = "unknown";
          }
        });
        const requestId = randomUUID();
        const deviceId = "browser-device-a";
        if (lock === "pending-lease") {
          claimManagedCommand(f.root, requestId, sessionId, "held writer lease", deviceId, {
            operation: "release",
            runtimeBootId: f.owner.bootId,
          });
          dispatchManagedCommand(f.root, requestId);
        } else {
          const file = path.join(f.root, "claude-managed", `${sessionId}.json`);
          const record = JSON.parse(readFileSync(file, "utf8"));
          record.snapshot.reason = "Claude process cleanup unconfirmed: fixture";
          writeFileSync(file, JSON.stringify(record));
        }
        const before = readControlReceipt(f.root, { requestId, deviceId });
        expect(await f.owner.capabilities(sessionId, false)).toMatchObject({
          features: { "queue-delete": { available: false } },
        });
        expect(await f.owner.capabilities(sessionId, true)).toMatchObject({
          status: "outcome-unknown",
          features: {
            send: { available: false },
            "queue-list": { available: true },
            "queue-delete": { available: true },
            "queue-add": { available: false },
            "queue-update": { available: false },
            "queue-reorder": { available: false },
            "queue-pause": { available: false },
            "queue-resume": { available: false },
          },
        });
        await expect(
          control(f.owner, sessionId, "queue-update", { queuedSubmissionId: pending, text: "No" }),
        ).rejects.toThrow("control-outcome-unconfirmed");
        for (const id of [claimed, dispatched, unknown])
          await expect(
            control(f.owner, sessionId, "queue-delete", { queuedSubmissionId: id }),
          ).rejects.toThrow("queue-item-unavailable");
        const deletionId = randomUUID();
        await expect(
          control(f.owner, sessionId, "queue-delete", {
            requestId: deletionId,
            queuedSubmissionId: pending,
          }),
        ).resolves.toMatchObject({ accepted: true, completed: true });
        expect(readControlReceipt(f.root, { requestId: deletionId, deviceId })).toMatchObject({
          status: "accepted",
        });
        expect(readControlReceipt(f.root, { requestId, deviceId })).toEqual(before);
        expect(await f.owner.request({ operation: "queue-list", sessionId })).toMatchObject({
          data: [
            { id: claimed, status: "claimed" },
            { id: dispatched, status: "claimed" },
            { id: unknown, status: "unknown" },
          ],
        });
        expect(host.read(sessionId).work).toMatchObject([
          { id: pending, status: "cancelled", input: "" },
          { id: claimed, status: "claimed" },
          { id: dispatched, status: "dispatched" },
          { id: unknown, status: "unknown" },
        ]);
        expect(await f.owner.capabilities(sessionId, true)).toMatchObject({
          features: { "queue-delete": { available: false } },
        });
        expect(f.frames()).toEqual([]);
      },
    );

    it.each(["claim", "delete"] as const)(
      "commits only the first queue operation after a writer lock (%s wins)",
      async (winner) => {
        const f = fixture("2.1.286");
        const { sessionId } = await create(f.owner);
        const queued = await control(f.owner, sessionId, "queue-add", {
          text: "First writer wins",
        });
        const queuedSubmissionId = queued.queuedSubmission.id;
        const host = new ClaudeHostStateStore(f.root, f.owner.bootId);
        const lockId = randomUUID();
        const deviceId = "browser-device-a";
        claimManagedCommand(f.root, lockId, sessionId, "held writer lease", deviceId, {
          operation: "release",
        });
        dispatchManagedCommand(f.root, lockId);
        const settle = () =>
          finishManagedCommand(f.root, lockId, { accepted: true, completed: true });
        const deletionId = randomUUID();
        const remove = () =>
          control(f.owner, sessionId, "queue-delete", {
            queuedSubmissionId,
            requestId: deletionId,
          });
        const claim = () => host.claim(sessionId, queuedSubmissionId, deviceId);
        if (winner === "claim") {
          const command = ClaudeHostStateStore.prototype.command;
          vi.spyOn(ClaudeHostStateStore.prototype, "command").mockImplementationOnce(function (
            this: ClaudeHostStateStore,
            ...args
          ) {
            settle();
            expect(claim().status).toBe("claimed");
            return command.apply(this, args);
          });
          await expect(remove()).rejects.toThrow("queue-item-unavailable");
          expect(readControlReceipt(f.root, { requestId: deletionId, deviceId })).toMatchObject({
            status: "not-dispatched",
            ack: { reason: "queue-item-unavailable" },
          });
        } else {
          expect(await remove()).toMatchObject({ accepted: true });
          settle();
          expect(claim).toThrow("stale-schedule-item");
        }
        expect(host.read(sessionId).work).toMatchObject([
          {
            id: queuedSubmissionId,
            status: winner === "claim" ? "claimed" : "cancelled",
            input: winner === "claim" ? "First writer wins" : "",
          },
        ]);
      },
    );

    it("keeps legacy send and queue reads below the advanced control version", async () => {
      const f = fixture("2.1.263");
      const created = await create(f.owner);
      const id = created.sessionId;
      const queuedId = randomUUID();
      new ClaudeHostStateStore(f.root, f.owner.bootId).update(id, (state) => {
        state.paused = true;
        state.work.push({
          id: queuedId,
          requestId: randomUUID(),
          deviceId: "browser-device-a",
          originDeviceId: "browser-device-a",
          kind: "queue",
          status: "pending",
          input: "Previously queued",
          requiresAttachments: false,
          createdAt: new Date().toISOString(),
          report: null,
          usage: null,
        });
      });
      expect(await f.owner.capabilities(id, true)).toMatchObject({
        features: {
          send: { available: true },
          steer: { available: false },
          settings: { available: false },
          "queue-list": { available: true },
          "queue-add": { available: false },
          "queue-delete": { available: false },
          "queue-resume": { available: false },
        },
      });
      expect(await f.owner.request({ operation: "queue-list", sessionId: id })).toMatchObject({
        available: true,
        paused: true,
        data: [
          {
            id: queuedId,
            status: "pending",
            input: [{ type: "text", text: "Previously queued" }],
          },
        ],
      });
      expect(await f.owner.settingsState(id)).toMatchObject({
        available: false,
        reason: "unsupported-Claude-version",
      });
      const controls = [
        { operation: "steer", turnId: randomUUID(), text: "No advanced dispatch" },
        { operation: "settings", permissionMode: "plan" },
        { operation: "queue-add", text: "No advanced dispatch" },
        { operation: "queue-update", queuedSubmissionId: queuedId, text: "Keep original" },
        { operation: "queue-delete", queuedSubmissionId: queuedId },
        { operation: "queue-steer", queuedSubmissionId: queuedId },
        { operation: "queue-reorder", queuedSubmissionIds: [queuedId] },
        { operation: "queue-pause" },
        { operation: "queue-resume" },
      ];
      const deviceId = "browser-device-a";
      const { revision } = await f.owner.live(id, true);
      for (const fields of controls) {
        const requestId = randomUUID();
        const request = {
          ...fields,
          sessionId: id,
          requestId,
          deviceId,
          expectedRevision: revision,
          runtimeBootId: f.owner.bootId,
          experimentalEnabled: true,
        };
        const declined = await f.owner.request(request).catch((error: unknown) => {
          if (!(error instanceof ClaudeHostControlPreflightError)) throw error;
          expect(error.message).toBe("unsupported-Claude-version");
          return error.result;
        });
        expect(declined).toMatchObject({
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          requestId,
        });
        expect(await f.owner.request(request)).toEqual(declined);
        expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
          status: "not-dispatched",
          operation: fields.operation,
          requestId,
        });
      }
      expect(new ClaudeHostStateStore(f.root, f.owner.bootId).read(id)).toMatchObject({
        paused: true,
        settings: {},
        work: [{ id: queuedId, input: "Previously queued", status: "pending" }],
      });
      expect(f.frames()).toHaveLength(0);
    });

    it.each(["rename", "fork"])(
      "records unknown before %s filesystem side effects and never replays them after a receipt-commit crash",
      async (operation) => {
        const f = fixture();
        const created = await create(f.owner);
        const id = created.sessionId;
        await control(f.owner, id, "send", { text: "Completed source turn" });
        await expect.poll(async () => (await f.owner.live(id, true)).status).toBe("idle");
        const live = await f.owner.live(id, true);
        const request = {
          operation,
          sessionId: id,
          deviceId: "browser-device-a",
          requestId: randomUUID(),
          runtimeBootId: f.owner.bootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...(operation === "rename" ? { name: "Durable rename" } : {}),
        };
        const original = ClaudeHostStateStore.prototype.command;
        const fault = vi
          .spyOn(ClaudeHostStateStore.prototype, "command")
          .mockImplementation(function (...args) {
            if (args[1].operation === operation)
              throw new Error("synthetic crash before receipt commit");
            return original.apply(this, args);
          });
        const failed = await f.owner.request(request).catch((error: unknown) => error);
        expect(failed).toBeInstanceOf(Error);
        expect((failed as Error).message).toContain("synthetic crash");
        expect(failed).not.toBeInstanceOf(ClaudeHostControlPreflightError);
        fault.mockRestore();
        expect(
          readControlReceipt(f.root, { requestId: request.requestId, deviceId: request.deviceId }),
        ).toMatchObject({ found: true, status: "unknown", operation });
        const history = readFileSync(f.transcript(created.sourceSessionId), "utf8");
        const catalog = f.owner.catalog();
        expect(await f.owner.request(request)).toMatchObject({
          accepted: false,
          controlOutcome: "unknown",
        });
        expect(readFileSync(f.transcript(created.sourceSessionId), "utf8")).toBe(history);
        expect(f.owner.catalog()).toEqual(catalog);
        expect(
          readControlReceipt(f.root, {
            requestId: request.requestId,
            deviceId: "browser-device-b",
          }),
        ).toMatchObject({ found: false });
      },
    );
  },
);
