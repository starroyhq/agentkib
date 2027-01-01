// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { once } from "node:events";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { ClaudeBridgeReportStore } from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import {
  DSH_BRIDGE_PATHS,
  DSH_BRIDGE_PLUGIN_VERSION,
  DSH_BRIDGE_PROTOCOL,
  PROJECT_AGENT_MAX_WORKERS,
  PROJECT_AGENT_URGENT_TODO,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_FEATURE_VERSIONS,
  RUNTIME_METHODS,
  SCOPE_CHANGED_NOTIFICATION,
  sessionProviderCapabilities,
  type ScopeStamp,
  type DshBridgeServices,
} from "@agentkib/runtime-protocol";
import {
  createConversationStore,
  groupConversationEvents,
  type ConversationItem,
  type SessionStreamEvent,
} from "@agentkib/conversation-state";
import { callLeadTool, post as postDshBridge } from "../../../packages/dsh-bridge-plugin/client.js";
import { DshBridge } from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import { probeDshWriter } from "../../../packages/backend/src/agents/dsh/dsh-writer";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import {
  createIdlePromptPermits,
  startIdlePrompt,
} from "../../../packages/dsh-bridge-plugin/idle-prompt.js";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { installManagedClaimObserver } from "../../../packages/backend/src/managed/d4-claim-observer";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import { projectAgentResponseError } from "../electron/main/web/project-agent-response-error";
import { approveLegacyBrowser } from "../electron/main/web/legacy-pairing-fixture";
import { AttachmentStore } from "../electron/main/web/attachments";
import { WebAccessService, createWebControlState } from "../electron/main/web/service";
import { ClaudeHostScheduler } from "../electron/main/web/claude-scheduler";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { SessionStore } from "../../../packages/backend/src/session-store";
import { SessionProviderRegistry } from "../../../packages/backend/src/session-provider";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { ClaudeSessionProvider } from "../../../packages/backend/src/agents/claude/session-provider";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { ClaudeManagedRunnerProcess } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { ClaudeUndispatchedError } from "../../../packages/backend/src/agents/claude/claude-runner-errors";
import { ClaudeSendHistory } from "../../../packages/backend/src/agents/claude/claude-send-history";
import * as claudeRunnerSpawn from "../../../packages/backend/src/agents/claude/claude-runner-spawn";
import { ClaudeSessionOwnerProbe } from "../../../packages/backend/src/agents/claude/claude-session-owner";
import { CatalogCheckoutWork } from "../../../packages/backend/src/catalog-checkout-work";
import { Commands } from "../../../packages/backend/src/commands";
import * as effectPort from "../../../packages/backend/src/managed/effect-port";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { openReadDeliveryService } from "../../../packages/backend/src/sessions/read-delivery-service";
import { LeadResumeGuards } from "../../../packages/backend/src/orchestration/lead-resume-guard";
import { readCatalogCheckoutFacts } from "../../../packages/backend/src/git-checkouts";
import {
  claimManagedCommand,
  openManagedLedger,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import { BackendStore } from "../../../packages/backend/src/store";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { LeadUsageCycles } from "../../../packages/backend/src/orchestration/lead-usage-cycles";
import { WorkerAdmissionObservation } from "../../../packages/backend/src/orchestration/worker-admission-observation";
import { WorkerReviewLedger } from "../../../packages/backend/src/worker-review/ledger";
import { MacOwnedProcessTree } from "../../../packages/backend/src/mac-owned-process-tree";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { BackendTaskError } from "../../../packages/backend/src/task-executor";
import conversationBlockReplay from "../../../packages/runtime-protocol/test/fixtures/conversation-block-replay.json";
import { connectRuntimeClaudeTerminal } from "./fixtures/claude-bridge";
import { claudeRelayEnabled, startClaudeRelay } from "./fixtures/claude-relay-harness";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { fakeDevinAcp } from "./fixtures/fake-devin-acp";

interface TranscriptReads {
  file: string;
  syncReads: number;
  syncBytes: number;
  largestSyncRead: number;
  asyncBytes: number;
  streams: Array<{ bytesRead: number }>;
  wholeFileReads: string[];
}

const transcriptReads = vi.hoisted(() => ({
  active: undefined as TranscriptReads | undefined,
  forFile(file: unknown) {
    const active = this.active;
    if (!active) return undefined;
    const path =
      file instanceof URL && file.protocol === "file:" ? fileURLToPath(file) : String(file);
    return path === active.file ? active : undefined;
  },
  forbidWholeFile(file: unknown, api: string) {
    const active = this.forFile(file);
    if (!active) return;
    active.wholeFileReads.push(api);
    throw new Error(`Unbounded handover transcript read through ${api}`);
  },
}));

const recordWriteFault = vi.hoisted(() => ({
  active: undefined as
    | {
        target: string;
        directory: string;
        stage: "rename" | "directory-sync";
        renamed: boolean;
        failed: boolean;
      }
    | undefined,
  fail() {
    this.active!.failed = true;
    throw Object.assign(new Error("Injected managed record I/O failure"), { code: "EIO" });
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const opened = new Map<number, Parameters<typeof fs.openSync>[0]>();
  const file = (input: unknown) => (typeof input === "number" ? opened.get(input) : input);
  const mocked = {
    ...fs,
    promises: await import("node:fs/promises"),
    openSync: ((path, flags, mode) => {
      const fd = fs.openSync(path, flags, mode);
      opened.set(fd, path);
      return fd;
    }) as typeof fs.openSync,
    closeSync(fd: number) {
      fs.closeSync(fd);
      opened.delete(fd);
    },
    renameSync(from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) {
      const active = recordWriteFault.active;
      if (!active || active.target !== String(to)) return fs.renameSync(from, to);
      if (active.stage === "rename") recordWriteFault.fail();
      fs.renameSync(from, to);
      active.renamed = true;
    },
    fsyncSync(fd: number) {
      const active = recordWriteFault.active;
      if (active?.stage === "directory-sync" && active.renamed && file(fd) === active.directory)
        recordWriteFault.fail();
      fs.fsyncSync(fd);
    },
    readSync: ((...args: Parameters<typeof fs.readSync>) => {
      const bytes = Reflect.apply(fs.readSync, fs, args) as number;
      const reads = transcriptReads.forFile(file(args[0]));
      if (reads) {
        reads.syncReads++;
        reads.syncBytes += bytes;
        reads.largestSyncRead = Math.max(reads.largestSyncRead, bytes);
      }
      return bytes;
    }) as typeof fs.readSync,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      transcriptReads.forbidWholeFile(file(args[0]), "readFileSync");
      return Reflect.apply(fs.readFileSync, fs, args);
    }) as typeof fs.readFileSync,
    readFile: ((...args: Parameters<typeof fs.readFile>) => {
      transcriptReads.forbidWholeFile(file(args[0]), "readFile");
      return Reflect.apply(fs.readFile, fs, args);
    }) as typeof fs.readFile,
    createReadStream: ((path, options) => {
      const range = options && typeof options === "object" ? options : undefined;
      const input = typeof range?.fd === "number" ? file(range.fd) : path;
      const reads = transcriptReads.forFile(input);
      if (!reads) return fs.createReadStream(path, options);
      if (!Number.isFinite(range?.end)) transcriptReads.forbidWholeFile(input, "createReadStream");
      const stream = fs.createReadStream(path, options);
      reads.streams.push(stream);
      return stream;
    }) as typeof fs.createReadStream,
  };
  return { ...mocked, default: mocked };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const mocked = {
    ...fs,
    open: (async (...args) => {
      const handle = await fs.open(...args);
      const read = handle.read.bind(handle);
      const readFile = handle.readFile.bind(handle);
      handle.read = (async (...parameters: Parameters<typeof handle.read>) => {
        const reads = transcriptReads.forFile(args[0]);
        const response = (await Reflect.apply(read, handle, parameters)) as { bytesRead: number };
        if (reads) reads.asyncBytes += response.bytesRead;
        return response;
      }) as typeof handle.read;
      handle.readFile = (async (...parameters: Parameters<typeof handle.readFile>) => {
        transcriptReads.forbidWholeFile(args[0], "FileHandle.readFile");
        return Reflect.apply(readFile, handle, parameters);
      }) as typeof handle.readFile;
      return handle;
    }) as typeof fs.open,
    readFile: (async (...args: Parameters<typeof fs.readFile>) => {
      transcriptReads.forbidWholeFile(args[0], "fs.promises.readFile");
      return Reflect.apply(fs.readFile, fs, args);
    }) as typeof fs.readFile,
  };
  return { ...mocked, default: mocked };
});

// The real backend starts this offline executable.
const syntheticCli = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  const mode = fs.readFileSync(path.resolve(__dirname,'..','mode'),'utf8');
  console.log((mode.startsWith('hold-interrupt') ? '2.1.299' : '2.1.286') + ' (Claude Code)');
  process.exit(0);
}
if (args[0] === 'agents' && args[1] === '--json') { console.log('[]'); process.exit(0); }
const log = value => fs.appendFileSync(process.env.PARITY_LOG, JSON.stringify(value) + '\n');
log({ args, cwd: process.cwd() });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const nativeId = (args.find(a=>a.startsWith('--session-id=')) || args.find(a=>a.startsWith('--resume='))).split('=')[1];
const folder = path.join(process.env.CLAUDE_CONFIG_DIR,'projects',process.cwd().replace(/[^a-zA-Z0-9]/g,'-'));
const mode = () => fs.readFileSync(process.env.PARITY_MODE,'utf8');
if (!args.includes('--no-session-persistence') && mode() !== 'no-history') fs.mkdirSync(folder,{recursive:true});
const transcript = path.join(folder,nativeId+'.jsonl');
let first, steering, questionTool;
const append = row => {
  if (mode() !== 'no-history')
    fs.appendFileSync(transcript,JSON.stringify({sessionId:nativeId,cwd:process.cwd(),timestamp:new Date().toISOString(),...row})+'\n');
};
const emitCommentaryAndTools = async (port, toolFirst) => {
  let parentUuid = first;
  const stream = event => send({type:'stream_event',session_id:nativeId,parent_tool_use_id:null,event});
  const assistant = (messageId, block, apiBlockIndex) => {
    const uuid = crypto.randomUUID();
    const message = {id:messageId,role:'assistant',model:'fixture-model',content:[block]};
    append({type:'assistant',uuid,parentUuid,entrypoint:'sdk-cli',apiBlockIndex,message:{...message,stop_reason:'tool_use'}});
    send({type:'assistant',uuid,session_id:nativeId,parent_tool_use_id:null,message});
    parentUuid = uuid;
  };
  const result = toolId => {
    const uuid = crypto.randomUUID();
    const message = {role:'user',content:[{type:'tool_result',tool_use_id:toolId,content:'Fixture tool result'}]};
    append({type:'user',uuid,parentUuid,entrypoint:'sdk-cli',message});
    send({type:'user',uuid,session_id:nativeId,parent_tool_use_id:null,message});
    parentUuid = uuid;
  };
  const tool = id => ({type:'tool_use',id,name:'Read',input:{file_path:path.join(process.cwd(),'notes.txt')}});
  const before = 'toolu_fixture_before_commentary';
  assistant('msg_fixture_before_commentary',tool(before));
  result(before);

  // Real SDK output gives each completed block a singleton assistant frame and its JSONL UUID.
  // Stream indices are API-message-wide, while the singleton text frame has index zero.
  const messageId = 'msg_fixture_commentary';
  stream({type:'message_start',message:{id:messageId,role:'assistant',model:'fixture-model',content:[]}});
  const thinking = {type:'thinking',thinking:'Fixture reasoning',signature:'fixture'};
  stream({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}});
  assistant(messageId,thinking,0);
  stream({type:'content_block_stop',index:0});
  const text = {type:'text',text:${JSON.stringify(conversationBlockReplay.native.text)}};
  stream({type:'content_block_start',index:1,content_block:{type:'text',text:''}});
  stream({type:'content_block_delta',index:1,delta:{type:'text_delta',text:text.text}});
  const confirmText = () => {
    assistant(messageId,text,1);
    stream({type:'content_block_stop',index:1});
  };
  if (!toolFirst) confirmText();
  const after = 'toolu_fixture_after_commentary';
  stream({type:'content_block_start',index:2,content_block:{...tool(after),input:{}}});
  assistant(messageId,tool(after),2);
  stream({type:'content_block_stop',index:2});
  // The neighboring tool can confirm before the text's own singleton.
  if (toolFirst) confirmText();
  stream({type:'message_stop'});
  result(after);
  fs.appendFileSync(transcript, JSON.stringify({
    type:'api-request-blob',hash:'fixture',sessionId:nativeId,
    message:{id:messageId,role:'assistant',content:[thinking,text,tool(after)]},
  }) + '\n');

  const barrier = await fetch('http://127.0.0.1:'+port+'/finish');
  if (!barrier.ok) throw new Error('fixture finish barrier failed');
  return parentUuid;
};
const finish = async () => {
  const m = mode();
  const configArg = args[args.indexOf('--mcp-config')+1];
  if (args.includes('--mcp-config') && !m.includes('no-report')) {
    const config = JSON.parse(fs.readFileSync(configArg,'utf8'));
    const lanes = config.mcpServers.agentkib_workers;
    const server = lanes || Object.values(config.mcpServers)[0];
    const headers = {'Content-Type':'application/json', Accept:'application/json, text/event-stream'};
    const init = await fetch(server.url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'offline-fixture',version:'1'}}})});
    const sid = init.headers.get('mcp-session-id'); await init.text(); headers['mcp-session-id']=sid;
    await fetch(server.url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
    if (lanes) {
      // A lead: list its lanes through the tools AgentKib gave it.
      const request = async (id,method,params) => {
        const result = await fetch(server.url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
        return (await result.json()).result;
      };
      const menu = await request(2,'tools/list',{});
      const results = await Promise.all(['worker_list','worker_open','worker_close'].map(async (name,index) =>
        JSON.parse((await request(3+index,'tools/call',{name,arguments:{}})).content[0].text)));
      log({workerTools:menu.tools.map(tool=>tool.name),workers:results[0],retiredTools:results.slice(1)});
      if (m.includes('todo-fixture')) {
        const todos = [];
        for (const urgency of ['normal','blocking']) {
          const result = await request(6+todos.length,'tools/call',{name:'worker_usertodo',arguments:{
            action:'add',kind:'action',title:'Fixture '+urgency,body:'Private fixture',urgency,
          }});
          todos.push(JSON.parse(result.content[0].text));
        }
        log({todos});
      }
    } else {
    const result = await fetch(server.url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'report_goal_step',arguments:{reportId:crypto.randomUUID(),outcome:m.includes('continue')?'continue':'complete',summary:'Synthetic verified work',evidence:['offline fixture assertion'],remainingWork:m.includes('continue')?['next fixture step']:[]}}})});
    const text = await result.text(); log({report:JSON.parse(text)});
    }
  }
  const uuid=crypto.randomUUID();
  const commentaryParent = m.startsWith('commentary-tools:') ? await emitCommentaryAndTools(...m.split(':').slice(1)) : undefined;
  if (m === 'tool-details') {
    const call = {role:'assistant',content:[
      {type:'tool_use',id:'toolu_bash',name:'Bash',input:{command:'printf fixture-output'}},
      {type:'tool_use',id:'toolu_worker',name:'mcp__agentkib-bridge__worker_send',input:{worker:'fixture',message:'Review the checks'}},
    ]};
    const bash = {role:'user',content:[{type:'tool_result',tool_use_id:'toolu_bash',content:[]}]};
    const bashResult = {stdout:'fixture-output',stderr:''};
    const worker = {role:'user',content:[{type:'tool_result',tool_use_id:'toolu_worker',content:[]}]};
    const workerResult = [{type:'text',text:'Worker accepted the request'}];
    append({type:'assistant',uuid:crypto.randomUUID(),message:call});
    append({type:'user',uuid:crypto.randomUUID(),message:bash,tool_use_result:bashResult});
    append({type:'user',uuid:crypto.randomUUID(),message:worker,toolUseResult:workerResult});
    send({type:'assistant',parent_tool_use_id:null,message:call});
    send({type:'user',parent_tool_use_id:null,message:bash,tool_use_result:bashResult});
    send({type:'user',parent_tool_use_id:null,message:worker,toolUseResult:workerResult});
  }
  if (m === 'cli-output') {
    // A local command, as 2.1.311 records it: a system row, and a live frame naming <synthetic>.
    const output = 'No MCP servers are configured.\nUsage: /mcp [reconnect|enable|disable [<server>|all]].';
    append({type:'system',subtype:'local_command',uuid,parentUuid:first,content:'<local-command-stdout>'+output+'</local-command-stdout>',level:'info',isMeta:false});
    send({type:'assistant',uuid,parent_tool_use_id:null,message:{id:uuid,role:'assistant',model:'<synthetic>',stop_reason:'stop_sequence',content:[{type:'text',text:output}],usage:{input_tokens:0,output_tokens:0}}});
  } else {
  append({type:'assistant',uuid,parentUuid:commentaryParent ?? questionTool?.resultId ?? first,...(commentaryParent && {entrypoint:'sdk-cli'}),message:{id:uuid,role:'assistant',model:'fixture-model',stop_reason:'end_turn',content:[{type:'text',text:'Offline response'}],usage:{input_tokens:3,output_tokens:2}}});
  send({type:'assistant',uuid,parent_tool_use_id:null,message:{id:uuid,role:'assistant',model:'fixture-model',stop_reason:'end_turn',content:[{type:'text',text:'Offline response'}],usage:{input_tokens:3,output_tokens:2}}});
  }
  if (m === 'terminal-lost') { process.exit(0); return; }
  send({type:'result',subtype:m.includes('error')?'error_during_execution':'success',is_error:m.includes('error'),usage:m.includes('missing-usage')?undefined:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2},terminal_reason:'completed',
    ...(steering && {user_message_uuid:steering,user_message_uuids:[first,steering]}),
  });
  first=undefined;
  steering=undefined;
  questionTool=undefined;
};
let chain=Promise.resolve();
require('node:readline').createInterface({input:process.stdin}).on('line', line => { chain=chain.then(async()=>{
  const frame=JSON.parse(line); log(frame);
  if(frame.type==='control_request') {
    // Keep the owned root alive so real tree cleanup can be confirmed after stdout closes.
    if(frame.request.subtype==='initialize' && mode()==='close-initialize') { fs.closeSync(1); return; }
    if(frame.request.subtype==='initialize' && mode()==='inherited-plan') send({type:'system',subtype:'init',model:'fixture-model',permissionMode:'plan'});
    if(frame.request.subtype==='initialize' && mode()==='inherited-alias') send({type:'system',subtype:'init',model:'fixture-resolved-model',permissionMode:'plan'});
    if(frame.request.subtype==='interrupt') {
      const unsettled=mode()==='hold-interrupt-unsettled';
      send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:unsettled?{still_queued:['fixture']}: {}}});
      if(!unsettled) send({type:'result',subtype:'error_during_execution',is_error:true,terminal_reason:'aborted_tools'});
      return;
    }
    if(mode()==='settings-rejected' && frame.request.subtype!=='initialize') {send({type:'control_response',response:{subtype:'error',request_id:frame.request_id,error:'fixture rejection'}});return;}
    send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:frame.request.subtype==='initialize'?{models:[{value:'fixture-model',resolvedModel:'fixture-resolved-model',displayName:'Fixture',supportedEffortLevels:['low','high']},{value:'low-model',displayName:'Low effort model',supportedEffortLevels:['low']},{value:'no-effort-model',displayName:'Model without effort',supportedEffortLevels:[]}],commands:[]}:{}}});
  } else if(frame.type==='user') {
    first ||= frame.uuid;
    for (const block of Array.isArray(frame.message.content)?frame.message.content:[]) {
      const match = block.type === 'text' && /^User attached file .*\((file:[^)]*)\)$/.exec(block.text);
      if (match) log({attachmentBytes:fs.readFileSync(new URL(match[1]),'utf8')});
    }
    append({type:'user',uuid:frame.uuid,...(mode().startsWith('commentary-tools:') && {entrypoint:'sdk-cli'}),message:{role:'user',content:frame.message.content}});
    if(mode()==='hold-stream' && !frame.priority) {
      for (let index=0;index<32;index++) send({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'delta '}}});
      return;
    }
    if(mode().startsWith('hold-interrupt') && !frame.priority) {
      send({type:'command_lifecycle',command_uuid:first,state:'started'});
      return;
    }
    if(mode()==='hold' && !frame.priority) return;
    if(frame.priority === 'next') {
      steering=frame.uuid;
      send({type:'command_lifecycle',command_uuid:steering,state:'started'});
    }
    while(mode()==='hold-worker' && frame.message.content==='Offline Worker task') await new Promise(resolve=>setTimeout(resolve,25).unref());
    if(mode()==='approval' || mode()==='question' || mode()==='worker-approval') {
      const question=mode()==='question';
      const command=mode()==='worker-approval';
      const input=question?{questions:[{question:'Choose fixture?',header:'Fixture',options:[{label:'A',description:'First',preview:'Preview A'},{label:'B',description:'Second'}],multiSelect:false}]}:command?{command:'printf fixture'}:{file_path:path.join(process.cwd(),'notes.txt')};
      if (question) {
        questionTool={ toolId:crypto.randomUUID(), callId:crypto.randomUUID() };
        const message={role:'assistant',content:[{type:'tool_use',id:questionTool.toolId,name:'AskUserQuestion',input}]};
        append({type:'assistant',uuid:questionTool.callId,parentUuid:first,message});
      }
      send({type:'control_request',request_id:question?'question-native':'approval-native',request:{subtype:'can_use_tool',tool_name:question?'AskUserQuestion':command?'Bash':'Read',input}}); return;
    }
    await finish();
  } else if(frame.type==='control_response') {
    if (questionTool && frame.response.request_id==='question-native' && frame.response.response?.behavior==='allow') {
      questionTool.resultId=crypto.randomUUID();
      const message={role:'user',content:[{type:'tool_result',tool_use_id:questionTool.toolId,content:'Fixture answer'}]};
      append({type:'user',uuid:questionTool.resultId,parentUuid:questionTool.callId,message,toolUseResult:frame.response.response.updatedInput});
    }
    await finish();
  }
}).catch(error=>{log({fixtureError:String(error)});process.exit(98);}); });
`;

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "real WebAccessService → TypeScript Backend → synthetic Claude",
  () => {
    let directory: string;
    let data: string;
    let workspace: string;
    let modeFile: string;
    let backend: TypeScriptBackend;
    let service: WebAccessService;
    let shared: ReturnType<typeof createWebControlState>;
    let port: number;
    let cookie: string;
    let csrf: string;
    let bootId: string;
    let deviceId: string;
    let fetchWorkspaceScope: () => Promise<Array<{ id: string; name: string; path: string }>>;
    let environment: NodeJS.ProcessEnv;
    let expectUnknownCleanup: boolean;
    let sessionNotifications: ((event: unknown) => void) | undefined;
    let scopeNotifications: ScopeStamp[];
    let urgentTodoNotifications: unknown[];
    let sendAdmissionGate: ((request: Record<string, unknown>) => Promise<void>) | undefined;
    let beforeDeleteRequest: (() => Promise<void>) | undefined;
    let useExactSendProof = false;
    let terminalResumeAuthority: ReturnType<typeof openReadDeliveryService> | undefined;

    async function rpc(method: string, params: unknown = {}): Promise<any> {
      const result = await backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method,
        params,
      });
      if (result.error) throw new Error(JSON.stringify(result.error));
      return result.result;
    }
    async function http(path: string, body?: Record<string, unknown>, identity = cookie) {
      return new Promise<{ status: number; body: any; cookies?: string[] }>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port,
            path: `/api/web/v1${path}`,
            method: body ? "POST" : "GET",
            headers: {
              Connection: "close",
              ...(identity ? { Cookie: identity } : {}),
              ...(body
                ? {
                    "Content-Type": "application/json",
                    Origin: `http://127.0.0.1:${port}`,
                    "X-CSRF-Token": csrf,
                    "X-AgentKib-Protocol": "2",
                  }
                : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            res.on("end", () =>
              resolve({
                status: res.statusCode!,
                body: JSON.parse(Buffer.concat(chunks).toString()),
                cookies: res.headers["set-cookie"],
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    }
    function frames(): any[] {
      const file = join(directory, "frames.jsonl");
      return existsSync(file)
        ? readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    }
    async function startBackend(checkoutWorkerFilename?: string) {
      backend = new TypeScriptBackend(
        environment,
        (method, params) => {
          if (method === "sessions.event") sessionNotifications?.(params);
          if (method === SCOPE_CHANGED_NOTIFICATION) scopeNotifications.push(params as ScopeStamp);
          if (method === PROJECT_AGENT_URGENT_TODO) urgentTodoNotifications.push(params);
        },
        undefined,
        checkoutWorkerFilename,
      );
      await rpc("backend.initialize", { dataDir: data });
    }
    async function startService(useSessionRequest = false) {
      shared = createWebControlState();
      service = new WebAccessService({
        dataDir: join(directory, "host"),
        staticDir: directory,
        desktopOrigin: "app://bundle",
        runtimeRequest: async (params) => {
          const request = params as Record<string, unknown>;
          if (request.operation === "send") await sendAdmissionGate?.(request);
          const result = await rpc("web.request", params);
          return useExactSendProof && request.operation === "live"
            ? { ...result, sendAdmissionVersion: undefined }
            : result;
        },
        sessionProviderRequest: (params) => rpc("web.request", params),
        claudeManagedRequest: (params) => rpc("claude.managed", params),
        managedRequest: (params) => rpc("codex.managed", params),
        ...(useSessionRequest && {
          sessionRequest: async (params) => {
            if (params.host.request.operation === "delete") await beforeDeleteRequest?.();
            return rpc(RUNTIME_METHODS.sessionRequest, params);
          },
        }),
        receiptRequest: (params) => rpc("control.receipt", params),
        workspaceRequest: () => fetchWorkspaceScope(),
        verifiedClaudeManaged: true,
        enableClaudeScheduler: true,
        sharedControl: shared,
      });
      await service.initialize();
      // Use explicit ticks so failure tests can place races between prepare and dispatch.
      const scheduler = shared.claudeScheduler as unknown as {
        timer?: ReturnType<typeof setInterval>;
      };
      clearInterval(scheduler.timer);
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: ["workspace"],
      });
    }
    async function create(settings?: { model: string; verifyStartupModel: true }) {
      const result = await http("/managed/create", {
        agent: "claude-code",
        bootId,
        workspaceId: "workspace",
        requestId: randomUUID(),
        deviceId: "browser-spoof",
        ...settings,
      });
      expect(result.status, result.body.error).toBe(200);
      expect(result.body.accepted).toBe(true);
      return result.body.sessionId as string;
    }
    async function live(sessionId: string) {
      const result = await http(`/live?sessionId=${sessionId}`);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body;
    }
    async function prepareSettings(sessionId: string) {
      return http("/managed/settings-prepare", {
        sessionId,
        bootId,
        expectedRevision: (await live(sessionId)).revision,
      });
    }
    async function action(
      sessionId: string,
      operation: string,
      payload: Record<string, unknown> = {},
    ) {
      const state = await live(sessionId);
      return http("/managed/action", {
        sessionId,
        operation,
        agent: "claude-code",
        bootId,
        expectedRevision: state.revision,
        requestId: randomUUID(),
        ...payload,
      });
    }
    async function send(
      sessionId: string,
      text = "offline input",
      payload: Record<string, unknown> = {},
    ) {
      return http("/send", {
        sessionId,
        bootId,
        expectedRevision: (await live(sessionId)).revision,
        requestId: randomUUID(),
        text,
        ...payload,
      });
    }
    async function idle(sessionId: string) {
      await expect.poll(async () => (await live(sessionId)).status).toBe("idle");
    }
    async function awaitTurnResult(sessionId: string, dispatch: () => Promise<void | boolean>) {
      const subscription = await rpc("sessions.subscribe", { sessionId });
      const finished = Promise.withResolvers<void>();
      sessionNotifications = (raw) => {
        const event = raw as SessionStreamEvent;
        if (
          event.subscriptionId === subscription.subscriptionId &&
          event.type === "state" &&
          event.payload.status === "idle" &&
          event.payload.lastOutcome === "succeeded"
        )
          finished.resolve();
      };
      try {
        if ((await dispatch()) !== false) await finished.promise;
      } finally {
        sessionNotifications = undefined;
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
    }
    function awaitScheduledResult(sessionId: string) {
      return awaitTurnResult(sessionId, () => shared.claudeScheduler!.tick());
    }
    function nativeUserInputs() {
      return frames()
        .filter((frame) => frame.type === "user")
        .map((frame) => frame.message.content);
    }
    async function createReportLead() {
      const sessionId = await create();
      await rpc("claude.managed", {
        operation: "lead-designate",
        sessionId,
        deviceId: "desktop-local",
      });
      return sessionId;
    }
    async function socket() {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/web/v1/socket`, {
        headers: { Cookie: cookie, Origin: `http://127.0.0.1:${port}` },
      });
      await once(ws, "open");
      return {
        ws,
        async call(path: string, body?: Record<string, unknown>) {
          const result = once(ws, "message");
          ws.send(
            JSON.stringify({ id: randomUUID(), path, body, csrfToken: csrf, protocolVersion: 2 }),
          );
          return JSON.parse(String((await result)[0])) as { status: number; body: any };
        },
      };
    }
    async function upload(sessionId: string) {
      const bytes = Buffer.from("persistent attachment");
      return new Promise<any>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port,
            path: `/api/web/v1/attachments?sessionId=${sessionId}&name=offline.txt&mime=text/plain`,
            method: "POST",
            headers: {
              Cookie: cookie,
              Origin: `http://127.0.0.1:${port}`,
              "X-CSRF-Token": csrf,
              "Content-Length": bytes.length,
              "Content-Type": "text/plain",
              "X-AgentKib-Protocol": "2",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            res.on("end", () => {
              const body = JSON.parse(Buffer.concat(chunks).toString());
              if (res.statusCode !== 201) reject(new Error(JSON.stringify(body)));
              else resolve(body);
            });
          },
        );
        req.on("error", reject);
        req.end(bytes);
      });
    }
    beforeEach(async () => {
      sendAdmissionGate = undefined;
      beforeDeleteRequest = undefined;
      useExactSendProof = false;
      expectUnknownCleanup = false;
      sessionNotifications = undefined;
      const commandRun = Commands.prototype.run;
      vi.spyOn(Commands.prototype, "run").mockImplementation(
        async function (this: Commands, program, args, options) {
          if (program === "/bin/ps" && args.join(" ") === "-axo pid=,pgid=,lstart=,command=")
            return {
              success: true,
              bytes: Buffer.from(""),
              error: "",
              truncated: false,
              exitCode: 0,
            };
          // Status admission has dedicated fixtures. Keep read-only probes from spawning Node.
          const command = args.join(" ");
          if (
            program === join(directory, "bin", "claude") &&
            (command === "agents --json" || command === "auth status --json")
          )
            return {
              success: true,
              bytes: Buffer.from(command === "agents --json" ? "[]\n" : '{"loggedIn":true}'),
              error: "",
              truncated: false,
              exitCode: 0,
            };
          return commandRun.call(this, program, args, options);
        },
      );
      directory = realpathSync(mkdtempSync(join(tmpdir(), "agentkib-real-claude-")));
      data = join(directory, "backend");
      workspace = join(directory, "workspace");
      modeFile = join(directory, "mode");
      for (const dir of [
        data,
        workspace,
        join(directory, "home"),
        join(directory, "home", ".claude"),
        join(directory, "bin"),
        join(directory, "host"),
      ])
        mkdirSync(dir);
      writeFileSync(modeFile, "ordinary");
      writeFileSync(join(workspace, "notes.txt"), "workspace reference");
      writeFileSync(join(directory, "bin", "claude"), `#!${process.execPath}\n${syntheticCli}`, {
        mode: 0o700,
      });
      writeFileSync(
        join(data, "preferences.json"),
        JSON.stringify({ session_index_enabled: false }),
      );
      environment = {
        HOME: join(directory, "home"),
        USERPROFILE: join(directory, "home"),
        CLAUDE_CONFIG_DIR: join(directory, "home", ".claude"),
        CODEX_HOME: join(directory, "home", ".codex"),
        PATH: `${join(directory, "bin")}:/usr/bin:/bin`,
        PARITY_LOG: join(directory, "frames.jsonl"),
        PARITY_MODE: modeFile,
      };
      vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
      vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
      vi.spyOn(HistorySearch.prototype, "refresh").mockImplementation(() => {});
      vi.spyOn(HistorySearch.prototype, "clear").mockResolvedValue();
      const store = new BackendStore(join(data, "agentkib.db"));
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        "workspace",
        workspace,
        "Offline",
        "healthy",
        new Date().toISOString(),
      );
      store.close();
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      port = (listener.address() as { port: number }).port;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      scopeNotifications = [];
      urgentTodoNotifications = [];
      fetchWorkspaceScope = async () => [
        { id: "workspace", name: "Offline workspace", path: workspace },
      ];
      await startBackend();
      await startService();
      cookie = csrf = bootId = "";
      const access = await http("/access");
      cookie = access.cookies![0]!.split(";")[0]!;
      csrf = access.body.csrfToken;
      bootId = access.body.bootId;
      const code = (await service.request({ operation: "generate-code", access: "full" })).code!
        .value;
      const paired = await http("/pair", { code, name: "Offline phone" });
      expect(paired.status).toBe(200);
      deviceId = paired.body.device.id;
    });
    afterEach(async () => {
      recordWriteFault.active = undefined;
      try {
        await service?.dispose();
        if (expectUnknownCleanup)
          await expect(backend.close()).rejects.toMatchObject({
            message: "Claude managed runner shutdown failed",
            errors: [
              expect.objectContaining({ message: expect.stringContaining("cleanup unconfirmed") }),
            ],
          });
        else await backend?.close();
      } finally {
        vi.restoreAllMocks();
        terminalResumeAuthority?.close();
        terminalResumeAuthority = undefined;
        if (directory) rmSync(directory, { recursive: true, force: true });
      }
    });

    it.each([
      "model observation",
      "runner retirement",
      "other send",
      "other settings",
      "scheduled send",
      "first send claim",
      "same-device send",
      "same-device refusal",
    ] as const)(
      "rechecks Claude sends after host admission when %s advances live",
      async (change) => {
        let worker: ClaudeManagedRunnerProcess | undefined;
        const run = ClaudeManagedRunnerProcess.prototype.send;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementation(function (
          this: ClaudeManagedRunnerProcess,
          ...args
        ) {
          worker = this;
          return run.apply(this, args);
        });
        const sessionId = await create();
        useExactSendProof = change === "first send claim";
        if (change !== "first send claim")
          await awaitTurnResult(sessionId, async () => {
            expect((await send(sessionId, "Warm runner")).status).toBe(200);
          });
        const admitted = Promise.withResolvers<Record<string, unknown>>();
        const release = Promise.withResolvers<void>();
        sendAdmissionGate = async (request) => {
          admitted.resolve(request);
          await release.promise;
        };
        const requestId = randomUUID();
        const sending = send(sessionId, "Send after the host snapshot", { requestId });
        try {
          const request = await admitted.promise;
          const states = new ClaudeHostStateStore(data, String(request.runtimeBootId));
          const before = await live(sessionId);
          if (change === "same-device refusal") {
            const refusedId = randomUUID();
            vi.mocked(ClaudeManagedRunnerProcess.prototype.send).mockRejectedValueOnce(
              new ClaudeUndispatchedError("send-admission-unsettled"),
            );
            expect(
              await rpc("claude.managed", {
                ...request,
                expectedRevision: (await live(sessionId)).revision,
                requestId: refusedId,
                text: "Refused before writing to the runner",
              }),
            ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
            expect(frames().filter((row) => row.type === "user" && row.uuid === refusedId)).toEqual(
              [],
            );
          } else if (change === "other send" || change === "same-device send") {
            await awaitTurnResult(sessionId, async () => {
              expect(
                await rpc("claude.managed", {
                  ...request,
                  sendAdmission: undefined,
                  deviceId: change === "other send" ? "other-device" : request.deviceId,
                  expectedRevision: (await live(sessionId)).revision,
                  requestId: randomUUID(),
                  text: "Intervening native input",
                }),
              ).toMatchObject({ accepted: true });
            });
          } else if (change === "other settings") {
            states.update(sessionId, (state) => {
              state.settings.effort = "high";
            });
          } else if (change === "scheduled send") {
            const queued = await rpc("claude.managed", {
              operation: "queue-add",
              sessionId,
              deviceId: request.deviceId,
              runtimeBootId: request.runtimeBootId,
              expectedRevision: before.revision,
              requestId: randomUUID(),
              text: "Queue dispatched in the admission gap",
              experimentalEnabled: true,
            });
            expect(queued).toMatchObject({ accepted: true });
            const { id: itemId, requestId: scheduleRequestId } = queued.queuedSubmission;
            const prepare = {
              sessionId,
              itemId,
              deviceId: request.deviceId,
              requestId: scheduleRequestId,
              runtimeBootId: request.runtimeBootId,
              expectedRevision: (await live(sessionId)).revision,
            };
            const prepared = await rpc("claude.managed", {
              ...prepare,
              operation: "schedule-prepare",
            });
            expect(prepared).toMatchObject({ accepted: true, permitId: expect.any(String) });
            await awaitTurnResult(sessionId, async () => {
              expect(
                await rpc("claude.managed", {
                  ...prepare,
                  operation: "schedule-dispatch",
                  permitId: prepared.permitId,
                  expectedRevision: prepared.expectedRevision,
                }),
              ).toMatchObject({ accepted: true });
            });
            expect(
              nativeUserInputs().filter((text) => text === "Queue dispatched in the admission gap"),
            ).toHaveLength(1);
          } else if (change === "first send claim") {
            const failed = randomUUID();
            vi.mocked(ClaudeManagedRunnerProcess.prototype.send).mockRejectedValueOnce(
              new ClaudeUndispatchedError("fixture interrupted before native input"),
            );
            expect(
              await rpc("claude.managed", {
                ...request,
                sendAdmission: undefined,
                expectedRevision: before.revision,
                requestId: failed,
                text: "First request claimed but never delivered",
              }),
            ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
            expect(
              await rpc("control.receipt", { requestId: failed, deviceId: request.deviceId }),
            ).toMatchObject({ found: true, status: "not-dispatched" });
            expect(nativeUserInputs()).toEqual([]);
          } else {
            if (change === "runner retirement") {
              expect(worker?.hasWorker).toBe(true);
              expect(await worker?.retireIfInactive()).toBe(true);
            }
            states.update(sessionId, (state) => {
              state.nativeHandoverModel = {
                generation: 1,
                evidence: { turnId: "observed", model: "fixture-model" },
              };
            });
          }
          const after = await live(sessionId);
          if (change === "first send claim")
            expect(after.turnId || null).toBe(before.turnId || null);
          else if (change !== "same-device refusal")
            expect(after.revision).not.toBe(before.revision);
          expect(after.status).toBe("idle");
        } finally {
          sendAdmissionGate = undefined;
          release.resolve();
        }
        const result = await sending;
        if (
          ["other send", "other settings", "scheduled send", "first send claim"].includes(change)
        ) {
          expect(result).toMatchObject({
            status: 409,
            body: {
              error: "stale_state",
              ...(change !== "first send claim" && {
                reason: change === "other settings" ? "settings-changed" : "turn-interleaved",
              }),
              controlOutcome: "not-dispatched",
            },
          });
          expect(frames().some((row) => row.type === "user" && row.uuid === requestId)).toBe(false);
        } else {
          expect(result).toMatchObject({ status: 200, body: { accepted: true } });
          await idle(sessionId);
          expect(
            frames().filter((row) => row.type === "user" && row.uuid === requestId),
          ).toHaveLength(1);
        }
      },
    );

    it("keeps an admitted send across a runtime replacement definitively undispatched", async () => {
      const sessionId = await create();
      useExactSendProof = true;
      const admitted = Promise.withResolvers<Record<string, unknown>>();
      const release = Promise.withResolvers<void>();
      sendAdmissionGate = async (request) => {
        admitted.resolve(request);
        await release.promise;
      };
      const requestId = randomUUID();
      const sending = send(sessionId, "Send admitted by the retired backend", { requestId });
      const original = await admitted.promise;
      try {
        await backend.close();
        await startBackend();
        expect((await live(sessionId)).runtimeBootId).not.toBe(original.runtimeBootId);
      } finally {
        sendAdmissionGate = undefined;
        release.resolve();
      }
      expect(await sending).toMatchObject({
        status: 409,
        body: { error: "stale_boot", controlOutcome: "not-dispatched" },
      });
      const receipt = await rpc("control.receipt", { requestId, deviceId: original.deviceId });
      expect(receipt).toMatchObject({
        found: true,
        sessionId,
        operation: "send",
        status: "not-dispatched",
        ack: { requestId, error: "stale-runtime-boot" },
      });
      expect(await rpc("control.receipt", { requestId, deviceId: original.deviceId })).toEqual(
        receipt,
      );
      expect(nativeUserInputs()).toEqual([]);
    });

    it.each(["send", "settings", "cold settings"] as const)(
      "treats Project Agent %s as a different actor from the person on its device",
      async (operation) => {
        const lead = await create();
        const worker = await create();
        let runner: ClaudeManagedRunnerProcess | undefined;
        const nativeSend = ClaudeManagedRunnerProcess.prototype.send;
        const capture = vi
          .spyOn(ClaudeManagedRunnerProcess.prototype, "send")
          .mockImplementation(function (this: ClaudeManagedRunnerProcess, ...args) {
            runner = this;
            return nativeSend.apply(this, args);
          });
        await awaitTurnResult(worker, async () => {
          expect((await send(worker, "Initialize Worker settings")).status).toBe(200);
        });
        capture.mockRestore();
        if (operation === "cold settings") expect(await runner?.retireIfInactive()).toBe(true);
        expect(
          await rpc("claude.managed", {
            operation: "lead-assign-workers",
            sessionId: lead,
            deviceId: "agentkib-local-owner",
            workers: [worker],
          }),
        ).toMatchObject({ lead: { workers: [{ sessionId: worker }] } });
        await awaitTurnResult(lead, async () => {
          expect((await send(lead, "Open Project Agent tools")).status).toBe(200);
        });
        const before = await live(worker);
        const args = frames().find((row) => row.args?.includes("--mcp-config"))!.args as string[];
        const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"));
        const headers = new Headers({
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        });
        const post = (message: Record<string, unknown>) =>
          fetch(config.mcpServers.agentkib_workers.url, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", ...message }),
          });
        const initialized = await post({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "actor-fixture", version: "1" },
          },
        });
        const mcpSession = initialized.headers.get("mcp-session-id");
        expect(mcpSession).toBeTruthy();
        headers.set("mcp-session-id", mcpSession!);
        await initialized.text();
        await (await post({ method: "notifications/initialized" })).text();
        const invoke = async () => {
          const response = await post({
            id: 2,
            method: "tools/call",
            params:
              operation === "send"
                ? {
                    name: "worker_send",
                    arguments: { worker: "worker-1", text: "Task from the Project Agent" },
                  }
                : {
                    name: "worker_settings",
                    arguments: { worker: "worker-1", modelId: "low-model" },
                  },
          });
          const result = JSON.parse((await response.json()).result.content[0].text);
          expect(result, JSON.stringify(result)).toMatchObject({ accepted: true });
        };
        if (operation === "send") await awaitTurnResult(worker, invoke);
        else await invoke();
        const requestId = randomUUID();
        const result = await rpc("claude.managed", {
          operation: "send",
          sessionId: worker,
          deviceId: "agentkib-local-owner",
          runtimeBootId: before.runtimeBootId,
          experimentalEnabled: true,
          text: "Person's independent message",
          requestId,
          expectedRevision: before.revision,
        });
        expect(result, JSON.stringify(result)).toMatchObject({
          error: operation === "send" ? "turn-interleaved" : "settings-changed",
          controlOutcome: "not-dispatched",
        });
        expect(frames().filter((row) => row.type === "user" && row.uuid === requestId)).toEqual([]);
      },
    );

    it("reads a child transcript through its authorized parent without listing auxiliary conversations", async () => {
      const sessionId = await create();
      expect((await send(sessionId, "Create the isolated parent transcript")).status).toBe(200);
      await idle(sessionId);
      const state = await live(sessionId);
      const nativeId = state.sourceSessionId as string;
      const project = join(
        environment.CLAUDE_CONFIG_DIR!,
        "projects",
        workspace.replace(/[^a-zA-Z0-9]/g, "-"),
      );
      const parentFile = join(project, `${nativeId}.jsonl`);
      const childDirectory = join(project, nativeId, "subagents");
      mkdirSync(childDirectory, { recursive: true });
      const childId = "offline-reviewer";
      const stamp = new Date().toISOString();
      const row = (value: Record<string, unknown>) =>
        JSON.stringify({
          sessionId: nativeId,
          cwd: workspace,
          timestamp: stamp,
          ...value,
        }) + "\n";
      appendFileSync(
        parentFile,
        row({
          type: "assistant",
          uuid: randomUUID(),
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "spawn-offline",
                name: "Agent",
                input: { description: "Offline child review" },
              },
            ],
          },
        }) +
          row({
            type: "user",
            uuid: randomUUID(),
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "spawn-offline", content: "done" }],
            },
            toolUseResult: { agentId: childId, status: "completed" },
          }),
      );
      writeFileSync(
        join(childDirectory, `agent-${childId}.jsonl`),
        row({
          type: "user",
          uuid: randomUUID(),
          isSidechain: true,
          agentId: childId,
          message: { role: "user", content: "Synthetic delegated task" },
        }) +
          row({
            type: "assistant",
            uuid: randomUUID(),
            isSidechain: true,
            agentId: childId,
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Synthetic delegated result" }],
            },
          }),
      );
      const listing = await http(`/subagents?sessionId=${sessionId}`);
      expect(listing.status, JSON.stringify(listing.body)).toBe(200);
      expect(listing.body).toMatchObject({
        version: 1,
        sessionId,
        agents: [
          {
            name: "Offline child review",
            agent: "claude-code",
            status: "completed",
            readable: true,
          },
        ],
      });
      const opaque = listing.body.agents[0].id as string;
      expect(opaque).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(listing.body)).not.toContain(childDirectory);
      expect(JSON.stringify(listing.body)).not.toContain(childId);
      const subscription = await rpc("sessions.subscribe", { sessionId });
      try {
        const snapshot = subscription.events.find(
          ({ type }: { type: string }) => type === "snapshot",
        );
        expect(snapshot?.payload.live.activities).toMatchObject([
          {
            kind: "subagent",
            title: "Offline child review",
            status: "completed",
            childId: opaque,
            startedAt: stamp,
            endedAt: stamp,
          },
        ]);
        expect(JSON.stringify(snapshot?.payload.live.activities)).not.toContain(childId);
      } finally {
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
      const history = await http(`/subagent/events?sessionId=${sessionId}&subagentId=${opaque}`);
      expect(history.status, JSON.stringify(history.body)).toBe(200);
      expect(history.body).toMatchObject({
        version: 1,
        sessionId,
        subagentId: opaque,
        epoch: expect.any(String),
      });
      expect(history.body.events.map((item: { content: string }) => item.content)).toEqual([
        "Synthetic delegated task",
        "Synthetic delegated result",
      ]);
      const other = await create();
      expect(
        (await http(`/subagent/events?sessionId=${other}&subagentId=${opaque}`)).status,
      ).not.toBe(200);
      const catalog = await http("/catalog");
      expect(catalog.status).toBe(200);
      expect(catalog.body.sessions.some((item: { id: string }) => item.id === opaque)).toBe(false);
      expect(
        catalog.body.sessions.some((item: { origin: string }) => item.origin === "auxiliary"),
      ).toBe(false);
      // Reading the child never resumes it or dispatches additional model input.
      expect(frames().filter((frame) => frame.type === "user")).toHaveLength(1);
    });

    it.each(["desktop-local", "paired HTTP"])(
      "uses the displayed Claude revision after the same device changes settings over %s",
      async (channel) => {
        await service.dispose();
        await startService(true);
        const access = await http("/access");
        csrf = access.body.csrfToken;
        bootId = access.body.bootId;
        expect(access.body).toMatchObject({ sendAdmissionVersion: 1 });
        const sessionId = await create();
        await awaitTurnResult(sessionId, async () => {
          expect((await send(sessionId, "Warm runner")).status).toBe(200);
        });
        const shown = await live(sessionId);
        const requestId = randomUUID();
        if (channel === "desktop-local") {
          const access = await service.localRequest("/access");
          expect(access.body).toMatchObject({ sendAdmissionVersion: 1 });
          const local = (path: string, input: Record<string, unknown>) =>
            service.localRequest(path, {
              sessionId,
              bootId: (access.body as { bootId: string }).bootId,
              expectedRevision: shown.revision,
              ...input,
            });
          expect(
            await local("/managed/action", {
              operation: "settings",
              agent: "claude-code",
              requestId: randomUUID(),
              model: "low-model",
            }),
          ).toMatchObject({ status: 200 });
          expect(
            await local("/send", { requestId, text: "Send under selected settings" }),
          ).toMatchObject({ status: 200, body: { accepted: true } });
        } else {
          expect((await action(sessionId, "settings", { model: "low-model" })).status).toBe(200);
          expect(
            (
              await send(sessionId, "Send under selected settings", {
                requestId,
                expectedRevision: shown.revision,
              })
            ).status,
          ).toBe(200);
        }
        await idle(sessionId);
        expect(
          frames().filter((row) => row.type === "user" && row.uuid === requestId),
        ).toHaveLength(1);
      },
    );

    it("persists the original send rejection and releases the host fence when ownership races its live preflight", async () => {
      const sessionId = await create();
      const state = await live(sessionId);
      let appeared = false;
      let raced = false;
      const originalCheck = ClaudeSessionOwnerProbe.prototype.check;
      vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(
        async function (this: ClaudeSessionOwnerProbe, nativeId, ownedPid) {
          const observation = await originalCheck.call(this, nativeId, ownedPid);
          return appeared && nativeId === state.sourceSessionId
            ? { kind: "interactive" as const, pid: process.pid, source: "agents" as const }
            : observation;
        },
      );
      const originalHandle = backend.handleAsync.bind(backend);
      vi.spyOn(backend, "handleAsync").mockImplementation(async (request) => {
        if (
          !raced &&
          request.method === "web.request" &&
          (request.params as { operation?: string })?.operation === "send"
        ) {
          raced = true;
          appeared = true;
        }
        return originalHandle(request);
      });
      const requestId = randomUUID();
      const rejected = await send(sessionId, "Original draft", { requestId });
      expect(rejected).toMatchObject({
        status: 409,
        body: { error: "claude-owner-busy", controlOutcome: "not-dispatched" },
      });
      expect(frames().filter((row) => row.type === "user")).toEqual([]);
      expect(await rpc("control.receipt", { requestId, deviceId })).toMatchObject({
        found: true,
        requestId,
        status: "not-dispatched",
        sessionId,
        ack: { accepted: false, completed: false, requestId, controlOutcome: "not-dispatched" },
      });
      appeared = false;
      await expect
        .poll(() => live(sessionId), { timeout: 5000, interval: 100 })
        .toMatchObject({
          sendEnabled: true,
          ownershipReason: null,
        });
      const retry = await send(sessionId, "Retry after the native owner exits");
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      await idle(sessionId);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
    }, 10_000);

    it.for(["desktop", "web"] as const)(
      "sends a full 200,000-character message to the managed Claude process from %s",
      async (channel, { signal }) => {
        const sessionId = await create();
        const text = "长报告正文".repeat(40_000);
        const bytes = Buffer.byteLength(text);
        const digest = (input: string) => createHash("sha256").update(input).digest("hex");
        expect(bytes).toBe(600_000);
        const requestId = randomUUID();
        const body = {
          bootId,
          sessionId,
          requestId,
          expectedRevision: (await live(sessionId)).revision,
          text,
        };
        const { promise: completed, resolve: complete } = Promise.withResolvers<boolean>();
        const cancel = () => complete(false);
        signal?.throwIfAborted();
        signal?.addEventListener("abort", cancel, { once: true });
        const publish = SessionStreamHub.prototype.publish;
        const published = vi
          .spyOn(SessionStreamHub.prototype, "publish")
          .mockImplementation(function (id, type, payload, live, textItem) {
            publish.call(this, id, type, payload, live, textItem);
            if (
              id === sessionId &&
              type === "item-upsert" &&
              payload.turn_id === requestId &&
              (payload.turn_meta as { outcome?: string } | undefined)?.outcome === "completed"
            )
              complete(true);
          });
        try {
          const sent =
            channel === "desktop"
              ? await service.localRequest("/send", body)
              : await http("/send", body);
          expect(sent).toMatchObject({ status: 200, body: { accepted: true, requestId } });
          expect(await completed).toBe(true);
          const inputs = frames().filter((row) => row.type === "user");
          expect(inputs.map((row) => [row.uuid, digest(row.message.content)])).toEqual([
            [requestId, digest(text)],
          ]);
        } finally {
          published.mockRestore();
          signal?.removeEventListener("abort", cancel);
        }
      },
    );

    it("acknowledges a dispatched first message before Claude creates its config directory", async () => {
      const config = environment.CLAUDE_CONFIG_DIR!;
      rmSync(config, { recursive: true });
      writeFileSync(modeFile, "no-history");
      const sessionId = await create({ model: "fixture-model", verifyStartupModel: true });
      const body = {
        bootId,
        sessionId,
        requestId: randomUUID(),
        expectedRevision: (await live(sessionId)).revision,
        text: "Complete this prompt without writing native history",
      };
      const first = await http("/send", body);
      const recordPath = join(data, "claude-managed", `${sessionId}.json`);
      await expect
        .poll(() => JSON.parse(readFileSync(recordPath, "utf8")))
        .toMatchObject({
          fresh: false,
          completedRequests: [body.requestId],
          snapshot: { terminalResult: { success: true, turnId: body.requestId } },
        });
      expect(existsSync(config)).toBe(false);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);

      expect(first.body, JSON.stringify(first.body)).toMatchObject({
        accepted: true,
        controlOutcome: "accepted",
        requestId: body.requestId,
      });
      expect(first.status).toBe(200);
      expect(await http(`/requests/${body.requestId}`)).toMatchObject({
        status: 200,
        body: { found: true, status: "accepted", completionObserved: true },
      });
      expect((await http("/send", body)).body).toMatchObject({ accepted: true });
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
    });

    it("keeps the send receipt when the live read fails after the native write", async () => {
      const config = environment.CLAUDE_CONFIG_DIR!;
      writeFileSync(modeFile, "no-history");
      const sessionId = await create();
      const nativeSend = ClaudeManagedRunnerProcess.prototype.send;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementation(async function (
        this: ClaudeManagedRunnerProcess,
        ...args
      ) {
        await nativeSend.apply(this, args);
        // Introduce a dangling link after stdin accepted the message, before the owner's live read.
        rmSync(config, { recursive: true });
        symlinkSync(join(directory, "missing-config-target"), config);
      });
      const requestId = randomUUID();
      const first = await send(sessionId, "Complete before live read fails", { requestId });
      await expect.poll(() => frames().filter((row) => row.type === "user").length).toBe(1);
      expect(first).toMatchObject({
        status: 200,
        body: { accepted: true, controlOutcome: "accepted", requestId },
      });
      expect(await http(`/requests/${requestId}`)).toMatchObject({
        status: 200,
        body: { found: true, status: "accepted" },
      });
      expect((await http(`/live?sessionId=${sessionId}`)).status).not.toBe(200);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
    });

    it.each(["missing config", "missing projects", "empty projects", "existing history"] as const)(
      "lists a new Claude session before its first send with %s",
      async (history) => {
        const config = environment.CLAUDE_CONFIG_DIR!;
        const projects = join(config, "projects");
        if (history === "missing config") rmSync(config, { recursive: true });
        if (history === "empty projects") mkdirSync(projects);
        if (history === "existing history") {
          const otherWorkspace = join(directory, "other-workspace");
          const otherProject = join(projects, "other-project");
          mkdirSync(otherWorkspace);
          mkdirSync(otherProject, { recursive: true });
          const sessionId = randomUUID();
          writeFileSync(
            join(otherProject, `${sessionId}.jsonl`),
            JSON.stringify({
              type: "user",
              uuid: randomUUID(),
              sessionId,
              cwd: otherWorkspace,
              timestamp: new Date().toISOString(),
              message: { role: "user", content: "Existing unrelated conversation" },
            }) + "\n",
          );
        }

        const sessionId = await create({ model: "fixture-model", verifyStartupModel: true });
        expect(frames().filter((row) => row.args)).toMatchObject([
          { args: expect.arrayContaining(["--no-session-persistence"]) },
        ]);
        expect(frames().filter((row) => row.type === "user")).toEqual([]);
        expect(existsSync(config)).toBe(history !== "missing config");
        expect(existsSync(projects)).toBe(
          history === "empty projects" || history === "existing history",
        );
        const catalog = await http("/catalog");
        expect(catalog.status, JSON.stringify(catalog.body)).toBe(200);
        expect(catalog.body.sessions).toContainEqual(
          expect.objectContaining({ id: sessionId, executionMode: "claude-managed" }),
        );

        const first = await send(sessionId, "First message from a clean workspace");
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        await idle(sessionId);
        expect(frames().filter((row) => row.type === "user")).toMatchObject([
          { message: { content: "First message from a clean workspace" } },
        ]);
      },
    );

    it("shares the Git deadline across both catalog reads after the first one fails", async () => {
      await backend.close();
      await startBackend(join(directory, "checkout-worker.cjs"));
      const read = vi
        .spyOn(CatalogCheckoutWork.prototype, "read")
        .mockImplementation(async (input) => readCatalogCheckoutFacts(input));
      const sessionId = await create();
      writeFileSync(join(data, "preferences.json"), '{"session_index_enabled":true}');
      read.mockClear().mockRejectedValueOnce(new BackendTaskError("worker-failed"));

      const catalog = await rpc(RUNTIME_METHODS.sessionRequest, {
        host: { request: { operation: "catalog" } },
      });
      expect(catalog.workspaces).toContainEqual({
        id: "workspace",
        name: "Offline",
        path: workspace,
      });
      expect(catalog.sessions).toContainEqual(
        expect.objectContaining({ id: sessionId, executionMode: "claude-managed" }),
      );
      expect(read.mock.calls.map(([input]) => input.directories.length)).toEqual([0, 1]);
      const deadline = read.mock.calls[0]?.[1];
      expect(deadline).toEqual(expect.any(Number));
      expect(read.mock.calls[1]?.[1]).toBe(deadline);
    });

    it("creates with the true device and routes fresh Claude reads, send and receipts through the actual owner", async () => {
      const claudeRoute = vi.spyOn(ClaudeSessionProvider.prototype, "legacy");
      const sessionId = await create();
      const state = await live(sessionId);
      expect(state.executionMode).toBe("claude-managed");
      const requestId = randomUUID();
      const first = await send(sessionId, "offline input", { requestId });
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await idle(sessionId);
      const receipt = await http(`/requests/${requestId}`);
      expect(receipt.body).toMatchObject({
        found: true,
        executionMode: "claude-managed",
        completionObserved: true,
      });
      expect(await rpc("control.receipt", { deviceId: "browser-spoof", requestId })).toMatchObject({
        found: false,
      });
      expect(await rpc("control.receipt", { deviceId, requestId })).toMatchObject({ found: true });
      const retry = await http("/send", {
        bootId,
        sessionId,
        requestId,
        expectedRevision: state.revision,
        text: "offline input",
      });
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
      const conflict = await http("/send", {
        bootId,
        sessionId,
        requestId,
        expectedRevision: state.revision,
        text: "different",
      });
      expect(conflict.status).not.toBe(200);
      expect(claudeRoute).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "live", sessionId }),
      );
      expect(claudeRoute).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "send", sessionId, deviceId, requestId }),
      );
    });

    it("keeps the semantic wait read-only and dispatches its authorized input once", async () => {
      const sessionId = await create();
      const state = await live(sessionId);
      expect(state.sendAdmissionVersion).toBe(1);
      const requestId = randomUUID();
      const request = {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        sendClaimSequence: state.sendClaimSequence,
        experimentalEnabled: true,
        text: "Separate wait and dispatch",
      };
      const runPhase = (claudeSendPhase: "wait" | { grant: string }) =>
        rpc(RUNTIME_METHODS.sessionRequest, {
          host: { target: "claude-code", claudeSendPhase, request },
        });
      const ready = await runPhase("wait");
      expect(ready).toEqual({ ready: true, grant: expect.any(String) });
      expect(await rpc("control.receipt", { deviceId, requestId })).toMatchObject({ found: false });
      expect(nativeUserInputs()).toEqual([]);
      expect(await runPhase({ grant: ready.grant })).toMatchObject({ accepted: true, requestId });
      await idle(sessionId);
      expect(await runPhase("wait")).toMatchObject({ accepted: true, requestId });
      expect(nativeUserInputs()).toHaveLength(1);

      const current = await live(sessionId);
      request.requestId = randomUUID();
      request.expectedRevision = current.revision;
      request.sendClaimSequence = current.sendClaimSequence;
      const beforeRevocation = await runPhase("wait");
      expect(beforeRevocation.ready).toBe(true);
      await rpc(RUNTIME_METHODS.claudeManaged, {
        operation: "schedule-invalidate",
        deviceId,
        authorizationSource: "device-revoked",
      });
      expect(await runPhase({ grant: beforeRevocation.grant })).toMatchObject({
        requestId: request.requestId,
        controlOutcome: "not-dispatched",
        error: "authorization-changed",
      });
      expect(nativeUserInputs()).toHaveLength(1);
    });

    it.each(["rename", "directory-sync"] as const)(
      "reports only visible managed attribution changes when release fails at %s",
      async (stage) => {
        const sessionId = await create();
        const state = await rpc(RUNTIME_METHODS.claudeManaged, {
          operation: "live",
          sessionId,
          experimentalEnabled: true,
        });
        const before = await rpc(RUNTIME_METHODS.scopeVersion);
        const notificationsBefore = scopeNotifications.length;
        const managedDirectory = join(data, "claude-managed");
        const recordFile = join(managedDirectory, `${sessionId}.json`);
        const requestId = randomUUID();
        const fault = {
          target: recordFile,
          directory: managedDirectory,
          stage,
          renamed: false,
          failed: false,
        };
        recordWriteFault.active = fault;
        try {
          const reply = await backend.handleAsync({
            jsonrpc: "2.0",
            id: requestId,
            method: RUNTIME_METHODS.claudeManaged,
            params: {
              operation: "release",
              sessionId,
              requestId,
              deviceId,
              runtimeBootId: state.runtimeBootId,
              expectedRevision: state.revision,
            },
          });
          expect(reply.error?.data).toMatchObject({
            detail: "Injected managed record I/O failure",
          });
        } finally {
          recordWriteFault.active = undefined;
        }
        const replaced = stage === "directory-sync";
        expect(fault).toMatchObject({ renamed: replaced, failed: true });
        expect(JSON.parse(readFileSync(recordFile, "utf8"))).toMatchObject({ released: replaced });
        const { boot, registry, attribution } = before;
        const current = { boot, registry, attribution: attribution + Number(replaced) };
        expect(await rpc(RUNTIME_METHODS.scopeVersion)).toEqual({ ...before, ...current });
        expect(scopeNotifications.slice(notificationsBefore)).toEqual(replaced ? [current] : []);
        expect(await rpc(RUNTIME_METHODS.controlReceipt, { requestId, deviceId })).toMatchObject({
          found: true,
          operation: "release",
          status: "unknown",
        });
      },
    );

    it("keeps the first conversation visible while Claude has not written its transcript", async () => {
      const project = join(
        environment.CLAUDE_CONFIG_DIR!,
        "projects",
        workspace.replace(/[^a-zA-Z0-9]/g, "-"),
      );
      mkdirSync(project, { recursive: true });
      writeFileSync(modeFile, "no-history");
      const sessionId = await create();
      const { sourceSessionId: nativeId } = await live(sessionId);
      const transcript = join(project, `${nativeId}.jsonl`);
      const subscription = await rpc("sessions.subscribe", { sessionId });
      const subscriptions = [subscription.subscriptionId];
      const items: Array<{ id: string; kind: string; content: string }> = [];
      sessionNotifications = (event) => {
        const value = event as {
          sessionId?: string;
          type?: string;
          payload?: (typeof items)[number];
        };
        if (value?.sessionId === sessionId && value.type === "item-upsert" && value.payload)
          items.push(value.payload);
      };
      const prompt = "First prompt without native history";
      try {
        expect((await send(sessionId, prompt)).status).toBe(200);
        await idle(sessionId);
        expect(existsSync(transcript)).toBe(false);
        const input = frames().filter((row) => row.type === "user");
        expect(input).toHaveLength(1);
        const user = { id: input[0].uuid, kind: "user-message", content: prompt };
        const reply = items.find(
          (item) => item.kind === "agent-message" && item.content === "Offline response",
        )!;
        expect(reply).toBeDefined();
        expect(items.findIndex((item) => item.id === user.id)).toBeLessThan(items.indexOf(reply));
        expect(items[0]).toMatchObject(user);
        const expected = [user, { id: reply.id, kind: reply.kind, content: reply.content }];
        const history = async (pending: boolean) => {
          const result = await http(`/events?sessionId=${sessionId}`);
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          expect(result.body.events).toMatchObject(expected);
          if (pending) expect(result.body).not.toHaveProperty("next_cursor");
          else expect(result.body).toHaveProperty("next_cursor", null);
        };
        const reconnect = async (pending: boolean) => {
          const existing = subscriptions.pop();
          if (existing) await rpc("sessions.unsubscribe", { subscriptionId: existing });
          const next = await rpc("sessions.subscribe", { sessionId });
          subscriptions.push(next.subscriptionId);
          expect(next.events[0].payload).toMatchObject({
            items: expected,
            preserveItemsOutsideCoverage: pending,
          });
        };
        await history(true);
        await reconnect(true);
        writeFileSync(transcript, "");
        await history(true);
        const row = (value: Record<string, unknown>) =>
          JSON.stringify({
            sessionId: nativeId,
            cwd: workspace,
            timestamp: new Date().toISOString(),
            ...value,
          }) + "\n";
        const savedPrompt = { type: "user", uuid: user.id, message: input[0].message };
        writeFileSync(transcript, row({ ...savedPrompt, sessionId: randomUUID() }));
        expect((await http(`/events?sessionId=${sessionId}`)).status).not.toBe(200);
        writeFileSync(transcript, row({ ...savedPrompt, cwd: directory }));
        expect((await http(`/events?sessionId=${sessionId}`)).status).not.toBe(200);
        writeFileSync(transcript, row(savedPrompt));
        await history(true);
        await reconnect(true);
        appendFileSync(
          transcript,
          row({
            type: "assistant",
            uuid: reply.id,
            parentUuid: user.id,
            message: { role: "assistant", content: [{ type: "text", text: reply.content }] },
          }),
        );
        await history(false);
        await reconnect(false);
      } finally {
        sessionNotifications = undefined;
        for (const subscriptionId of subscriptions)
          await rpc("sessions.unsubscribe", { subscriptionId });
      }
    });

    it("uses one Claude provider for workspace options, creation replay and fresh settings and usage", async () => {
      const provider = sessionProviderCapabilities("claude-code");
      const options = await http("/managed/options?agent=claude-code&workspaceId=workspace");
      expect(options.status, JSON.stringify(options.body)).toBe(200);
      expect(options.body).toMatchObject({
        provider,
        models: expect.arrayContaining([
          expect.objectContaining({ id: "fixture-model", name: "Fixture" }),
        ]),
      });

      const startup = {
        workspaceId: "workspace",
        model: "fixture-model",
        effort: "high",
        verifyStartupModel: true,
      };
      expect(
        await rpc("web.request", {
          operation: "provider-create",
          agent: "claude-code",
          ...startup,
          model: "low-model",
          deviceId,
          requestId: randomUUID(),
        }),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "unsupported-effort",
      });

      const requestId = randomUUID();
      const created = await http("/managed/create", {
        agent: "claude-code",
        bootId,
        requestId,
        ...startup,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const { sessionId } = created.body;
      expect(created.body).toMatchObject({ accepted: true, sessionId: expect.any(String) });
      expect(
        await rpc("claude.managed", { operation: "create", requestId, deviceId, ...startup }),
      ).toMatchObject({
        accepted: true,
        sessionId,
      });
      expect(await rpc("web.request", { operation: "settings-state", sessionId })).toMatchObject({
        provider,
        executionMode: "claude-managed",
      });
      expect((await prepareSettings(sessionId)).body).toMatchObject({ provider });
      const usage = { operation: "usage", sessionId };
      expect(await rpc("web.request", usage)).toEqual(await rpc("claude.managed", usage));
    });

    it.each([false, true])(
      "preserves an explicitly named Claude task after its first native turn (legacy=%s)",
      async (legacy) => {
        // Name is an existing backend create field; the Web create API intentionally has no
        // name field. Exercise that backend contract, then use the actual HTTP send/catalog.
        const created = await rpc("claude.managed", {
          operation: "create",
          workspaceId: "workspace",
          requestId: randomUUID(),
          deviceId,
          name: "Chosen managed title",
        });
        const sessionId = created.sessionId;
        if (legacy)
          new ClaudeHostStateStore(data).update(sessionId, (host) => {
            host.title = null;
          });
        expect((await send(sessionId, "A different first prompt")).status).toBe(200);
        await idle(sessionId);
        const catalog = await http("/catalog");
        expect(catalog.status, JSON.stringify(catalog.body)).toBe(200);
        expect(catalog.body.sessions.find((row: any) => row.id === sessionId)?.title).toBe(
          "Chosen managed title",
        );
        if (legacy) {
          const released = await http("/managed/release", {
            agent: "claude-code",
            bootId,
            sessionId,
            requestId: randomUUID(),
            expectedRevision: (await live(sessionId)).revision,
          });
          expect(released.status, JSON.stringify(released.body)).toBe(200);
          expect((await send(sessionId, "Continue the named session")).status).toBe(200);
          await idle(sessionId);
          const resumedCatalog = await http("/catalog");
          expect(resumedCatalog.status, JSON.stringify(resumedCatalog.body)).toBe(200);
          expect(resumedCatalog.body.sessions.find((row: any) => row.id === sessionId)?.title).toBe(
            "Chosen managed title",
          );
        }
      },
    );

    it.skipIf(!claudeRelayEnabled)(
      "cross-repository real broker/frp WSS → RelayManager TLS → real Claude owner: HTTP, WebSocket, pairing and replay",
      async () => {
        const relay = await startClaudeRelay(join(directory, "relay"), port);
        try {
          await service.setRelayOrigins(relay.origin, relay.previewOrigin);
          let remoteCookie = "";
          let remoteCsrf = "";
          async function remote(
            path: string,
            body?: Record<string, unknown>,
            headers: Record<string, string> = {},
          ) {
            const result = await relay.http(`/api/web/v1${path}`, body, {
              Cookie: remoteCookie,
              "X-CSRF-Token": remoteCsrf,
              "X-AgentKib-Protocol": "2",
              ...headers,
            });
            return { ...result, body: JSON.parse(result.text) };
          }
          const access = await remote("/access");
          expect(access.status).toBe(200);
          remoteCookie = access.cookies![0]!.split(";")[0]!;
          remoteCsrf = access.body.csrfToken;
          const remoteBoot = access.body.bootId;
          const code = (await service.request({ operation: "generate-code", access: "full" })).code!
            .value;
          const paired = await remote("/pair", { code, name: "Offline relay phone" });
          expect(paired.status, paired.text).toBe(200);

          async function deniedSocket(headers: Record<string, string>) {
            const ws = relay.socket(headers);
            const [, response] = await once(ws, "unexpected-response");
            response.resume();
            ws.terminate();
            return response.statusCode;
          }
          expect(
            await deniedSocket({ Cookie: remoteCookie, Origin: "https://untrusted.example.org" }),
          ).toBe(403);
          expect(await deniedSocket({})).toBe(403);
          const unpaired = await remote(
            "/managed/create",
            {
              agent: "claude-code",
              bootId: remoteBoot,
              workspaceId: "workspace",
              requestId: randomUUID(),
            },
            { Cookie: "" },
          );
          expect(unpaired.status).toBe(401);

          const created = await remote("/managed/create", {
            agent: "claude-code",
            bootId: remoteBoot,
            workspaceId: "workspace",
            requestId: randomUUID(),
            deviceId: "spoofed-relay-device",
          });
          expect(created.status, created.text).toBe(200);
          const sessionId = created.body.sessionId as string;
          const state = await remote(`/live?sessionId=${sessionId}`);
          const requestId = randomUUID();
          const body = {
            sessionId,
            bootId: remoteBoot,
            requestId,
            expectedRevision: state.body.revision,
            text: "real relay offline input",
          };
          expect((await remote("/send", body)).status).toBe(200);
          await expect
            .poll(async () => (await remote(`/live?sessionId=${sessionId}`)).body.status)
            .toBe("idle");
          expect((await remote(`/requests/${requestId}`)).body).toMatchObject({
            found: true,
            completionObserved: true,
            executionMode: "claude-managed",
          });
          expect(
            await rpc("control.receipt", { deviceId: paired.body.device.id, requestId }),
          ).toMatchObject({ found: true });
          expect(
            await rpc("control.receipt", { deviceId: "spoofed-relay-device", requestId }),
          ).toMatchObject({ found: false });
          expect((await remote("/send", body)).status).toBe(200);
          expect(frames().filter((frame) => frame.type === "user")).toHaveLength(1);

          async function openSocket() {
            const ws = relay.socket({ Cookie: remoteCookie });
            await once(ws, "open");
            return {
              ws,
              async call(path: string, payload?: Record<string, unknown>, csrfToken = remoteCsrf) {
                const response = once(ws, "message");
                ws.send(
                  JSON.stringify({
                    id: randomUUID(),
                    path,
                    body: payload,
                    csrfToken,
                    protocolVersion: 2,
                  }),
                );
                return JSON.parse(String((await response)[0]));
              },
            };
          }
          const client = await openSocket();
          const options = await client.call(`/managed/settings?sessionId=${sessionId}`);
          expect(options.status).toBe(200);
          expect(options.body.options.models).toContainEqual(
            expect.objectContaining({ id: "fixture-model" }),
          );
          const beforeSettings = await remote(`/live?sessionId=${sessionId}`);
          expect(beforeSettings.status, beforeSettings.text).toBe(200);
          expect(Number.isSafeInteger(beforeSettings.body.revision), beforeSettings.text).toBe(
            true,
          );
          const settingsBody = {
            sessionId,
            bootId: remoteBoot,
            requestId: randomUUID(),
            expectedRevision: beforeSettings.body.revision,
            operation: "settings",
            permissionMode: "plan",
            effort: "high",
            model: "fixture-model",
          };
          expect(
            (await client.call("/managed/action", settingsBody, "incorrect-csrf")).status,
          ).toBe(403);
          const changed = await client.call("/managed/action", settingsBody);
          expect(changed.status, JSON.stringify(changed.body)).toBe(200);
          const settingsControls = frames().filter(
            (frame) => frame.type === "control_request",
          ).length;
          const closed = once(client.ws, "close");
          client.ws.close();
          await closed;
          const reconnect = await openSocket();
          expect((await reconnect.call(`/requests/${settingsBody.requestId}`)).body).toMatchObject({
            found: true,
          });
          expect((await reconnect.call(`/requests/${requestId}`)).body).toMatchObject({
            found: true,
            completionObserved: true,
          });
          expect(frames().filter((frame) => frame.type === "control_request")).toHaveLength(
            settingsControls,
          );
          expect((await reconnect.call("/managed/action", settingsBody)).status).toBe(200);
          expect((await reconnect.call("/send", body)).status).toBe(200);
          expect(frames().filter((frame) => frame.type === "control_request")).toHaveLength(
            settingsControls,
          );
          expect(frames().filter((frame) => frame.type === "user")).toHaveLength(1);
          const confirmed = await reconnect.call(`/managed/settings?sessionId=${sessionId}`);
          expect(confirmed.body.current).toMatchObject({
            modelId: "fixture-model",
            effort: "high",
            permissionMode: "plan",
          });
          // A conflicting control request conservatively freezes the current host
          // projection, so verify rejection after the successful continuation path.
          expect((await remote("/send", { ...body, text: "conflicting payload" })).status).not.toBe(
            200,
          );
          expect(frames().filter((frame) => frame.type === "user")).toHaveLength(1);
          await service.request({ operation: "revoke", id: paired.body.device.id });
          expect((await reconnect.call(`/requests/${requestId}`)).status).toBe(401);
          const reconnectedClosed = once(reconnect.ws, "close");
          reconnect.ws.close();
          await reconnectedClosed;
        } finally {
          await relay.close();
        }
      },
      45_000,
    );

    it("keeps ordinary settings reads passive and explicitly prepares settings without dispatching a command", async () => {
      const sessionId = await create();
      for (let i = 0; i < 3; i++) {
        const cached = await http(`/managed/settings?sessionId=${sessionId}`);
        expect(cached.status).toBe(200);
        expect(cached.body.options.models).toEqual([]);
      }
      expect(frames()).toEqual([]);
      const prepared = await prepareSettings(sessionId);
      expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
      expect(prepared.body.options.models[0].id).toBe("fixture-model");
      expect(frames().filter((row) => row.type === "control_request")).toHaveLength(1);
      expect(frames().filter((row) => row.type === "user")).toEqual([]);
      expect((await send(sessionId, "after explicit preparation")).status).toBe(200);
      await idle(sessionId);
    });

    it.each([false, true])(
      "refreshes a missing or expired native catalog before changing the model (prepared: %s)",
      async (prepared) => {
        const sessionId = await create();
        if (prepared) {
          const response = await prepareSettings(sessionId);
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          expect(response.body.options.models).toContainEqual(
            expect.objectContaining({ id: "low-model" }),
          );
        }
        const now = Date.now.bind(Date);
        const expiry = prepared
          ? vi.spyOn(Date, "now").mockImplementation(() => now() + 30_001)
          : undefined;
        try {
          const passive = await http(`/managed/settings?sessionId=${sessionId}`);
          expect(passive.body.options.models).toEqual([]);
          const changed = await action(sessionId, "settings", { model: "low-model" });
          expect(changed.status, JSON.stringify(changed.body)).toBe(200);
          expect(
            (await http(`/managed/settings?sessionId=${sessionId}`)).body.selected,
          ).toMatchObject({
            modelId: "low-model",
          });
          expect(frames().filter((row) => row.request?.subtype === "initialize")).toHaveLength(
            prepared ? 2 : 1,
          );
          expect(frames().filter((row) => row.type === "user")).toEqual([]);
        } finally {
          expiry?.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "can change the model after an acknowledged catalog probe's cleanup is unconfirmed",
      async () => {
        const sessionId = await create();
        const cleanup = vi
          .spyOn(MacOwnedProcessTree.prototype, "terminate")
          .mockRejectedValue(new Error("fixture: catalog probe cleanup unconfirmed"));
        try {
          const response = await prepareSettings(sessionId);
          expect(response.status).toBeGreaterThanOrEqual(400);
          expect(cleanup).toHaveBeenCalled();
          const changed = await action(sessionId, "settings", { model: "low-model" });
          expect(changed.status, JSON.stringify(changed.body)).toBe(200);
          expect(
            (await http(`/managed/settings?sessionId=${sessionId}`)).body.selected,
          ).toMatchObject({
            modelId: "low-model",
          });
          expect(frames().filter((row) => row.request?.subtype === "initialize")).toHaveLength(1);
          expect(frames().filter((row) => row.type === "user")).toEqual([]);
        } finally {
          cleanup.mockRestore();
        }
      },
    );

    it("keeps isolated settings catalogue preparation out of target session events", async () => {
      const sessionId = await create();
      const subscription = await rpc("sessions.subscribe", { sessionId });
      const states: Array<Record<string, unknown>> = [];
      sessionNotifications = (event) => {
        if (!event || typeof event !== "object") return;
        const value = event as {
          sessionId?: unknown;
          type?: unknown;
          payload?: Record<string, unknown>;
        };
        if (value.sessionId === sessionId && value.type === "state" && value.payload)
          states.push(structuredClone(value.payload));
      };
      try {
        const prepared = await prepareSettings(sessionId);
        expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
        expect(prepared.body.options.models[0].id).toBe("fixture-model");
        expect(states).toEqual([]);
        expect(await live(sessionId)).toMatchObject({
          status: "idle",
          sendEnabled: true,
          executionLocation: null,
        });
        expect(frames().filter((row) => row.type === "control_request")).toHaveLength(1);
        expect(frames().filter((row) => row.type === "user")).toEqual([]);
      } finally {
        sessionNotifications = undefined;
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
    });

    it("keeps target session idle when isolated settings catalogue preparation fails", async () => {
      const sessionId = await create();
      const subscription = await rpc("sessions.subscribe", { sessionId });
      const states: Array<Record<string, unknown>> = [];
      sessionNotifications = (event) => {
        if (!event || typeof event !== "object") return;
        const value = event as {
          sessionId?: unknown;
          type?: unknown;
          payload?: Record<string, unknown>;
        };
        if (value.sessionId === sessionId && value.type === "state" && value.payload)
          states.push(structuredClone(value.payload));
      };
      try {
        writeFileSync(modeFile, "close-initialize");
        const prepared = await prepareSettings(sessionId);
        expect(prepared.status).toBeGreaterThanOrEqual(400);
        expect(prepared.body.error).toBeTruthy();
        expect(states).toEqual([]);
        expect(await live(sessionId)).toMatchObject({
          status: "idle",
          sendEnabled: true,
          executionLocation: null,
        });
        expect(frames().filter((row) => row.type === "control_request")).toHaveLength(1);
        expect(frames().filter((row) => row.type === "user")).toEqual([]);
      } finally {
        sessionNotifications = undefined;
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
    });

    it("rejects stale boot and unexpected fields before explicit settings preparation", async () => {
      const sessionId = await create();
      const body = { sessionId, bootId, expectedRevision: (await live(sessionId)).revision };
      expect((await http("/managed/settings-prepare", { ...body, bootId: "stale" })).status).toBe(
        409,
      );
      expect(
        (await http("/managed/settings-prepare", { ...body, permissionMode: "plan" })).status,
      ).toBe(400);
      expect(frames()).toEqual([]);
      expect((await prepareSettings(sessionId)).status).toBe(200);
    });

    it("requires CSRF and settings authorization before explicit preparation", async () => {
      const sessionId = await create();
      const originalCsrf = csrf;
      csrf = "incorrect-csrf";
      expect((await prepareSettings(sessionId)).status).toBe(403);
      csrf = originalCsrf;
      await service.request({ operation: "set-access", id: deviceId, access: "read" });
      expect(
        (
          await http("/managed/settings-prepare", {
            sessionId,
            bootId,
            expectedRevision: 0,
          })
        ).status,
      ).toBe(403);
      expect(frames()).toEqual([]);
    });

    it("applies actual discovered settings and next-priority input; replays advanced receipts without a second dispatch", async () => {
      const sessionId = await create();
      const options = await prepareSettings(sessionId);
      expect(options.status, JSON.stringify(options.body)).toBe(200);
      expect(options.body.options.models).toContainEqual(
        expect.objectContaining({ id: "fixture-model" }),
      );
      const requestId = randomUUID();
      const revision = (await live(sessionId)).revision;
      const body = {
        bootId,
        sessionId,
        operation: "settings",
        requestId,
        expectedRevision: revision,
        model: "fixture-model",
        effort: "high",
        permissionMode: "plan",
      };
      const changed = await http("/managed/action", body);
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect((await http("/managed/action", body)).status).toBe(200);
      expect((await http("/managed/action", { ...body, effort: "low" })).status).toBe(409);
      writeFileSync(modeFile, "hold");
      expect((await send(sessionId)).status).toBe(200);
      const running = await live(sessionId);
      const steer = await action(sessionId, "steer", { turnId: running.turnId, text: "follow up" });
      expect(steer.status, JSON.stringify(steer.body)).toBe(200);
      await idle(sessionId);
      expect(frames().filter((row) => row.type === "user")).toMatchObject([
        { uuid: running.turnId },
        { priority: "next", message: { content: "follow up" } },
      ]);
    });

    it("preserves the inherited native permission mode when HTTP changes only the model", async () => {
      writeFileSync(modeFile, "inherited-plan");
      const sessionId = await create();
      expect((await send(sessionId, "Initialize the session")).status).toBe(200);
      await idle(sessionId);
      const options = await prepareSettings(sessionId);
      expect(options.status, JSON.stringify(options.body)).toBe(200);
      expect(options.body.current.permissionMode).toBe("plan");
      expect(options.body.selected.permissionMode ?? null).toBeNull();
      const changed = await action(sessionId, "settings", { model: "fixture-model" });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect(frames().filter((row) => row.request?.subtype === "set_permission_mode")).toEqual([]);
      const client = await socket();
      try {
        const refreshed = await client.call(`/managed/settings?sessionId=${sessionId}`);
        expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
        expect(refreshed.body.current.permissionMode).toBe("plan");
        expect(refreshed.body.selected.permissionMode ?? null).toBeNull();
        expect(refreshed.body.selected.modelId).toBe("fixture-model");
      } finally {
        client.ws.close();
        await once(client.ws, "close");
      }
    });

    it("takes /model's name in any case or as a full model ID and refuses an unlisted model or effort", async () => {
      const sessionId = await create();
      await prepareSettings(sessionId);
      const selected = async () =>
        (await http(`/managed/settings?sessionId=${sessionId}`)).body.selected;
      // `/model` sends the name as typed; the listed alias is what is kept.
      const byCase = await action(sessionId, "settings", { model: "LOW-MODEL" });
      expect(byCase.status, JSON.stringify(byCase.body)).toBe(200);
      expect(await selected()).toMatchObject({ modelId: "low-model" });
      const byId = await action(sessionId, "settings", {
        model: "Fixture-Resolved-Model",
        effort: "high",
      });
      expect(byId.status, JSON.stringify(byId.body)).toBe(200);
      expect(await selected()).toMatchObject({ modelId: "fixture-model", effort: "high" });
      const controls = frames().filter((row) => row.type === "control_request").length;
      for (const [payload, error] of [
        [{ model: "no-such-model" }, "unsupported_model"],
        [{ model: "low-model", effort: "high" }, "unsupported_effort"],
        [{ effort: "max" }, "unsupported_effort"],
      ] as const) {
        const refused = await action(sessionId, "settings", payload);
        expect(refused.status, JSON.stringify(refused.body)).toBe(400);
        expect(refused.body).toMatchObject({ error, controlOutcome: "not-dispatched" });
      }
      expect(frames().filter((row) => row.type === "control_request")).toHaveLength(controls);
      expect(await selected()).toMatchObject({ modelId: "fixture-model", effort: "high" });
    });

    it("exposes managed Bash and MCP inputs and results in the stream and native history", async () => {
      writeFileSync(modeFile, "tool-details");
      const sessionId = await create();
      const subscription = await rpc("sessions.subscribe", { sessionId });
      const completed = new Map<string, unknown>();
      sessionNotifications = (event) => {
        const value = event as {
          sessionId?: string;
          type?: string;
          payload?: { id?: string; tool_status?: string };
        };
        if (
          value.sessionId === sessionId &&
          value.type === "item-upsert" &&
          value.payload?.id &&
          value.payload.tool_status === "completed"
        )
          completed.set(value.payload.id, value.payload);
      };
      try {
        expect((await send(sessionId, "Run the fixture")).status).toBe(200);
        await idle(sessionId);
      } finally {
        sessionNotifications = undefined;
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
      const tools = [
        {
          id: "toolu_bash",
          tool_status: "completed",
          tool: {
            content: [
              { type: "terminal", command: "printf fixture-output", output: "fixture-output" },
            ],
          },
        },
        {
          id: "toolu_worker",
          tool_status: "completed",
          tool: {
            mcp: { server: "agentkib-bridge", tool: "worker_send" },
            content: [
              { type: "text", label: "input", text: expect.stringContaining("Review the checks") },
              { type: "text", label: "output", text: "Worker accepted the request" },
            ],
          },
        },
      ];
      expect([...completed.values()]).toMatchObject(tools);
      const history = await http(`/events?sessionId=${sessionId}`);
      expect(history.status, JSON.stringify(history.body)).toBe(200);
      expect(
        history.body.events.filter((item: { kind: string }) => item.kind === "tool-summary"),
      ).toMatchObject(tools);
    });

    it("marks a local command's output, live and in history read through the Service", async () => {
      writeFileSync(modeFile, "cli-output");
      const sessionId = await create();
      const subscription = await rpc("sessions.subscribe", { sessionId });
      const live: Array<Record<string, unknown>> = [];
      sessionNotifications = (event) => {
        const value = event as { sessionId?: unknown; type?: unknown; payload?: any };
        if (value?.sessionId !== sessionId || !value.payload) return;
        if (value.type === "item-upsert") live.push(structuredClone(value.payload));
        if (value.type === "snapshot") live.push(...structuredClone(value.payload.items ?? []));
      };
      const output =
        "No MCP servers are configured.\nUsage: /mcp [reconnect|enable|disable [<server>|all]].";
      try {
        expect((await send(sessionId, "/mcp")).status).toBe(200);
        await idle(sessionId);
        const replies = live.filter((item) => item.kind === "agent-message");
        expect(replies.length).toBeGreaterThan(0);
        expect(replies.every((item) => item.content === output && item.cli_output === true)).toBe(
          true,
        );
      } finally {
        sessionNotifications = undefined;
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
      const history = await http(`/events?sessionId=${sessionId}`);
      expect(history.status, JSON.stringify(history.body)).toBe(200);
      expect(
        history.body.events.map((event: any) => [event.kind, event.content, event.cli_output]),
      ).toEqual([
        ["user-message", "/mcp", undefined],
        ["agent-message", output, true],
      ]);
    });

    it.each(["inherited-plan", "inherited-alias"])(
      "applies effort alone for a native inherited model (%s)",
      async (mode) => {
        writeFileSync(modeFile, mode);
        const sessionId = await create();
        expect((await send(sessionId, "Initialize the session")).status).toBe(200);
        await idle(sessionId);
        const options = await prepareSettings(sessionId);
        expect(options.status).toBe(200);
        expect(options.body.selected.modelId).toBeUndefined();
        expect(options.body.current.modelId).toBe(
          mode === "inherited-alias" ? "fixture-resolved-model" : "fixture-model",
        );
        expect(options.body.options.models[0]).toMatchObject({
          resolvedModel: "fixture-resolved-model",
          name: "Fixture",
        });
        const changed = await action(sessionId, "settings", { effort: "high" });
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        expect(
          frames().filter((row) =>
            ["set_model", "set_permission_mode"].includes(row.request?.subtype),
          ),
        ).toEqual([]);
        expect(
          frames().filter((row) => row.request?.subtype === "apply_flag_settings"),
        ).toMatchObject([{ request: { settings: { effortLevel: "high" } } }]);
      },
    );

    it.each(["low-model", "no-effort-model"])(
      "clears an incompatible effort when selecting %s without resetting permissions",
      async (model) => {
        const sessionId = await create();
        const prepared = await prepareSettings(sessionId);
        expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
        expect(prepared.body.options.models).toContainEqual(expect.objectContaining({ id: model }));
        const configured = await action(sessionId, "settings", {
          model: "fixture-model",
          effort: "high",
          permissionMode: "plan",
        });
        expect(configured.status, JSON.stringify(configured.body)).toBe(200);
        expect((await send(sessionId, "Initialize configured settings")).status).toBe(200);
        await idle(sessionId);
        const changed = await action(sessionId, "settings", { model, effort: null });
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        const state = (await http(`/managed/settings?sessionId=${sessionId}`)).body;
        expect(state.applicationStatus).toBe("confirmed");
        expect(state.selected).toEqual({ modelId: model, permissionMode: "plan" });
        const args = frames()
          .filter((row) => row.args)
          .at(-1).args;
        expect(args).toEqual(
          expect.arrayContaining(["--model", model, "--permission-mode", "plan"]),
        );
        expect(args).not.toContain("--effort");
        expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
      },
    );

    it("clears only effort through WebSocket with an idempotent durable receipt", async () => {
      const sessionId = await create();
      await prepareSettings(sessionId);
      expect(
        (
          await action(sessionId, "settings", {
            model: "fixture-model",
            effort: "high",
            permissionMode: "plan",
          })
        ).status,
      ).toBe(200);
      const client = await socket();
      try {
        const body = {
          sessionId,
          operation: "settings",
          bootId,
          expectedRevision: (await live(sessionId)).revision,
          requestId: randomUUID(),
          effort: null,
        };
        const cleared = await client.call("/managed/action", body);
        expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
        const launches = frames().filter((row) => row.args).length;
        expect((await client.call("/managed/action", body)).status).toBe(200);
        expect(frames().filter((row) => row.args)).toHaveLength(launches);
        const conflict = { ...body } as Record<string, unknown>;
        delete conflict.effort;
        expect((await client.call("/managed/action", conflict)).status).toBe(409);
        const settings = await client.call(`/managed/settings?sessionId=${sessionId}`);
        expect(settings.body.selected).toEqual({
          modelId: "fixture-model",
          permissionMode: "plan",
        });
        expect(settings.body.current.effort).toBeUndefined();
      } finally {
        client.ws.close();
        await once(client.ws, "close");
      }
    });

    it("persists queue order, resumes after restart without confirmation, and consumes one item at a time", async () => {
      const sessionId = await create();
      expect((await action(sessionId, "queue-add", { text: "first" })).status).toBe(200);
      expect((await action(sessionId, "queue-add", { text: "second" })).status).toBe(200);
      const queue = (await http(`/managed/queue?sessionId=${sessionId}`)).body.data;
      expect(queue.map((item: any) => item.text)).toEqual(["first", "second"]);
      expect(
        (
          await action(sessionId, "queue-reorder", {
            queuedSubmissionIds: queue.map((item: any) => item.id).reverse(),
          })
        ).status,
      ).toBe(200);
      await backend.close();
      await startBackend();
      service.runtimeUnavailable();
      bootId = (await http("/access")).body.bootId;
      expect(frames().filter((row) => row.type === "user")).toHaveLength(0);
      expect((await http(`/managed/queue?sessionId=${sessionId}`)).body).toMatchObject({
        paused: false,
        requiresResume: false,
        data: [
          { text: "second", status: "pending" },
          { text: "first", status: "pending" },
        ],
      });
      await awaitScheduledResult(sessionId);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
      await awaitScheduledResult(sessionId);
      await shared.claudeScheduler!.tick();
      expect(
        frames()
          .filter((row) => row.type === "user")
          .map((row) => row.message.content),
      ).toEqual(["second", "first"]);
    });

    it("automatically delivers one Worker report when the lead is idle", async () => {
      const sessionId = await createReportLead();
      const state = await live(sessionId);
      expect(state).toMatchObject({ status: "idle", sendEnabled: true });
      const host = new ClaudeHostStateStore(data, state.runtimeBootId);
      const reportId = randomUUID();
      const reportText = "An idle lead receives a Worker report";
      host.addReport(sessionId, "desktop-local", reportText, reportId);

      await awaitScheduledResult(sessionId);
      await shared.claudeScheduler!.tick();

      expect(host.read(sessionId).work).toMatchObject([
        { kind: "report", status: "succeeded", workerReportIds: [reportId] },
      ]);
      expect(nativeUserInputs()).toEqual([reportText]);
    });

    it("automatically delivers one Worker report after the active lead turn ends", async () => {
      const sessionId = await createReportLead();
      const reportId = randomUUID();
      const reportText = "A Worker finished during the lead's turn";
      const userText = "The person's current message";
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const gate = createServer((_, response) => {
        entered.resolve();
        void release.promise.then(() => response.writeHead(204, { Connection: "close" }).end());
      });
      const state = await live(sessionId);
      const host = new ClaudeHostStateStore(data, state.runtimeBootId);
      try {
        await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
        writeFileSync(modeFile, `commentary-tools:${(gate.address() as { port: number }).port}`);
        await awaitTurnResult(sessionId, async () => {
          const sent = await send(sessionId, userText);
          expect(sent.status, JSON.stringify(sent.body)).toBe(200);
          await entered.promise;
          expect(await live(sessionId)).toMatchObject({ status: "running" });
          host.addReport(sessionId, "desktop-local", reportText, reportId);
          await shared.claudeScheduler!.tick();
          expect(host.read(sessionId).work).toMatchObject([
            { kind: "report", status: "pending", workerReportIds: [reportId] },
          ]);
          expect(nativeUserInputs()).toEqual([userText]);
          writeFileSync(modeFile, "ordinary");
          release.resolve();
        });
      } finally {
        release.resolve();
        await new Promise<void>((resolve) => gate.close(() => resolve()));
      }

      await awaitScheduledResult(sessionId);
      await shared.claudeScheduler!.tick();
      expect(host.read(sessionId).work).toMatchObject([
        { kind: "report", status: "succeeded", workerReportIds: [reportId] },
      ]);
      expect(nativeUserInputs()).toEqual([userText, reportText]);
    });

    it.each(["restart-confirmation-required", "host-stopped"])(
      "automatically delivers one Worker report from a 0.37.2 %s queue",
      async (reason) => {
        const sessionId = await createReportLead();
        const prior = await live(sessionId);
        const reportId = randomUUID();
        const reportText = "A Worker report waiting in the old host queue";
        const queued = await action(sessionId, "queue-add", { text: "An old user message" });
        expect(queued.status, JSON.stringify(queued.body)).toBe(200);
        const host = new ClaudeHostStateStore(data, prior.runtimeBootId);
        host.addReport(sessionId, "desktop-local", reportText, reportId);
        const saved = host.read(sessionId);
        await backend.close();

        // Write the old schema with no migration markers and the prior runtime's boot ID.
        const database = openManagedLedger(data)!;
        try {
          database.prepare("UPDATE claude_host_states SET record=? WHERE session_id=?").run(
            JSON.stringify({
              version: 1,
              bootId: prior.runtimeBootId,
              revision: saved.revision,
              title: saved.title,
              settings: saved.settings,
              paused: true,
              reason,
              goal: null,
              work: saved.work.map((item) => ({
                ...item,
                createdAt: "2000-01-01T00:00:00.000Z",
              })),
              settledRequests: saved.settledRequests,
            }),
            sessionId,
          );
        } finally {
          database.close();
        }
        await startBackend();
        service.runtimeUnavailable();
        bootId = (await http("/access")).body.bootId;
        const restarted = await live(sessionId);
        expect(restarted.runtimeBootId).not.toBe(prior.runtimeBootId);
        expect(nativeUserInputs()).toEqual([]);

        await awaitScheduledResult(sessionId);
        await shared.claudeScheduler!.tick();

        const current = new ClaudeHostStateStore(data, restarted.runtimeBootId);
        expect(current.read(sessionId).work).toMatchObject([
          { kind: "queue", status: "pending", requiresUpgradeResume: true },
          { kind: "report", status: "succeeded", workerReportIds: [reportId] },
        ]);
        expect(nativeUserInputs()).toEqual([reportText]);
      },
    );

    it("automatically settles a cold prepared schedule through desktop and paired Web", async () => {
      const sessionId = await create();
      const original = await live(sessionId);
      const host = new ClaudeHostStateStore(data, original.runtimeBootId);
      host.addReport(sessionId, deviceId, "Synthetic Worker report");
      const item = host.read(sessionId).work[0]!;
      host.claim(sessionId, item.id, deviceId);
      claimManagedCommand(data, item.requestId, sessionId, "synthetic-scheduled-send", deviceId, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        runtimeBootId: original.runtimeBootId,
      });
      // The host row is written before the command phase advances. There was no explicit pause.
      host.dispatched(sessionId, item.id);
      await backend.close();
      await startBackend();

      const livePath = `/live?sessionId=${sessionId}`;
      const capsPath = `/managed/capabilities?agent=claude-code&sessionId=${sessionId}`;
      const schedule = { paused: false, reason: null };
      for (const read of [(path: string) => service.localRequest(path), http]) {
        expect(await read(livePath)).toMatchObject({
          status: 200,
          body: { status: "idle", schedule },
        });
        expect(await read(capsPath)).toMatchObject({
          status: 200,
          body: { status: "idle", schedule },
        });
      }
      const originalReceipt = { requestId: item.requestId, deviceId };
      const latest = await live(sessionId);
      expect(latest.schedule).not.toHaveProperty("requiresReconcile");
      expect(await rpc("control.receipt", originalReceipt)).toMatchObject({
        status: "not-dispatched",
        sessionId,
        operation: "send",
      });
      expect(
        new ClaudeHostStateStore(data, latest.runtimeBootId).read(sessionId).work[0],
      ).toMatchObject({
        id: item.id,
        status: "pending",
        deviceId,
      });
      expect(
        new ClaudeHostStateStore(data, latest.runtimeBootId).read(sessionId).work[0]?.requestId,
      ).not.toBe(item.requestId);
      expect(frames().filter((frame) => frame.type === "user")).toHaveLength(0);
    });

    it.each(["lead", "worker"] as const)(
      "refuses a paired organize-only delete when the session becomes a %s after the gateway check",
      async (role) => {
        await service.dispose();
        await startService(true);
        const access = await http("/access");
        bootId = access.body.bootId;
        csrf = access.body.csrfToken;
        const sessionId = await create();
        const other = await create();
        if (role === "worker")
          await awaitTurnResult(sessionId, async () => {
            expect((await send(sessionId, "Make this Worker session writable")).status).toBe(200);
          });
        const browser = await http("/access", undefined, "");
        cookie = browser.cookies![0]!.split(";")[0]!;
        csrf = browser.body.csrfToken;
        await approveLegacyBrowser(service, cookie, { organize: true, manage: false });
        const requestId = randomUUID();
        const native = vi.spyOn(ClaudeSessionProvider.prototype, "native");
        const changeRole = () =>
          rpc("claude.managed", {
            operation: role === "lead" ? "lead-designate" : "lead-assign-workers",
            sessionId: role === "lead" ? sessionId : other,
            deviceId: "agentkib-local-owner",
            ...(role === "worker" && { workers: [sessionId] }),
          });
        beforeDeleteRequest = vi.fn(changeRole);

        const result = await action(sessionId, "delete", { requestId });
        expect(beforeDeleteRequest).toHaveBeenCalledOnce();
        expect(result).toMatchObject({
          status: 403,
          body: { error: "permission_denied", controlOutcome: "not-dispatched" },
        });
        expect(native.mock.calls.some(([request]) => request.operation === "delete")).toBe(false);
        expect(await live(sessionId)).toMatchObject({ sessionId, status: "idle" });
        const lead = new LeadRegistry(data, (await live(sessionId)).runtimeBootId).get(
          role === "lead" ? sessionId : other,
        );
        expect(lead).not.toBeNull();
        if (role === "worker")
          expect(lead?.lanes.map((lane) => lane.sessionId)).toEqual([sessionId]);
      },
    );

    it("keeps a Worker protected from organize-only deletion when its Lead's provider is disabled", async () => {
      await service.dispose();
      await startService(true);
      const access = await http("/access");
      bootId = access.body.bootId;
      csrf = access.body.csrfToken;
      const worker = await create();
      const runtimeBoot = (await live(worker)).runtimeBootId;
      const lead = randomUUID();
      const createdAt = new Date().toISOString();
      const store = new BackendStore(join(data, "agentkib.db"));
      try {
        store.sql.run(
          "INSERT INTO conversation_sessions(id, workspace_id, agent, availability, last_indexed_at) VALUES(?, 'workspace', 'devin', 'readable', ?)",
          lead,
          createdAt,
        );
      } finally {
        store.close();
      }
      const registry = new LeadRegistry(data, runtimeBoot);
      registry.create({
        sessionId: lead,
        deviceId: "agentkib-local-owner",
        createdAt,
        paused: false,
        reason: null,
        scope: { workspaceIds: ["workspace"], policies: [], maxLanes: 2, maxAutoTurns: 5 },
      });
      registry.registerWorkers(
        lead,
        () => [
          {
            id: randomUUID(),
            name: "worker-1",
            agent: "claude-code",
            sessionId: worker,
            workspaceId: "workspace",
            policyId: null,
            title: null,
            createdAt,
            reportedTurns: [],
            lastReport: null,
          },
        ],
        null,
      );
      const browser = await http("/access", undefined, "");
      cookie = browser.cookies![0]!.split(";")[0]!;
      csrf = browser.body.csrfToken;
      await approveLegacyBrowser(service, cookie, { organize: true, manage: false });

      const capabilities = () =>
        http(`/managed/capabilities?agent=claude-code&sessionId=${worker}`);
      const blocked = {
        status: 200,
        body: { features: { delete: { available: false, reason: "permission_denied" } } },
      };
      expect(await capabilities()).toMatchObject(blocked);
      const { impact } = await rpc(RUNTIME_METHODS.agentProviderPolicy, {
        action: "disable-impact",
        agent: "devin",
      });
      expect(impact.objects).toContainEqual(expect.objectContaining({ id: lead, kind: "lead" }));
      expect(
        await rpc(RUNTIME_METHODS.agentProviderPolicy, {
          action: "change",
          agent: "devin",
          enabled: false,
          expectedRevision: impact.revision,
          confirmationToken: impact.confirmationToken,
        }),
      ).toMatchObject({
        status: "ok",
        providers: expect.arrayContaining([
          expect.objectContaining({ agent: "devin", enabled: false }),
        ]),
      });
      expect(registry.get(lead)?.lanes.map(({ sessionId }) => sessionId)).toEqual([worker]);
      const catalog = await rpc("web.request", {
        operation: "catalog",
        assignmentScopeCheck: true,
      });
      const findWorker = (catalog: { sessions: { id: string }[] }) =>
        catalog.sessions.find(({ id }) => id === worker);
      expect(findWorker(catalog)).toMatchObject({ orchestrationDeleteProtected: true });
      expect(findWorker(catalog)).not.toHaveProperty("orchestration");
      const remoteDirectory = await http("/catalog");
      expect(remoteDirectory.status).toBe(200);
      expect(findWorker(remoteDirectory.body)).toMatchObject({ id: worker });
      expect(findWorker(remoteDirectory.body)).not.toHaveProperty("orchestrationDeleteProtected");

      expect(await capabilities()).toMatchObject(blocked);
      beforeDeleteRequest = vi.fn(async () => {});
      expect(await action(worker, "delete")).toMatchObject({
        status: 403,
        body: { error: "permission_denied", controlOutcome: "not-dispatched" },
      });
      expect(beforeDeleteRequest).not.toHaveBeenCalled();
      expect(await live(worker)).toMatchObject({ sessionId: worker, status: "idle" });
    });

    it("gives a lead session its lane tools, and only while it leads", async () => {
      const sessionId = await create();
      const lead = await rpc("claude.managed", {
        operation: "lead-designate",
        sessionId,
        deviceId: "desktop-local",
      });
      expect(lead.lead).toMatchObject({ sessionId, paused: false, workers: [], pendingReports: 0 });
      // This directory fixture has no scoped report proof.
      const role = async () =>
        (await http("/catalog")).body.sessions.find((item: { id: string }) => item.id === sessionId)
          ?.orchestration;
      expect(await role()).toEqual({
        role: "lead",
        workers: 0,
        paused: false,
        reason: null,
        reports: 0,
        reportsUnavailable: true,
      });
      expect((await send(sessionId)).status).toBe(200);
      await idle(sessionId);
      const launches = () => frames().filter((row) => Array.isArray(row.args));
      const first = launches().at(-1)!.args as string[];
      const configFile = (args: string[]) => args[args.indexOf("--mcp-config") + 1];
      const config = JSON.parse(readFileSync(configFile(first), "utf8"));
      expect(Object.keys(config.mcpServers)).toEqual(["agentkib_workers"]);
      // Its worker tools run without asking: being made a Project Agent is the authorization.
      expect(first.slice(-2)).toEqual(["--allowedTools", "mcp__agentkib_workers"]);
      expect(frames().find((row) => row.workers)).toMatchObject({
        workerTools: [
          "worker_review",
          "worker_list",
          "worker_send",
          "worker_read",
          "worker_settings",
          "worker_stop",
          "worker_restart",
          "worker_notice",
          "worker_usertodo",
        ],
        retiredTools: [
          { accepted: false, reason: "tool-not-offered", controlOutcome: "not-dispatched" },
          { accepted: false, reason: "tool-not-offered", controlOutcome: "not-dispatched" },
        ],
      });
      expect(frames().find((row) => row.workers)?.workers).toEqual({
        paused: false,
        workers: [],
        host: expect.objectContaining({
          runningSessions: expect.any(Number),
          level: expect.stringMatching(/^(normal|strained|severe)$/),
        }),
      });
      // Its settings change. Only a change of what it may decide changes its tools: the next
      // message starts a worker with an endpoint that offers them.
      const update = async (scope: Record<string, unknown>) =>
        (
          await rpc("claude.managed", {
            operation: "lead-update",
            sessionId,
            deviceId: "desktop-local",
            scope,
          })
        ).lead;
      expect(await update({ maxLanes: 2 })).toMatchObject({
        scope: { maxLanes: PROJECT_AGENT_MAX_WORKERS },
      });
      expect((await send(sessionId)).status).toBe(200);
      await idle(sessionId);
      expect(launches()).toHaveLength(1);
      expect(await update({ approvals: ["command"] })).toMatchObject({
        scope: { approvals: ["command"] },
      });
      expect((await send(sessionId)).status).toBe(200);
      await idle(sessionId);
      expect(launches()).toHaveLength(2);
      const second = launches().at(-1)!.args as string[];
      const secondConfig = JSON.parse(readFileSync(configFile(second), "utf8"));
      expect(secondConfig.mcpServers.agentkib_workers.url).not.toBe(
        config.mcpServers.agentkib_workers.url,
      );
      await expect.poll(() => existsSync(configFile(first))).toBe(false);
      // No longer a lead: the next message starts a worker without the tools.
      await rpc("claude.managed", {
        operation: "lead-release",
        sessionId,
        deviceId: "desktop-local",
      });
      expect((await send(sessionId)).status).toBe(200);
      await idle(sessionId);
      expect(launches()).toHaveLength(3);
      expect(launches().at(-1)!.args).not.toContain("--mcp-config");
      expect(launches().at(-1)!.args).not.toContain("--allowedTools");
      expect(await role()).toBeUndefined();
    });

    it("publishes only the committed blocking todo through the Local Runtime", async () => {
      const sessionId = await create();
      await rpc("claude.managed", {
        operation: "lead-designate",
        sessionId,
        deviceId: "desktop-local",
      });
      writeFileSync(modeFile, "todo-fixture");
      expect((await send(sessionId)).status).toBe(200);
      await idle(sessionId);
      const results = frames().find(({ todos }) => todos)?.todos;
      expect(results).toMatchObject([
        { accepted: true, todo: { urgency: "normal" } },
        { accepted: true, todo: { urgency: "blocking" } },
      ]);
      expect(urgentTodoNotifications).toEqual([{ sessionId, todoId: results[1].todo.id }]);
    });

    it.skipIf(process.platform !== "darwin")(
      "automatically takes over an exited terminal lead and delivers its running Worker's report",
      () => terminalLeadHandover(false),
      55_000,
    );

    it.skipIf(process.platform !== "darwin")(
      "takes over an exited terminal lead with a 300 MiB transcript on desktop send",
      ({ signal }) => terminalLeadHandover(true, signal),
      55_000,
    );

    async function terminalSession(largeHistory: boolean | number = false) {
      const nativeId = randomUUID();
      const project = join(
        environment.CLAUDE_CONFIG_DIR!,
        "projects",
        workspace.replace(/[^a-zA-Z0-9]/g, "-"),
      );
      mkdirSync(project, { recursive: true });
      const transcript = join(project, `${nativeId}.jsonl`);
      const transcriptRows = (rows: readonly Record<string, unknown>[]) =>
        rows
          .map((row) =>
            JSON.stringify({
              sessionId: nativeId,
              cwd: workspace,
              timestamp: new Date().toISOString(),
              ...row,
            }),
          )
          .join("\n") + "\n";
      const turn = (parentUuid: string | null, answerId: string) => {
        const userId = randomUUID();
        return transcriptRows([
          {
            type: "user",
            uuid: userId,
            parentUuid,
            message: { role: "user", content: "Existing offline terminal turn" },
          },
          {
            type: "assistant",
            uuid: answerId,
            parentUuid: userId,
            message: {
              role: "assistant",
              model: "fixture-model",
              stop_reason: "end_turn",
              content: [{ type: "text", text: "Existing offline terminal reply" }],
            },
          },
          { type: "permission-mode", permissionMode: "plan" },
        ]);
      };
      const firstAnswer = randomUUID();
      const terminalTurn = turn(null, firstAnswer);
      writeFileSync(transcript, terminalTurn);
      if (largeHistory) {
        // Claude compaction starts the current physical chain after the large prefix.
        const boundaryId = randomUUID();
        const summaryId = randomUUID();
        const compacted = transcriptRows([
          {
            type: "system",
            subtype: "compact_boundary",
            uuid: boundaryId,
            parentUuid: null,
            logicalParentUuid: firstAnswer,
          },
          {
            type: "user",
            uuid: summaryId,
            parentUuid: boundaryId,
            isCompactSummary: true,
            message: { role: "user", content: "Existing context summary" },
          },
        ]);
        truncateSync(transcript, typeof largeHistory === "number" ? largeHistory : 300 * 1024 ** 2);
        appendFileSync(transcript, "\n" + compacted + turn(summaryId, randomUUID()));
      }
      writeFileSync(
        join(data, "preferences.json"),
        JSON.stringify({ session_index_enabled: true }),
      );
      const indexed = await rpc("workspace.refreshSessions", {
        workspaceId: "workspace",
        force: true,
      });
      const sessionId = indexed.find((row: { agent: string }) => row.agent === "claude-code")
        .id as string;
      return { nativeId, sessionId, transcript, terminalTurn };
    }

    async function checkManagedCommentary(
      sessionId: string,
      openTurn: (id: string) => Promise<unknown>,
      expectVerifiedPreview = false,
    ) {
      const finishTurn = Promise.withResolvers<void>();
      const gateServer = createServer((_, res) => {
        void finishTurn.promise.then(() => res.writeHead(204, { Connection: "close" }).end());
      });
      const turnId = randomUUID();
      const client = createConversationStore(sessionId);
      const commentary = conversationBlockReplay.native.text;
      const firstTool = "toolu_fixture_before_commentary";
      const secondTool = "toolu_fixture_after_commentary";
      const toolsFinished = Promise.withResolvers<void>();
      const turnEnded = Promise.withResolvers<void>();
      let sawPreview = false;
      let previewIdentity: unknown;
      let previewAfterTool: ConversationItem | undefined;
      let subscriptionId: string | undefined;
      try {
        await new Promise<void>((resolve) => gateServer.listen(0, "127.0.0.1", resolve));
        writeFileSync(
          modeFile,
          `commentary-tools:${(gateServer.address() as { port: number }).port}${expectVerifiedPreview ? ":tool-first" : ""}`,
        );
        const subscription = await rpc("sessions.subscribe", { sessionId });
        subscriptionId = subscription.subscriptionId;
        for (const event of subscription.events as SessionStreamEvent[]) client.dispatch(event);
        sessionNotifications = (raw) => {
          const event = raw as SessionStreamEvent;
          if (event.subscriptionId !== subscriptionId) return;
          const snapshot = client.dispatch(event);
          if (
            event.type === "text-delta" &&
            event.payload.ephemeral === true &&
            event.payload.text === commentary
          ) {
            // Old clients still receive the original preview. New clients do
            // not insert it into history if its source was not yet verified.
            sawPreview = true;
            previewIdentity = event.payload.block_identity;
          }
          if (
            event.type === "item-upsert" &&
            event.payload.ephemeral === true &&
            event.payload.content === commentary
          )
            previewAfterTool = snapshot.items.find((item) => item.id === event.payload.id);
          if (
            event.type === "item-upsert" &&
            event.payload.id === secondTool &&
            event.payload.tool_status === "completed"
          )
            toolsFinished.resolve();
          if (snapshot.live?.status === "idle" && snapshot.live?.turnId === turnId)
            turnEnded.resolve();
        };
        await openTurn(turnId);
        await toolsFinished.promise;
        const running = client.getSnapshot();
        const liveItems = running.items.filter(
          (item) => item.id === firstTool || item.id === secondTool || item.content === commentary,
        );

        const historyUrl = `/events?sessionId=${sessionId}&limit=2`;
        const tail = await http(historyUrl);
        expect(tail.status).toBe(200);
        expect(tail.body.next_cursor).toEqual(expect.any(String));
        const older = await http(
          `${historyUrl}&cursor=${encodeURIComponent(tail.body.next_cursor)}`,
        );
        expect(older.status).toBe(200);
        const history: ConversationItem[] = [...older.body.events, ...tail.body.events];
        const nativeItems = history.filter(
          (item) => item.id === firstTool || item.id === secondTool || item.content === commentary,
        );

        finishTurn.resolve();
        await turnEnded.promise;
        const settled = client.getSnapshot();
        await rpc("sessions.unsubscribe", { subscriptionId });
        subscriptionId = undefined;
        const reopened = await rpc("sessions.subscribe", { sessionId });
        subscriptionId = reopened.subscriptionId;
        const reopenedClient = createConversationStore(sessionId);
        for (const event of reopened.events as SessionStreamEvent[]) reopenedClient.dispatch(event);

        expect(sawPreview).toBe(true);
        expect(previewIdentity).not.toBeUndefined();
        expect(running.live).toMatchObject({
          status: "running",
          executionMode: "claude-managed",
          executionLocation: "agentkib",
          blockIdentityProjection: true,
        });
        expect(
          nativeItems.map((item) => (item.kind === "agent-message" ? item.content : item.id)),
        ).toEqual(
          expectVerifiedPreview
            ? [firstTool, secondTool, commentary]
            : [firstTool, commentary, secondTool],
        );
        const nativeText = nativeItems.find((item) => item.kind === "agent-message")!;
        expect(nativeText).toMatchObject({
          content: commentary,
          message_phase: "commentary",
          block_identity: {
            kind: "text",
            index: 1,
            scope: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
            message: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
          },
        });
        expect(tail.body.block_source_scope).toBe(nativeText.block_identity?.scope);
        expect(older.body.block_source_scope).toBe(nativeText.block_identity?.scope);
        if (expectVerifiedPreview) {
          expect(previewIdentity).toEqual(nativeText.block_identity);
          expect(previewAfterTool).toMatchObject({
            content: commentary,
            ephemeral: true,
            block_identity: previewIdentity,
          });
        }
        expect(nativeItems.every((item) => item.turn_id === turnId)).toBe(true);
        const commentaryIds = (items: ConversationItem[]) =>
          items.filter(({ content }) => content === commentary).map(({ id }) => id);
        expect({
          running: liveItems.map(({ id }) => id),
          settled: commentaryIds(settled.items),
          reopened: commentaryIds(reopenedClient.getSnapshot().items),
        }).toEqual({
          running: nativeItems.map(({ id }) => id),
          settled: [nativeText.id],
          reopened: [nativeText.id],
        });
        const completed = groupConversationEvents(reopenedClient.getSnapshot().items).find(
          (group) => group.turnId === turnId,
        );
        expect(completed?.segments.filter(({ kind }) => kind === "process")).toEqual([
          expect.objectContaining({ toolCount: 2 }),
        ]);
      } finally {
        finishTurn.resolve();
        sessionNotifications = undefined;
        try {
          if (subscriptionId) await rpc("sessions.unsubscribe", { subscriptionId });
        } finally {
          const closed = new Promise<void>((resolve) => gateServer.close(() => resolve()));
          gateServer.closeAllConnections();
          await closed;
        }
      }
    }

    it("keeps one managed Claude commentary item between native tools while running", async () => {
      const sessionId = await create();
      await checkManagedCommentary(sessionId, async (requestId) => {
        expect(await send(sessionId, "Read twice", { requestId })).toMatchObject({
          status: 200,
          body: { accepted: true },
        });
      });
    });

    it.skipIf(process.platform !== "darwin")(
      "keeps one managed Claude commentary item after taking over a 1.13 GB transcript",
      async () => {
        const { sessionId, nativeId, transcript } = await terminalSession(
          conversationBlockReplay.native.sparseBytes,
        );
        expect(statSync(transcript).size).toBeGreaterThanOrEqual(
          conversationBlockReplay.native.sparseBytes,
        );
        const { post, snapshot } = await connectTerminal(sessionId, nativeId);
        await post("/v1/events", {
          events: [
            {
              seq: 2,
              event: {
                type: "snapshot",
                snapshot: {
                  ...snapshot,
                  revision: 1,
                  status: "disconnected",
                  terminalModelAtExit: true,
                  capabilities: { ...snapshot.capabilities, read: false },
                },
              },
            },
            { seq: 3, event: { type: "invalidated", revision: 1, reason: "native-session-ended" } },
          ],
        });
        const reads: TranscriptReads = {
          file: transcript,
          syncReads: 0,
          syncBytes: 0,
          largestSyncRead: 0,
          asyncBytes: 0,
          streams: [],
          wholeFileReads: [],
        };
        transcriptReads.active = reads;
        try {
          await checkManagedCommentary(
            sessionId,
            async (requestId) => {
              const state = await live(sessionId);
              expect(state.sendEnabled).toBe(true);
              expect(
                await service.localRequest("/send", {
                  sessionId,
                  bootId,
                  expectedRevision: state.revision,
                  requestId,
                  text: "Read twice after terminal handover",
                }),
              ).toMatchObject({ status: 200, body: { accepted: true } });
            },
            true,
          );
        } finally {
          transcriptReads.active = undefined;
        }
        const streamedBytes = reads.streams.reduce((bytes, stream) => bytes + stream.bytesRead, 0);
        const readBytes = reads.syncBytes + reads.asyncBytes + streamedBytes;
        expect(readBytes).toBeGreaterThan(0);
        expect(reads.wholeFileReads).toEqual([]);
        // Include the running stream, paginated history and cold reopen, which
        // may each read a bounded window of the same sparse transcript.
        expect(readBytes).toBeLessThanOrEqual(32 * 1024 ** 2);
        expect(frames()).toContainEqual(
          expect.objectContaining({ args: expect.arrayContaining([`--resume=${nativeId}`]) }),
        );
      },
      25_000,
    );

    const connectTerminal = (sessionId: string, nativeId: string) =>
      connectRuntimeClaudeTerminal(rpc, workspace, sessionId, nativeId);

    async function exitedTerminalForSend(assigned = false, observeWhileConnected = false) {
      const { nativeId, sessionId } = await terminalSession();
      const { post, snapshot } = await connectTerminal(sessionId, nativeId);
      if (assigned) {
        const leadId = await createReportLead();
        expect(
          await rpc("claude.managed", {
            sessionId: leadId,
            operation: "lead-assign-workers",
            deviceId: "agentkib-local-owner",
            workers: [sessionId],
          }),
        ).toMatchObject({ lead: { workers: [expect.objectContaining({ sessionId })] } });
      }
      if (observeWhileConnected)
        expect(
          await rpc(RUNTIME_METHODS.sessionRequest, {
            host: { request: { operation: "observe-worker", sessionId } },
          }),
        ).toBe(false);
      await post("/v1/events", {
        events: [
          {
            seq: 2,
            event: {
              type: "snapshot",
              snapshot: {
                ...snapshot,
                revision: 1,
                status: "disconnected",
                terminalModelAtExit: true,
                capabilities: { ...snapshot.capabilities, read: false },
              },
            },
          },
          { seq: 3, event: { type: "invalidated", revision: 1, reason: "native-session-ended" } },
        ],
      });
      return sessionId;
    }

    async function sendOnceAfterTerminalExit(
      sessionId: string,
      state: { revision: number },
      route: "desktop" | "send-only phone",
    ) {
      const requestId = randomUUID();
      const text = "Send once after the terminal exits";
      const desktop = route === "desktop";
      const access = desktop ? await service.localRequest("/access") : await http("/access");
      await awaitTurnResult(sessionId, async () => {
        const input = {
          sessionId,
          requestId,
          bootId: (access.body as { bootId: string }).bootId,
          expectedRevision: state.revision,
          text,
        };
        const result = desktop
          ? await service.localRequest("/send", input)
          : await http("/send", input);
        expect(result).toMatchObject({ status: 200, body: { accepted: true } });
      });
      expect(frames().filter((frame) => frame.type === "user")).toEqual([
        expect.objectContaining({
          uuid: requestId,
          message: expect.objectContaining({ content: text }),
        }),
      ]);
      expect(await live(sessionId)).toMatchObject({ executionLocation: "agentkib" });
    }

    it
      .skipIf(process.platform !== "darwin")
      .each(["desktop", "send-only phone", "unopened Worker"] as const)(
      "sends once after a terminal exit from %s without automatic adoption",
      async (route) => {
        const sessionId = await exitedTerminalForSend(route === "unopened Worker");
        if (route === "send-only phone") {
          const access = await http("/access", undefined, "");
          cookie = access.cookies![0]!.split(";")[0]!;
          csrf = access.body.csrfToken;
          await approveLegacyBrowser(service, cookie, { send: true, manage: false });
          expect((await http("/access")).body.device).toMatchObject({ send: true, manage: false });
        }
        const state = await live(sessionId);
        expect(state).toMatchObject({ status: "idle", sendEnabled: true });
        await sendOnceAfterTerminalExit(
          sessionId,
          state,
          route === "send-only phone" ? route : "desktop",
        );
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "keeps the composer enabled when a terminal exits after its Worker is opened",
      async () => {
        const sessionId = await exitedTerminalForSend(true, true);
        const state = await live(sessionId);
        expect(state).toMatchObject({ status: "idle", sendEnabled: true });
        await sendOnceAfterTerminalExit(sessionId, state, "desktop");
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "reopens sending for the subscribed Worker when automatic adoption is refused",
      async () => {
        const sessionId = await exitedTerminalForSend(true);
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const refuse = vi
          .spyOn(ClaudeManagedReadOwner.prototype, "adoptTerminal")
          .mockImplementationOnce(async () => {
            entered.resolve();
            await resume.promise;
            throw new Error("session-managed-by-another-runtime");
          });
        const subscription = await rpc("sessions.subscribe", { sessionId });
        const restored = Promise.withResolvers<SessionStreamEvent>();
        sessionNotifications = (value) => {
          const event = value as SessionStreamEvent;
          if (
            event.subscriptionId === subscription.subscriptionId &&
            event.type === "state" &&
            event.payload.sendEnabled === true
          )
            restored.resolve(event);
        };
        try {
          const observing = rpc(RUNTIME_METHODS.sessionRequest, {
            host: { request: { operation: "observe-worker", sessionId } },
          });
          try {
            await entered.promise;
            expect(await live(sessionId)).toMatchObject({ status: "starting", sendEnabled: false });
          } finally {
            resume.resolve();
            expect(await observing).toBe(false);
          }
          const state = await live(sessionId);
          expect(state).toMatchObject({ status: "idle", sendEnabled: true });
          expect((await restored.promise).payload).toMatchObject({
            status: "idle",
            revision: state.revision,
          });
        } finally {
          refuse.mockRestore();
          sessionNotifications = undefined;
          await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
        }
        await sendOnceAfterTerminalExit(sessionId, await live(sessionId), "desktop");
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "keeps a running terminal Claude's AgentKib title across reindex, restart and adoption",
      async () => {
        const { nativeId, sessionId, transcript, terminalTurn } = await terminalSession();
        const { post, snapshot } = await connectTerminal(sessionId, nativeId);
        await post("/v1/events", {
          events: [
            {
              seq: 2,
              event: {
                type: "snapshot",
                snapshot: {
                  ...snapshot,
                  revision: 1,
                  currentTurnId: randomUUID(),
                  status: "running",
                },
              },
            },
          ],
        });
        expect(await live(sessionId)).toMatchObject({
          status: "running",
          executionMode: "claude-follower",
        });

        const capabilities = () =>
          http(`/managed/capabilities?sessionId=${sessionId}&agent=claude-code`);
        const expectTitle = async (title: string) => {
          // Both the directory and the opened conversation header use the catalog summary.
          for (const catalog of [await service.localRequest("/catalog"), await http("/catalog")]) {
            expect(catalog).toMatchObject({
              status: 200,
              body: { sessions: [expect.objectContaining({ id: sessionId, title })] },
            });
            const sessions = (catalog.body as { sessions: { notificationTitle?: string }[] })
              .sessions;
            expect(sessions[0]?.notificationTitle).toBe(title === localTitle ? title : undefined);
          }
        };
        const nativeTitle = "Existing offline terminal turn";
        const localTitle = "Project lead in AgentKib";
        await expectTitle(nativeTitle);
        await service.request({ operation: "set-access", id: deviceId, access: "read" });
        expect(await capabilities()).toMatchObject({
          status: 200,
          body: { features: { rename: { available: false } } },
        });
        expect(await action(sessionId, "rename", { name: "Read-only rename" })).toMatchObject({
          status: 403,
          body: { error: "permission_denied" },
        });
        await service.request({ operation: "set-access", id: deviceId, access: "full" });
        expect(await capabilities()).toMatchObject({
          status: 200,
          body: { features: { rename: { available: true } } },
        });
        expect(
          await action(sessionId, "rename", {
            name: "Stale rename",
            expectedRevision: (await live(sessionId)).revision + 1,
          }),
        ).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
        await expectTitle(nativeTitle);
        const priorRevision = (await live(sessionId)).revision;
        expect(await action(sessionId, "rename", { name: localTitle })).toMatchObject({
          status: 200,
          body: { accepted: true, controlOutcome: "accepted" },
        });
        await expectTitle(localTitle);
        expect(readFileSync(transcript, "utf8")).toBe(terminalTurn);
        expect(
          await action(sessionId, "rename", {
            expectedRevision: priorRevision,
            name: "Obsolete title",
          }),
        ).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });

        const nativeRename =
          JSON.stringify({
            type: "custom-title",
            customTitle: "Renamed in Claude Code",
            sessionId: nativeId,
          }) + "\n";
        appendFileSync(transcript, nativeRename);

        await post("/v1/events", {
          events: [
            {
              seq: 3,
              event: {
                type: "snapshot",
                snapshot: {
                  ...snapshot,
                  revision: 2,
                  status: "disconnected",
                  terminalModelAtExit: true,
                  capabilities: { ...snapshot.capabilities, read: false },
                },
              },
            },
            {
              seq: 4,
              event: { type: "invalidated", revision: 2, reason: "native-session-ended" },
            },
          ],
        });
        await service.dispose();
        await backend.close();
        await startBackend();
        await startService();
        const access = await http("/access");
        csrf = access.body.csrfToken;
        bootId = access.body.bootId;
        expect(
          await rpc("workspace.refreshSessions", { workspaceId: "workspace", force: true }),
        ).toContainEqual(
          expect.objectContaining({ id: sessionId, title: "Renamed in Claude Code" }),
        );
        await expectTitle(localTitle);
        expect(await http(`/events?sessionId=${sessionId}`)).toMatchObject({
          status: 200,
          body: {
            events: expect.arrayContaining([
              expect.objectContaining({
                kind: "agent-message",
                content: "Existing offline terminal reply",
              }),
            ]),
          },
        });

        const state = await live(sessionId);
        expect(state).toMatchObject({ sendEnabled: true });
        const adopted = await service.localRequest("/managed/action", {
          operation: "adopt-terminal",
          agent: "claude-code",
          sessionId,
          requestId: randomUUID(),
          expectedRevision: state.revision,
          bootId,
        });
        expect(adopted, JSON.stringify(adopted.body)).toMatchObject({
          status: 200,
          body: { accepted: true, sessionId },
        });
        expect(await live(sessionId)).toMatchObject({
          executionMode: "claude-managed",
          sourceSessionId: nativeId,
        });
        await expectTitle(localTitle);
        expect(readFileSync(transcript, "utf8")).toBe(terminalTurn + nativeRename);
        expect(frames()).toEqual([]);
        const requestId = randomUUID();
        await awaitTurnResult(sessionId, async () => {
          expect(
            await service.localRequest("/send", {
              sessionId,
              bootId,
              requestId,
              expectedRevision: state.revision,
              text: "First message after my takeover",
            }),
          ).toMatchObject({ status: 200, body: { accepted: true } });
        });
        expect(
          frames().filter((frame) => frame.type === "user" && frame.uuid === requestId),
        ).toHaveLength(1);
      },
    );

    it.skipIf(process.platform !== "darwin").each(["intact", "missing", "mismatched"] as const)(
      "observes a connected terminal Lead's %s pause gate without repairing it",
      async (mode) => {
        terminalResumeAuthority = openReadDeliveryService(data);
        const { nativeId, sessionId } = await terminalSession();
        const terminal = await connectTerminal(sessionId, nativeId);
        await terminal.post("/v1/commands", {
          afterCommandId: null,
          waitMs: 0,
          leadTools: true,
          leadToolsRegistration: null,
        });
        const local = (operation: string) =>
          rpc(RUNTIME_METHODS.sessionRequest, {
            host: {
              request: { sessionId, deviceId: "agentkib-local-owner", operation },
              target: "claude-code",
            },
          });
        expect((await local("lead-designate")).lead).toMatchObject({ paused: false });
        await local("lead-pause");
        expect((await local("lead-status")).lead.resumeGuard).toBeDefined();

        const db = new DatabaseSync(managedLedgerPath(data));
        try {
          const readGate = () =>
            db.prepare("SELECT * FROM lead_report_submit_gates WHERE session_id=?").get(sessionId);
          const readLead = () =>
            db.prepare("SELECT record FROM orchestration_leads WHERE session_id=?").get(sessionId);
          if (mode === "missing")
            db.prepare("DELETE FROM lead_report_submit_gates WHERE session_id=?").run(sessionId);
          if (mode === "mismatched")
            db.prepare(
              "UPDATE lead_report_submit_gates SET reason='authorization-changed' WHERE session_id=?",
            ).run(sessionId);
          const pauseGate = readGate();
          const leadRecord = readLead();
          const status = await local("lead-status");
          expect(status.lead).toMatchObject({ sessionId, paused: true, reason: "user-paused" });
          expect.soft(readGate()).toEqual(pauseGate);
          expect.soft(readLead()).toEqual(leadRecord);
          expect(status.lead.resumeGuard !== undefined).toBe(mode === "intact");
        } finally {
          db.close();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each(["unchanged", "moved", "returned"] as const)(
      "binds a connected terminal Lead resume to the index affiliation when %s",
      async (change) => {
        terminalResumeAuthority = openReadDeliveryService(data);
        const { nativeId, sessionId } = await terminalSession();
        const terminal = await connectTerminal(sessionId, nativeId);
        await terminal.post("/v1/commands", {
          afterCommandId: null,
          waitMs: 0,
          leadTools: true,
          leadToolsRegistration: null,
        });
        const local = (operation: string, request?: Record<string, unknown>) =>
          rpc(RUNTIME_METHODS.sessionRequest, {
            host: {
              request: { sessionId, deviceId: "agentkib-local-owner", operation, ...request },
              target: "claude-code",
            },
          });
        await local("lead-designate");
        await local("lead-pause");
        const original = (await local("lead-status")).lead.resumeGuard;
        expect(original).toMatchObject({
          pauseId: expect.any(String),
          context: expect.any(String),
        });
        const store = new BackendStore(join(data, "agentkib.db"));
        try {
          const indexed = store.sessions.get(sessionId);
          if (!indexed) throw new Error("Missing original terminal index row");
          expect(store.sessions.id("claude-code", nativeId)).toBe(sessionId);
          expect(indexed.workspace_id).toBe("workspace");
          const other = join(data, "second-project");
          mkdirSync(other);
          store.sql.run(
            "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
            "other",
            other,
            "Other",
            "healthy",
            new Date().toISOString(),
          );
          const move = (workspaceId: string) => {
            store.sessions.sync(
              workspaceId,
              "claude-code",
              [
                {
                  ...indexed,
                  native_ref: nativeId,
                  agent: "claude-code",
                  origin: "interactive",
                  sidechain: false,
                  archived: false,
                  availability: "readable",
                },
              ],
              false,
            );
            expect(store.sessions.get(sessionId)?.workspace_id).toBe(workspaceId);
          };
          if (change !== "unchanged") move("other");
          if (change === "returned") move("workspace");
          const resume = (proof: typeof original) =>
            local("lead-resume-if-paused", {
              expectedPauseId: proof.pauseId,
              expectedContext: proof.context,
            });
          if (change === "unchanged") {
            expect(await resume(original)).toMatchObject({ resumeOutcome: "applied" });
          } else {
            await expect(resume(original)).rejects.toThrow('"reason":"stale_state"');
            const status = (await local("lead-status")).lead;
            expect(status.paused).toBe(true);
            if (change === "returned") {
              expect(status.resumeGuard).toMatchObject({ pauseId: original.pauseId });
              expect(status.resumeGuard.context).not.toBe(original.context);
              expect(await resume(status.resumeGuard)).toMatchObject({ resumeOutcome: "applied" });
            }
          }
        } finally {
          store.close();
        }
      },
    );

    async function pauseConnectedTerminalLead(reauthorize = false) {
      terminalResumeAuthority = openReadDeliveryService(data);
      const { nativeId, sessionId } = await terminalSession();
      const terminal = await connectTerminal(sessionId, nativeId);
      await terminal.post("/v1/commands", {
        afterCommandId: null,
        waitMs: 0,
        leadTools: true,
        leadToolsRegistration: null,
      });
      const request = (operation: string, fields: Record<string, unknown> = {}) =>
        rpc(RUNTIME_METHODS.sessionRequest, {
          host: {
            request: { sessionId, deviceId: "agentkib-local-owner", operation, ...fields },
            target: "claude-code",
          },
        });
      await request("lead-designate", reauthorize ? { deviceId } : {});
      if (reauthorize) {
        await rpc(RUNTIME_METHODS.claudeManaged, {
          operation: "schedule-invalidate",
          deviceId,
          authorizationSource: "device-revoked",
        });
      } else await request("lead-pause");
      const read = async () => (await request("lead-status")).lead;
      const resume = (proof: { pauseId: string; context: string }) =>
        request(reauthorize ? "lead-reauthorize-if-paused" : "lead-resume-if-paused", {
          expectedPauseId: proof.pauseId,
          expectedContext: proof.context,
        });
      const disconnect = () =>
        terminal.post("/v1/events", {
          events: [
            { seq: 2, event: { type: "invalidated", revision: 2, reason: "terminal ended" } },
          ],
        });
      const live = (await read()).resumeGuard;
      expect(live).toMatchObject({ pauseId: expect.any(String), context: expect.any(String) });
      return { terminal, read, resume, disconnect, live, sessionId };
    }

    it.skipIf(process.platform !== "darwin").each([
      { mode: "boundary", overshoot: 0, reauthorize: false },
      { mode: "read-back", overshoot: 1, reauthorize: false },
      { mode: "direct", overshoot: 1, reauthorize: false },
      { mode: "boundary", overshoot: 0, reauthorize: true },
      { mode: "read-back", overshoot: 1, reauthorize: true },
      { mode: "direct", overshoot: 1, reauthorize: true },
    ] as const)(
      "retires the terminal Lead lease on a bridge-status observation ($mode, reauthorize=$reauthorize)",
      async ({ mode, overshoot, reauthorize }) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const { terminal, read, resume, live, sessionId } =
            await pauseConnectedTerminalLead(reauthorize);
          expect((await read()).reason).toBe(reauthorize ? "authorization-changed" : "user-paused");
          expect(await terminal.local("bridge-status")).toMatchObject({
            connected: true,
            hasBinding: true,
          });
          clock.mockReturnValue(start + 35_000 + overshoot);
          const observed = await terminal.local("bridge-status");
          expect(observed).toMatchObject({ connected: overshoot === 0, hasBinding: true });
          if (!overshoot) {
            expect((await read()).resumeGuard).toEqual(live);
            expect(await resume(live)).toMatchObject({ resumeOutcome: "applied" });
            return;
          }

          clock.mockReturnValue(start + 34_990);
          const reread = mode === "read-back" ? await read() : undefined;
          const nativeInputs = nativeUserInputs();
          const result = await resume(live).then(
            (value) => value.resumeOutcome,
            (error: Error) => error.message,
          );
          const after = await read();
          expect(after.paused).toBe(true);
          expect(result).toContain('"reason":"stale_state"');
          expect(reread?.resumeGuard).toBeUndefined();
          expect(after.resumeGuard).toBeUndefined();
          expect(after.sessionId).toBe(sessionId);
          expect(nativeUserInputs()).toEqual(nativeInputs);
          expect(await terminal.local("bridge-status")).toMatchObject({
            connected: false,
            hasBinding: true,
          });

          await terminal.reconnect();
          expect(await terminal.local("bridge-status")).toMatchObject({
            connected: true,
            hasBinding: true,
          });
          const renewed = (await read()).resumeGuard;
          expect(renewed).toMatchObject({ pauseId: live.pauseId });
          expect(renewed.context).not.toBe(live.context);
          await expect(resume(live)).rejects.toThrow('"reason":"stale_state"');
          expect(await resume(renewed)).toMatchObject({ resumeOutcome: "applied" });
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([
      { first: "disconnect", during: false },
      { first: "disconnect", during: true },
      { first: "timeout", during: false },
      { first: "timeout", during: true },
    ] as const)(
      "does not revive a terminal Lead credential after two $first events (interim submit=$during)",
      async ({ first, during }) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const { terminal, read, resume, disconnect, live } = await pauseConnectedTerminalLead();
          const lose = async (delta: number) => {
            if (first === "disconnect") await disconnect();
            else clock.mockReturnValue(start + delta);
          };
          await lose(35_001);
          const whileLost = await read();
          expect.soft(whileLost.resumeGuard).toBeUndefined();
          // On the old host, exercise the ticket it illegally issued without a lease.
          const retired = whileLost.resumeGuard ?? live;
          await terminal.reconnect();
          const newLive = (await read()).resumeGuard;
          expect(newLive).toMatchObject({ pauseId: live.pauseId });
          expect(newLive.context).not.toBe(live.context);
          if (during) await expect(resume(retired)).rejects.toThrow('"reason":"stale_state"');
          await lose(70_002);
          await expect(resume(retired)).rejects.toThrow('"reason":"stale_state"');
          expect(await read()).toMatchObject({ paused: true });
          await terminal.reconnect();
          const ready = (await read()).resumeGuard;
          expect(ready).toMatchObject({ pauseId: live.pauseId });
          expect(ready.context).not.toBe(newLive.context);
          expect(await resume(ready)).toMatchObject({ resumeOutcome: "applied" });
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "refuses a terminal Lead credential after a live lease is replaced",
      async () => {
        const { live, terminal, read, resume } = await pauseConnectedTerminalLead();
        await terminal.reconnect();
        await expect(resume(live)).rejects.toThrow('"reason":"stale_state"');
        const state = await read();
        expect(state).toMatchObject({ paused: true, resumeGuard: { pauseId: live.pauseId } });
        expect(state.resumeGuard.context).not.toBe(live.context);
        expect(await resume(state.resumeGuard)).toMatchObject({ resumeOutcome: "applied" });
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "at deadline",
        "expired",
        "clock rollback",
        "manual pause",
        "host-origin turn",
        "expires acquiring writer",
        "expires before commit",
      ] as const)(
      "keeps delayed terminal events from reviving a stopped Worker queue: %s",
      async (mode) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const { sessionId, nativeId } = await terminalSession();
          const worker = await create();
          const terminal = await connectTerminal(sessionId, nativeId);
          const poll = { afterCommandId: null, waitMs: 0, leadTools: true };
          await terminal.post("/v1/commands", poll);
          expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId, paused: false },
          });
          const sendTask = async (text: string, mode?: "queue") => {
            const reply = await terminal.post("/v1/lead-call", {
              name: "worker_send",
              input: { worker: "worker-1", text, mode },
            });
            return JSON.parse(reply.text);
          };

          writeFileSync(modeFile, "hold-worker");
          expect(await sendTask("Offline Worker task")).toMatchObject({ accepted: true });
          const queuedText = "Queued Worker input after terminal stop";
          const queued = await sendTask(queuedText, "queue");
          expect(queued).toMatchObject({ accepted: true });
          const turnId = randomUUID();
          await terminal.post("/v1/events", {
            events: [
              { seq: 2, event: { type: "turn-start", turnId, revision: 1, origin: "terminal" } },
            ],
          });
          const view = await terminal.local("live", { experimentalEnabled: true });
          const stopped = terminal.local("stop", {
            experimentalEnabled: true,
            requestId: randomUUID(),
            runtimeBootId: view.runtimeBootId,
            turnId,
            expectedRevision: view.revision,
          });
          const { commands } = await terminal.post("/v1/commands", { ...poll, waitMs: 1000 });
          expect(commands).toEqual([expect.objectContaining({ kind: "stop", turnId })]);
          await terminal.post("/v1/results", {
            commandId: commands[0].commandId,
            status: "accepted",
            revision: 2,
            turnId,
          });
          await terminal.post("/v1/events", {
            events: [
              {
                seq: 3,
                event: { type: "turn-complete", turnId, revision: 3, text: "", aborted: true },
              },
            ],
          });
          expect(await stopped).toMatchObject({ accepted: true });
          const registry = new LeadRegistry(data, "observe");
          expect(registry.get(sessionId)).toMatchObject({
            paused: true,
            reason: "user-paused",
            resumeOnMessage: true,
          });
          if (mode === "manual pause") await terminal.local("lead-pause");

          await awaitTurnResult(worker, async () => {
            writeFileSync(modeFile, "ordinary");
          });
          await shared.claudeScheduler!.tick();
          const original = nativeUserInputs();
          const liveLease = mode !== "expired" && mode !== "clock rollback";
          clock.mockReturnValue(start + (liveLease ? 35_000 : 35_001));
          expect(await terminal.local("bridge-status")).toMatchObject({ connected: liveLease });
          if (mode === "clock rollback") clock.mockReturnValue(start + 34_990);
          const resumes = mode === "at deadline";
          let enteredRegistry = false;
          let expiredInWrite = false;
          let stagedResume = false;
          const expiresDuringWrite =
            mode === "expires acquiring writer" || mode === "expires before commit";
          if (expiresDuringWrite) {
            const update = LeadRegistry.prototype.update;
            vi.spyOn(LeadRegistry.prototype, "update").mockImplementation(function (
              this: LeadRegistry,
              ...args
            ) {
              if (args[0] !== sessionId) return update.apply(this, args);
              enteredRegistry = true;
              try {
                return update.apply(this, args);
              } finally {
                enteredRegistry = false;
              }
            });
            const expire = () => {
              clock.mockReturnValue(start + 70_001);
              expiredInWrite = true;
            };
            const exec = DatabaseSync.prototype.exec;
            vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
              function (this: DatabaseSync, sql) {
                exec.call(this, sql);
                if (
                  enteredRegistry &&
                  mode === "expires acquiring writer" &&
                  sql === "BEGIN IMMEDIATE"
                )
                  expire();
              },
            );
            const prepare = DatabaseSync.prototype.prepare;
            vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
              function (this: DatabaseSync, sql) {
                const statement = prepare.call(this, sql);
                if (enteredRegistry && sql.startsWith("UPDATE orchestration_leads SET record=")) {
                  stagedResume = true;
                  if (mode === "expires before commit") expire();
                }
                return statement;
              },
            );
          }
          const observe = async () => {
            const events = [
              {
                seq: 4,
                event: {
                  type: "turn-start",
                  turnId: randomUUID(),
                  revision: 4,
                  origin: mode === "host-origin turn" ? "agentkib" : "terminal",
                },
              },
            ];
            expect(await terminal.post("/v1/events", { events })).toMatchObject({ ackSeq: 4 });
            expect.soft(registry.get(sessionId)?.paused).toBe(!resumes);
            clock.mockReturnValue(start + 36_500);
            await shared.claudeScheduler!.tick();
          };
          if (resumes) await awaitTurnResult(worker, observe);
          else await observe();
          expect(expiredInWrite).toBe(expiresDuringWrite);
          expect.soft(stagedResume).toBe(mode === "expires before commit");
          expect
            .soft(nativeUserInputs())
            .toEqual(resumes ? [...original, expect.stringContaining(queuedText)] : original);
          expect(new ClaudeHostStateStore(data).read(worker).work).toEqual(
            resumes
              ? [
                  expect.objectContaining({
                    originRequestId: queued.requestId,
                    status: "succeeded",
                  }),
                ]
              : [expect.objectContaining({ originRequestId: queued.requestId, status: "pending" })],
          );
        } finally {
          clock.mockRestore();
        }
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "at deadline",
        "expired",
        "clock rollback",
        "at deadline after lookup",
        "expired after lookup",
      ] as const)(
      "settles the Claude managed queue and retains the upstream terminal refusal: %s",
      async (mode) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const proceed = Promise.withResolvers<void>();
        try {
          const { sessionId, nativeId } = await terminalSession();
          const worker = await create();
          const terminal = await connectTerminal(sessionId, nativeId);
          await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId, paused: false },
          });
          writeFileSync(modeFile, "hold-worker");
          const first = await terminal.post("/v1/lead-call", {
            name: "worker_send",
            input: { worker: "worker-1", text: "Offline Worker task" },
          });
          expect(JSON.parse(first.text)).toMatchObject({ accepted: true });
          const state = await live(worker);
          expect(state.status).toBe("running");
          const original = nativeUserInputs();
          const entered = Promise.withResolvers<void>();
          const native = ClaudeSessionProvider.prototype.native;
          vi.spyOn(ClaudeSessionProvider.prototype, "native").mockImplementation(async function (
            this: ClaudeSessionProvider,
            ...args
          ) {
            if (args[0].sessionId === worker && args[0].operation === "queue-add") {
              entered.resolve();
              await proceed.promise;
            }
            return native.apply(this, args);
          });
          const pending = terminal.post("/v1/lead-call", {
            name: "worker_send",
            input: { worker: "worker-1", text: "Claude queued follow-up", mode: "queue" },
          });
          const accepts = mode === "at deadline" || mode === "at deadline after lookup";
          const afterLookup =
            mode === "at deadline after lookup" || mode === "expired after lookup";
          let lookupReached = false;
          let stagedQueueRows = 0;
          if (afterLookup) {
            const run = StatementSync.prototype.run;
            vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
              this: StatementSync,
              ...args
            ) {
              const result = run.apply(this, args);
              if (
                /^(?:INSERT INTO|UPDATE) claude_host_states/.test(this.sourceSQL) &&
                args.some(
                  (value) => typeof value === "string" && value.includes("Claude queued follow-up"),
                )
              )
                stagedQueueRows += Number(result.changes);
              return result;
            });
          }
          if (afterLookup) {
            const prepare = DatabaseSync.prototype.prepare;
            vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
              function (this: DatabaseSync, sql) {
                const statement = prepare.call(this, sql);
                if (
                  !lookupReached &&
                  sql === "SELECT 1 FROM managed_commands WHERE request_id=?" &&
                  new Error().stack?.includes("authorizeQueueInsertion")
                ) {
                  lookupReached = true;
                  clock.mockReturnValue(start + (accepts ? 35_000 : 35_001));
                }
                return statement;
              },
            );
          }
          try {
            await expect(
              Promise.race([
                entered.promise.then(() => "host entry"),
                pending.then(() => "early reply"),
              ]),
            ).resolves.toBe("host entry");
            clock.mockReturnValue(start + (afterLookup ? 34_990 : accepts ? 35_000 : 35_001));
            expect(await terminal.local("bridge-status")).toMatchObject({
              connected: afterLookup || accepts,
            });
            if (mode === "clock rollback") clock.mockReturnValue(start + 34_990);
          } finally {
            proceed.resolve();
          }
          const reply = JSON.parse((await pending).text);
          if (afterLookup) {
            expect.soft(lookupReached).toBe(true);
            expect.soft(stagedQueueRows > 0).toBe(accepts);
          }
          const receipt = readControlReceipt(data, {
            requestId: reply.requestId,
            deviceId: "agentkib-local-owner",
          });
          const card = withManagedLedgerReader(data, (db) =>
            db
              .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
              .get(reply.requestId),
          );
          expect.soft(nativeUserInputs()).toEqual(original);
          expect
            .soft(new ClaudeHostStateStore(data, state.runtimeBootId).read(worker).work)
            .toHaveLength(accepts ? 1 : 0);
          expect.soft(reply).toMatchObject({
            accepted: accepts,
            controlOutcome: accepts ? "accepted" : "not-dispatched",
            ...(!accepts && { reason: "lead-unavailable" }),
          });
          expect.soft(card).toMatchObject(
            accepts
              ? { status: "queued", reason: null }
              : {
                  status: "not-dispatched",
                  reason: "lead-unavailable",
                },
          );
          expect(receipt).toMatchObject({
            sessionId: worker,
            status: accepts ? "accepted" : "not-dispatched",
            ...(!accepts && {
              ack: { reason: "lead-unavailable", controlOutcome: "not-dispatched" },
            }),
          });
        } finally {
          proceed.resolve();
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([35_000, 35_001])(
      "checks the terminal lease against the final commit clock at age %s ms",
      async (age) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const { live, read, resume } = await pauseConnectedTerminalLead();
          const require = LeadResumeGuards.prototype.require;
          vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementationOnce(function (
            this: LeadResumeGuards,
            ...args
          ) {
            const permit = require.apply(this, args);
            clock.mockReturnValue(start + age);
            return permit;
          });
          if (age === 35_000) {
            expect(await resume(live)).toMatchObject({ resumeOutcome: "applied" });
          } else {
            await expect(resume(live)).rejects.toThrow('"reason":"stale_state"');
            expect(await read()).toMatchObject({ paused: true });
          }
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "refuses a terminal Lead commit after the broker lock is replaced",
      async () => {
        const { live, read, resume } = await pauseConnectedTerminalLead();
        const lock = join(data, "claude-bridge", "broker.lock");
        const original = join(data, "claude-bridge", "broker-before.lock");
        const require = LeadResumeGuards.prototype.require;
        vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementationOnce(function (
          this: LeadResumeGuards,
          ...args
        ) {
          const permit = require.apply(this, args);
          renameSync(lock, original);
          writeFileSync(lock, "different broker lock", { mode: 0o600 });
          return permit;
        });
        try {
          await expect(resume(live)).rejects.toThrow('"reason":"stale_state"');
          expect(await read()).toMatchObject({ paused: true });
        } finally {
          if (existsSync(original)) renameSync(original, lock);
        }
        expect((await read()).resumeGuard).toBeUndefined();
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "at the deadline",
        "observed offline",
        "wall-clock rollback",
        "renewed lease",
      ] as const)("checks terminal Worker dispatch from %s", async (mode) => {
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        const { sessionId, nativeId } = await terminalSession();
        const worker = await create();
        const terminal = await connectTerminal(sessionId, nativeId);
        const poll = { afterCommandId: null, waitMs: 0, leadTools: true };
        await terminal.post("/v1/commands", poll);
        expect(
          (await terminal.local("lead-assign-workers", { workers: [worker] })).lead,
        ).toMatchObject({ sessionId, paused: false });
        writeFileSync(modeFile, "hold-worker");
        expect(
          await terminal.post("/v1/lead-call", { name: "worker_list", input: {} }),
        ).not.toMatchObject({ isError: true });

        const withinDeadline = mode === "at the deadline";
        clock.mockReturnValue(start + (withinDeadline ? 35_000 : 35_001));
        expect(await terminal.local("bridge-status")).toMatchObject({
          connected: withinDeadline,
          hasBinding: true,
        });
        if (mode === "wall-clock rollback") clock.mockReturnValue(start + 34_990);
        if (mode === "renewed lease") {
          await terminal.reconnect();
          await terminal.post("/v1/commands", poll);
          expect(await terminal.local("bridge-status")).toMatchObject({ connected: true });
        }

        const control = vi.spyOn(ClaudeSessionProvider.prototype, "native");
        const text = "A new Worker task from a terminal Lead";
        const original = nativeUserInputs();
        const result = await terminal.postRaw("/v1/lead-call", {
          name: "worker_send",
          input: { worker: "worker-1", text },
        });
        const dispatched = control.mock.calls.filter(
          ([request]) => request.operation === "send" && request.sessionId === worker,
        );
        if (withinDeadline || mode === "renewed lease") {
          expect(result.status).toBe(200);
          expect(JSON.parse(result.body.text)).toMatchObject({ accepted: true });
          expect(dispatched).toHaveLength(1);
          expect(nativeUserInputs()).toEqual([...original, expect.stringContaining(text)]);
        } else {
          expect
            .soft(result)
            .toMatchObject({ status: 409, body: { error: "bridge-lease-expired" } });
          expect.soft(dispatched).toHaveLength(0);
          expect.soft(nativeUserInputs()).toEqual(original);
          expect((await terminal.postRaw("/v1/commands", poll)).body.commands ?? []).toEqual([]);
        }
      } finally {
        clock.mockRestore();
      }
    });

    it.skipIf(process.platform !== "darwin").each([
      ["review", "at the deadline"],
      ["review", "after acquiring the writer"],
      ["review", "after preparing the statement"],
      ["review", "after staging the row"],
      ["review", "after committing the row"],
      ["send", "at the deadline"],
      ["send", "after acquiring the writer"],
      ["send", "after preparing the statement"],
      ["send", "after staging the row"],
      ["send", "after committing the row"],
      ["send", "while recording dispatch history"],
      ["send", "after routing at the deadline"],
      ["send", "after routing past the deadline"],
      ["send", "after routing across pause and resume"],
      ["send", "after routing across workspace alias and restore"],
    ] as const)("checks the first terminal Worker %s %s", async (operation, stage) => {
      const startedAt = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
      try {
        const { sessionId, nativeId } = await terminalSession();
        const worker = await create();
        const review = operation === "review";
        const workers = review ? [worker, await create()] : [worker];
        const terminal = await connectTerminal(sessionId, nativeId);
        await terminal.post("/v1/commands", {
          afterCommandId: null,
          waitMs: 0,
          leadTools: true,
          leadWorkerReview: true,
        });
        expect(await terminal.local("lead-assign-workers", { workers })).toMatchObject({
          lead: { sessionId, paused: false },
        });

        const table = review ? "orchestration_worker_reviews" : "orchestration_worker_tasks";
        const insert = review ? "INSERT INTO" : "INSERT OR IGNORE INTO";
        const rowCount = (database: DatabaseSync) =>
          database.prepare(`SELECT count(*) AS n FROM ${table} WHERE lead_id=?`).get(sessionId)?.n;
        const originalFrames = nativeUserInputs();
        const control = vi.spyOn(ClaudeSessionProvider.prototype, "native");

        let writing = false;
        if (review) {
          const createReview = WorkerReviewLedger.prototype.create;
          vi.spyOn(WorkerReviewLedger.prototype, "create").mockImplementation(function (
            this: WorkerReviewLedger,
            ...args
          ) {
            writing = true;
            try {
              return createReview.apply(this, args);
            } finally {
              writing = false;
            }
          });
        } else {
          const register = LeadRegistry.prototype.rememberWorkerTask;
          vi.spyOn(LeadRegistry.prototype, "rememberWorkerTask").mockImplementation(function (
            this: LeadRegistry,
            ...args
          ) {
            writing = true;
            try {
              return register.apply(this, args);
            } finally {
              writing = false;
            }
          });
        }

        const expired = () => clock.mockReturnValue(startedAt + 35_001);
        const atDeadline = stage === "at the deadline";
        const afterCommit = stage === "after committing the row";
        const duringHistory = stage === "while recording dispatch history";
        const routing = stage.startsWith("after routing");
        const pauseAndResume = stage === "after routing across pause and resume";
        const workspaceAlias = stage === "after routing across workspace alias and restore";
        const refreshAlias = (affectsWorker: boolean, create = false) => {
          const store = new BackendStore(join(data, "agentkib.db"));
          const path = join(directory, "workspace-alias");
          try {
            if (create) mkdirSync(path);
            const plan = { id: "unrelated", path, stored_path: path, sources: [] };
            const inspection = {
              error: null,
              assets: [],
              summary: {
                manifest_workspace_id: affectsWorker ? "workspace" : null,
                status: "healthy",
                asset_count: 0,
                warning_count: 0,
                scanned_at: new Date().toISOString(),
              },
            };
            if (create) store.workspaces.addWorkspace(plan, inspection);
            else store.workspaces.refreshWorkspace(plan, inspection);
            expect(store.workspaces.scopeRegistration("workspace")).toBe(
              affectsWorker ? false : workspace,
            );
          } finally {
            store.close();
          }
        };
        if (workspaceAlias) refreshAlias(false, true);
        const accepted =
          atDeadline || (review && afterCommit) || stage === "after routing at the deadline";
        let acquired = 0;
        let inserted = 0;
        let historyRows = 0;
        const committedCounts: unknown[] = [];
        const exec = DatabaseSync.prototype.exec;
        vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
          function (this: DatabaseSync, sql) {
            const committing = writing && sql === "COMMIT";
            const acquiring = writing && sql === "BEGIN IMMEDIATE";
            if (acquiring) clock.mockReturnValue(startedAt + 34_990);
            exec.call(this, sql);
            if (acquiring) {
              acquired++;
              if (atDeadline) clock.mockReturnValue(startedAt + 35_000);
              if (stage === "after acquiring the writer") expired();
            }
            if (committing) {
              const read = new DatabaseSync(managedLedgerPath(data), { readOnly: true });
              try {
                committedCounts.push(rowCount(read));
              } finally {
                read.close();
              }
              if (afterCommit) expired();
            }
          },
        );

        const afterPrepare = stage === "after preparing the statement";
        let prepared = 0;
        const prepare = DatabaseSync.prototype.prepare;
        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
          function (this: DatabaseSync, sql) {
            const statement = prepare.call(this, sql);
            if (writing && sql.startsWith(`${insert} ${table}`)) {
              prepared++;
              if (afterPrepare) expired();
            }
            return statement;
          },
        );

        const run = StatementSync.prototype.run;
        vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
          this: StatementSync,
          ...args
        ) {
          const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
          if (writing && this.sourceSQL.startsWith(`${insert} ${table}`)) {
            inserted += Number(result.changes);
            if (stage === "after staging the row") expired();
          }
          if (duringHistory && this.sourceSQL.startsWith("INSERT INTO worker_dispatches(")) {
            historyRows += Number(result.changes);
            expired();
          }
          return result;
        });

        let routed = 0;
        const get = SessionStore.prototype.get;
        const restoreRoute = vi.spyOn(SessionStore.prototype, "get").mockImplementation(function (
          this: SessionStore,
          id: string,
        ) {
          const result = get.call(this, id);
          if (
            routing &&
            id === worker &&
            committedCounts.length === 1 &&
            !routed &&
            new Error().stack?.includes("dispatchWorkerControl")
          ) {
            routed++;
            if (pauseAndResume) {
              const registry = new LeadRegistry(data, "observe");
              registry.update(sessionId, (lead) => {
                lead.paused = true;
                lead.reason = "user-paused";
              });
              expect(registry.get(sessionId)?.paused).toBe(true);
              registry.update(sessionId, (lead) => {
                lead.paused = false;
                lead.reason = null;
              });
              expect(registry.get(sessionId)?.paused).toBe(false);
            } else if (workspaceAlias) {
              refreshAlias(true);
              refreshAlias(false);
            } else {
              clock.mockReturnValue(startedAt + (accepted ? 35_000 : 35_001));
            }
          }
          return result;
        });

        const inputText = "Accept the first Worker task only while its terminal lease is valid";
        const call = async () => {
          const reply = await terminal.postRaw(
            "/v1/lead-call",
            review
              ? {
                  name: "worker_review",
                  input: {
                    reviewer: "worker-1",
                    author: "worker-2",
                    subject: "Review",
                    text: inputText,
                  },
                }
              : {
                  name: "worker_send",
                  input: { worker: "worker-1", text: inputText, title: "Task" },
                },
          );
          expect(reply.status).toBe(200);
          const result = JSON.parse(reply.body.text);
          if (accepted)
            expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
          else
            expect.soft(result).toMatchObject({
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: pauseAndResume
                ? "delegation-paused"
                : workspaceAlias
                  ? "worker-assignment-changed"
                  : "lead-unavailable",
            });
        };
        if (accepted) await awaitTurnResult(worker, call);
        else await call();

        restoreRoute.mockRestore();
        if (routing) expect(routed).toBe(1);
        expect(acquired).toBe(1);
        if (stage !== "after acquiring the writer") expect(prepared).toBe(1);
        expect.soft(inserted).toBe(stage === "after acquiring the writer" || afterPrepare ? 0 : 1);
        expect.soft(historyRows).toBe(duringHistory ? 1 : 0);
        expect
          .soft(committedCounts)
          .toEqual(atDeadline || afterCommit || duringHistory || routing ? [1] : []);
        expect.soft(withManagedLedgerReader(data, rowCount)).toBe(accepted ? 1 : 0);
        expect
          .soft(
            control.mock.calls.filter(
              ([request]) => request.operation === "send" && workers.includes(request.sessionId),
            ),
          )
          .toHaveLength(accepted ? 1 : 0);
        expect(nativeUserInputs()).toEqual(
          accepted ? [...originalFrames, expect.stringContaining(inputText)] : originalFrames,
        );
        expect(await terminal.local("bridge-status")).toMatchObject({
          connected: atDeadline || (routing && (accepted || pauseAndResume || workspaceAlias)),
        });
        if (pauseAndResume || workspaceAlias) {
          const newInput = "A fresh Worker task under the current authorization";
          await awaitTurnResult(worker, async () => {
            const fresh = await terminal.post("/v1/lead-call", {
              name: "worker_send",
              input: { worker: "worker-1", text: newInput, title: "Fresh task" },
            });
            expect(JSON.parse(fresh.text)).toMatchObject({ accepted: true });
          });
          expect(nativeUserInputs()).toEqual([
            ...originalFrames,
            expect.stringContaining(newInput),
          ]);
        }
      } finally {
        clock.mockRestore();
      }
    });

    it.skipIf(process.platform !== "darwin").each([
      ...[false, true].flatMap((reports) =>
        (
          [
            "ends",
            "pauses before return",
            "pauses after recovery",
            "ends a newer cycle",
            "closes tools before return",
            "reconnects",
            reports ? "reconnects before delivery" : "expires before commit",
            ...(reports
              ? [
                  "replays at deadline",
                  "expires during replay",
                  "publishes at deadline",
                  "expires before publish",
                ]
              : []),
            ...(!reports ? ["retries after a busy write"] : []),
          ] as const
        ).map((order) => ({
          reports,
          order,
          deliveryAt: undefined,
          deliveryStage: undefined,
          pollCase: "",
        })),
      ),
      ...(["offer preparation", "response serialization"] as const).flatMap((deliveryStage) =>
        [35_000, 35_001].map((deliveryAt) => ({
          reports: true,
          order: "ends" as const,
          deliveryAt,
          deliveryStage,
          pollCase: ` at ${deliveryStage} age ${deliveryAt}`,
        })),
      ),
    ])(
      "keeps terminal quota recovery tied to its cycle ($order, reports=$reports)$pollCase",
      async ({ reports, order, deliveryAt, deliveryStage }) => {
        const { sessionId, nativeId } = await terminalSession();
        const worker = await create();
        const terminal = await connectTerminal(sessionId, nativeId);
        const poll = (paused: boolean, leadTools = true) =>
          terminal.postRaw("/v1/commands", {
            afterCommandId: null,
            waitMs: 0,
            leadTools,
            leadReportsPaused: paused,
          });
        const task = async (text: string) => {
          const response = await terminal.postRaw("/v1/lead-call", {
            name: "worker_send",
            input: { worker: "worker-1", text, title: "Check quota" },
          });
          return JSON.parse(response.body.text);
        };
        const read = () =>
          withManagedLedgerReader(data, (database) => {
            const row = database
              .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
              .get(sessionId);
            if (typeof row?.record !== "string") throw new Error("Missing persisted Lead");
            return JSON.parse(row.record) as {
              paused: boolean;
              reason: string | null;
              pendingReports: string[];
              reportDeliveries?: { text: string }[];
              records?: { outcome: string }[];
            };
          })!;
        const offered = (response: Awaited<ReturnType<typeof poll>>) =>
          (response.body.lead?.reports as Array<{ id: string; text: string }> | undefined) ?? [];
        expect((await poll(false)).status).toBe(200);
        expect(
          (await terminal.local("lead-assign-workers", { workers: [worker] })).lead,
        ).toMatchObject({ sessionId, paused: false });
        expect((await poll(false)).status).toBe(200);
        if (reports) {
          writeFileSync(modeFile, "hold-worker");
          expect(await task("Offline Worker task")).toMatchObject({ accepted: true });
          await expect.poll(nativeUserInputs).toEqual(["Offline Worker task"]);
        }
        const initial = await poll(true);
        expect(initial.status).toBe(200);
        expect(offered(initial)).toEqual([]);
        expect(read()).toMatchObject({ paused: true, reason: "usage-limit" });
        if (reports) {
          writeFileSync(modeFile, "ordinary");
          await idle(worker);
          await expect
            .poll(() => {
              const lead = read();
              return [
                ...lead.pendingReports,
                ...(lead.reportDeliveries ?? []).map(({ text }) => text),
              ].some((text) => text.includes("Offline response"));
            })
            .toBe(true);
        }

        const returned = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const scans: Array<Promise<void> | void> = [];
        const beforeDelivery = Promise.withResolvers<void>();
        const deliver = Promise.withResolvers<void>();
        const deliveryDone = Promise.withResolvers<void>();
        let restoreDelivery: (() => void) | undefined;
        const clockAtRecovery = Date.now();
        const replay = order === "replays at deadline" || order === "expires during replay";
        const publish = order === "publishes at deadline" || order === "expires before publish";
        const deliveryAtDeadline =
          order === "replays at deadline" || order === "publishes at deadline";
        const deliveryAge = clockAtRecovery + (deliveryAtDeadline ? 35_000 : 35_001);
        const clock =
          order === "expires before commit" || replay || publish
            ? vi.spyOn(Date, "now").mockReturnValue(clockAtRecovery)
            : undefined;
        let checkpoints = 0;
        let stored = 0;
        const prepare = DatabaseSync.prototype.prepare;
        const reportReplay = replay
          ? vi
              .spyOn(DatabaseSync.prototype, "prepare")
              .mockImplementation(function (this: DatabaseSync, sql) {
                const result = prepare.call(this, sql);
                if (
                  !checkpoints &&
                  sql.includes("sqlite_master WHERE name='managed_commands'") &&
                  new Error().stack?.includes("readManagedClaudeReportReplay")
                ) {
                  checkpoints++;
                  clock?.mockReturnValue(deliveryAge);
                }
                return result;
              })
          : undefined;
        const saveQueue = ClaudeBridgeReportStore.prototype.saveQueue;
        const bridgeStorage =
          replay || publish
            ? vi.spyOn(ClaudeBridgeReportStore.prototype, "saveQueue").mockImplementation(function (
                this: ClaudeBridgeReportStore,
                ...args
              ) {
                const [bindingId, reports] = args;
                const matches = reports.some(({ text }) => text.includes("Offline response"));
                if (matches && publish && !checkpoints) {
                  checkpoints++;
                  clock?.mockReturnValue(deliveryAge);
                }
                saveQueue.apply(this, args);
                if (matches)
                  stored = this.queue(bindingId).filter(({ text }) =>
                    text.includes("Offline response"),
                  ).length;
              })
            : undefined;
        let checkedCommit = false;
        const run = StatementSync.prototype.run;
        const writes =
          order === "expires before commit"
            ? vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
                this: StatementSync,
                ...args: Parameters<StatementSync["run"]>
              ) {
                const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
                if (
                  Number(result.changes) === 1 &&
                  this.sourceSQL.startsWith("UPDATE orchestration_leads ") &&
                  args[1] === sessionId &&
                  typeof args[0] === "string" &&
                  args[0].includes('"outcome":"usage-limit-reset"')
                ) {
                  checkedCommit = true;
                  clock?.mockReturnValue(clockAtRecovery + 35_001);
                }
                return result;
              })
            : undefined;
        const busy = order === "retries after a busy write";
        let readiness = false;
        let busyWrites = 0;
        const allow = LeadUsageCycles.prototype.allow;
        const trackReadiness = busy
          ? vi.spyOn(LeadUsageCycles.prototype, "allow").mockImplementation(function (
              this: LeadUsageCycles,
              ...args
            ) {
              readiness = true;
              try {
                return allow.apply(this, args);
              } finally {
                readiness = false;
              }
            })
          : undefined;
        const exec = DatabaseSync.prototype.exec;
        const failFirstWrite = busy
          ? vi
              .spyOn(DatabaseSync.prototype, "exec")
              .mockImplementation(function (this: DatabaseSync, sql) {
                if (readiness && busyWrites === 0 && sql === "BEGIN IMMEDIATE") {
                  busyWrites += 1;
                  throw Object.assign(new Error("database is locked"), {
                    code: "ERR_SQLITE_ERROR",
                    errcode: 5,
                  });
                }
                return exec.call(this, sql);
              })
          : undefined;
        let orchestration: OrchestrationService | undefined;
        const realLimitEnded = OrchestrationService.prototype.limitEnded;
        const ended = vi
          .spyOn(OrchestrationService.prototype, "limitEnded")
          .mockImplementation(function (this: OrchestrationService, ...args) {
            if (args[0] !== sessionId) return realLimitEnded.apply(this, args);
            orchestration = this;
            if (order === "reconnects before delivery") {
              const send = this.sendReport;
              const delivery = vi
                .spyOn(this, "sendReport")
                .mockImplementation(async (...params) => {
                  beforeDelivery.resolve();
                  await deliver.promise;
                  try {
                    return await send.apply(this, params);
                  } finally {
                    deliveryDone.resolve();
                  }
                });
              restoreDelivery = () => delivery.mockRestore();
            }
            const result = realLimitEnded.apply(this, args);
            scans.push(result);
            return result;
          });
        const realSupervise = WorkerAdmissionObservation.prototype.supervise;
        let observed = 0;
        const supervision = vi
          .spyOn(WorkerAdmissionObservation.prototype, "supervise")
          .mockImplementation(async function (this: WorkerAdmissionObservation, lead, lane, read) {
            const result = await realSupervise.call(this, lead, lane, read);
            if (lead.sessionId === sessionId && lane.sessionId === worker && scans.length) {
              observed += 1;
              if (observed === 1) {
                returned.resolve();
                await release.promise;
              }
            }
            return result;
          });
        let delivered: Array<{ id: string; text: string }> = [];
        try {
          expect((await poll(false)).status).toBe(200);
          await Promise.race([
            returned.promise,
            Promise.resolve(scans[0]).then(() => {
              throw new Error("Recovery did not await Worker supervision");
            }),
          ]);
          expect(read()).toMatchObject({ paused: true, reason: "usage-limit" });
          if (order === "pauses after recovery") {
            release.resolve();
            await scans[0];
            delivered = offered(await poll(false));
            expect(read()).toMatchObject({ paused: false, reason: null });
          }
          if (order === "closes tools before return") {
            expect((await poll(false, false)).status).toBe(200);
            expect((await poll(false)).status).toBe(200);
          }
          if (order === "reconnects") {
            await terminal.reconnect();
            expect((await poll(false)).status).toBe(200);
          } else if (
            order === "pauses before return" ||
            order === "pauses after recovery" ||
            order === "ends a newer cycle"
          ) {
            const next = await poll(true);
            expect(next.status).toBe(200);
            expect(offered(next)).toEqual([]);
            if (order === "ends a newer cycle") expect((await poll(false)).status).toBe(200);
          }
          release.resolve();
          await Promise.all(scans);
          if (replay || publish) {
            expect(checkpoints).toBe(1);
            expect.soft(stored).toBe(Number(deliveryAtDeadline));
            const state = read();
            expect.soft(state).toMatchObject({
              paused: !deliveryAtDeadline,
              reason: deliveryAtDeadline ? null : "usage-limit",
            });
            if (!deliveryAtDeadline) {
              expect(await terminal.local("bridge-status")).toMatchObject({ connected: false });
              expect(state.reportDeliveries).toEqual([
                expect.objectContaining({ text: expect.stringContaining("Offline response") }),
              ]);
              await terminal.reconnect();
            }
            const reports = offered(await poll(false));
            expect
              .soft(reports)
              .toEqual(
                deliveryAtDeadline
                  ? [{ id: expect.any(String), text: expect.stringContaining("Offline response") }]
                  : [],
              );
            expect(nativeUserInputs()).toEqual(["Offline Worker task"]);
            return;
          }
          if (busy) {
            expect(busyWrites).toBe(1);
            expect(read()).toMatchObject({ paused: true, reason: "usage-limit" });
            expect((await poll(false)).status).toBe(200);
            expect(scans).toHaveLength(1);
            if (!orchestration) throw new Error("Missing orchestration service");
            await orchestration.catchUp();
            expect(observed).toBeGreaterThanOrEqual(2);
          }
          if (order === "reconnects before delivery") {
            await beforeDelivery.promise;
            await terminal.reconnect();
            expect((await poll(false)).status).toBe(200);
            deliver.resolve();
            await deliveryDone.promise;
            expect(offered(await poll(false))).toEqual([]);
          }
          if (order === "expires before commit") expect(checkedCommit).toBe(true);
        } finally {
          release.resolve();
          deliver.resolve();
          restoreDelivery?.();
          bridgeStorage?.mockRestore();
          reportReplay?.mockRestore();
          clock?.mockRestore();
          writes?.mockRestore();
          failFirstWrite?.mockRestore();
          trackReadiness?.mockRestore();
          supervision.mockRestore();
          ended.mockRestore();
        }

        if (order === "ends a newer cycle") expect(observed).toBeGreaterThanOrEqual(2);
        const shouldResume = busy || order === "ends" || order === "ends a newer cycle";
        expect(read()).toMatchObject({
          paused: !shouldResume,
          reason: shouldResume ? null : "usage-limit",
        });
        if (!shouldResume && order !== "pauses after recovery") {
          expect(read().records?.some(({ outcome }) => outcome === "usage-limit-reset")).toBe(
            false,
          );
        }
        if (deliveryAt !== undefined) {
          const now = Date.now();
          const deliveryClock = vi.spyOn(Date, "now").mockReturnValue(now);
          const stringify = JSON.stringify;
          let original: { id: string; text: string } | undefined;
          let checkOffer: (() => unknown) | undefined;
          let assembled = 0;
          const offer = ClaudeBridgeReportStore.prototype.offer;
          const preparation = vi
            .spyOn(ClaudeBridgeReportStore.prototype, "offer")
            .mockImplementation(function (this: ClaudeBridgeReportStore, ...args) {
              const result = offer.apply(this, args);
              const report = result.find(({ text }) => text.includes("Offline response"));
              if (report) {
                checkOffer = () => this.queue(args[0]).find(({ id }) => id === report.id)?.offered;
                if (deliveryStage === "offer preparation")
                  deliveryClock.mockReturnValue(now + deliveryAt);
              }
              return result;
            });
          const serialize = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
            const result = Reflect.apply(stringify, JSON, [value, ...args]) as string;
            const report = value?.lead?.reports?.find((item: { text: string }) =>
              item.text.includes("Offline response"),
            );
            if (Array.isArray(value?.commands) && report) {
              assembled++;
              original = report;
              if (deliveryStage === "response serialization")
                deliveryClock.mockReturnValue(now + deliveryAt);
            }
            return result;
          });
          try {
            const response = await poll(false);
            expect(assembled).toBe(1);
            expect(original).toBeDefined();
            expect(checkOffer).toBeTypeOf("function");
            expect(response.body.commands ?? []).toEqual([]);
            if (deliveryAt === 35_000) {
              expect(response.status).toBe(200);
              expect(offered(response)).toEqual([original]);
              expect(checkOffer?.()).toBe(true);
            } else {
              expect(response.status).toBe(409);
              expect(response.body.error).toBe("bridge-lease-expired");
              expect(offered(response)).toEqual([]);
              expect(checkOffer?.()).toBeUndefined();
            }
          } finally {
            serialize.mockRestore();
            preparation.mockRestore();
            deliveryClock.mockRestore();
          }
          if (deliveryAt === 35_001) {
            await terminal.reconnect();
            expect(offered(await poll(false))).toEqual([original]);
          }
          expect(nativeUserInputs()).toEqual(["Offline Worker task"]);
          return;
        }
        if (shouldResume || order === "reconnects") delivered = offered(await poll(false));
        if (reports && (shouldResume || order === "pauses after recovery")) {
          expect(delivered).toEqual([
            { id: expect.any(String), text: expect.stringContaining("Offline response") },
          ]);
        } else expect(delivered).toEqual([]);
        const before = reports ? ["Offline Worker task"] : [];
        expect(nativeUserInputs()).toEqual(before);
        if (order === "expires before commit") return;
        const text = "Worker dispatch after terminal quota check";
        const result = await task(text);
        if (shouldResume) {
          expect(result).toMatchObject({ accepted: true });
          await expect.poll(nativeUserInputs).toEqual([...before, text]);
        } else {
          expect(result).toMatchObject({ accepted: false, reason: "delegation-paused" });
          expect(nativeUserInputs()).toEqual(before);
        }
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each(["continuous", "closed", "reopened", "expired then wall clock restored"] as const)(
      "binds a Claude Lead call to its original tool availability: %s",
      async (mode) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        try {
          const { sessionId, nativeId } = await terminalSession();
          const source = await connectTerminal(sessionId, nativeId);
          const poll = (leadTools: boolean) =>
            source.postRaw("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools });
          expect((await poll(true)).status).toBe(200);
          const worker = await create();
          expect(await source.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId, paused: false },
          });
          const read = ClaudeSessionProvider.prototype.workerLive;
          const hold = vi
            .spyOn(ClaudeSessionProvider.prototype, "workerLive")
            .mockImplementation(async function (this: ClaudeSessionProvider, ...args) {
              if (args[0] === worker && args[1] === "send") {
                entered.resolve();
                await release.promise;
              }
              return read.apply(this, args);
            });
          const native = vi.spyOn(ClaudeSessionProvider.prototype, "native");
          const original = nativeUserInputs();
          const oldText = "Task from the original Claude Lead authority";
          const call = async (text: string) => {
            const reply = await source.postRaw("/v1/lead-call", {
              name: "worker_send",
              input: { worker: "worker-1", text },
            });
            expect(reply.status).toBe(200);
            return JSON.parse(reply.body.text);
          };
          const healthy = mode === "continuous";
          try {
            await awaitTurnResult(worker, async () => {
              const pending = call(oldText);
              try {
                await expect(
                  Promise.race([
                    entered.promise.then(() => "reading"),
                    pending.then(() => "early"),
                  ]),
                ).resolves.toBe("reading");
                if (mode === "expired then wall clock restored") {
                  clock.mockReturnValue(start + 35_001);
                  expect(await source.local("bridge-status")).toMatchObject({ connected: false });
                  clock.mockReturnValue(start + 34_990);
                } else {
                  expect((await poll(healthy)).status).toBe(200);
                  if (!healthy) {
                    const afterClose = await source.postRaw("/v1/lead-call", {
                      name: "worker_list",
                      input: {},
                    });
                    expect(afterClose).toMatchObject({
                      status: 409,
                      body: { error: "bridge-request-rejected" },
                    });
                  }
                  if (mode === "reopened") expect((await poll(true)).status).toBe(200);
                }
              } finally {
                release.resolve();
              }
              const result = await pending;
              expect.soft(result).toMatchObject(
                healthy
                  ? { accepted: true, controlOutcome: "accepted" }
                  : {
                      accepted: false,
                      reason: "lead-unavailable",
                      controlOutcome: "not-dispatched",
                    },
              );
              return result.accepted === true;
            });
            expect
              .soft(
                native.mock.calls.filter(
                  ([request]) => request.operation === "send" && request.sessionId === worker,
                ),
              )
              .toHaveLength(healthy ? 1 : 0);
            expect(nativeUserInputs()).toEqual(healthy ? [...original, oldText] : original);
          } finally {
            hold.mockRestore();
          }
          if (!healthy) {
            if (mode === "expired then wall clock restored") await source.reconnect();
            expect((await poll(true)).status).toBe(200);
            const fresh = "Fresh task after enabling Claude Lead tools";
            await awaitTurnResult(worker, async () => {
              expect(await call(fresh)).toMatchObject({ accepted: true });
            });
            expect(nativeUserInputs()).toEqual([...original, fresh]);
          }
        } finally {
          release.resolve();
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each(["registration", "native write"] as const)(
      "checks terminal Worker dispatch again at %s after the caller lease expires",
      async (stage) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        try {
          const { sessionId, nativeId } = await terminalSession();
          const worker = await create();
          const terminal = await connectTerminal(sessionId, nativeId);
          await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          expect(
            (await terminal.local("lead-assign-workers", { workers: [worker] })).lead,
          ).toMatchObject({ sessionId, paused: false });
          writeFileSync(modeFile, "hold-worker");
          const control = vi.spyOn(ClaudeSessionProvider.prototype, "native");
          if (stage === "native write") {
            const send = ClaudeManagedRunnerProcess.prototype.send;
            vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(
              async function (this: ClaudeManagedRunnerProcess, ...args) {
                entered.resolve();
                await release.promise;
                return send.apply(this, args);
              },
            );
          } else {
            const read = ClaudeSessionProvider.prototype.workerLive;
            vi.spyOn(ClaudeSessionProvider.prototype, "workerLive").mockImplementation(
              async function (this: ClaudeSessionProvider, id, intent) {
                if (id === worker && intent === "send") {
                  entered.resolve();
                  await release.promise;
                }
                return read.call(this, id, intent);
              },
            );
          }
          const original = nativeUserInputs();
          const result = terminal.postRaw("/v1/lead-call", {
            name: "worker_send",
            input: { worker: "worker-1", text: "Late after terminal lease loss" },
          });
          const enteredOrReply = await Promise.race([
            entered.promise.then(() => "write"),
            result.then(() => "reply"),
          ]);
          expect(enteredOrReply).toBe("write");
          clock.mockReturnValue(start + 35_001);
          expect(await terminal.local("bridge-status")).toMatchObject({ connected: false });
          clock.mockReturnValue(start + 34_990);
          release.resolve();

          const response = await result;
          expect(response.status).toBe(200);
          expect.soft(JSON.parse(response.body.text)).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "lead-unavailable",
          });
          expect.soft(nativeUserInputs()).toEqual(original);
          const dispatch = control.mock.calls.filter(
            ([request]) => request.operation === "send" && request.sessionId === worker,
          );
          expect(dispatch).toHaveLength(stage === "registration" ? 0 : 1);
        } finally {
          release.resolve();
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([35_000, 35_001])(
      "checks the first terminal poll lease before mutating the Lead pause at age %s ms",
      async (age) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const { sessionId, nativeId } = await terminalSession();
          const worker = await create();
          const terminal = await connectTerminal(sessionId, nativeId);
          const poll = (leadReportsPaused: boolean) =>
            terminal.postRaw("/v1/commands", {
              afterCommandId: null,
              waitMs: 0,
              leadTools: true,
              leadReportsPaused,
            });
          expect((await poll(false)).status).toBe(200);
          expect(
            (await terminal.local("lead-assign-workers", { workers: [worker] })).lead,
          ).toMatchObject({ sessionId, paused: false });
          expect((await poll(false)).status).toBe(200);
          expect((await terminal.local("lead-status")).lead).toMatchObject({
            paused: false,
            reason: null,
          });

          const active = age === 35_000;
          clock.mockReturnValue(start + age);
          expect(await terminal.local("bridge-status")).toMatchObject({
            connected: active,
            hasBinding: true,
          });
          if (!active) clock.mockReturnValue(start + 34_990);
          const original = nativeUserInputs();
          const result = await poll(true);
          expect(nativeUserInputs()).toEqual(original);
          expect(result.status).toBe(active ? 200 : 409);
          expect(result.body.commands ?? []).toEqual([]);
          expect((await terminal.local("lead-status")).lead).toMatchObject({
            paused: active,
            reason: active ? "usage-limit" : null,
          });
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each(["before offer", "after offer"] as const)(
      "remembers the original Claude terminal handoff when tools close %s",
      async (loss) => {
        const sourceSession = await terminalSession();
        const targetSession = await terminalSession();
        const source = await connectTerminal(sourceSession.sessionId, sourceSession.nativeId);
        const target = await connectTerminal(targetSession.sessionId, targetSession.nativeId);
        const sourcePoll = (leadTools: boolean) =>
          source.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools });
        const targetPoll = (afterCommandId: string | null = null) =>
          target.post("/v1/commands", { afterCommandId, waitMs: 0 });
        await sourcePoll(true);
        expect(
          await source.local("lead-assign-workers", { workers: [targetSession.sessionId] }),
        ).toMatchObject({ lead: { sessionId: sourceSession.sessionId, paused: false } });

        const claim = Promise.withResolvers<string>();
        const observe = installManagedClaimObserver((entry) => {
          if (
            entry.sessionId === targetSession.sessionId &&
            entry.phase === "prepared" &&
            entry.evidence.executionMode === "claude-follower" &&
            entry.evidence.operation === "send"
          )
            claim.resolve(entry.requestId);
        });
        const text = "One terminal command tied to the original request";
        const pending = source.postRaw("/v1/lead-call", {
          name: "worker_send",
          input: { worker: "worker-1", text },
        });
        try {
          const requestId = await Promise.race([
            claim.promise,
            pending.then((result) => {
              throw new Error(`Refused before claim: ${JSON.stringify(result)}`);
            }),
          ]);
          if (loss === "before offer") {
            await sourcePoll(false);
            await sourcePoll(true);
          }
          const { commands } = await targetPoll();
          if (commands.length) {
            expect(commands).toEqual([expect.objectContaining({ kind: "send", requestId, text })]);
            if (loss === "after offer") await sourcePoll(false);
            await target.post("/v1/results", {
              commandId: commands[0].commandId,
              turnId: randomUUID(),
              revision: 1,
              status: "accepted",
            });
          }
          const result = await pending;
          const delivered = loss === "after offer";
          expect(result.status).toBe(200);
          expect.soft(commands).toHaveLength(delivered ? 1 : 0);
          expect.soft(JSON.parse(result.body.text)).toMatchObject(
            delivered
              ? { requestId, accepted: true, controlOutcome: "accepted" }
              : {
                  requestId,
                  accepted: false,
                  reason: "lead-unavailable",
                  controlOutcome: "not-dispatched",
                },
          );
          expect
            .soft(readControlReceipt(data, { requestId, deviceId: "agentkib-local-owner" }))
            .toMatchObject({
              requestId,
              sessionId: targetSession.sessionId,
              status: delivered ? "accepted" : "not-dispatched",
            });
          expect((await targetPoll(commands[0]?.commandId)).commands).toEqual([]);
        } finally {
          observe();
        }
      },
    );

    function afterDispatchCommit(onCommit: () => void) {
      const exec = DatabaseSync.prototype.exec;
      let dispatch: DatabaseSync | undefined;
      let commits = 0;
      const observer = vi
        .spyOn(DatabaseSync.prototype, "exec")
        .mockImplementation(function (this: DatabaseSync, sql) {
          if (
            sql === "BEGIN IMMEDIATE" &&
            !dispatch &&
            new Error().stack?.includes("dispatchManagedCommand")
          )
            dispatch = this;
          exec.call(this, sql);
          if (this === dispatch && sql === "COMMIT") {
            commits++;
            onCommit();
          }
        });
      return { restore: () => observer.mockRestore(), commits: () => commits };
    }

    it.each([
      ["worker", "continuous"],
      ["worker", "paused after mark"],
      ["worker", "pause and resume after mark"],
      ["report", "continuous"],
      ["report", "paused after mark"],
      ["report", "pause and resume after mark"],
    ] as const)("checks retained Claude %s input at physical stdin (%s)", async (kind, change) => {
      const text = `Independently retained Claude ${kind} input`;
      const lead = kind === "worker" ? await create() : await createReportLead();
      const target = kind === "worker" ? await create() : lead;
      const boot = (await live(target)).runtimeBootId;
      const registry = new LeadRegistry(data, boot);
      const observe = vi.spyOn(OrchestrationService.prototype, "overview");
      if (kind === "worker") {
        const leadDevice = "agentkib-local-owner";
        expect(
          await rpc("claude.managed", {
            operation: "lead-assign-workers",
            sessionId: lead,
            deviceId: leadDevice,
            workers: [target],
          }),
        ).toMatchObject({ lead: { paused: false } });
        await awaitTurnResult(lead, async () => {
          expect((await send(lead, "Start the retained queue Lead")).status).toBe(200);
        });
        const args = frames().find((frame) => frame.args?.includes("--mcp-config"))!
          .args as string[];
        const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"));
        const requireBackend = createRequire(
          new URL("../../../packages/backend/package.json", import.meta.url),
        );
        const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
        const { StreamableHTTPClientTransport } = requireBackend(
          "@modelcontextprotocol/sdk/client/streamableHttp.js",
        );
        const client = new Client({ name: "retained-worker-fixture", version: "1" });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const gate = createServer((_, response) => {
          entered.resolve();
          void release.promise.then(() => response.writeHead(204, { Connection: "close" }).end());
        });
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(config.mcpServers.agentkib_workers.url)),
          );
          await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
          writeFileSync(modeFile, `commentary-tools:${(gate.address() as { port: number }).port}`);
          expect((await send(target, "Existing worker turn")).status).toBe(200);
          await entered.promise;
          const submitted = await client.callTool({
            name: "worker_send",
            arguments: { worker: "worker-1", mode: "queue", text },
          });
          const queued = JSON.parse(submitted.content[0].text);
          expect(queued).toMatchObject({ accepted: true, controlOutcome: "accepted" });
          expect(
            readControlReceipt(data, {
              requestId: queued.requestId,
              deviceId: "agentkib-local-owner",
            }),
          ).toMatchObject({ operation: "queue-add", status: "accepted" });
        } finally {
          writeFileSync(modeFile, "ordinary");
          release.resolve();
          gate.close();
          await client.close();
        }
        await idle(target);
        await rpc("claude.managed", {
          operation: "lead-status",
          sessionId: lead,
          deviceId: leadDevice,
        });
      } else {
        new ClaudeHostStateStore(data, boot).addReport(
          target,
          registry.get(lead)!.deviceId,
          text,
          randomUUID(),
        );
        await rpc("claude.managed", {
          operation: "lead-status",
          sessionId: lead,
          deviceId: registry.get(lead)!.deviceId,
        });
      }
      const orchestration = observe.mock.contexts.at(-1);
      observe.mockRestore();
      expect(orchestration).toBeDefined();
      const list = await rpc("claude.managed", { operation: "schedule-list", sessionId: target });
      const scheduled = list.sessions.find(
        (entry: { sessionId: string }) => entry.sessionId === target,
      );
      expect(scheduled?.next).toMatchObject({
        itemId: expect.any(String),
        requestId: expect.any(String),
        deviceId: expect.any(String),
      });
      const request = {
        sessionId: target,
        itemId: scheduled.next.itemId,
        requestId: scheduled.next.requestId,
        deviceId: scheduled.next.deviceId,
        runtimeBootId: scheduled.runtimeBootId,
        expectedRevision: scheduled.revision,
      };
      const permit = await rpc("claude.managed", { ...request, operation: "schedule-prepare" });
      expect(permit).toMatchObject({ accepted: true, permitId: expect.any(String) });
      const commit = afterDispatchCommit(() => {
        if (change === "continuous") return;
        expect(orchestration!.pause(lead).paused).toBe(true);
        if (change === "pause and resume after mark")
          expect(orchestration!.resume(lead, registry.get(lead)!.deviceId).paused).toBe(false);
      });
      const before = nativeUserInputs();
      try {
        const result = await rpc("claude.managed", {
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
          expectedRevision: permit.expectedRevision,
        });
        const expected = change === "continuous" ? "accepted" : "not-dispatched";
        expect(commit.commits()).toBe(1);
        expect
          .soft(
            readControlReceipt(data, { requestId: request.requestId, deviceId: request.deviceId }),
          )
          .toMatchObject({ operation: "send", sessionId: target, status: expected });
        expect.soft(result).toMatchObject({ controlOutcome: expected });
        if (change === "continuous")
          await expect.poll(nativeUserInputs).toEqual([...before, expect.stringContaining(text)]);
        else {
          if (result.controlOutcome === "accepted")
            await expect.poll(nativeUserInputs).toEqual([...before, expect.stringContaining(text)]);
          expect(nativeUserInputs()).toEqual(before);
          expect(
            await rpc("claude.managed", {
              ...request,
              operation: "schedule-recover",
              permitId: permit.permitId,
            }),
          ).toMatchObject({ status: "not-dispatched" });
          expect(
            new ClaudeHostStateStore(data, scheduled.runtimeBootId).read(target).work,
          ).toContainEqual(
            expect.objectContaining({
              id: request.itemId,
              status: "pending",
              input: expect.stringContaining(text),
            }),
          );
        }
      } finally {
        commit.restore();
      }
    });

    it.skipIf(process.platform !== "darwin").each([
      { boundary: "35,000 ms after commit", age: 35_000, accepted: true },
      { boundary: "35,001 ms after commit", age: 35_001, accepted: false },
      { boundary: "paused after commit", pause: "stay", accepted: false },
      { boundary: "pause and resume after commit", pause: "resume", accepted: false },
      { boundary: "expires after the native cancel", expiresAfter: true, accepted: true },
      { boundary: "registry omits the restart grant", withoutGrant: true, accepted: false },
    ] as const)(
      "checks a delegated Devin restart at its native cancellation ($boundary)",
      async (testCase) => {
        const nativeId = "brisk-otter";
        const text = "Keep this Devin turn active until its restart";
        const native = join(environment.HOME!, ".local", "share", "devin", "cli");
        mkdirSync(native, { recursive: true });
        const db = new DatabaseSync(join(native, "sessions.db"));
        try {
          db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL,
            title TEXT, model TEXT NOT NULL, created_at INTEGER NOT NULL,
            last_activity_at INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
            main_chain_id INTEGER);
            CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, parent_node_id INTEGER,
              chat_message TEXT, metadata TEXT, created_at INTEGER)`);
          const now = Math.floor(Date.now() / 1_000);
          db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 0, 1)").run(
            nativeId,
            workspace,
            "Devin restart fixture",
            "swe-2-high",
            now,
            now,
          );
          db.prepare("INSERT INTO message_nodes VALUES (?, 1, NULL, ?, NULL, ?)").run(
            nativeId,
            JSON.stringify({ role: "user", content: "Seeded Devin session" }),
            now,
          );
        } finally {
          db.close();
        }
        writeFileSync(
          join(native, "trusted_workspaces.json"),
          JSON.stringify({ trusted_paths: [workspace] }),
        );
        const devin = fakeDevinAcp(join(directory, "bin"), {
          models: { families: [{ slug: "swe-2-high", variants: [{ model_uid: "swe-2-high" }] }] },
        });
        devin.turn({ sleep: 60 });
        const lead = await terminalSession();
        const provider = new BackendStore(join(data, "agentkib.db"));
        let worker: string;
        try {
          worker = provider.sessions.id("devin", nativeId);
        } finally {
          provider.close();
        }
        const source = await connectTerminal(lead.sessionId, lead.nativeId);
        const since = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(since);
        await source.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        expect(await source.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
          lead: {
            sessionId: lead.sessionId,
            paused: false,
            workers: [{ sessionId: worker }],
          },
        });
        const overview = vi.spyOn(OrchestrationService.prototype, "overview");
        await source.local("lead-status");
        const orchestration = overview.mock.contexts.at(-1)!;
        overview.mockRestore();
        const sent = await source.postRaw("/v1/lead-call", {
          name: "worker_send",
          input: { worker: "worker-1", text },
        });
        expect(sent.status).toBe(200);
        expect(JSON.parse(sent.body.text)).toMatchObject({ accepted: true });
        const events = () => readFileSync(devin.log, "utf8").trim().split("\n");
        await expect.poll(events).toContain(`prompt ${text}`);
        expect(events()).toContain(`load ${nativeId}`);
        const workerLive = () =>
          rpc("web.request", { operation: "live", sessionId: worker, experimentalEnabled: true });
        const active = await workerLive();
        expect(active).toMatchObject({ status: "running", stopEnabled: true });

        const physical: string[] = [];
        const originalWrite = Socket.prototype.write;
        const write = vi.spyOn(Socket.prototype, "write").mockImplementation(function (
          this: Socket,
          ...args: Parameters<typeof originalWrite>
        ) {
          const written = Reflect.apply(originalWrite, this, args);
          const line = String(args[0]);
          if (line.includes('"method":"session/cancel"')) {
            physical.push(JSON.parse(line).params.sessionId);
            if ("expiresAfter" in testCase) clock.mockReturnValue(since + 35_001);
          }
          return written;
        });
        const omitGrant = "withoutGrant" in testCase;
        const restart = SessionProviderRegistry.prototype.restartWorker;
        const registry = omitGrant
          ? vi
              .spyOn(SessionProviderRegistry.prototype, "restartWorker")
              .mockImplementation(function (
                this: SessionProviderRegistry,
                ...args: Parameters<typeof restart>
              ) {
                return Reflect.apply(restart, this, args.slice(0, 4));
              })
          : undefined;
        const commit = afterDispatchCommit(() => {
          if ("age" in testCase) clock.mockReturnValue(since + testCase.age);
          if ("pause" in testCase) {
            expect(orchestration.pause(lead.sessionId).paused).toBe(true);
            if (testCase.pause === "resume")
              expect(orchestration.resume(lead.sessionId, "agentkib-local-owner").paused).toBe(
                false,
              );
          }
        });
        try {
          const result = await source.postRaw("/v1/lead-call", {
            name: "worker_restart",
            input: { worker: "worker-1" },
          });
          expect(result.status).toBe(200);
          expect.soft(commit.commits()).toBe(omitGrant ? 0 : 1);
          if (registry) expect(registry).toHaveBeenCalledOnce();
          const parsed = JSON.parse(result.body.text);
          const outcome = testCase.accepted ? "accepted" : "not-dispatched";
          expect.soft(physical).toEqual(testCase.accepted ? [nativeId] : []);
          if (testCase.accepted) {
            await expect
              .poll(() => events().filter((event) => event === "cancel"))
              .toEqual(["cancel"]);
            await expect.poll(async () => (await workerLive()).status).toBe("idle");
          } else {
            expect.soft(events().filter((event) => event === "cancel")).toEqual([]);
            expect.soft(await workerLive()).toMatchObject({
              status: "running",
              stopEnabled: true,
              turnId: active.turnId,
              revision: active.revision,
            });
          }
          expect.soft(parsed).toMatchObject({
            requestId: expect.any(String),
            accepted: testCase.accepted,
            controlOutcome: outcome,
            ...(!testCase.accepted &&
              !omitGrant && {
                reason: "pause" in testCase ? "delegation-paused" : "lead-unavailable",
              }),
          });
          const receipt = readControlReceipt(data, {
            requestId: parsed.requestId,
            deviceId: "agentkib-local-owner",
          });
          if (omitGrant) expect.soft(receipt).toMatchObject({ found: false });
          else
            expect.soft(receipt).toMatchObject({
              sessionId: worker,
              operation: "worker-restart",
              status: outcome,
            });
        } finally {
          commit.restore();
          registry?.mockRestore();
          write.mockRestore();
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([
      ["running", "valid"],
      ["running", "at lease boundary"],
      ["running", "expires before first signal"],
      ["running", "expires after first signal"],
      ["idle", "valid"],
      ["idle", "expires before first signal"],
      ["idle", "durable job arrives after commit"],
      ["idle", "durable job and lease expiry after commit"],
      ["running", "native confirmation lost after signal"],
    ] as const)(
      "checks delegated Claude restart at the first process signal (%s, %s)",
      async (status, timing) => {
        const expiresBefore = timing === "expires before first signal";
        const expiresAfter = timing === "expires after first signal";
        const durableJob = timing.startsWith("durable job");
        const loseProof = timing === "native confirmation lost after signal";
        const notDispatched = expiresBefore || durableJob;
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const nativeSpawn = claudeRunnerSpawn.spawnClaudeRunner;
        let child: ReturnType<typeof nativeSpawn> | undefined;
        const spawn = vi
          .spyOn(claudeRunnerSpawn, "spawnClaudeRunner")
          .mockImplementation((...args) => (child = nativeSpawn(...args)));
        try {
          writeFileSync(modeFile, status === "running" ? "hold" : "ordinary");
          const lead = await terminalSession();
          const source = await connectTerminal(lead.sessionId, lead.nativeId);
          await source.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          const worker = await create();
          expect(await source.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { paused: false },
          });
          expect(await send(worker)).toMatchObject({ status: 200 });
          await expect.poll(async () => (await live(worker)).status).toBe(status);
          const pid = child?.pid;
          expect(pid).toEqual(expect.any(Number));
          expect(child?.exitCode).toBeNull();
          expect(child?.signalCode).toBeNull();

          const workerNativeId = child?.spawnargs
            .find((arg) => arg.startsWith("--session-id=") || arg.startsWith("--resume="))
            ?.split("=")[1];
          expect(workerNativeId).toBeTypeOf("string");

          const terminate = MacOwnedProcessTree.prototype.terminate;
          const lostProof = loseProof
            ? vi
                .spyOn(MacOwnedProcessTree.prototype, "terminate")
                .mockImplementationOnce(async function (this: MacOwnedProcessTree, ...args) {
                  await terminate.apply(this, args);
                  throw new Error("lost native signal confirmation");
                })
            : undefined;
          const signals: NodeJS.Signals[] = [];
          const sendSignal = process.kill.bind(process);
          const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
            const sent = sendSignal(target, signal);
            if (target === pid && (signal === "SIGSTOP" || signal === "SIGKILL")) {
              signals.push(signal);
              if (expiresAfter) clock.mockReturnValue(start + 35_001);
            }
            return sent;
          });
          const commit = afterDispatchCommit(() => {
            if (timing === "at lease boundary") clock.mockReturnValue(start + 35_000);
            if (expiresBefore) clock.mockReturnValue(start + 35_001);
            if (durableJob) {
              const directory = join(workspace, ".claude");
              mkdirSync(directory, { recursive: true });
              writeFileSync(
                join(directory, "scheduled_tasks.json"),
                JSON.stringify({
                  tasks: [{ createdBySessionId: workerNativeId, createdAt: start }],
                }),
              );
              clock.mockReturnValue(
                start + (timing === "durable job and lease expiry after commit" ? 35_001 : 6_000),
              );
            }
          });
          try {
            const result = await source.postRaw("/v1/lead-call", {
              name: "worker_restart",
              input: { worker: "worker-1" },
            });
            const parsed = JSON.parse(result.body.text);
            const outcome = notDispatched ? "not-dispatched" : loseProof ? "unknown" : "accepted";
            expect(result.status).toBe(200);
            expect.soft(commit.commits()).toBe(1);
            expect.soft(signals).toEqual(notDispatched ? [] : ["SIGSTOP", "SIGKILL"]);
            expect.soft(parsed).toMatchObject({
              requestId: expect.any(String),
              accepted: outcome === "accepted",
              controlOutcome: outcome,
              ...(expiresBefore && { reason: "lead-unavailable" }),
              ...(durableJob && { reason: "worker-restart-not-ready" }),
            });
            expect
              .soft(
                readControlReceipt(data, {
                  requestId: parsed.requestId,
                  deviceId: "agentkib-local-owner",
                }),
              )
              .toMatchObject({ sessionId: worker, operation: "worker-restart", status: outcome });
            if (!loseProof)
              expect.soft(await live(worker)).toMatchObject({
                status: notDispatched ? status : "idle",
              });
            if (notDispatched) {
              expect(child?.exitCode).toBeNull();
              expect(child?.signalCode).toBeNull();
            }
          } finally {
            commit.restore();
            lostProof?.mockRestore();
            kill.mockRestore();
          }
        } finally {
          spawn.mockRestore();
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([
      ["interrupt", "valid"],
      ["interrupt", "expires at handoff"],
      ["process stop", "valid"],
      ["process stop", "expires at handoff"],
      ["interrupt", "expires after handoff"],
      ["interrupt", "unfinished after handoff"],
    ] as const)(
      "checks a delegated Claude managed %s at its physical handoff (%s)",
      async (route, timing) => {
        const interrupt = route === "interrupt";
        const beforeHandoff = timing === "expires at handoff";
        const afterHandoff =
          timing === "expires after handoff" || timing === "unfinished after handoff";
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          writeFileSync(
            modeFile,
            timing === "unfinished after handoff"
              ? "hold-interrupt-unsettled"
              : interrupt
                ? "hold-interrupt"
                : "hold",
          );
          const a = await terminalSession();
          const source = await connectTerminal(a.sessionId, a.nativeId);
          await source.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          const worker = await create();
          expect(await source.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { paused: false },
          });
          const nativeSpawn = claudeRunnerSpawn.spawnClaudeRunner;
          const spawn = vi.spyOn(claudeRunnerSpawn, "spawnClaudeRunner");
          let child: ReturnType<typeof nativeSpawn> | undefined;
          spawn.mockImplementation((...args) => (child = nativeSpawn(...args)));
          expect(await send(worker)).toMatchObject({ status: 200 });
          expect(await live(worker)).toMatchObject({ status: "running", stopEnabled: true });
          const pipe = child?.stdin;
          const pid = child?.pid;
          expect(pid).toEqual(expect.any(Number));
          if (!pipe || !pid) throw new Error("Managed Claude child is not running");
          const write = pipe.write.bind(pipe);
          const written: string[] = [];
          const stdin = vi.spyOn(pipe, "write").mockImplementation(((
            buffer: unknown,
            ...args: unknown[]
          ) => {
            const result = Reflect.apply(write, pipe, [buffer, ...args]);
            if (String(buffer).includes('"subtype":"interrupt"')) {
              written.push(String(buffer));
              if (afterHandoff) clock.mockReturnValue(start + 35_101);
            }
            return result;
          }) as typeof pipe.write);
          const signals: NodeJS.Signals[] = [];
          const sendSignal = process.kill.bind(process);
          const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
            if (target === pid && (signal === "SIGSTOP" || signal === "SIGKILL"))
              signals.push(signal);
            return sendSignal(target, signal);
          });
          const commit = afterDispatchCommit(() => {
            if (beforeHandoff) clock.mockReturnValue(start + 35_101);
          });
          try {
            const result = await source.postRaw("/v1/lead-call", {
              name: "worker_stop",
              input: { worker: "worker-1" },
            });
            const status = beforeHandoff
              ? "not-dispatched"
              : timing === "unfinished after handoff"
                ? "unknown"
                : "accepted";
            const parsed = JSON.parse(result.body.text);
            expect.soft(parsed).toMatchObject({
              requestId: expect.any(String),
              accepted: status === "accepted",
              controlOutcome: status,
            });
            expect(written).toHaveLength(Number(interrupt && !beforeHandoff));
            expect(signals).toEqual(!interrupt && timing === "valid" ? ["SIGSTOP", "SIGKILL"] : []);
            expect(commit.commits()).toBe(1);
            expect(
              readControlReceipt(data, {
                requestId: parsed.requestId,
                deviceId: "agentkib-local-owner",
              }),
            ).toMatchObject({
              operation: "stop",
              sessionId: worker,
              status,
            });
            if (beforeHandoff) {
              expect(await live(worker)).toMatchObject({ status: "running" });
              if (!interrupt) {
                expect(await source.local("bridge-status")).toMatchObject({ connected: false });
                const panel = await rpc(RUNTIME_METHODS.claudeManaged, {
                  operation: "lead-worker-stop",
                  sessionId: a.sessionId,
                  worker,
                  deviceId: "agentkib-local-owner",
                });
                expect(panel).toMatchObject({
                  lead: {
                    workers: [expect.objectContaining({ sessionId: worker, status: "idle" })],
                  },
                });
                const separate = withManagedLedgerReader(data, (database) =>
                  database
                    .prepare(
                      "SELECT request_id FROM managed_commands WHERE session_id=? AND json_extract(evidence,'$.operation')='stop' AND request_id<>?",
                    )
                    .get(worker, parsed.requestId),
                );
                expect(
                  readControlReceipt(data, {
                    requestId: String(separate?.request_id),
                    deviceId: "agentkib-local-owner",
                  }),
                ).toMatchObject({ operation: "stop", sessionId: worker, status: "accepted" });
                expect(signals).toEqual(["SIGSTOP", "SIGKILL"]);
              }
            }
          } finally {
            commit.restore();
            stdin.mockRestore();
            kill.mockRestore();
            spawn.mockRestore();
          }
        } finally {
          clock.mockRestore();
        }
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "valid at offer",
        "expires at handoff",
        "closes and reopens before offer",
        "turn replaced before offer",
        "expires after handoff",
      ] as const)(
      "checks a delegated Claude terminal stop at its actual offer (%s)",
      async (mode) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const a = await terminalSession();
          const source = await connectTerminal(a.sessionId, a.nativeId);
          const sourcePoll = (leadTools: boolean) =>
            source.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools });
          await sourcePoll(true);
          clock.mockReturnValue(start + 500);
          const b = await terminalSession();
          const receiver = await connectTerminal(b.sessionId, b.nativeId);
          const turnId = randomUUID();
          await receiver.post("/v1/events", {
            events: [
              {
                seq: 2,
                event: {
                  type: "turn-start",
                  turnId,
                  revision: 1,
                  origin: "terminal",
                },
              },
            ],
          });
          expect(await live(b.sessionId)).toMatchObject({
            status: "running",
            turnId,
            stopEnabled: true,
          });
          expect(
            await source.local("lead-assign-workers", { workers: [b.sessionId] }),
          ).toMatchObject({
            lead: { paused: false },
          });

          const claimed = Promise.withResolvers<string>();
          const remove = installManagedClaimObserver((observation) => {
            if (
              observation.sessionId === b.sessionId &&
              observation.phase === "prepared" &&
              observation.evidence.operation === "stop"
            )
              claimed.resolve(observation.requestId);
          });
          const commit = afterDispatchCommit(() => {
            if (mode === "expires at handoff") clock.mockReturnValue(start + 35_501);
          });
          try {
            const stop = source.postRaw("/v1/lead-call", {
              name: "worker_stop",
              input: { worker: "worker-1" },
            });
            const requestId = await Promise.race([
              claimed.promise,
              stop.then((reply) => {
                throw new Error(`Stop finished before claim: ${JSON.stringify(reply)}`);
              }),
            ]);
            if (mode === "closes and reopens before offer") {
              await sourcePoll(false);
              await sourcePoll(true);
            }
            if (mode === "turn replaced before offer") {
              await receiver.post("/v1/events", {
                events: [
                  {
                    seq: 3,
                    event: { type: "turn-complete", turnId, revision: 2, text: "", aborted: false },
                  },
                  {
                    seq: 4,
                    event: { type: "turn-start", turnId, revision: 3, origin: "terminal" },
                  },
                ],
              });
              expect(await live(b.sessionId)).toMatchObject({ turnId, status: "running" });
            }
            clock.mockReturnValue(start + 1000);
            const offer = (afterCommandId: string | null = null) =>
              receiver.post("/v1/commands", { afterCommandId, waitMs: 0 });
            const commands = (await offer()).commands;
            const accepted = mode === "valid at offer" || mode === "expires after handoff";
            expect
              .soft(commands)
              .toEqual(accepted ? [expect.objectContaining({ kind: "stop", turnId })] : []);
            if (mode === "expires after handoff") clock.mockReturnValue(start + 35_501);
            for (const command of commands)
              await receiver.post("/v1/results", {
                commandId: command.commandId,
                status: "accepted",
                revision: mode === "turn replaced before offer" ? 3 : 1,
                turnId,
              });
            expect((await offer(commands[0]?.commandId)).commands).toEqual([]);
            expect.soft(JSON.parse((await stop).body.text)).toMatchObject({
              requestId,
              accepted,
              controlOutcome: accepted ? "accepted" : "not-dispatched",
            });
            expect(
              readControlReceipt(data, { requestId, deviceId: "agentkib-local-owner" }),
            ).toMatchObject({
              operation: "stop",
              sessionId: b.sessionId,
              status: accepted ? "accepted" : "not-dispatched",
            });
            expect(commit.commits()).toBe(mode.endsWith("before offer") ? 0 : 1);
          } finally {
            remove();
            commit.restore();
          }
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([
      ["after committing", "managed", "live"],
      ["after committing", "managed", "expired"],
      ["after committing", "terminal", "live"],
      ["after committing", "terminal", "expired"],
      ["after committing", "terminal-queue", "live"],
      ["after committing", "terminal-queue", "expired"],
      ["before marking", "managed", "live"],
      ["before marking", "managed", "expired"],
      ["before marking", "terminal", "live"],
      ["before marking", "terminal", "expired"],
    ] as const)(
      "checks the lease %s %s Claude dispatch (%s)",
      async (boundary, workerType, lease) => {
        const queued = workerType === "terminal-queue";
        const beforeMark = boundary === "before marking";
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const { sessionId, nativeId } = await terminalSession();
          const lead = await connectTerminal(sessionId, nativeId);
          await lead.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          // The receiver's lease stays current while the earlier Lead lease expires.
          clock.mockReturnValue(start + 100);
          const workerSession = workerType === "managed" ? undefined : await terminalSession();
          const worker = workerSession?.sessionId ?? (await create());
          const receiver = workerSession && (await connectTerminal(worker, workerSession.nativeId));
          expect(await lead.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId, paused: false },
          });
          if (queued && receiver) {
            await receiver.post("/v1/events", {
              events: [
                {
                  seq: 2,
                  event: {
                    type: "snapshot",
                    snapshot: {
                      ...receiver.snapshot,
                      revision: 1,
                      currentTurnId: randomUUID(),
                      status: "running",
                    },
                  },
                },
              ],
            });
            expect(await live(worker)).toMatchObject({ status: "running", queueEnabled: true });
          }
          writeFileSync(modeFile, "hold-worker");
          const original = nativeUserInputs();
          const entered = Promise.withResolvers<void>();
          const native = ClaudeSessionProvider.prototype.native;
          const observeNative =
            receiver &&
            vi.spyOn(ClaudeSessionProvider.prototype, "native").mockImplementation(function (
              this: ClaudeSessionProvider,
              ...args
            ) {
              const pending = native.apply(this, args);
              if (
                args[0].sessionId === worker &&
                args[0].operation === (queued ? "queue-add" : "send")
              )
                entered.resolve();
              return pending;
            });
          const trace = afterDispatchCommit(() => {
            if (beforeMark) return;
            if (lease === "expired") clock.mockReturnValue(start + 35_101);
            else if (queued) clock.mockReturnValue(start + 35_100);
          });
          let dispatchRequest: unknown;
          let updates = 0;
          const get = StatementSync.prototype.get;
          const lookup = beforeMark
            ? vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
                this: StatementSync,
                ...args: Parameters<StatementSync["get"]>
              ) {
                const result = Reflect.apply(get, this, args) as ReturnType<StatementSync["get"]>;
                if (
                  result &&
                  !dispatchRequest &&
                  this.sourceSQL === "SELECT * FROM managed_commands WHERE request_id=?" &&
                  new Error().stack?.includes("dispatchManagedCommandInTransaction")
                ) {
                  dispatchRequest = args[0];
                  clock.mockReturnValue(start + (lease === "live" ? 35_100 : 35_101));
                }
                return result;
              })
            : undefined;
          const run = StatementSync.prototype.run;
          const marking = beforeMark
            ? vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
                this: StatementSync,
                ...args: Parameters<StatementSync["run"]>
              ) {
                const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
                if (
                  dispatchRequest === args[0] &&
                  this.sourceSQL.startsWith("UPDATE managed_commands SET phase='dispatched'")
                )
                  updates += Number(result.changes);
                return result;
              })
            : undefined;
          const text = "Send Claude only while the originating terminal is live";
          const pending = lead.postRaw("/v1/lead-call", {
            name: "worker_send",
            input: { worker: "worker-1", text, ...(queued && { mode: "queue" }) },
          });
          let offered: unknown[] | undefined;
          try {
            if (receiver) {
              await expect(
                Promise.race([
                  entered.promise.then(() => "Claude"),
                  pending.then(() => "early reply"),
                ]),
              ).resolves.toBe("Claude");
              clock.mockReturnValue(start + 200);
              const { commands } = await receiver.post("/v1/commands", {
                afterCommandId: null,
                waitMs: 1000,
              });
              offered = commands;
              if (commands.length)
                await receiver.post("/v1/results", {
                  commandId: commands[0].commandId,
                  status: "accepted",
                  revision: queued ? 2 : 1,
                  ...(!queued && { turnId: randomUUID() }),
                });
            }
            const result = await pending;
            expect(result.status).toBe(200);
            const parsed = JSON.parse(result.body.text);
            const active = lease === "live";
            expect.soft(trace.commits()).toBe(beforeMark ? Number(active) : 1);
            if (beforeMark) {
              expect.soft(dispatchRequest).toBe(parsed.requestId);
              expect.soft(updates).toBe(Number(active));
            }
            expect.soft(parsed).toMatchObject({
              accepted: active,
              controlOutcome: active ? "accepted" : "not-dispatched",
              ...(!active && { reason: "lead-unavailable" }),
            });
            const receipt = readControlReceipt(data, {
              requestId: parsed.requestId,
              deviceId: "agentkib-local-owner",
            });
            expect.soft(receipt).toMatchObject({
              sessionId: worker,
              status: active ? "accepted" : "not-dispatched",
            });
            if (queued) {
              expect(await lead.local("bridge-status")).toMatchObject({ connected: active });
              expect(offered).toEqual(
                active
                  ? [expect.objectContaining({ kind: "queue", requestId: parsed.requestId, text })]
                  : [],
              );
              const card = withManagedLedgerReader(data, (db) =>
                db
                  .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
                  .get(parsed.requestId),
              );
              expect(card).toMatchObject(
                active
                  ? { status: "queued", reason: null }
                  : {
                      status: "not-dispatched",
                      reason: "lead-unavailable",
                    },
              );
              expect(receipt).toMatchObject({
                operation: "queue-add",
                ...(!active && {
                  ack: { reason: "lead-unavailable", controlOutcome: "not-dispatched" },
                }),
              });
            } else if (receiver) {
              expect(offered).toHaveLength(active ? 1 : 0);
              if (active) expect(JSON.stringify(offered)).toContain(text);
            } else if (active) {
              await expect
                .poll(nativeUserInputs)
                .toEqual([...original, expect.stringContaining(text)]);
            } else {
              expect(nativeUserInputs()).toEqual(original);
            }
          } finally {
            trace.restore();
            lookup?.mockRestore();
            marking?.mockRestore();
            observeNative?.mockRestore();
          }
        } finally {
          clock.mockRestore();
        }
      },
    );

    function dshTestClient() {
      const discovery = JSON.parse(
        readFileSync(
          join(environment.HOME!, ".agentkib", "dsh-bridge", "discovery-v1.json"),
          "utf8",
        ),
      );
      const post = (route: string, body: object) =>
        postDshBridge(discovery.socketPath, route, body);
      const services = {
        sessionController: true,
        sessionQuery: true,
        approvals: true,
        questions: true,
      };
      const register = async (runtimeId = randomUUID(), options?: Partial<DshBridgeServices>) => {
        const { token } = await post(DSH_BRIDGE_PATHS.register, {
          key: discovery.key,
          protocol: DSH_BRIDGE_PROTOCOL,
          pluginVersion: DSH_BRIDGE_PLUGIN_VERSION,
          dshVersion: "0.2.3-alpha.3",
          runtimeId,
          pid: process.pid,
          services: { ...services, ...options },
        });
        return token as string;
      };
      const report = (
        token: string,
        sessionId: string,
        now: number,
        running: boolean,
        live = true,
        turn = running ? 1 : null,
      ) =>
        post(DSH_BRIDGE_PATHS.report, {
          token,
          sessions: [
            {
              sessionId,
              cwd: workspace,
              title: "DSH conversation",
              updatedAt: now,
              running,
              live,
              blank: false,
              parentSessionId: null,
              origin: null,
            },
          ],
          states: [
            {
              sessionId,
              live,
              status: running ? "running" : "idle",
              turn,
              cursor: -1,
              queue: [],
              streamText: "",
              streamTruncated: false,
              pending: 0,
            },
          ],
        });
      return { socketPath: discovery.socketPath as string, post, register, report, services };
    }

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "valid",
        "expired",
        "reconnected",
        "paused before poll",
        "paused after packing",
        "question restored",
        "approval stays personal",
      ] as const)(
      "binds a DSH Worker decision to its original interaction and caller ($0)",
      async (mode) => {
        const { sessionId, nativeId } = await terminalSession();
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const terminal = await connectTerminal(sessionId, nativeId);
          const leadTools = () =>
            terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          await leadTools();
          const { worker, target, token, post } = await registerDshWorker(start, true);
          await terminal.local("lead-designate", {
            scope: { answers: true, approvals: ["command"] },
          });
          expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId, paused: false },
          });
          const request = randomUUID();
          const custom = "Use the release title";
          const question = {
            id: request,
            kind: "question",
            createdAt: start,
            sessionId: target,
            questions: [
              {
                id: "title",
                question: "Which title?",
                header: null,
                detail: null,
                multiSelect: false,
                options: [{ label: "Keep the draft", description: null }],
                intent: null,
              },
            ],
          };
          const approval = {
            id: request,
            kind: "approval",
            createdAt: start,
            sessionId: target,
            toolName: "Bash",
            callId: null,
            reason: null,
            displayReason: null,
            arguments: JSON.stringify({ command: "pwd" }),
          };
          const report = (interactions: readonly object[]) =>
            post(DSH_BRIDGE_PATHS.report, { token, interactions });
          const personal = mode === "approval stays personal";
          await report([personal ? approval : question]);
          expect(await live(worker)).toMatchObject(
            personal
              ? { approvals: [{ requestId: request }] }
              : { questions: [{ requestId: request }] },
          );
          const entered = Promise.withResolvers<void>();
          const control = DshBridge.prototype.delegatedRequest;
          const native = vi
            .spyOn(DshBridge.prototype, "delegatedRequest")
            .mockImplementation(function (this: DshBridge, ...args) {
              const pending = control.apply(this, args);
              if (args[0].sessionId === worker && args[0].operation === "answer") entered.resolve();
              return pending;
            });
          let orchestration: OrchestrationService | undefined;
          if (mode === "paused after packing") {
            const overview = OrchestrationService.prototype.overview;
            const capture = vi
              .spyOn(OrchestrationService.prototype, "overview")
              .mockImplementation(function (this: OrchestrationService, ...args) {
                if (args[0] === sessionId) orchestration = this;
                return overview.apply(this, args);
              });
            try {
              await terminal.local("lead-status");
            } finally {
              capture.mockRestore();
            }
            expect(orchestration).toBeInstanceOf(OrchestrationService);
          }
          const pending = terminal.postRaw(
            "/v1/lead-call",
            personal
              ? {
                  name: "worker_approve",
                  input: { worker: "worker-1", approval: request, decision: "accept" },
                }
              : {
                  name: "worker_answer",
                  input: { worker: "worker-1", question: request, answers: { title: custom } },
                },
          );
          if (personal) {
            const rejected = await pending;
            expect(rejected.status).toBe(200);
            expect(JSON.parse(rejected.body.text)).toMatchObject({
              accepted: false,
              reason: "approval-not-delegated",
            });
            expect(
              native.mock.calls.filter(
                ([input]) => input.sessionId === worker && input.operation === "approve",
              ),
            ).toEqual([]);
            return;
          }
          await expect(
            Promise.race([entered.promise.then(() => "prepared"), pending]),
          ).resolves.toBe("prepared");
          const row = () =>
            withManagedLedgerReader(data, (db) =>
              db
                .prepare("SELECT request_id,phase FROM managed_commands WHERE session_id=?")
                .get(worker),
            );
          const original = row();
          expect(original).toMatchObject({ request_id: expect.any(String), phase: "prepared" });

          if (mode === "valid" || mode === "expired") {
            clock.mockReturnValue(start + (mode === "valid" ? 35_000 : 35_001));
            expect(await terminal.local("bridge-status")).toMatchObject({
              connected: mode === "valid",
            });
          } else if (mode === "reconnected") {
            await terminal.reconnect();
            await leadTools();
          } else if (mode === "paused before poll") {
            await terminal.local("lead-pause");
            expect((await terminal.local("lead-status")).lead).toMatchObject({ paused: true });
          } else if (mode === "question restored") {
            await report([]);
            expect(await live(worker)).toMatchObject({ questions: [] });
            await report([question]);
            expect(await live(worker)).toMatchObject({ questions: [{ requestId: request }] });
          }
          const stringify = JSON.stringify;
          let phaseAtPause: unknown;
          let paused = false;
          const latePause =
            mode === "paused after packing" &&
            vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
              const body = Reflect.apply(stringify, JSON, [value, ...args]);
              const commands = (
                value as { commands?: Array<{ type: string; interactionId?: string }> } | null
              )?.commands;
              if (
                commands?.some((item) => item.type === "answer" && item.interactionId === request)
              ) {
                phaseAtPause = row()?.phase;
                paused = orchestration!.pause(sessionId).paused;
              }
              return body;
            });
          const poll = await post(DSH_BRIDGE_PATHS.poll, { token }).finally(() => {
            if (latePause) latePause.mockRestore();
          });
          if (latePause) {
            expect(phaseAtPause).toBe("dispatched");
            expect(paused).toBe(true);
          }
          const answers = poll.commands.filter((command) => command.type === "answer");
          const accepted = mode === "valid";
          expect.soft(answers).toEqual(
            accepted
              ? [
                  expect.objectContaining({
                    interactionId: request,
                    value: { answers: [{ id: "title", selected: [], custom }] },
                  }),
                ]
              : [],
          );
          for (const { commandId } of answers)
            await post(DSH_BRIDGE_PATHS.result, {
              token,
              commandId,
              ok: true,
              value: { found: true, settled: true },
            });
          const result = await pending;
          expect(result.status).toBe(200);
          const parsed = JSON.parse(result.body.text);
          const reason = mode.startsWith("paused")
            ? "delegation-paused"
            : mode === "question restored"
              ? "interaction-handled-elsewhere"
              : "lead-unavailable";
          expect.soft(parsed).toMatchObject({
            requestId: original?.request_id,
            accepted,
            controlOutcome: accepted ? "accepted" : "not-dispatched",
            ...(!accepted && { reason }),
          });
          expect(row()).toEqual({ request_id: original?.request_id, phase: "resolved" });
          expect(
            readControlReceipt(data, {
              requestId: parsed.requestId,
              deviceId: "agentkib-local-owner",
            }),
          ).toMatchObject({
            sessionId: worker,
            operation: "answer",
            status: accepted ? "accepted" : "not-dispatched",
          });
        } finally {
          clock.mockRestore();
        }
      },
    );

    async function registerDshWorker(
      start: number,
      running: boolean,
      idlePrompt = false,
      leadTools = false,
      turnScopedCancel = false,
    ) {
      const { post, register, report } = dshTestClient();
      const token = await register(undefined, {
        ...(idlePrompt && { idlePrompt: true }),
        ...(leadTools && { leadTools: true }),
        ...(turnScopedCancel && { turnScopedCancel: true }),
      });
      const target = "native-dsh-worker";
      await report(token, target, start, running);
      const store = new BackendStore(join(data, "agentkib.db"));
      const worker = store.sessions.id("deepseek-harness", target);
      store.close();
      if (!worker) throw new Error("Missing DSH Worker session");
      return { worker, target, token, post };
    }

    function observeDshWorkerCall(worker: string, operation: "steer" | "send" | "stop") {
      const entered = Promise.withResolvers<DshBridge>();
      const request = DshBridge.prototype.delegatedRequest;
      const observer = vi
        .spyOn(DshBridge.prototype, "delegatedRequest")
        .mockImplementation(function (this: DshBridge, ...args) {
          const result = request.apply(this, args);
          if (args[0].sessionId === worker && args[0].operation === operation)
            entered.resolve(this);
          return result;
        });
      const originalRequestId = () => {
        const requests = withManagedLedgerReader(data, (database) =>
          database
            .prepare("SELECT request_id AS id,phase FROM managed_commands WHERE session_id=?")
            .all(worker),
        );
        expect(requests).toEqual([{ id: expect.any(String), phase: "prepared" }]);
        return String(requests![0]!.id);
      };
      return { entered: entered.promise, originalRequestId, close: () => observer.mockRestore() };
    }

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "valid at offer",
        "expires at handoff",
        "turn replaced before offer",
        "expires after handoff",
      ] as const)("checks a delegated DSH stop at the command batch handoff (%s)", async (mode) => {
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        const a = await terminalSession();
        const source = await connectTerminal(a.sessionId, a.nativeId);
        await source.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        clock.mockReturnValue(start + 100);
        const { worker, target, token, post } = await registerDshWorker(
          Date.now(),
          true,
          false,
          true,
          true,
        );
        expect(await source.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
          lead: { paused: false },
        });
        expect(await live(worker)).toMatchObject({ turnId: "dsh-turn-1" });
        const observation = observeDshWorkerCall(worker, "stop");
        const commit = afterDispatchCommit(() => {
          if (mode === "expires at handoff") clock.mockReturnValue(start + 35_101);
        });
        try {
          const stop = source.postRaw("/v1/lead-call", {
            name: "worker_stop",
            input: { worker: "worker-1" },
          });
          const bridge = await Promise.race([
            observation.entered,
            stop.then((reply) => {
              throw new Error(`Stop finished before target selection: ${JSON.stringify(reply)}`);
            }),
          ]);
          const requestId = observation.originalRequestId();
          if (mode === "turn replaced before offer") {
            await dshTestClient().report(token, target, Date.now(), false);
            await dshTestClient().report(token, target, Date.now(), true);
            expect(await live(worker)).toMatchObject({ turnId: "dsh-turn-1" });
          }
          const offers = async () => {
            bridge.leadChanged();
            return (await post(DSH_BRIDGE_PATHS.poll, { token })).commands.filter(
              (command) => command.type === "cancel-turn",
            );
          };
          const commands = await offers();
          const accepted = mode === "valid at offer" || mode === "expires after handoff";
          expect
            .soft(commands)
            .toEqual(accepted ? [expect.objectContaining({ sessionId: target, turn: 1 })] : []);
          if (mode === "expires after handoff") clock.mockReturnValue(start + 35_101);
          for (const command of commands)
            await post(DSH_BRIDGE_PATHS.result, {
              token,
              commandId: command.commandId,
              ok: true,
              value: { sessionId: target, turn: 1, accepted: true },
            });
          expect.soft(JSON.parse((await stop).body.text)).toMatchObject({
            requestId,
            accepted,
            controlOutcome: accepted ? "accepted" : "not-dispatched",
          });
          expect(
            readControlReceipt(data, { requestId, deviceId: "agentkib-local-owner" }),
          ).toMatchObject({
            operation: "stop",
            sessionId: worker,
            status: accepted ? "accepted" : "not-dispatched",
          });
          expect(commit.commits()).toBe(mode === "turn replaced before offer" ? 0 : 1);
          expect(await offers()).toEqual([]);
        } finally {
          observation.close();
          commit.restore();
        }
      } finally {
        clock.mockRestore();
      }
    });

    it
      .skipIf(process.platform !== "darwin")
      .each(["same turn", "ended", "next turn", "observed restart", "ends after handoff"] as const)(
      "binds a DSH Worker steer to the originally selected running turn (%s)",
      async (change) => {
        const { sessionId, nativeId } = await terminalSession();
        const terminal = await connectTerminal(sessionId, nativeId);
        await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        const { worker, target, token, post } = await registerDshWorker(
          Date.now(),
          true,
          false,
          true,
        );
        expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
          lead: { paused: false },
        });
        const original = await live(worker);
        expect(original).toMatchObject({
          status: "running",
          turnId: "dsh-turn-1",
          steerEnabled: true,
        });
        const observation = observeDshWorkerCall(worker, "steer");
        const text = "Continue checking the original turn";
        const pending = terminal.postRaw("/v1/lead-call", {
          name: "worker_send",
          input: { worker: "worker-1", mode: "steer", text },
        });
        const client = dshTestClient();
        const report = (turn: number | null) =>
          client.report(token, target, Date.now(), !!turn, true, turn);
        try {
          const bridge = await Promise.race([
            observation.entered,
            pending.then(() => {
              throw new Error("Worker finished before target selection");
            }),
          ]);
          const requestId = observation.originalRequestId();
          const offers = async () => {
            bridge.leadChanged();
            const response = await post(DSH_BRIDGE_PATHS.poll, { token });
            return response.commands.filter(
              (command) =>
                command.type === "prompt" &&
                command.mode === "steer" &&
                command.sessionId === target &&
                command.requestId === requestId &&
                command.content?.[0]?.text === text,
            );
          };
          const expected = change === "same turn" || change === "ends after handoff";
          if (!expected) {
            await report(null);
            expect((await live(worker)).turnId).toBeNull();
          }
          if (change === "next turn") await report(2);
          if (change === "observed restart") await report(1);
          expect((await live(worker)).connectionGeneration).toBe(original.connectionGeneration);

          const delivered = await offers();
          expect(delivered).toHaveLength(Number(expected));
          if (change === "ends after handoff") await report(null);
          if (delivered.length)
            await post(DSH_BRIDGE_PATHS.result, {
              token,
              commandId: delivered[0]!.commandId,
              ok: true,
              value: { ok: true },
            });
          expect(JSON.parse((await pending).body.text)).toMatchObject({
            requestId,
            accepted: expected,
            controlOutcome: expected ? "accepted" : "not-dispatched",
          });
          expect(await offers()).toHaveLength(0);
        } finally {
          observation.close();
        }
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each(["free", "held", "observed release", "held after handoff"] as const)(
      "keeps cold DSH Worker delivery on the original writer observation (%s)",
      async (change) => {
        const { sessionId, nativeId } = await terminalSession();
        const terminal = await connectTerminal(sessionId, nativeId);
        await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        const { worker, target, token, post } = await registerDshWorker(
          Date.now(),
          false,
          false,
          true,
        );
        const home = join(environment.HOME!, ".dsh");
        const slug = workspace.replace(/[/\\:]+/g, "-").replace(/^-+/, "");
        const directory = join(home, "sessions", `--${slug}--`, target);
        mkdirSync(directory, { recursive: true });
        expect(probeDshWriter(target, workspace, home)).toBe("free");
        expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
          lead: { paused: false },
        });
        await dshTestClient().report(token, target, Date.now(), false, false);
        const observation = observeDshWorkerCall(worker, "send");
        const text = "Check the workspace on the selected session";
        const pending = terminal.postRaw("/v1/lead-call", {
          name: "worker_send",
          input: { worker: "worker-1", text },
        });
        let release: (() => void) | undefined;
        try {
          const bridge = await Promise.race([
            observation.entered,
            pending.then(() => {
              throw new Error("Worker finished before target selection");
            }),
          ]);
          const requestId = observation.originalRequestId();
          const observeHeld = () => {
            release = acquirePortableFileLease(join(directory, "session.lock"));
            expect(probeDshWriter(target, workspace, home)).toBe("held");
            expect(bridge.projectAgentRoles(worker).worker).toBe("dsh-session-in-use");
          };
          const offers = async () => {
            bridge.leadChanged();
            const response = await post(DSH_BRIDGE_PATHS.poll, { token });
            return response.commands.filter(
              (command) =>
                command.type === "prompt" &&
                command.sessionId === target &&
                command.requestId === requestId &&
                command.content?.[0]?.text === text,
            );
          };
          if (change === "held" || change === "observed release") observeHeld();
          if (change === "observed release") {
            release?.();
            release = undefined;
            expect(probeDshWriter(target, workspace, home)).toBe("free");
          }
          const expected = change === "free" || change === "held after handoff";
          const delivered = await offers();
          expect(delivered).toHaveLength(Number(expected));
          if (change === "held after handoff") observeHeld();
          if (delivered.length)
            await post(DSH_BRIDGE_PATHS.result, {
              token,
              commandId: delivered[0]!.commandId,
              ok: true,
              value: { ok: true },
            });
          expect(JSON.parse((await pending).body.text)).toMatchObject({
            requestId,
            accepted: expected,
            controlOutcome: expected ? "accepted" : "not-dispatched",
          });
          expect(await offers()).toHaveLength(0);
        } finally {
          release?.();
          observation.close();
        }
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "stable",
        "unrelated session",
        "35-second boundary",
        "35-second expiry",
        "45-second presence boundary",
        "45-second presence expiry",
        "timely heartbeat",
        "late heartbeat",
        "late heartbeat after visible offline",
        "documented source expiry while display stays online",
        "documented offline without renewal",
        "documented offline then renewal",
        "rollback while continuously eligible",
        "session unloaded",
        "session reloaded",
        "different controller",
        "original controller restored",
        "ambiguity resolved",
        "runtime replaced",
        "lead tools restored",
      ] as const)(
      "preserves the original DSH caller through Worker supervision ($0)",
      async (change) => {
        writeFileSync(join(data, "preferences.json"), '{"session_index_enabled":true}');
        const worker = await create();
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const { socketPath, post, register, report, services } = dshTestClient();
        const native = "dsh-project-agent";
        const runtimeId = randomUUID();
        const capabilities = { ...services, leadTools: true };
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const workerLive = ClaudeSessionProvider.prototype.workerLive;
        const wait = vi
          .spyOn(ClaudeSessionProvider.prototype, "workerLive")
          .mockImplementation(async function (this: ClaudeSessionProvider, ...args) {
            if (args[0] === worker && args[1] === "send") {
              entered.resolve();
              await release.promise;
            }
            return workerLive.apply(this, args);
          });
        const control = vi.spyOn(ClaudeSessionProvider.prototype, "native");
        const controls = () =>
          control.mock.calls.filter(
            ([request]) => request.sessionId === worker && request.operation === "send",
          );
        try {
          const first = await register(runtimeId, capabilities);
          const setLive = (token: string, live: boolean, sessionId = native) =>
            report(token, sessionId, start, live, live);
          await setLive(first, true);
          const store = new BackendStore(join(data, "agentkib.db"));
          const lead = store.sessions.id("deepseek-harness", native);
          store.close();
          if (!lead) throw new Error("Missing indexed DSH Lead");
          const local = (operation: string, input: object = {}) =>
            rpc("claude.managed", {
              operation,
              sessionId: lead,
              deviceId: "agentkib-local-owner",
              ...input,
            });
          expect(await local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId: lead, paused: false },
          });
          const readDispatches = () =>
            withManagedLedgerReader(data, (db) => {
              const exists = db
                .prepare(
                  "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_dispatches'",
                )
                .get();
              if (!exists) return [];
              return db
                .prepare("SELECT request_id,status,reason FROM worker_dispatches WHERE worker_id=?")
                .all(worker);
            }) ?? [];
          const issue = async (text: string) => {
            const reply = await callLeadTool(
              { socketPath, token: first },
              DSH_BRIDGE_PATHS.leadCall,
              {
                sessionId: native,
                name: "worker_send",
                input: { worker: "worker-1", text },
              },
            ).catch((error: unknown) => {
              if (!(error instanceof Error)) throw error;
              return error.message;
            });
            return JSON.parse(reply);
          };
          const before = nativeUserInputs();
          expect(readDispatches()).toEqual([]);
          const text = "DSH delegation started before the controller changes";
          const action = issue(text);
          await expect(
            Promise.race([entered.promise.then(() => "supervision"), action]),
          ).resolves.toBe("supervision");
          expect(readDispatches()).toEqual([]);
          expect(controls()).toHaveLength(0);
          const heartbeat = () =>
            post(DSH_BRIDGE_PATHS.report, { token: first, services: capabilities });
          const online = async () => (await local("dsh-bridge-status")).runtimes.length;
          switch (change) {
            case "35-second boundary":
            case "35-second expiry":
              clock.mockReturnValue(start + (change === "35-second boundary" ? 35_000 : 35_001));
              expect(await online()).toBe(1);
              break;
            case "45-second presence boundary":
            case "45-second presence expiry":
              clock.mockReturnValue(
                start + (change === "45-second presence boundary" ? 45_000 : 45_001),
              );
              expect(await online()).toBe(change === "45-second presence boundary" ? 1 : 0);
              break;
            case "timely heartbeat":
              clock.mockReturnValue(start + 29_000);
              await heartbeat();
              clock.mockReturnValue(start + 46_000);
              break;
            case "late heartbeat":
              clock.mockReturnValue(start + 35_001);
              await heartbeat();
              break;
            case "late heartbeat after visible offline":
              clock.mockReturnValue(start + 45_001);
              expect(await online()).toBe(0);
              await heartbeat();
              expect(await online()).toBe(1);
              break;
            case "documented source expiry while display stays online":
              clock.mockReturnValue(start + 35_001);
              expect(await online()).toBe(1);
              clock.mockReturnValue(start + 34_990);
              break;
            case "documented offline without renewal":
            case "documented offline then renewal":
              clock.mockReturnValue(start + 45_001);
              expect(await online()).toBe(0);
              await expect(
                post(DSH_BRIDGE_PATHS.leadCall, {
                  token: first,
                  sessionId: native,
                  name: "worker_list",
                  input: {},
                }),
              ).rejects.toMatchObject({ status: 403, code: "not-a-project-agent" });
              clock.mockReturnValue(start + 34_990);
              if (change === "documented offline then renewal") await heartbeat();
              break;
            case "rollback while continuously eligible":
              clock.mockReturnValue(start + 34_999);
              expect(await online()).toBe(1);
              clock.mockReturnValue(start + 34_990);
              break;
            case "session unloaded":
              await setLive(first, false);
              break;
            case "session reloaded":
              await setLive(first, false);
              await setLive(first, true);
              break;
            case "different controller":
            case "original controller restored":
            case "ambiguity resolved":
            case "unrelated session": {
              if (change === "different controller" || change === "original controller restored")
                await setLive(first, false);
              const second = await register(undefined, capabilities);
              await setLive(second, true, change === "unrelated session" ? "unrelated" : native);
              if (change === "ambiguity resolved") {
                await expect(
                  post(DSH_BRIDGE_PATHS.leadCall, {
                    token: first,
                    sessionId: native,
                    name: "worker_list",
                    input: {},
                  }),
                ).rejects.toMatchObject({ status: 403, code: "not-a-project-agent" });
              }
              if (change === "ambiguity resolved" || change === "original controller restored")
                await setLive(second, false);
              if (change === "original controller restored") await setLive(first, true);
              break;
            }
            case "runtime replaced": {
              const replacement = await register(runtimeId, capabilities);
              await setLive(replacement, true);
              break;
            }
            case "lead tools restored":
              await post(DSH_BRIDGE_PATHS.report, {
                token: first,
                services: { ...capabilities, leadTools: false },
              });
              await heartbeat();
              break;
          }
          release.resolve();
          const result = await action;
          const accepted = [
            "stable",
            "unrelated session",
            "35-second boundary",
            "timely heartbeat",
            "rollback while continuously eligible",
          ].includes(change);
          expect
            .soft(result)
            .toMatchObject(
              accepted
                ? { accepted: true, controlOutcome: "accepted" }
                : { accepted: false, controlOutcome: "not-dispatched", reason: "lead-unavailable" },
            );
          expect.soft(controls()).toHaveLength(Number(accepted));
          if (accepted) {
            await expect.poll(nativeUserInputs).toEqual([...before, text]);
            expect(readDispatches()).toEqual([
              { request_id: result.requestId, status: "sent", reason: null },
            ]);
          } else {
            expect.soft(nativeUserInputs()).toEqual(before);
            expect.soft(readDispatches()).toEqual([]);
          }
          if (change === "late heartbeat") {
            const freshText = "Fresh DSH delegation after the previous source expires";
            const fresh = await issue(freshText);
            expect(fresh).toMatchObject({ accepted: true, controlOutcome: "accepted" });
            if (result.requestId) expect(fresh.requestId).not.toBe(result.requestId);
            await expect.poll(nativeUserInputs).toEqual([...before, freshText]);
            expect(controls()).toHaveLength(1);
            expect(readDispatches()).toEqual([
              { request_id: fresh.requestId, status: "sent", reason: null },
            ]);
          }
        } finally {
          release.resolve();
          wait.mockRestore();
          control.mockRestore();
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([
      { via: "send", age: 35_000 },
      { via: "send", age: 35_001 },
      { via: "send", age: "after commit" },
      { via: "send", age: "after packing" },
      { via: "queue", age: 35_000 },
      { via: "queue", age: "after commit" },
      { via: "queue", age: "after packing" },
      { via: "send", age: "without delegation pause" },
      { via: "send", age: "after delegation pause" },
      { via: "queue", age: "without delegation pause" },
      { via: "queue", age: "after delegation pause" },
      { via: "send", age: "delegation pause after packing" },
      { via: "queue", age: "delegation pause after packing" },
      { via: "send", age: "controller moved" },
      { via: "queue", age: "controller moved" },
      { via: "send", age: "controller returned" },
      { via: "queue", age: "controller returned" },
      { via: "send", age: "controller unloaded" },
      { via: "send", age: "controller moved after delivery" },
      { via: "send", age: "controller offline at packing" },
      { via: "queue", age: "controller offline at packing" },
    ] as const)(
      "preserves the upstream terminal refusal through DSH $via delivery at $age",
      async ({ via, age }) => {
        const queued = via === "queue";
        const offlineAfterPacking = age === "controller offline at packing";
        const changesTarget =
          age === "controller moved" ||
          age === "controller returned" ||
          age === "controller unloaded" ||
          age === "controller moved after delivery" ||
          offlineAfterPacking;
        const pauseBeforePoll = age === "after delegation pause";
        const pauseAfterPacking = age === "delegation pause after packing";
        const paused = pauseBeforePoll || pauseAfterPacking;
        const pauseControl = paused || age === "without delegation pause";
        const checksOriginalReceipt = pauseControl || changesTarget;
        const refusal = paused
          ? "delegation-paused"
          : changesTarget
            ? "worker-state-unavailable"
            : "lead-unavailable";
        const { sessionId, nativeId } = await terminalSession();
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          const terminal = await connectTerminal(sessionId, nativeId);
          await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          const { worker, target, token, post } = await registerDshWorker(start, queued);
          const originalController = (await live(worker)).connectionGeneration;
          if (queued)
            expect(await live(worker)).toMatchObject({ status: "running", queueEnabled: true });
          expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId, paused: false },
          });
          let orchestration: OrchestrationService | undefined;
          if (pauseAfterPacking) {
            const overview = OrchestrationService.prototype.overview;
            const capture = vi
              .spyOn(OrchestrationService.prototype, "overview")
              .mockImplementation(function (this: OrchestrationService, ...args) {
                if (args[0] === sessionId) orchestration = this;
                return overview.apply(this, args);
              });
            try {
              expect((await terminal.local("lead-status")).lead).toMatchObject({ paused: false });
            } finally {
              capture.mockRestore();
            }
            expect(orchestration).toBeInstanceOf(OrchestrationService);
          }
          const entered = Promise.withResolvers<DshBridge>();
          const original = DshBridge.prototype.delegatedRequest;
          const native = vi
            .spyOn(DshBridge.prototype, "delegatedRequest")
            .mockImplementation(function (this: DshBridge, ...args) {
              const pending = original.apply(this, args);
              if (
                args[0].sessionId === worker &&
                args[0].operation === (queued ? "queue-add" : "send")
              )
                entered.resolve(this);
              return pending;
            });
          const text = "Deliver this DSH prompt only for a live Lead";
          const pending = terminal.postRaw("/v1/lead-call", {
            name: "worker_send",
            input: { worker: "worker-1", text, ...(queued && { mode: "queue" }) },
          });
          await expect(
            Promise.race([entered.promise.then(() => "DSH"), pending.then(() => "early reply")]),
          ).resolves.toBe("DSH");
          const bridge = await entered.promise;
          const active =
            age === 35_000 ||
            age === "without delegation pause" ||
            age === "controller moved after delivery";
          const client = dshTestClient();
          const moveTarget = async () => {
            await client.report(token, target, start, false, false);
            if (age === "controller unloaded") return;
            const runtimeId = randomUUID();
            const other = await client.register(runtimeId, { leadTools: true });
            await client.report(other, target, start, queued, true);
            expect((await live(worker)).connectionGeneration).toBe(runtimeId);
            if (age === "controller returned") {
              await client.report(other, target, start, false, false);
              await client.report(token, target, start, queued, true);
              expect((await live(worker)).connectionGeneration).toBe(originalController);
            }
            const otherPoll = await post(DSH_BRIDGE_PATHS.poll, { token: other });
            expect(otherPoll.commands.filter((item) => item.type === "prompt")).toEqual([]);
          };
          let originalRequestId: string | undefined;
          if (checksOriginalReceipt) {
            const prepared = withManagedLedgerReader(data, (db) =>
              db
                .prepare("SELECT request_id,phase FROM managed_commands WHERE session_id=?")
                .all(worker),
            );
            expect(prepared).toEqual([{ request_id: expect.any(String), phase: "prepared" }]);
            originalRequestId = String(prepared![0].request_id);
            if (pauseBeforePoll) {
              await terminal.local("lead-pause");
              expect((await terminal.local("lead-status")).lead).toMatchObject({
                paused: true,
                reason: "user-paused",
              });
              const next = await terminal.postRaw("/v1/lead-call", {
                name: "worker_send",
                input: { worker: "worker-1", text: "New task while delegation is paused" },
              });
              expect(next.status).toBe(200);
              expect(JSON.parse(next.body.text)).toMatchObject({
                accepted: false,
                reason: "delegation-paused",
              });
              expect(
                native.mock.calls.filter(
                  ([input]) =>
                    input.sessionId === worker &&
                    input.operation === (queued ? "queue-add" : "send"),
                ),
              ).toHaveLength(1);
            }
          }
          if (changesTarget && age !== "controller moved after delivery" && !offlineAfterPacking)
            await moveTarget();
          const trace =
            age === "after commit" ||
            (queued && age === 35_000) ||
            pauseAfterPacking ||
            offlineAfterPacking
              ? afterDispatchCommit(() => {
                  if (!pauseAfterPacking && !offlineAfterPacking)
                    clock.mockReturnValue(start + (active ? 35_000 : 35_001));
                })
              : undefined;
          const stringify = JSON.stringify;
          let packed = 0;
          let commitsAtPacking: number | undefined;
          let phaseAtPacking: unknown;
          let pauseAtPacking: ReturnType<OrchestrationService["pause"]> | undefined;
          const packing =
            (age === "after packing" || pauseAfterPacking || offlineAfterPacking) &&
            vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
              const body = Reflect.apply(stringify, JSON, [value, ...args]);
              const commands = (value as { commands?: unknown[] } | null)?.commands;
              if (Array.isArray(commands) && commands.length && body?.includes(text)) {
                packed++;
                if (pauseAfterPacking || offlineAfterPacking) {
                  commitsAtPacking = trace?.commits();
                  phaseAtPacking = withManagedLedgerReader(
                    data,
                    (db) =>
                      db
                        .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
                        .get(originalRequestId!)?.phase,
                  );
                  if (pauseAfterPacking) {
                    if (!orchestration) throw new Error("Missing Project Agent runtime");
                    pauseAtPacking = orchestration.pause(sessionId);
                  } else {
                    clock.mockReturnValue(start + 45_001);
                    expect(
                      bridge.management({
                        operation: "dsh-bridge-status",
                        deviceId: "agentkib-local-owner",
                      }).runtimes,
                    ).toEqual([]);
                    clock.mockReturnValue(start + 100);
                  }
                } else {
                  clock.mockReturnValue(start + 35_001);
                }
              }
              return body;
            });
          if (!queued && typeof age === "number") {
            clock.mockReturnValue(start + age);
            expect(await terminal.local("bridge-status")).toMatchObject({ connected: active });
            if (!active) clock.mockReturnValue(start + 34_990);
          }
          const poll = await post(DSH_BRIDGE_PATHS.poll, { token }).finally(() => {
            trace?.restore();
            if (packing) packing.mockRestore();
          });
          if (trace && !pauseAfterPacking && !offlineAfterPacking) expect(trace.commits()).toBe(1);
          if (packing) expect(packed).toBe(1);
          if (pauseAfterPacking || offlineAfterPacking) {
            expect(commitsAtPacking).toBe(1);
            expect(phaseAtPacking).toBe("dispatched");
          }
          if (pauseAfterPacking)
            expect(pauseAtPacking).toMatchObject({ paused: true, reason: "user-paused" });
          const prompts = changesTarget
            ? poll.commands.filter((item) => item.type === "prompt" && item.sessionId === target)
            : poll.commands;
          expect.soft(prompts).toHaveLength(active ? 1 : 0);
          if (age === "controller moved after delivery") await moveTarget();
          if (prompts.length) {
            expect(prompts[0]).toMatchObject({
              type: "prompt",
              sessionId: target,
              ...(queued && { mode: "queue" }),
              content: [expect.objectContaining({ type: "text", text })],
            });
            await post(DSH_BRIDGE_PATHS.result, {
              token,
              commandId: prompts[0].commandId,
              ok: true,
              value: { ok: true },
            });
          }
          const result = await pending;
          expect(result.status).toBe(200);
          const reply = JSON.parse(result.body.text);
          if (queued || checksOriginalReceipt)
            expect(await terminal.local("bridge-status")).toMatchObject({
              connected: checksOriginalReceipt || active,
            });
          if (checksOriginalReceipt) {
            expect(reply.requestId).toBe(originalRequestId);
            const resolved = withManagedLedgerReader(data, (db) =>
              db
                .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
                .get(originalRequestId!),
            );
            expect(resolved).toEqual({ phase: "resolved" });
          }
          if (paused)
            expect((await terminal.local("lead-status")).lead).toMatchObject({
              paused: true,
              reason: "user-paused",
            });
          if (prompts.length) expect(prompts[0].requestId).toBe(reply.requestId);
          const receipt = readControlReceipt(data, {
            requestId: reply.requestId,
            deviceId: "agentkib-local-owner",
          });
          expect.soft(reply).toMatchObject({
            accepted: active,
            controlOutcome: active ? "accepted" : "not-dispatched",
            ...(!active && { reason: refusal }),
          });
          const card = withManagedLedgerReader(data, (db) =>
            db
              .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
              .get(reply.requestId),
          );
          expect(card).toMatchObject(
            active
              ? { status: queued ? "queued" : "sent", reason: null }
              : {
                  status: "not-dispatched",
                  reason: refusal,
                },
          );
          expect(receipt).toMatchObject({
            sessionId: worker,
            ...(queued && { operation: "queue-add" }),
            status: active ? "accepted" : "not-dispatched",
            ...(!active && {
              ack: { reason: refusal, controlOutcome: "not-dispatched" },
            }),
          });
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([false, true])(
      "rechecks surviving DSH commands after rebuilding the batch (pause survivor=%s)",
      async (pauseSurvivor) => {
        const { post, register, report, services } = dshTestClient();
        const token = await register(undefined, { leadTools: true });
        const targets = ["batch-worker-one", "batch-worker-two"];
        for (const target of targets) await report(token, target, Date.now(), false);
        const indexed = new BackendStore(join(data, "agentkib.db"));
        const workers = targets.map((target) => indexed.sessions.id("deepseek-harness", target));
        indexed.close();
        const leads = [];
        for (const target of targets) {
          const { nativeId } = await terminalSession();
          const store = new BackendStore(join(data, "agentkib.db"));
          const sessionId = store.sessions.id("claude-code", nativeId);
          store.close();
          if (!sessionId) throw new Error("Missing indexed Claude Lead for " + target);
          leads.push({ sessionId, nativeId });
        }
        const instances = new Map<string, OrchestrationService>();
        const overview = OrchestrationService.prototype.overview;
        const capture = vi
          .spyOn(OrchestrationService.prototype, "overview")
          .mockImplementation(function (this: OrchestrationService, ...args) {
            instances.set(args[0], this);
            return overview.apply(this, args);
          });
        const terminals: Array<Awaited<ReturnType<typeof connectTerminal>>> = [];
        try {
          for (const [index, { sessionId, nativeId }] of leads.entries()) {
            const terminal = await connectTerminal(sessionId, nativeId);
            await terminal.post("/v1/commands", {
              afterCommandId: null,
              waitMs: 0,
              leadTools: true,
            });
            expect(
              await terminal.local("lead-assign-workers", { workers: [workers[index]] }),
            ).toMatchObject({
              lead: { sessionId, paused: false },
            });
            expect((await terminal.local("lead-status")).lead).toMatchObject({ paused: false });
            terminals.push(terminal);
          }
        } finally {
          capture.mockRestore();
        }
        const text = targets.map((target) => "Deliver only while authorized for " + target);
        const requests: Array<Promise<Awaited<ReturnType<(typeof terminals)[number]["postRaw"]>>>> =
          [];
        const row = (index: number) =>
          withManagedLedgerReader(data, (db) =>
            db
              .prepare("SELECT request_id,phase FROM managed_commands WHERE session_id=?")
              .get(workers[index]!),
          );
        for (const [index, terminal] of terminals.entries()) {
          requests.push(
            terminal.postRaw("/v1/lead-call", {
              name: "worker_send",
              input: { worker: "worker-1", text: text[index] },
            }),
          );
          await expect
            .poll(() => row(index))
            .toMatchObject({ phase: "prepared", request_id: expect.any(String) });
        }
        const ids = workers.map((_, index) => row(index)?.request_id);

        const batches: unknown[][] = [];
        const stringify = JSON.stringify;
        const track = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
          const body = Reflect.apply(stringify, JSON, [value, ...args]);
          const commands = (value as { commands?: Array<{ requestId?: string }> } | null)?.commands;
          const included = commands?.filter(({ requestId }) => ids.includes(requestId)) ?? [];
          if (!included.length) return body;
          batches.push(included.map(({ requestId }) => requestId));
          const index = batches.length - 1;
          if (index === 0 || (index === 1 && pauseSurvivor)) {
            expect(row(index)).toMatchObject({ request_id: ids[index], phase: "dispatched" });
            const lead = leads[index]!.sessionId;
            const runtime = instances.get(lead);
            if (!runtime) throw new Error("Missing captured Project Agent");
            expect(runtime.pause(lead)).toMatchObject({ paused: true, reason: "user-paused" });
          }
          return body;
        });
        const poll = await post(DSH_BRIDGE_PATHS.poll, { token }).finally(() =>
          track.mockRestore(),
        );
        expect(batches).toEqual([ids, [ids[1]]]);
        const commands = poll.commands.filter((command) => command.type === "prompt");
        expect.soft(commands).toEqual(
          pauseSurvivor
            ? []
            : [
                expect.objectContaining({
                  sessionId: targets[1],
                  requestId: ids[1],
                  content: [{ type: "text", text: text[1] }],
                }),
              ],
        );
        for (const command of commands)
          await post(DSH_BRIDGE_PATHS.result, {
            token,
            commandId: command.commandId,
            ok: true,
            value: { ok: true },
          });
        for (const [index, pending] of requests.entries()) {
          const result = JSON.parse((await pending).body.text);
          const accepted = index === 1 && !pauseSurvivor;
          expect(result).toMatchObject({
            requestId: ids[index],
            accepted,
            controlOutcome: accepted ? "accepted" : "not-dispatched",
            ...(!accepted && { reason: "delegation-paused" }),
          });
          expect(row(index)).toMatchObject({ request_id: ids[index], phase: "resolved" });
        }
        await post(DSH_BRIDGE_PATHS.report, { token, services: { ...services, leadTools: false } });
        await post(DSH_BRIDGE_PATHS.report, { token, services: { ...services, leadTools: true } });
        const repeat = await post(DSH_BRIDGE_PATHS.poll, { token });
        expect(repeat.commands.filter((command) => command.type === "prompt")).toEqual([]);
      },
    );

    it.skipIf(process.platform !== "darwin").each([35_000, 35_001] as const)(
      "checks the originating terminal after DSH host queue lookups at %s",
      async (age) => {
        const { sessionId, nativeId } = await terminalSession();
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const text = "DSH host queue entry from the original Lead terminal";
        try {
          const terminal = await connectTerminal(sessionId, nativeId);
          await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
          const { worker } = await registerDshWorker(start, true, true);
          expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId, paused: false },
          });
          expect(await live(worker)).toMatchObject({ status: "running", queueEnabled: true });
          const get = StatementSync.prototype.get;
          const checkedIds: unknown[] = [];
          const lookup = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
            this: StatementSync,
            ...args: Parameters<StatementSync["get"]>
          ) {
            const result = Reflect.apply(get, this, args) as ReturnType<StatementSync["get"]>;
            if (
              this.sourceSQL === "SELECT 1 FROM managed_commands WHERE request_id=?" &&
              new Error().stack?.includes("authorizeQueueInsertion")
            ) {
              checkedIds.push(args[0]);
              if (checkedIds.length === 3) clock.mockReturnValue(start + age);
            }
            return result;
          });
          const native = DshBridge.prototype.delegatedRequest;
          const bridge = vi
            .spyOn(DshBridge.prototype, "delegatedRequest")
            .mockImplementation(function (this: DshBridge, ...args) {
              return native.apply(this, args);
            });
          try {
            const response = await terminal.postRaw("/v1/lead-call", {
              name: "worker_send",
              input: { worker: "worker-1", mode: "queue", text },
            });
            expect(response.status).toBe(200);
            const reply = JSON.parse(response.body.text);
            const active = age === 35_000;
            expect(checkedIds).toHaveLength(3);
            expect(checkedIds.at(-1)).toBe(reply.requestId);
            expect(await terminal.local("bridge-status")).toMatchObject({ connected: active });
            expect(
              bridge.mock.calls.filter(
                ([input]) => input.sessionId === worker && input.operation === "queue-add",
              ),
            ).toEqual([]);
            const persisted = withManagedLedgerReader(data, (database) => ({
              card: database
                .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
                .get(reply.requestId),
              queue: database
                .prepare("SELECT record FROM claude_host_states WHERE instr(session_id,?)=1")
                .all("serial-session-queue:" + worker + ":"),
            }));
            const items = persisted?.queue
              .flatMap(({ record }) => JSON.parse(String(record)).work ?? [])
              .filter((item) => item.originRequestId === reply.requestId);
            expect
              .soft(items)
              .toEqual(
                active ? [expect.objectContaining({ input: expect.stringContaining(text) })] : [],
              );
            expect.soft(reply).toMatchObject({
              accepted: active,
              controlOutcome: active ? "accepted" : "not-dispatched",
              ...(!active && { reason: "lead-unavailable" }),
            });
            expect.soft(persisted?.card).toMatchObject(
              active
                ? { status: "queued", reason: null }
                : {
                    status: "not-dispatched",
                    reason: "lead-unavailable",
                  },
            );
            expect(
              readControlReceipt(data, {
                requestId: reply.requestId,
                deviceId: "agentkib-local-owner",
              }),
            ).toMatchObject({
              sessionId: worker,
              operation: "queue-add",
              status: active ? "accepted" : "not-dispatched",
              ...(!active && {
                ack: { reason: "lead-unavailable", controlOutcome: "not-dispatched" },
              }),
            });
          } finally {
            lookup.mockRestore();
            bridge.mockRestore();
          }
        } finally {
          clock.mockRestore();
        }
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "continuous drain",
        "pause before take",
        "pause before authorization",
        "pause after mark",
        "pause and resume after mark",
        "pause after handoff",
      ] as const)(
      "binds each accepted DSH host queue drain to the current pause (%s)",
      async (change) => {
        const { sessionId, nativeId } = await terminalSession();
        const terminal = await connectTerminal(sessionId, nativeId);
        await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        const { worker, target, token, post } = await registerDshWorker(Date.now(), true, true);
        expect(await terminal.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
          lead: { sessionId, paused: false },
        });
        const text = "Keep the accepted DSH FIFO item after the source connection goes away";
        const response = await terminal.postRaw("/v1/lead-call", {
          name: "worker_send",
          input: { worker: "worker-1", mode: "queue", text },
        });
        expect(response.status).toBe(200);
        const submitted = JSON.parse(response.body.text);
        expect(submitted).toMatchObject({ accepted: true, controlOutcome: "accepted" });
        const observe = vi.spyOn(OrchestrationService.prototype, "overview");
        expect((await terminal.local("lead-status")).lead).toMatchObject({ paused: false });
        const orchestration = observe.mock.contexts.at(-1)!;
        observe.mockRestore();
        await terminal.reconnect();
        await dshTestClient().report(token, target, Date.now(), false);
        const scheduled = (
          await rpc("claude.managed", {
            operation: "schedule-list",
            serialOnly: true,
          })
        ).sessions.find((entry: { sessionId: string }) => entry.sessionId === worker);
        expect(scheduled?.next).toMatchObject({
          itemId: expect.any(String),
          requestId: expect.any(String),
        });
        const claim = {
          sessionId: worker,
          deviceId: "agentkib-local-owner",
          itemId: scheduled.next.itemId,
          requestId: scheduled.next.requestId,
          runtimeBootId: scheduled.runtimeBootId,
          expectedRevision: scheduled.revision,
        };
        const plan = await rpc("claude.managed", { ...claim, operation: "schedule-prepare" });
        expect(plan).toMatchObject({ accepted: true, permitId: expect.any(String) });
        const beforeTake = change === "pause before take";
        const entered = Promise.withResolvers<DshBridge>();
        const original = DshBridge.prototype.dispatchIdlePrompt;
        const dispatch =
          beforeTake &&
          vi.spyOn(DshBridge.prototype, "dispatchIdlePrompt").mockImplementation(function (
            this: DshBridge,
            ...args
          ) {
            const result = original.apply(this, args);
            if (args[0].requestId === claim.requestId) entered.resolve(this);
            return result;
          });
        const pending = rpc("claude.managed", {
          ...claim,
          operation: "schedule-dispatch",
          permitId: plan.permitId,
          expectedRevision: plan.expectedRevision ?? claim.expectedRevision,
        });
        const settle = async (issued: boolean) => {
          expect(await pending).toMatchObject({
            requestId: claim.requestId,
            controlOutcome: issued ? "accepted" : "not-dispatched",
          });
          if (!issued)
            expect(
              withManagedLedgerReader(data, (db) =>
                db
                  .prepare(`
              SELECT json_extract(item.value, '$.id') AS id, json_extract(item.value, '$.status') AS status
              FROM claude_host_states state, json_each(state.record, '$.work') item
              WHERE json_extract(item.value, '$.id')=?
            `)
                  .all(claim.itemId),
              ),
            ).toEqual([{ id: claim.itemId, status: "pending" }]);
        };
        if (beforeTake) {
          try {
            await Promise.race([
              entered.promise,
              pending.then(() => {
                throw new Error("Drain completed before staging the DSH command");
              }),
            ]);
            expect(orchestration.pause(sessionId).paused).toBe(true);
            const poll = await post(DSH_BRIDGE_PATHS.poll, { token });
            expect(
              poll.commands.filter((command) => command.requestId === claim.requestId),
            ).toEqual([]);
            await settle(false);
          } finally {
            if (dispatch) dispatch.mockRestore();
          }
          return;
        }
        const poll = await post(DSH_BRIDGE_PATHS.poll, { token });
        const commands = poll.commands.filter((command) => command.type === "idle-prompt");
        expect(commands).toEqual([
          expect.objectContaining({
            sessionId: target,
            requestId: claim.requestId,
            content: [{ type: "text", text }],
            source: { requestId: submitted.requestId, messageId: claim.itemId },
          }),
        ]);
        const [command] = commands;
        const permit = { token, commandId: command.commandId, permit: command.permit };
        if (change === "pause before authorization")
          expect(orchestration.pause(sessionId).paused).toBe(true);
        const checksMark =
          change === "pause after mark" || change === "pause and resume after mark";
        const mark = checksMark
          ? afterDispatchCommit(() => {
              expect(orchestration.pause(sessionId).paused).toBe(true);
              if (change === "pause and resume after mark")
                expect(orchestration.resume(sessionId, "agentkib-local-owner").paused).toBe(false);
            })
          : undefined;
        type Message = { id: string; source: { rpcId: string }; content: { text: string }[] };
        const messages: Message[] = [];
        const agent = {
          id: target,
          session: {
            header: { id: target },
            get seq() {
              return messages.length;
            },
            eventAt: (position: number) => messages[position],
          },
          inbox: { nextTurn: [], nextStep: [] },
          runMaintenance: async (run: (signal: AbortSignal) => unknown) =>
            run(new AbortController().signal),
          followup: (message: Message) => messages.push(message),
        };
        const services = {
          agents: { get: () => agent },
          attachments: { admitPromptContent: async (parts: unknown[]) => parts },
          workspaceRegistry: { archivedSessionIds: [] },
        };
        const outcome = await startIdlePrompt(command, {
          permits: createIdlePromptPermits(() => command.permit.generation),
          service: (name: keyof typeof services) => services[name],
          resolveAgent: async () => agent,
          readContent: async (parts: unknown[]) => parts,
          authorize: async () =>
            (await post(DSH_BRIDGE_PATHS.idleAdmission, permit)).authorized === true,
        }).finally(() => mark?.restore());
        if (checksMark) expect(mark?.commits()).toBe(1);
        if (change === "pause after handoff")
          expect(orchestration.pause(sessionId).paused).toBe(true);
        const issued = change === "continuous drain" || change === "pause after handoff";
        expect(messages).toEqual(
          issued
            ? [
                expect.objectContaining({
                  id: claim.itemId,
                  source: expect.objectContaining({ rpcId: submitted.requestId }),
                  content: [{ type: "text", text }],
                }),
              ]
            : [],
        );
        expect(await post(DSH_BRIDGE_PATHS.idleAdmission, permit)).toEqual({ authorized: false });
        await post(DSH_BRIDGE_PATHS.result, {
          token,
          commandId: command.commandId,
          ok: true,
          value: outcome,
        });
        await settle(issued);
      },
    );

    it
      .skipIf(process.platform !== "darwin")
      .each([
        "steady",
        "paused before poll",
        "paused and resumed after prepare",
        "paused",
        "paused and resumed",
        "after",
        "source removed before admission",
        "source removed after final report read",
        "source removed after handoff",
        "followup unconfirmed",
        "report proof lost before prepare",
        "legacy report marker without origin",
      ] as const)(
      "DSH ordinary Lead report idle admission (%s)",
      async (change) => {
        writeFileSync(join(data, "preferences.json"), '{"session_index_enabled":true}');
        const worker = await create();
        const { socketPath, post, register, report, services: baseServices } = dshTestClient();
        const token = await register(randomUUID(), {
          ...baseServices,
          leadTools: true,
          idlePrompt: true,
        });
        const target = "dsh-project-agent";
        await report(token, target, Date.now(), true, true);
        const store = new BackendStore(join(data, "agentkib.db"));
        const lead = store.sessions.id("deepseek-harness", target);
        store.close();
        if (!lead) throw new Error("Missing indexed DSH Lead");
        const local = (operation: string, input: object = {}) =>
          rpc("claude.managed", {
            operation,
            sessionId: lead,
            deviceId: "agentkib-local-owner",
            ...input,
          });
        const checksSourceRemoval = change.startsWith("source removed ");
        const assignment = checksSourceRemoval
          ? vi.spyOn(OrchestrationService.prototype, "assignWorkers")
          : undefined;
        let orchestration: OrchestrationService | undefined;
        try {
          expect(await local("lead-assign-workers", { workers: [worker] })).toMatchObject({
            lead: { sessionId: lead, paused: false },
          });
          orchestration = assignment?.mock.contexts.at(-1);
        } finally {
          assignment?.mockRestore();
        }
        let removedSource = false;
        const removeSource = () => {
          expect(orchestration).toBeInstanceOf(OrchestrationService);
          orchestration!.removeWorker(lead, worker);
          removedSource = true;
        };
        await awaitTurnResult(worker, async () => {
          const result = JSON.parse(
            await callLeadTool({ socketPath, token }, DSH_BRIDGE_PATHS.leadCall, {
              sessionId: target,
              name: "worker_send",
              input: { worker: "worker-1", text: "DSH delegated report proof" },
            }),
          );
          expect(result).toMatchObject({ accepted: true });
        });
        const queued = () =>
          withManagedLedgerReader(data, (db) =>
            db
              .prepare(`
          SELECT json_extract(item.value,'$.id') AS itemId,
          json_extract(item.value,'$.originRequestId') AS origin,
          json_extract(item.value,'$.input') AS text,
          json_extract(item.value,'$.workerReportIds') AS members,
          json_extract(item.value,'$.requestId') AS attempt,
          json_extract(receipt.evidence,'$.projectAgentLeadCreatedAt') AS generation,
          json_extract(receipt.evidence,'$.projectAgentReportRouting.sourceLaneIds[0]') AS lane,
          json_extract(receipt.evidence,'$.operation') AS operation
          FROM claude_host_states host, json_each(host.record,'$.work') item
          JOIN managed_commands receipt ON receipt.request_id=json_extract(item.value,'$.originRequestId')
          WHERE receipt.session_id=? AND json_extract(item.value,'$.status')='pending' AND receipt.phase='resolved'
        `)
              .get(lead),
          );
        await expect.poll(queued, { timeout: 8000 }).toMatchObject({
          operation: "queue-add",
          generation: expect.any(String),
          lane: expect.any(String),
        });
        const row = queued()!;
        await report(token, target, Date.now(), false);
        const getSchedule = async () =>
          (
            await rpc("claude.managed", { operation: "schedule-list", serialOnly: true })
          ).sessions.find((entry: { sessionId: string }) => entry.sessionId === lead);
        const prepareRequest = (scheduled: Awaited<ReturnType<typeof getSchedule>>) => ({
          sessionId: lead,
          deviceId: "agentkib-local-owner",
          itemId: scheduled.next.itemId,
          requestId: scheduled.next.requestId,
          runtimeBootId: scheduled.runtimeBootId,
          expectedRevision: scheduled.revision,
        });
        const prepare = async () => {
          const scheduled = await getSchedule();
          expect(scheduled?.next).toMatchObject({
            itemId: row.itemId,
            originRequestId: row.origin,
            requestId: expect.any(String),
          });
          const claim = prepareRequest(scheduled);
          const plan = await rpc("claude.managed", { ...claim, operation: "schedule-prepare" });
          expect(plan).toMatchObject({ accepted: true, permitId: expect.any(String) });
          return {
            ...claim,
            operation: "schedule-dispatch",
            permitId: plan.permitId,
            expectedRevision: plan.expectedRevision,
          };
        };
        const pollCommands = async () =>
          (await post(DSH_BRIDGE_PATHS.poll, { token })).commands.filter(
            (command) => command.type === "idle-prompt",
          );
        const pause = async () => expect((await local("lead-pause")).lead.paused).toBe(true);
        const resume = async () => expect((await local("lead-resume")).lead.paused).toBe(false);
        type Message = { id: string; source: { rpcId: string }; content: { text: string }[] };
        const messages: Message[] = [];
        const agent = {
          id: target,
          session: {
            header: { id: target },
            get seq() {
              return messages.length;
            },
            eventAt: (position: number) => messages[position],
          },
          inbox: { nextTurn: [], nextStep: [] },
          runMaintenance: async (run: (signal: AbortSignal) => unknown) =>
            run(new AbortController().signal),
          followup: (message: Message) => {
            messages.push(message);
            if (change === "followup unconfirmed") throw new Error("acknowledgment lost");
          },
        };
        const services = {
          agents: { get: () => agent },
          attachments: { admitPromptContent: async (parts: unknown[]) => parts },
          workspaceRegistry: { archivedSessionIds: [] },
        };
        const authorizeAcrossSourceRemoval = async <T>(authorize: () => Promise<T>) => {
          const atFinalRead = change === "source removed after final report read";
          let enteringGrant = false;
          const createPort = effectPort.createEffectPort;
          const portSpy = vi.spyOn(effectPort, "createEffectPort").mockImplementation((...args) => {
            const port = createPort(...args);
            let grant: effectPort.EffectTicket | undefined;
            return {
              ...port,
              seal(input, checks) {
                const ticket = port.seal(input, checks);
                if (input === '{"authorized":true}') grant = ticket;
                return ticket;
              },
              enter(ticket) {
                if (ticket !== grant) return port.enter(ticket);
                enteringGrant = true;
                try {
                  return port.enter(ticket);
                } finally {
                  enteringGrant = false;
                }
              },
            };
          });
          const readReport = LeadRegistry.prototype.readReportLead;
          const reportSpy = vi
            .spyOn(LeadRegistry.prototype, "readReportLead")
            .mockImplementation(function (this: LeadRegistry, database, sessionId) {
              const snapshot = readReport.call(this, database, sessionId);
              // Compare a preparation snapshot with the snapshot taken after the positive
              // response is sealed, before the response consumes the captured sources.
              if (
                enteringGrant === atFinalRead &&
                !removedSource &&
                sessionId === lead &&
                snapshot?.lanes.some((lane) => lane.id === row.lane)
              )
                removeSource();
              return snapshot;
            });
          try {
            return await authorize();
          } finally {
            reportSpy.mockRestore();
            portSpy.mockRestore();
          }
        };
        const take = async (command: Awaited<ReturnType<typeof pollCommands>>[number]) => {
          expect(command.source).toMatchObject({ requestId: row.origin, messageId: row.itemId });
          const permit = { token, commandId: command.commandId, permit: command.permit };
          let granted = false;
          const outcome = await startIdlePrompt(command, {
            permits: createIdlePromptPermits(() => command.permit.generation),
            service: (name: keyof typeof services) => services[name],
            resolveAgent: async () => agent,
            readContent: async (parts: unknown[]) => parts,
            authorize: async () => {
              const requestAdmission = () => post(DSH_BRIDGE_PATHS.idleAdmission, permit);
              const reply =
                change === "source removed before admission" ||
                change === "source removed after final report read"
                  ? await authorizeAcrossSourceRemoval(requestAdmission)
                  : await requestAdmission();
              granted = reply.authorized === true;
              if (granted && change === "after") await pause();
              return granted;
            },
          });
          if (change === "source removed after handoff") {
            expect(messages).toHaveLength(1);
            removeSource();
          }
          expect((await post(DSH_BRIDGE_PATHS.idleAdmission, permit)).authorized).toBe(false);
          await post(DSH_BRIDGE_PATHS.result, {
            token,
            commandId: command.commandId,
            ok: true,
            value: outcome,
          });
          return granted;
        };
        const attemptReceipt = (id: string) =>
          withManagedLedgerReader(data, (db) =>
            db.prepare("SELECT phase, result FROM managed_commands WHERE request_id=?").get(id),
          );
        const original = attemptReceipt(row.origin as string);
        expect(original).toMatchObject({ phase: "resolved", result: expect.any(String) });
        if (
          change === "report proof lost before prepare" ||
          change === "legacy report marker without origin"
        ) {
          expect(JSON.parse(String(row.members))).toEqual([expect.any(String)]);
          let preservedAttempt = row.attempt as string;
          if (change === "legacy report marker without origin") {
            // Use the earlier admission format whose original request independently verifies
            // the queue item even after the unrelated report proof disappears.
            preservedAttempt = randomUUID();
            const fixtureDb = new DatabaseSync(managedLedgerPath(data));
            try {
              fixtureDb.exec("BEGIN IMMEDIATE");
              expect(
                fixtureDb
                  .prepare(`
                    UPDATE managed_commands
                    SET evidence=json_remove(evidence,'$.queueProofV1','$.queueTailV1'),
                      result=json_set(result,'$.queuedSubmission.requestId',?)
                    WHERE session_id=? AND request_id=?
                  `)
                  .run(preservedAttempt, lead, row.origin).changes,
              ).toBe(1);
              expect(
                fixtureDb
                  .prepare(`
                    WITH entry AS (
                      SELECT host.session_id AS sessionId, item.key AS itemIndex
                      FROM claude_host_states host, json_each(host.record,'$.work') item
                      WHERE json_extract(item.value,'$.id')=?
                    )
                    UPDATE claude_host_states
                    SET record=json_set(record,
                      '$.work['||(SELECT itemIndex FROM entry)||'].requestId',?)
                    WHERE session_id=(SELECT sessionId FROM entry)
                  `)
                  .run(row.itemId, preservedAttempt).changes,
              ).toBe(1);
              fixtureDb.exec("COMMIT");
            } finally {
              fixtureDb.close();
            }
          }
          const preservedReceipt = attemptReceipt(row.origin as string);
          const scheduled = await getSchedule();
          expect(scheduled?.next).toMatchObject({
            itemId: row.itemId,
            requestId: preservedAttempt,
          });
          const staleOffer = prepareRequest(scheduled);
          const database = openManagedLedger(data)!;
          try {
            database.exec("BEGIN IMMEDIATE");
            expect(
              database
                .prepare(`
                UPDATE managed_commands SET evidence=json_remove(evidence,
                  '$.projectAgentLeadCreatedAt', '$.projectAgentReportRouting')
                WHERE session_id=? AND request_id=?
              `)
                .run(lead, row.origin).changes,
            ).toBe(1);
            expect(
              database
                .prepare(`
                DELETE FROM worker_report_messages
                WHERE session_id=? AND proof_type='request' AND proof_id=?
              `)
                .run(lead, row.origin).changes,
            ).toBe(1);
            expect(
              database
                .prepare(`
                DELETE FROM worker_report_message_lanes
                WHERE session_id=? AND proof_type='request' AND proof_id=?
              `)
                .run(lead, row.origin).changes,
            ).toBe(1);
            database.exec("COMMIT");
          } finally {
            database.close();
          }

          expect(await getSchedule()).toMatchObject({ pending: true, next: null });
          await expect(
            rpc("claude.managed", { ...staleOffer, operation: "schedule-prepare" }),
          ).rejects.toThrow("control-outcome-unconfirmed");
          expect(await pollCommands()).toEqual([]);
          expect(queued()).toMatchObject({
            itemId: row.itemId,
            origin: row.origin,
            attempt: preservedAttempt,
            text: row.text,
            members: row.members,
            generation: null,
            lane: null,
          });
          expect(attemptReceipt(row.origin as string)).toEqual(preservedReceipt);
          expect(attemptReceipt(preservedAttempt)).toBeUndefined();
          return;
        }
        const attempt = await prepare();
        if (change === "paused and resumed after prepare") {
          await pause();
          await resume();
        }
        const pending = rpc("claude.managed", attempt);
        if (change === "paused before poll") await pause();
        const beforePoll =
          change === "paused before poll" || change === "paused and resumed after prepare";
        const commands = await pollCommands();
        expect(commands).toHaveLength(beforePoll ? 0 : 1);
        if (change === "paused" || change === "paused and resumed") await pause();
        if (change === "paused and resumed") await resume();
        const granted = beforePoll ? false : await take(commands[0]);
        const response = await pending;
        const allowed =
          change === "steady" || change === "after" || change === "source removed after handoff";
        const unknown = change === "followup unconfirmed";
        if (checksSourceRemoval) {
          expect(removedSource).toBe(true);
          const current = new LeadRegistry(data, "observe").get(lead);
          expect(current).toMatchObject({ paused: false });
          expect(current?.lanes.some((lane) => lane.id === row.lane)).toBe(false);
        }
        expect(messages).toHaveLength(allowed || unknown ? 1 : 0);
        expect(granted).toBe(allowed || unknown);
        expect(response).toMatchObject({
          accepted: allowed,
          controlOutcome: allowed ? "accepted" : unknown ? "unknown" : "not-dispatched",
        });
        expect(attemptReceipt(row.origin as string)).toEqual(original);
        const retired = attemptReceipt(attempt.requestId);
        if (unknown) {
          expect(retired).toEqual({ phase: "dispatched", result: null });
          const retained = withManagedLedgerReader(data, (db) =>
            db
              .prepare(`
              SELECT json_extract(item.value, '$.requestId') AS attempt
              FROM claude_host_states host, json_each(host.record, '$.work') item
              WHERE json_extract(item.value, '$.id')=?
                AND json_extract(item.value, '$.status')='unknown'
            `)
              .get(row.itemId),
          );
          expect(retained).toEqual({ attempt: attempt.requestId });
          expect((await getSchedule())?.next).toBeNull();
        } else if (!allowed) {
          expect(retired).toMatchObject({ phase: "resolved", result: expect.any(String) });
          expect(JSON.parse(String(retired?.result))).toMatchObject({
            requestId: attempt.requestId,
            sessionId: lead,
            controlOutcome: "not-dispatched",
          });
          if (checksSourceRemoval) return;
          if (change === "paused" || change === "paused before poll") {
            expect((await getSchedule())?.next).toBeNull();
            await resume();
          }
          const retry = await prepare();
          expect(retry.itemId).toBe(attempt.itemId);
          expect(retry.requestId).not.toBe(attempt.requestId);
          const next = rpc("claude.managed", retry);
          const fresh = await pollCommands();
          expect(fresh).toHaveLength(1);
          expect(await take(fresh[0])).toBe(true);
          expect(await next).toMatchObject({ accepted: true, controlOutcome: "accepted" });
          expect(attemptReceipt(attempt.requestId)).toEqual(retired);
        }
        expect(messages).toMatchObject([
          { id: row.itemId, source: { rpcId: row.origin }, content: [{ text: row.text }] },
        ]);
        expect(attemptReceipt(row.origin as string)).toEqual(original);
      },
      25000,
    );
    async function terminalLeadHandover(desktopSends: boolean, signal?: AbortSignal) {
      const { nativeId, sessionId, transcript } = await terminalSession(desktopSends);
      const worker = await create();
      const { local, post, snapshot } = await connectTerminal(sessionId, nativeId);
      await post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
      expect((await local("lead-assign-workers", { workers: [worker] })).lead).toMatchObject({
        sessionId,
        paused: false,
      });

      // The terminal fixture is a real child. Expose only that process to the
      // ownership scanner, so this test never inspects another Claude session.
      const terminal = spawn(
        process.execPath,
        ["-e", "setTimeout(() => process.exit(124), 60_000)"],
        {
          cwd: workspace,
          env: environment,
          stdio: "ignore",
        },
      );
      const exited = once(terminal, "exit");
      const terminalAlive = () => terminal.exitCode === null && terminal.signalCode === null;
      const commandMock = vi.mocked(Commands.prototype.run);
      const originalCommand = commandMock.getMockImplementation()!;
      commandMock.mockImplementation(function (this: Commands, program, args, options) {
        if (terminalAlive()) {
          let fixtureOutput: string | undefined;
          if (program === "/bin/ps" && args.join(" ") === "-axo pid=,pgid=,lstart=,command=")
            fixtureOutput = `${terminal.pid} ${terminal.pid} Sun Nov 23 12:00:00 2025 offline-terminal\n`;
          if (program === join(directory, "bin", "claude") && args.join(" ") === "agents --json")
            fixtureOutput = JSON.stringify([
              { pid: terminal.pid, sessionId: nativeId, kind: "interactive" },
            ]);
          if (fixtureOutput !== undefined)
            return Promise.resolve({
              success: true,
              bytes: Buffer.from(fixtureOutput),
              error: "",
              truncated: false,
              exitCode: 0,
            });
        }
        return originalCommand.call(this, program, args, options);
      });
      try {
        writeFileSync(modeFile, "hold-worker");
        const dispatched = await post("/v1/lead-call", {
          name: "worker_send",
          input: { worker: "worker-1", text: "Offline Worker task" },
        });
        expect(JSON.parse(dispatched.text)).toMatchObject({ accepted: true });
        expect(await live(worker)).toMatchObject({ status: "running" });
        expect(await local("live", { experimentalEnabled: true })).toMatchObject({
          executionLocation: "terminal",
        });

        // Invalidation is the native SessionEnd hook's protocol. Owner proof
        // must still reject taking over while the child process remains alive.
        await post("/v1/events", {
          events: [
            {
              seq: 2,
              event: {
                type: "snapshot",
                snapshot: {
                  ...snapshot,
                  revision: 1,
                  status: "disconnected",
                  terminalModelAtExit: true,
                  capabilities: { ...snapshot.capabilities, read: false },
                },
              },
            },
            {
              seq: 3,
              event: { type: "invalidated", revision: 1, reason: "native-session-ended" },
            },
          ],
        });
        expect(await local("live", { experimentalEnabled: true })).toMatchObject({
          ownershipReason: "claude-owner-busy",
        });
        terminal.kill();
        await exited;

        const personText = "Continue the project in AgentKib";
        if (desktopSends) {
          const requestId = randomUUID();
          await expect
            .poll(() => local("live", { experimentalEnabled: true }), { timeout: 6_000 })
            .toMatchObject({ sendEnabled: true, terminalHandover: { available: true } });
          const state = await local("live", { experimentalEnabled: true });
          const body = {
            sessionId,
            bootId,
            expectedRevision: state.revision,
            requestId,
            text: personText,
          };
          const { promise: completed, resolve: complete } = Promise.withResolvers<boolean>();
          const cancel = () => complete(false);
          signal?.throwIfAborted();
          signal?.addEventListener("abort", cancel, { once: true });
          // Observe publishing without subscribing. A subscription loads
          // history and periodically reconciles it, adding unrelated reads.
          const publish = SessionStreamHub.prototype.publish;
          const published = vi
            .spyOn(SessionStreamHub.prototype, "publish")
            .mockImplementation(function (id, type, payload, live, textItem) {
              publish.call(this, id, type, payload, live, textItem);
              if (
                id === sessionId &&
                type === "item-upsert" &&
                payload.turn_id === requestId &&
                (payload.turn_meta as { outcome?: string } | undefined)?.outcome === "completed"
              )
                complete(true);
            });
          const reads: TranscriptReads = {
            file: transcript,
            syncReads: 0,
            syncBytes: 0,
            largestSyncRead: 0,
            asyncBytes: 0,
            streams: [],
            wholeFileReads: [],
          };
          transcriptReads.active = reads;
          try {
            const first = await service.localRequest("/send", body);
            expect(first, JSON.stringify(first.body)).toMatchObject({
              status: 200,
              body: { requestId, accepted: true, controlOutcome: "accepted" },
            });
            expect(await completed).toBe(true);
            expect(await live(sessionId)).toMatchObject({ status: "idle" });
          } finally {
            transcriptReads.active = undefined;
            published.mockRestore();
            signal?.removeEventListener("abort", cancel);
          }
          // Handover needs small identity reads and bounded settings tails.
          // Bound the aggregate work as well, so chunking a full scan cannot pass.
          const streamBytes = reads.streams.reduce((bytes, stream) => bytes + stream.bytesRead, 0);
          expect(reads.wholeFileReads).toEqual([]);
          expect(reads.largestSyncRead).toBeLessThanOrEqual(256 * 1024);
          expect(reads.syncReads).toBeLessThanOrEqual(64);
          expect(reads.syncBytes + reads.asyncBytes + streamBytes).toBeLessThanOrEqual(
            8 * 1024 ** 2,
          );
          expect(await service.localRequest(`/requests/${requestId}`)).toMatchObject({
            status: 200,
            body: { found: true, status: "accepted", completionObserved: true },
          });
          expect(await service.localRequest("/send", body)).toMatchObject({
            status: 200,
            body: { requestId, accepted: true },
          });
        }
        await expect
          .poll(() => local("live", { experimentalEnabled: true }), {
            timeout: 35_000,
            interval: 200,
          })
          .toMatchObject({
            executionMode: "claude-managed",
            sourceSessionId: nativeId,
            ...(!desktopSends && {
              activities: [expect.objectContaining({ event: "terminal-auto-adopted" })],
            }),
          });
        expect(await live(worker)).toMatchObject({ status: "running" });
        expect((await local("lead-status")).lead).toMatchObject({
          sessionId,
          paused: false,
          workers: [expect.objectContaining({ sessionId: worker })],
        });

        // Releasing the Worker produces a real managed runner result and a
        // report via the normal scheduler, with no explicit adoption request.
        writeFileSync(modeFile, "ordinary");
        await expect
          .poll(
            async () => {
              await shared.claudeScheduler!.tick();
              return frames()
                .filter((row) => row.type === "user")
                .map((row) => JSON.stringify(row.message.content));
            },
            { timeout: 12_000 },
          )
          .toEqual([
            '"Offline Worker task"',
            ...(desktopSends ? [JSON.stringify(personText)] : []),
            expect.stringContaining("Offline response"),
          ]);
        const resumed = frames().find((row) => row.args?.includes(`--resume=${nativeId}`));
        expect(resumed?.cwd).toBe(workspace);
        expect(resumed?.args[resumed.args.indexOf("--model") + 1]).toBe("fixture-model");
        expect(resumed?.args[resumed.args.indexOf("--permission-mode") + 1]).toBe("plan");
        await idle(sessionId);
        expect((await local("lead-status")).lead).toMatchObject({
          pendingReports: 0,
          autoTurns: 1,
        });
        await shared.claudeScheduler!.tick();
        expect(frames().filter((row) => row.type === "user")).toHaveLength(desktopSends ? 3 : 2);
      } finally {
        writeFileSync(modeFile, "ordinary");
        if (terminalAlive()) terminal.kill();
        await exited;
      }
    }

    it("pauses every Project Agent after reconnect even when the scheduler cannot list sessions", async () => {
      const sessionId = await create();
      const secondSession = await create();
      const otherSession = await create();
      const lead = async (operation: string, id = sessionId, deviceId = "phone-1") =>
        (await rpc("claude.managed", { operation, sessionId: id, deviceId })).lead;
      expect(await lead("lead-designate")).toMatchObject({ sessionId, paused: false });
      expect(await lead("lead-designate", secondSession)).toMatchObject({ paused: false });
      expect(await lead("lead-designate", otherSession, "phone-2")).toMatchObject({
        paused: false,
      });
      // App quit stops the host without revoking the paired device.
      await rpc("claude.managed", {
        operation: "schedule-invalidate",
        deviceId: "phone-1",
        quitting: true,
      });
      expect(await lead("lead-status")).toMatchObject({ paused: false, reason: null });
      let connected = false;
      const scheduler = new ClaudeHostScheduler(async (request) => {
        const input = request as Record<string, unknown>;
        if (!connected || input.operation === "schedule-list") throw new Error("unavailable");
        return rpc("claude.managed", input);
      });
      await scheduler.invalidate("phone-1", "pairing-ended");
      expect(await lead("lead-status")).toMatchObject({ paused: false, reason: null });
      connected = true;
      await scheduler.tick();
      await expect
        .poll(() => lead("lead-status"))
        .toMatchObject({
          paused: true,
          reason: "authorization-changed",
        });
      expect(await lead("lead-status", secondSession)).toMatchObject({
        paused: true,
        reason: "authorization-changed",
      });
      expect(await lead("lead-status", otherSession, "phone-2")).toMatchObject({
        paused: false,
        reason: null,
      });
      await lead("lead-release");
      await lead("lead-release", secondSession);
      await lead("lead-release", otherSession, "phone-2");
    });

    it.skipIf(process.platform !== "darwin")(
      "keeps local Project Agents active across a terminal reconnect and scheduler invalidation",
      async () => {
        const { nativeId, sessionId } = await terminalSession();
        const terminal = await connectTerminal(sessionId, nativeId);
        const worker = await create();
        const localSession = await create();
        const remoteSession = await create();
        const managedLead = async (operation: string, sessionId: string, deviceId: string) =>
          (await rpc("claude.managed", { operation, sessionId, deviceId })).lead;
        const localOwner = "agentkib-local-owner";
        const active = { paused: false, reason: null };
        const terminalLead = {
          ...active,
          sessionId,
          workers: [expect.objectContaining({ sessionId: worker })],
        };

        await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        expect(
          (await terminal.local("lead-assign-workers", { workers: [worker] })).lead,
        ).toMatchObject(terminalLead);
        expect(await managedLead("lead-designate", localSession, localOwner)).toMatchObject(active);
        expect(await managedLead("lead-designate", remoteSession, deviceId)).toMatchObject(active);

        await terminal.reconnect();
        expect((await terminal.local("lead-status")).lead).toMatchObject(terminalLead);

        await rpc("claude.managed", {
          operation: "schedule-invalidate",
          deviceId: localOwner,
        });
        expect((await terminal.local("lead-status")).lead).toMatchObject(terminalLead);
        expect(await managedLead("lead-status", localSession, localOwner)).toMatchObject(active);
        expect(await managedLead("lead-status", remoteSession, deviceId)).toMatchObject(active);

        await service.request({ operation: "revoke", id: deviceId });
        expect(await managedLead("lead-status", remoteSession, deviceId)).toMatchObject({
          paused: true,
          reason: "authorization-changed",
        });
        expect((await terminal.local("lead-status")).lead).toMatchObject(terminalLead);
        expect(await managedLead("lead-status", localSession, localOwner)).toMatchObject(active);
      },
    );

    it("keeps the panel stop error code when a managed Claude Worker loses its runner", async () => {
      const sessionId = await create();
      const worker = await create();
      const method = RUNTIME_METHODS.claudeManaged;
      const localDeviceId = "agentkib-local-owner";
      await rpc(method, {
        operation: "lead-assign-workers",
        sessionId,
        deviceId: localDeviceId,
        workers: [worker],
      });

      // Present the last running observation while the real managed stop preflight has no runner.
      const request = ClaudeSessionProvider.prototype.native;
      const native = vi
        .spyOn(ClaudeSessionProvider.prototype, "native")
        .mockImplementation(async function (this: ClaudeSessionProvider, fields) {
          const result = await request.call(this, fields);
          if (fields.operation !== "live" || fields.sessionId !== worker) return result;
          return {
            ...(result as Record<string, unknown>),
            status: "running",
            turnId: randomUUID(),
            stopEnabled: true,
          };
        });
      const before = frames();
      const { error } = await backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method,
        params: { operation: "lead-worker-stop", sessionId, worker, deviceId: localDeviceId },
      });
      expect(error).toMatchObject({
        code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        data: {
          detail: REMOTE_ERROR_CODES.projectAgentFailed,
          reason: REMOTE_ERROR_CODES.sessionRunnerUnavailable,
        },
      });
      expect(projectAgentResponseError(new RuntimeRequestError(error!), false)).toEqual({
        status: 500,
        code: REMOTE_ERROR_CODES.projectAgentFailed,
        reason: REMOTE_ERROR_CODES.sessionRunnerUnavailable,
      });
      const stops = native.mock.calls.filter(([fields]) => fields.operation === "stop");
      expect(stops).toHaveLength(1);
      const [stop] = stops[0]!;
      expect(stop).toMatchObject({ requestId: expect.any(String), deviceId: localDeviceId });
      expect(
        await rpc("control.receipt", { requestId: stop.requestId, deviceId: localDeviceId }),
      ).toMatchObject({
        found: true,
        requestId: stop.requestId,
        sessionId: worker,
        status: "not-dispatched",
        ack: { accepted: false, completed: false, controlOutcome: "not-dispatched" },
      });
      expect(frames()).toEqual(before);
    });

    it.skipIf(process.platform !== "darwin")(
      "worker_stop interrupts the observed turn after its revision advances",
      async () => {
        const { sessionId, nativeId } = await terminalSession();
        const { local, post } = await connectTerminal(sessionId, nativeId);
        const worker = await create();
        await post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        expect(
          (await local("lead-assign-workers", { workers: [worker] })).lead.workers,
        ).toHaveLength(1);
        writeFileSync(modeFile, "hold-stream");
        expect((await send(worker)).status).toBe(200);
        const active = await live(worker);
        expect(active).toMatchObject({ status: "running", stopEnabled: true });
        const read = ClaudeSessionProvider.prototype.native;
        const observed = vi
          .spyOn(ClaudeSessionProvider.prototype, "native")
          .mockImplementation(async function (this: ClaudeSessionProvider, fields) {
            const result = await read.call(this, fields);
            if (fields.operation === "live" && fields.sessionId === worker) {
              return { ...(result as Record<string, unknown>), revision: active.revision - 1 };
            }
            return result;
          });
        const stop = () =>
          post("/v1/lead-call", { name: "worker_stop", input: { worker: "worker-1" } });
        expect(JSON.parse((await stop()).text)).toMatchObject({ accepted: true });
        observed.mockRestore();
        expect(await live(worker)).toMatchObject({ status: "idle", turnId: active.turnId });
        expect(JSON.parse((await stop()).text)).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
        });
        expect(frames().filter((frame) => frame.type === "user")).toHaveLength(1);
      },
    );

    it("worker_send steers the observed turn after its revision advances", async () => {
      const sessionId = await create();
      const worker = await create();
      const assigned = await rpc("claude.managed", {
        operation: "lead-assign-workers",
        sessionId,
        deviceId: "agentkib-local-owner",
        workers: [worker],
      });
      expect(assigned.lead.workers).toHaveLength(1);
      writeFileSync(modeFile, "hold-stream");
      expect((await send(sessionId)).status).toBe(200);
      const args = frames().find((row) => row.args?.includes("--mcp-config"))!.args as string[];
      const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"));
      const headers = new Headers({
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      });
      const post = (message: Record<string, unknown>) =>
        fetch(config.mcpServers.agentkib_workers.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        });
      const initialized = await post({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "offline-fixture", version: "1" },
        },
      });
      const mcpSession = initialized.headers.get("mcp-session-id");
      expect(mcpSession).toBeTruthy();
      headers.set("mcp-session-id", mcpSession!);
      await initialized.text();
      await (await post({ method: "notifications/initialized" })).text();
      expect((await send(worker)).status).toBe(200);
      const active = await live(worker);
      expect(active).toMatchObject({ status: "running", turnId: expect.any(String) });
      const read = ClaudeSessionProvider.prototype.native;
      const observed = vi
        .spyOn(ClaudeSessionProvider.prototype, "native")
        .mockImplementation(async function (this: ClaudeSessionProvider, fields) {
          const result = await read.call(this, fields);
          return fields.operation === "live" && fields.sessionId === worker
            ? { ...(result as Record<string, unknown>), revision: active.revision - 1 }
            : result;
        });
      try {
        const response = await post({
          id: 2,
          method: "tools/call",
          params: {
            name: "worker_send",
            arguments: { worker: "worker-1", mode: "steer", text: "Join this turn" },
          },
        });
        expect(JSON.parse((await response.json()).result.content[0].text)).toMatchObject({
          accepted: true,
          controlOutcome: "accepted",
        });
      } finally {
        observed.mockRestore();
      }
      const workerFrames = frames().filter(
        (frame) => frame.type === "user" && frame.session_id === active.sourceSessionId,
      );
      expect(workerFrames).toMatchObject([
        { uuid: active.turnId },
        { priority: "next", message: { content: "Join this turn" } },
      ]);
    });

    it("keeps goal completion pending until a bound MCP report and native success both exist", async () => {
      const sessionId = await create();
      expect(
        (await action(sessionId, "goal-set", { objective: "verify synthetic outcome" })).status,
      ).toBe(200);
      await shared.claudeScheduler!.tick();
      await idle(sessionId);
      const goal = await http(`/managed/goals?sessionId=${sessionId}`);
      expect(goal.body.goal, JSON.stringify(goal.body)).toMatchObject({ status: "completed" });
      expect(
        frames().some(
          (row) => row.report?.result?.isError === false || row.report?.result?.content,
        ),
      ).toBe(true);
      await shared.claudeScheduler!.tick();
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
    });

    it.each(["no-report", "missing-usage", "continue"])(
      "pauses or exhausts goal automation for %s",
      async (mode) => {
        writeFileSync(modeFile, mode);
        const sessionId = await create();
        expect(
          (
            await action(sessionId, "goal-set", {
              objective: "bounded fixture",
              tokenBudget: mode === "continue" ? 10 : 100,
            })
          ).status,
        ).toBe(200);
        await shared.claudeScheduler!.tick();
        await idle(sessionId);
        const result = await rpc("web.request", { operation: "goal", sessionId });
        expect(result.goal.status).toBe(mode === "continue" ? "budget-exhausted" : "paused");
        await shared.claudeScheduler!.tick();
        expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
        if (mode === "missing-usage") {
          expect((await action(sessionId, "goal-resume")).status).toBe(409);
          expect(
            (
              await action(sessionId, "goal-set", {
                intent: "update",
                objective: "updated bounded fixture",
              })
            ).status,
          ).toBe(200);
          expect((await rpc("web.request", { operation: "goal", sessionId })).goal).toMatchObject({
            tokenBudget: 100,
            usageIncomplete: true,
          });
          expect((await action(sessionId, "goal-resume")).status).toBe(409);
          await shared.claudeScheduler!.tick();
          expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
          expect(
            (
              await action(sessionId, "goal-set", {
                intent: "update",
                objective: "explicitly unbounded fixture",
                tokenBudget: null,
              })
            ).status,
          ).toBe(200);
          expect((await action(sessionId, "goal-resume")).status).toBe(200);
          writeFileSync(modeFile, "ordinary");
          await shared.claudeScheduler!.tick();
          await idle(sessionId);
          expect(frames().filter((row) => row.type === "user")).toHaveLength(2);
        }
      },
    );

    it.each([
      ["approve", "native"],
      ["answer", "native"],
      ["settings", "native"],
      ["approve", "delegation"],
      ["answer", "delegation"],
    ] as const)(
      "keeps %s not dispatched when its %s state changes inside the write queue",
      async (operation, changed) => {
        const status =
          operation === "settings"
            ? "idle"
            : operation === "approve"
              ? "waiting-approval"
              : "waiting-input";
        writeFileSync(
          modeFile,
          operation === "settings" ? "ordinary" : operation === "approve" ? "approval" : "question",
        );
        const spawn = claudeRunnerSpawn.spawnClaudeRunner;
        let child: ReturnType<typeof spawn> | undefined;
        vi.spyOn(claudeRunnerSpawn, "spawnClaudeRunner").mockImplementation((...args) => {
          child = spawn(...args);
          return child;
        });
        const sendNative = ClaudeManagedRunnerProcess.prototype.send;
        let runner: ClaudeManagedRunnerProcess | undefined;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(function (
          this: ClaudeManagedRunnerProcess,
          ...args
        ) {
          runner = this;
          return sendNative.apply(this, args);
        });
        const sessionId = await create();
        const subscription = await rpc("sessions.subscribe", { sessionId });
        const waiting = Promise.withResolvers<void>();
        sessionNotifications = (event) => {
          const frame = event as {
            sessionId: string;
            type: string;
            payload: { status?: string; turnId?: string };
          };
          if (
            frame.sessionId === sessionId &&
            frame.type === "state" &&
            frame.payload.status === status &&
            frame.payload.turnId
          )
            waiting.resolve();
        };
        try {
          expect((await send(sessionId)).status).toBe(200);
          await waiting.promise;
          const routedRead = vi.spyOn(ClaudeSessionProvider.prototype, "legacy");
          const state = await live(sessionId);
          const provider = routedRead.mock.contexts.at(-1) as ClaudeSessionProvider;
          const initialFrames = frames();
          const worker = child!;
          const ready = worker.ready;
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const gateWrite = () => {
            Object.defineProperty(worker, "ready", {
              configurable: true,
              get() {
                entered.resolve();
                return release.promise;
              },
            });
          };
          if (operation === "settings") {
            const configure = ClaudeManagedRunnerProcess.prototype.configure;
            vi.spyOn(ClaudeManagedRunnerProcess.prototype, "configure").mockImplementationOnce(
              function (this: ClaudeManagedRunnerProcess, ...args) {
                gateWrite();
                return configure.apply(this, args);
              },
            );
          } else gateWrite();
          const requestId = randomUUID();
          const requestDevice = "desktop-local";
          let occupied = false;
          const beforeDecisionDispatch = vi.fn(() => {
            if (occupied) throw new Error(REMOTE_ERROR_CODES.delegationPaused);
          });
          const fields = {
            sessionId,
            requestId,
            operation,
            deviceId: requestDevice,
            runtimeBootId: state.runtimeBootId,
            expectedRevision: state.revision,
            experimentalEnabled: true,
            ...(operation === "settings"
              ? { model: "low-model" }
              : {
                  turnId: state.turnId,
                  ...(operation === "approve"
                    ? { approvalId: "approval-native", decision: "allow" }
                    : {
                        questionId: "question-native",
                        answers: { "Choose fixture?": ["A"] },
                      }),
                }),
          };
          const pending =
            changed === "delegation"
              ? provider.nativeWorker(fields, beforeDecisionDispatch)
              : rpc("claude.managed", fields);
          try {
            await Promise.race([
              entered.promise,
              pending.then(() => {
                throw new Error("Control completed before the write barrier");
              }),
            ]);
            if (changed === "delegation") occupied = true;
            else runner!.state.revision++;
          } finally {
            Object.defineProperty(worker, "ready", {
              configurable: true,
              writable: true,
              value: ready,
            });
            release.resolve();
          }
          const result = await pending;
          expect(result).toMatchObject({
            accepted: false,
            requestId,
            controlOutcome: "not-dispatched",
            ...(changed === "delegation" ? { error: REMOTE_ERROR_CODES.delegationPaused } : {}),
          });
          if (changed === "delegation") {
            expect(await provider.native(fields)).toEqual(result);
            expect(beforeDecisionDispatch).toHaveBeenCalledOnce();
          }
          expect(
            await rpc("control.receipt", { requestId, deviceId: requestDevice }),
          ).toMatchObject({
            found: true,
            status: "not-dispatched",
            requestId,
          });
          expect(frames()).toEqual(initialFrames);
          expect(await live(sessionId)).toMatchObject({
            status,
            approvals: state.approvals,
            questions: state.questions,
          });
        } finally {
          sessionNotifications = undefined;
          await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
        }
      },
    );

    it.skipIf(process.platform !== "darwin").each([
      ["answer", 35_000],
      ["answer", 35_001],
      ["approve", 35_000],
      ["approve", 35_001],
    ] as const)(
      "guards the delegated Claude %s at the managed stdin boundary at age %s",
      async (operation, age) => {
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const question = operation === "answer";
        const requestId = question ? "question-native" : "approval-native";
        const answer = "Use the fixture's custom answer";
        const { sessionId, nativeId } = await terminalSession();
        const lead = await connectTerminal(sessionId, nativeId);
        const poll = () =>
          lead.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
        const worker = await create();
        await poll();
        expect(await lead.local("lead-assign-workers", { workers: [worker] })).toMatchObject({
          lead: { sessionId, paused: false },
        });
        await lead.local("lead-update", {
          scope: question ? { answers: true } : { approvals: ["command"] },
        });
        await poll();
        writeFileSync(modeFile, question ? "question" : "worker-approval");
        const subscription = await rpc("sessions.subscribe", { sessionId: worker });
        const waiting = Promise.withResolvers<void>();
        const waitingStatus = question ? "waiting-input" : "waiting-approval";
        sessionNotifications = (event) => {
          const frame = event as SessionStreamEvent;
          if (
            frame.subscriptionId === subscription.subscriptionId &&
            frame.type === "state" &&
            frame.payload.status === waitingStatus
          )
            waiting.resolve();
        };
        const control = async () => {
          const reply = await lead.postRaw("/v1/lead-call", {
            name: question ? "worker_answer" : "worker_approve",
            input: question
              ? { worker: "worker-1", question: requestId, answers: { "Choose fixture?": answer } }
              : { worker: "worker-1", approval: requestId, decision: "accept" },
          });
          expect(reply.status).toBe(200);
          return JSON.parse(reply.body.text);
        };
        const matched = () =>
          frames().filter(
            (frame) => frame.type === "control_response" && frame.response.request_id === requestId,
          );
        try {
          expect((await send(worker)).status).toBe(200);
          await waiting.promise;
          const observed = await live(worker);
          expect(observed).toMatchObject({
            status: waitingStatus,
            ...(question ? { questions: [{ requestId }] } : { approvals: [{ requestId }] }),
          });
          const healthy = age === 35_000;
          const cut = afterDispatchCommit(() => clock.mockReturnValue(start + age));
          try {
            let result: { accepted: boolean; requestId: string };
            await awaitTurnResult(worker, async () => {
              result = await control();
              expect.soft(result).toMatchObject(
                healthy
                  ? { accepted: true, controlOutcome: "accepted" }
                  : {
                      accepted: false,
                      reason: "lead-unavailable",
                      controlOutcome: "not-dispatched",
                    },
              );
              return result.accepted;
            });
            expect(cut.commits()).toBe(1);
            expect
              .soft(
                readControlReceipt(data, {
                  requestId: result!.requestId,
                  deviceId: "agentkib-local-owner",
                }),
              )
              .toMatchObject({
                sessionId: worker,
                operation,
                status: healthy ? "accepted" : "not-dispatched",
              });
            expect.soft(matched()).toHaveLength(healthy ? 1 : 0);
            if (!healthy) {
              expect(await live(worker)).toMatchObject({
                status: waitingStatus,
                ...(question
                  ? { questions: observed.questions }
                  : { approvals: observed.approvals }),
              });
            }
          } finally {
            cut.restore();
          }
          if (!healthy) {
            await lead.reconnect();
            await poll();
            await awaitTurnResult(worker, async () => {
              expect(await control()).toMatchObject({ accepted: true, controlOutcome: "accepted" });
            });
          }
          expect(matched()).toEqual([
            expect.objectContaining({
              response: expect.objectContaining({
                request_id: requestId,
                response: {
                  behavior: "allow",
                  updatedInput: question
                    ? expect.objectContaining({
                        answers: expect.objectContaining({ "Choose fixture?": answer }),
                      })
                    : { command: "printf fixture" },
                },
              }),
            }),
          ]);
        } finally {
          sessionNotifications = undefined;
          await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
          clock.mockRestore();
        }
      },
    );

    it("keeps the original answer receipt when the managed workspace cannot be read after delivery", async () => {
      writeFileSync(modeFile, "question");
      const sessionId = await create();
      const subscription = await rpc("sessions.subscribe", { sessionId });
      let ready!: () => void;
      let settled!: () => void;
      const question = new Promise<void>((resolve) => (ready = resolve));
      const finished = new Promise<void>((resolve) => (settled = resolve));
      let waiting = false;
      sessionNotifications = (event) => {
        const value = event as { sessionId: string; type: string; payload: { status?: string } };
        if (value.sessionId !== sessionId || value.type !== "state") return;
        if (value.payload.status === "waiting-input") {
          waiting = true;
          ready();
        }
        if (waiting && value.payload.status === "idle") settled();
      };
      try {
        expect((await send(sessionId)).status).toBe(200);
        await question;
        const state = await live(sessionId);
        const answer = ClaudeManagedRunnerProcess.prototype.answer;
        let workspaceReadFailed = false;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "answer").mockImplementationOnce(
          async function (this: ClaudeManagedRunnerProcess, ...args) {
            await answer.apply(this, args);
            vi.spyOn(BackendStore.prototype, "workspacePath").mockImplementationOnce(() => {
              workspaceReadFailed = true;
              throw new Error("Workspace does not exist");
            });
          },
        );
        const body = {
          bootId,
          sessionId,
          requestId: randomUUID(),
          expectedRevision: state.revision,
          turnId: state.turnId,
          questionId: "question-native",
          answers: { "Choose fixture?": ["A"] },
        };
        const reply = await http("/answer", body);
        expect(workspaceReadFailed).toBe(true);
        expect(reply).toMatchObject({
          status: 200,
          body: { accepted: true, controlOutcome: "accepted", requestId: body.requestId },
        });
        expect(reply.body).not.toHaveProperty("live");
        await finished;
        expect(await http(`/requests/${body.requestId}`)).toMatchObject({
          status: 200,
          body: { found: true, status: "accepted", ack: reply.body },
        });
        expect(await http("/answer", body)).toMatchObject({ status: 200, body: reply.body });
        expect(frames().filter((row) => row.type === "control_response")).toMatchObject([
          { response: { request_id: "question-native" } },
        ]);
      } finally {
        sessionNotifications = undefined;
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
    });

    it("does not dispatch queued work after the originating device is revoked", async () => {
      const sessionId = await create();
      expect((await action(sessionId, "queue-add", { text: "never execute" })).status).toBe(200);
      await service.request({ operation: "revoke", id: deviceId });
      await shared.claudeScheduler!.tick();
      expect(frames().filter((row) => row.type === "user")).toHaveLength(0);
      const state = await rpc("claude.managed", { operation: "schedule-list", sessionId });
      expect(state.sessions[0].paused).toBe(true);
    });

    it("keeps a revoked pairing's late queue entry undispatched after resume and re-pairing", async () => {
      const sessionId = await create();
      const initial = await live(sessionId);
      const previousDeviceId = deviceId;
      const requestId = randomUUID();
      const enteredRuntime = Promise.withResolvers<void>();
      const continueRequest = Promise.withResolvers<void>();
      const runtimeRequest = service.options.runtimeRequest!;
      vi.spyOn(service.options, "runtimeRequest").mockImplementation(async (value) => {
        const request = value as { operation: string; requestId?: string };
        if (request.operation === "queue-add" && request.requestId === requestId) {
          enteredRuntime.resolve();
          await continueRequest.promise;
        }
        return runtimeRequest(value);
      });
      const pending = action(sessionId, "queue-add", { requestId, text: "revoked input" });
      try {
        await Promise.race([
          enteredRuntime.promise,
          pending.then((result) => {
            throw new Error(`Queue request did not reach the runtime gate: ${result.status}`);
          }),
        ]);
        await service.request({ operation: "revoke", id: previousDeviceId });
      } finally {
        continueRequest.resolve();
        await pending;
      }

      const store = new ClaudeHostStateStore(data, initial.runtimeBootId);
      const scheduler = shared.claudeScheduler!;
      const scheduling = vi.spyOn(service.options, "claudeManagedRequest");
      const pauseCount = () =>
        scheduling.mock.calls.filter(([value]) => {
          const entry = value as { operation: string; sessionId?: string };
          return entry.operation === "schedule-pause" && entry.sessionId === sessionId;
        }).length;
      const expectPaused = () => {
        expect(store.peek(sessionId)).toMatchObject({
          paused: true,
          reason: "authorization-revoked",
          work: [
            { originRequestId: requestId, originDeviceId: previousDeviceId, status: "pending" },
          ],
        });
        expect(nativeUserInputs()).toEqual([]);
      };
      const resume = async () => {
        const previousPauses = pauseCount();
        const current = await rpc("claude.managed", { operation: "live", sessionId });
        expect(
          await service.localRequest("/managed/action", {
            operation: "queue-resume",
            agent: "claude-code",
            sessionId,
            bootId,
            expectedRevision: current.revision,
            requestId: randomUUID(),
          }),
        ).toMatchObject({ status: 200, body: { accepted: true } });
        await scheduler.tick();
        expect(pauseCount()).toBe(previousPauses + 1);
        expectPaused();
      };

      await scheduler.tick();
      expectPaused();
      await resume();

      const access = await http("/access", undefined, "");
      cookie = access.cookies![0]!.split(";")[0]!;
      csrf = access.body.csrfToken;
      const code = (await service.request({ operation: "generate-code", access: "full" })).code!
        .value;
      const paired = await http("/pair", { code, name: "Offline phone" });
      expect(paired.status).toBe(200);
      expect(paired.body.device.id).not.toBe(previousDeviceId);
      await resume();
    });

    it.each([
      { channel: "desktop", mode: "approval", decision: "deny" },
      { channel: "desktop", mode: "question", note: "Desktop preview note" },
      { channel: "paired", mode: "approval", decision: "allow" },
      { channel: "paired", mode: "approval", decision: "allow", staleApproval: true },
      { channel: "paired", mode: "question" },
      { channel: "paired", mode: "question", note: "Paired preview note" },
    ])(
      "continues the same native $mode turn after the $channel decision (case %#)",
      async ({ channel, mode, decision, note, staleApproval }) => {
        if (channel === "desktop" && mode === "question") {
          await service.dispose();
          await startService(true);
          const access = await http("/access");
          csrf = access.body.csrfToken;
          bootId = access.body.bootId;
          expect(await service.localRequest("/access")).toMatchObject({
            status: 200,
            body: { answerNotesVersion: REMOTE_FEATURE_VERSIONS.answerNotesVersion },
          });
        }
        writeFileSync(modeFile, mode);
        const sessionId = await create();
        const request = (path: string, body?: Record<string, unknown>) =>
          channel === "desktop" ? service.localRequest(path, body) : http(path, body);
        expect(
          (
            await request("/send", {
              sessionId,
              bootId,
              expectedRevision: (await live(sessionId)).revision,
              requestId: randomUUID(),
              text: "offline input",
            })
          ).status,
        ).toBe(200);
        await expect
          .poll(async () => (await live(sessionId)).status)
          .toBe(mode === "approval" ? "waiting-approval" : "waiting-input");
        const catalog = await http("/catalog?taskSummary=1");
        expect(catalog.status, catalog.body.error).toBe(200);
        const group = mode === "approval" ? "pendingApproval" : "pendingAnswer";
        expect(catalog.body.taskSummary.groups[group]).toMatchObject({
          count: 1,
          entries: [{ sessionId, agent: "claude-code", workspaceId: "workspace" }],
        });
        const state = await live(sessionId);
        if (mode === "approval") {
          expect(state.approvals).toMatchObject([
            {
              requestId: "approval-native",
              turnId: state.turnId,
              supported: true,
              availableDecisions: ["allow", "deny"],
            },
          ]);
        } else {
          expect(state.questions).toMatchObject([
            {
              requestId: "question-native",
              turnId: state.turnId,
              supported: true,
              questions: [
                {
                  id: "Choose fixture?",
                  options: [{ label: "A", preview: "Preview A" }, { label: "B" }],
                },
              ],
            },
          ]);
        }
        const route = mode === "approval" ? "/approve" : "/answer";
        const body = {
          bootId,
          sessionId,
          requestId: randomUUID(),
          expectedRevision: state.revision,
          turnId: state.turnId,
          ...(mode === "approval"
            ? { approvalId: "approval-native", decision }
            : {
                questionId: "question-native",
                answers: { "Choose fixture?": ["A"] },
                ...(note ? { answerNotes: { "Choose fixture?": note } } : {}),
              }),
        };
        if (staleApproval) {
          const stale = await request(route, {
            ...body,
            requestId: randomUUID(),
            expectedRevision: state.revision - 1,
          });
          expect(stale).toMatchObject({
            status: 409,
            body: { error: "stale_state", controlOutcome: "not-dispatched" },
          });
          expect(frames().filter((row) => row.type === "control_response")).toEqual([]);
          expect((await live(sessionId)).approvals).toEqual(state.approvals);
        }
        const response = await request(route, body);
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        await idle(sessionId);
        if (note) {
          const replay = await request(route, body);
          expect(replay.status, JSON.stringify(replay.body)).toBe(200);
          const changed = await request(route, {
            ...body,
            answerNotes: { "Choose fixture?": "Different note" },
          });
          expect(changed.status, JSON.stringify(changed.body)).toBe(500);
          expect(changed.body).toMatchObject({ controlOutcome: "unknown" });
        }
        expect((await request(route, { ...body, requestId: randomUUID() })).status).toBe(409);
        const delivered = frames();
        expect(delivered.filter((row) => row.type === "user")).toHaveLength(1);
        expect(delivered.filter((row) => row.type === "control_response")).toMatchObject([
          {
            response: {
              request_id: mode === "approval" ? "approval-native" : "question-native",
              response:
                mode === "question"
                  ? {
                      behavior: "allow",
                      updatedInput: {
                        answers: { "Choose fixture?": "A" },
                        annotations: {
                          "Choose fixture?": {
                            preview: "Preview A",
                            ...(note ? { notes: note } : {}),
                          },
                        },
                      },
                    }
                  : decision === "allow"
                    ? {
                        behavior: "allow",
                        updatedInput: { file_path: join(workspace, "notes.txt") },
                      }
                    : { behavior: "deny", message: "Denied by the user" },
            },
          },
        ]);
        const history = await http(`/events?sessionId=${sessionId}`);
        expect(history.status).toBe(200);
        expect(history.body.events).toContainEqual(
          expect.objectContaining({ kind: "agent-message", content: "Offline response" }),
        );
        if (mode === "question") {
          const answer = { preview: "Preview A", ...(note && { notes: note }) };
          const transcript = join(
            environment.CLAUDE_CONFIG_DIR!,
            "projects",
            workspace.replace(/[^a-zA-Z0-9]/g, "-"),
            `${state.sourceSessionId}.jsonl`,
          );
          const recorded = readFileSync(transcript, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter((row) => row.toolUseResult);
          expect(recorded).toMatchObject([
            {
              toolUseResult: {
                answers: { "Choose fixture?": "A" },
                annotations: { "Choose fixture?": answer },
              },
            },
          ]);
          expect(history.body.events).toContainEqual(
            expect.objectContaining({
              questionnaire: expect.objectContaining({
                status: "answered",
                questions: [expect.objectContaining({ answer: { selected: ["A"], ...answer } })],
              }),
            }),
          );
        }
      },
    );

    it("delivers a pasted desktop PNG as an inline native Claude image", async () => {
      const sessionId = await create();
      const data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=";
      const query = new URLSearchParams({ sessionId, name: "Screenshot.png", mime: "image/png" });
      const upload = await service.localRequest(
        `/attachments?${query}`,
        undefined,
        Buffer.from(data, "base64"),
      );
      expect(upload.status, JSON.stringify(upload.body)).toBe(201);
      expect(upload.body).toMatchObject({ mime: "image/png" });
      const attachment = upload.body as { id: string };
      const sent = await service.localRequest("/send", {
        sessionId,
        bootId,
        requestId: randomUUID(),
        expectedRevision: (await live(sessionId)).revision,
        text: "Look at this screenshot",
        attachmentIds: [attachment.id],
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      await idle(sessionId);
      expect(frames().filter((row) => row.type === "user")).toMatchObject([
        {
          message: {
            content: [
              { type: "text", text: "Look at this screenshot" },
              { type: "image", source: { type: "base64", media_type: "image/png", data } },
            ],
          },
        },
      ]);
    });

    it.each([false, true])(
      "cancels the active turn and preserves the user queue and goal (explicit queue pause: %s)",
      async (explicitPause) => {
        writeFileSync(modeFile, "hold");
        const sessionId = await create();
        const objective = "Keep this goal available for the user";
        const queuedText = "Keep this user message";
        const reportText = "A Worker completed after the stop";
        const reportId = randomUUID();
        const goal = await action(sessionId, "goal-set", { objective });
        expect(goal.status, JSON.stringify(goal.body)).toBe(200);
        await shared.claudeScheduler!.tick();
        expect(await live(sessionId)).toMatchObject({ status: "running" });
        const queued = await action(sessionId, "queue-add", { text: queuedText });
        expect(queued.status, JSON.stringify(queued.body)).toBe(200);
        if (explicitPause) expect((await action(sessionId, "queue-pause")).status).toBe(200);

        const state = await live(sessionId);
        const stopped = await http("/stop", {
          bootId,
          sessionId,
          requestId: randomUUID(),
          expectedRevision: state.revision,
          turnId: state.turnId,
        });
        expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
        expect(await live(sessionId)).toMatchObject({ status: "idle", lastOutcome: "cancelled" });
        expect(frames().filter((row) => row.type === "user")).toHaveLength(1);

        await rpc("claude.managed", { operation: "lead-designate", sessionId, deviceId });
        const host = new ClaudeHostStateStore(data, state.runtimeBootId);
        host.addReport(sessionId, deviceId, reportText, reportId);
        writeFileSync(modeFile, "ordinary");
        if (explicitPause) await shared.claudeScheduler!.tick();
        else await awaitScheduledResult(sessionId);
        await shared.claudeScheduler!.tick();

        const queue = (await http(`/managed/queue?sessionId=${sessionId}`)).body;
        expect(queue).toMatchObject({
          paused: true,
          data: [{ text: queuedText, status: "pending" }],
        });
        expect((await http(`/managed/goals?sessionId=${sessionId}`)).body.goal).toMatchObject({
          objective,
          status: "paused",
        });
        expect(
          host.read(sessionId).work.find((item) => item.workerReportIds?.includes(reportId)),
        ).toMatchObject({ status: explicitPause ? "pending" : "succeeded" });
        expect(
          frames()
            .filter((row) => row.type === "user")
            .slice(1)
            .map((row) => row.message.content),
        ).toEqual(explicitPause ? [] : [reportText]);
      },
    );

    it.each(["send", "queue-add"] as const)(
      "rechecks a stopped Lead at the Claude Worker %s boundary",
      async (operation) => {
        const lead = await create();
        const worker = await create();
        const assigned = await rpc("claude.managed", {
          operation: "lead-assign-workers",
          sessionId: lead,
          deviceId: "agentkib-local-owner",
          workers: [worker],
        });
        expect(assigned.lead.workers).toHaveLength(1);
        await awaitTurnResult(lead, async () => {
          expect((await send(lead, "Start the Lead")).status).toBe(200);
        });
        const args = frames().find((frame) => frame.args?.includes("--mcp-config"))!
          .args as string[];
        const { mcpServers } = JSON.parse(
          readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"),
        );
        const headers = new Headers({
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        });
        const post = (message: Record<string, unknown>) =>
          fetch(mcpServers.agentkib_workers.url, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", ...message }),
          });
        const init = await post({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "delegation-barrier", version: "1" },
          },
        });
        expect(init.ok).toBe(true);
        headers.set("mcp-session-id", init.headers.get("mcp-session-id")!);
        await init.text();
        await (await post({ method: "notifications/initialized" })).text();
        if (operation === "queue-add") {
          writeFileSync(modeFile, "hold");
          expect((await send(worker, "Run a personal turn")).status).toBe(200);
        }
        const state = await live(worker);
        const registry = new LeadRegistry(data, state.runtimeBootId);
        const reached = vi.fn(() =>
          registry.update(lead, (record) => {
            record.paused = true;
            record.reason = "user-paused";
          }),
        );
        const runnerSend = ClaudeManagedRunnerProcess.prototype.send;
        const hostCommand = ClaudeHostStateStore.prototype.command;
        const barrier =
          operation === "send"
            ? vi
                .spyOn(ClaudeManagedRunnerProcess.prototype, "send")
                .mockImplementationOnce(async function (
                  this: ClaudeManagedRunnerProcess,
                  ...inputs
                ) {
                  reached();
                  return runnerSend.call(this, ...inputs);
                })
            : vi.spyOn(ClaudeHostStateStore.prototype, "command").mockImplementationOnce(function (
                this: ClaudeHostStateStore,
                ...inputs
              ) {
                reached();
                return hostCommand.call(this, ...inputs);
              });
        try {
          const response = await post({
            id: 2,
            method: "tools/call",
            params: {
              name: "worker_send",
              arguments: { worker: "worker-1", text: "Stopped Lead task" },
            },
          });
          expect(response.ok).toBe(true);
          const { result } = await response.json();
          expect(JSON.parse(result.content[0].text)).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "delegation-paused",
          });
          expect(reached).toHaveBeenCalledTimes(1);
          expect(
            frames()
              .filter((row) => row.type === "user")
              .map((row) => row.message.content),
          ).not.toEqual(expect.arrayContaining([expect.stringContaining("Stopped Lead task")]));
          expect(new ClaudeHostStateStore(data, state.runtimeBootId).read(worker).work).toEqual([]);
        } finally {
          barrier.mockRestore();
        }
      },
    );

    it.each([
      "usage-limit",
      "user-paused",
      "scheduled-input-unconfirmed",
      "upgrade-confirmation-required",
      "authorization-changed",
      "empty",
      "legacy",
      "old-runtime",
    ] as const)(
      "preserves the order of a %s queue when the person sends a new message",
      async (scenario) => {
        if (scenario === "old-runtime") {
          service.options.scopeRuntime = () => ({ boot: "legacy-runtime", capabilities: [] });
          expect((await http("/access")).body).not.toHaveProperty("sendQueueVersion");
        }
        const sessionId = await create();
        await awaitTurnResult(sessionId, async () => {
          expect(await send(sessionId, "first turn")).toMatchObject({ status: 200 });
        });
        if (scenario !== "empty") {
          for (const text of ["older first", "older second"])
            expect(await action(sessionId, "queue-add", { text })).toMatchObject({ status: 200 });
        }
        const current = await live(sessionId);
        const host = new ClaudeHostStateStore(data, current.runtimeBootId);
        if (scenario === "user-paused") {
          expect(await action(sessionId, "queue-pause")).toMatchObject({ status: 200 });
        } else if (["usage-limit", "empty", "legacy", "old-runtime"].includes(scenario)) {
          const resetsAt = Date.now() + 60_000;
          host.update(sessionId, (state) => {
            state.paused = true;
            state.reason = "usage-limit";
            state.usageLimit = {
              agent: "claude-code",
              resetsAt,
              continueAt: resetsAt,
              kind: "five-hour",
              scope: null,
              message: "Synthetic quota hold",
              manual: null,
              autoContinues: 0,
              deviceId: "agentkib-local-owner",
              bootId: current.runtimeBootId,
            };
          });
        } else if (scenario === "upgrade-confirmation-required") {
          host.update(sessionId, (state) => {
            state.paused = true;
            state.reason = "cancelled";
            for (const item of state.work) item.requiresUpgradeResume = true;
          });
        } else {
          host.pause(sessionId, scenario);
          if (scenario === "scheduled-input-unconfirmed")
            host.update(sessionId, (state) => {
              state.work[0]!.status = "unknown";
            });
        }

        const requestId = randomUUID();
        const revision = (await live(sessionId)).revision;
        const submit = (allowQueue = scenario !== "legacy") =>
          send(sessionId, "continue", {
            requestId,
            expectedRevision: revision,
            ...(allowQueue && { allowQueue: true }),
          });
        if (scenario === "legacy" || scenario === "old-runtime") {
          let direct: Awaited<ReturnType<typeof submit>> | undefined;
          await awaitTurnResult(sessionId, async () => {
            direct = await submit();
            expect(direct).toMatchObject({ status: 200, body: { accepted: true } });
            expect(direct.body.status).not.toBe("queued");
          });
          if (scenario === "legacy") {
            const beforeReplay = host.read(sessionId).work;
            expect(beforeReplay.map(({ input }) => input)).toEqual(["older first", "older second"]);
            const replay = await submit(true);
            expect(replay.status).toBe(200);
            expect(replay.body).toEqual(direct!.body);
            expect(host.read(sessionId).work).toEqual(beforeReplay);
          }
          expect(nativeUserInputs()).toEqual(["first turn", "continue"]);
          return;
        }
        if (scenario !== "usage-limit") {
          await awaitTurnResult(sessionId, async () => {
            expect(await submit()).toMatchObject({ status: 200 });
          });
          await shared.claudeScheduler!.tick();
          expect(nativeUserInputs()).toEqual(["first turn", "continue"]);
          const after = host.read(sessionId);
          expect(after).toMatchObject({
            paused: scenario !== "empty",
            reason:
              scenario === "empty"
                ? null
                : scenario === "upgrade-confirmation-required"
                  ? "cancelled"
                  : scenario,
          });
          expect(after.work.map(({ status }) => status)).toEqual(
            scenario === "empty"
              ? []
              : [scenario === "scheduled-input-unconfirmed" ? "unknown" : "pending", "pending"],
          );
          return;
        }

        const result = await submit();
        expect(result).toMatchObject({
          status: 200,
          body: {
            accepted: true,
            completed: false,
            status: "queued",
            requestId,
            queuedSubmission: { clientUserMessageId: requestId, status: "pending" },
          },
        });
        const replay = await submit(false);
        expect(replay.status).toBe(200);
        expect(replay.body).toEqual(result.body);
        expect(nativeUserInputs()).toEqual(["first turn"]);
        expect(host.read(sessionId).work.map((item) => item.input)).toEqual([
          "older first",
          "older second",
          "continue",
        ]);
        for (let index = 0; index < 3; index++) await awaitScheduledResult(sessionId);
        expect(nativeUserInputs()).toEqual([
          "first turn",
          "older first",
          "older second",
          "continue",
        ]);
        expect(host.read(sessionId)).toMatchObject({
          paused: false,
          reason: null,
          usageLimit: null,
        });
        expect(host.read(sessionId).work.map((item) => item.status)).toEqual([
          "succeeded",
          "succeeded",
          "succeeded",
        ]);
        expect((await submit()).body).toEqual(result.body);
        await shared.claudeScheduler!.tick();
        expect(nativeUserInputs()).toHaveLength(4);
      },
    );

    it("releases held Lead reports behind the person's newly queued send", async () => {
      const sessionId = await createReportLead();
      const current = await live(sessionId);
      const registry = new LeadRegistry(data, current.runtimeBootId);
      const host = new ClaudeHostStateStore(data, current.runtimeBootId);
      const reportText = "Worker report held by the Project Agent";
      expect(await action(sessionId, "queue-add", { text: "Older input" })).toMatchObject({
        status: 200,
      });
      host.pause(sessionId, "usage-limit");
      seedLeadFixture(registry, sessionId, (lead) => {
        lead.scope.maxAutoTurns = 2;
        lead.autoTurns = 2;
        lead.paused = true;
        lead.reason = "auto-turn-limit";
        lead.pendingReports.push(reportText);
      });
      expect(registry.get(sessionId)).toMatchObject({ paused: true, pendingReports: [reportText] });

      const reportQueued = Promise.withResolvers<void>();
      const addReport = ClaudeHostStateStore.prototype.addReport;
      const report = vi
        .spyOn(ClaudeHostStateStore.prototype, "addReport")
        .mockImplementation(function (this: ClaudeHostStateStore, ...args) {
          const merged = addReport.apply(this, args);
          if (args[0] === sessionId && args[2] === reportText) reportQueued.resolve();
          return merged;
        });
      try {
        const submitted = await send(sessionId, "Continue after older input", { allowQueue: true });
        expect(submitted).toMatchObject({ status: 200, body: { status: "queued" } });
        expect(registry.get(sessionId)).toMatchObject({
          paused: false,
          reason: null,
          autoTurns: 0,
          pendingReports: [],
        });
        await reportQueued.promise;
        const expected = ["Older input", "Continue after older input", reportText];
        expect(host.read(sessionId).work.map(({ input }) => input)).toEqual(expected);
        expect(nativeUserInputs()).toEqual([]);
        for (const _ of expected) await awaitScheduledResult(sessionId);
        expect(nativeUserInputs()).toEqual(expected);
      } finally {
        report.mockRestore();
      }
    });

    it.each([
      "user",
      "empty-user-pause",
      "worker-stop",
      "system",
      "usage-limit",
      "expired-usage-limit",
      "lead-held",
    ] as const)(
      "admits queued Worker tasks according to the %s pause while allowing the person's queue edit",
      async (pause) => {
        // The queue actions below must run between explicit scans. A scan started by a
        // timer or a report wake can otherwise reserve the Web admission during the edit.
        const scheduler = shared.claudeScheduler!;
        const scanner = scheduler as unknown as {
          timer?: ReturnType<typeof setTimeout>;
          arm(delay: number): void;
        };
        clearTimeout(scanner.timer);
        vi.spyOn(scanner, "arm").mockImplementation(() => {});
        vi.spyOn(scheduler, "wake").mockImplementation(() => {});
        await scheduler.tick();

        const lead = await create();
        const worker = await create();
        const assignment = await rpc("claude.managed", {
          operation: "lead-assign-workers",
          sessionId: lead,
          deviceId: "agentkib-local-owner",
          workers: [worker],
        });
        expect(assignment.lead.workers).toMatchObject([{ sessionId: worker, name: "worker-1" }]);
        expect((await action(lead, "queue-add", { text: "Start the Project Agent" })).status).toBe(
          200,
        );
        await awaitScheduledResult(lead);
        const args = frames().find((frame) => frame.args?.includes("--mcp-config"))!
          .args as string[];
        const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"));
        const url = config.mcpServers.agentkib_workers.url as string;
        const headers = {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        };
        const call = (method: string, params?: object, id?: number) =>
          fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
          });
        const initialized = await call(
          "initialize",
          {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "paused-worker-test", version: "1" },
          },
          1,
        );
        expect(initialized.ok).toBe(true);
        const connection = initialized.headers.get("mcp-session-id");
        expect(connection).toBeTruthy();
        Object.assign(headers, { "mcp-session-id": connection });
        await initialized.text();
        await (await call("notifications/initialized")).text();

        const userPaused = pause === "user";
        const clearsEmptyPause = pause === "empty-user-pause";
        const workerStopped = pause === "worker-stop";
        const expired = pause === "expired-usage-limit";
        if (userPaused || clearsEmptyPause || workerStopped) writeFileSync(modeFile, "hold");
        const dispatchFirst = async () => {
          const first = await send(worker, "The first Worker turn");
          expect(first.status, JSON.stringify(first.body)).toBe(200);
        };
        if (userPaused || clearsEmptyPause || workerStopped) await dispatchFirst();
        else await awaitTurnResult(worker, dispatchFirst);
        const state = await live(worker);
        expect(state.sourceSessionId).toEqual(expect.any(String));
        const taskInputs = () =>
          frames()
            .filter((row) => row.type === "user" && row.session_id === state.sourceSessionId)
            .map((row) => row.message.content);
        const host = new ClaudeHostStateStore(data, state.runtimeBootId);
        const resetsAt = Date.now() + (expired ? -1 : 60_000);
        const workerSend = async (text: string, id: number) => {
          const response = await call(
            "tools/call",
            { name: "worker_send", arguments: { worker: "worker-1", text } },
            id,
          );
          expect(response.ok).toBe(true);
          return JSON.parse((await response.json()).result.content[0].text);
        };
        if (clearsEmptyPause) {
          expect((await action(worker, "queue-add", { text: "Cancel this item" })).status).toBe(
            200,
          );
          expect((await action(worker, "queue-pause")).status).toBe(200);
          const queue = (await http(`/managed/queue?sessionId=${worker}`)).body;
          expect(queue).toMatchObject({ paused: true, data: [{ id: expect.any(String) }] });
          expect(await workerSend("Blocked while paused", 11)).toMatchObject({
            accepted: false,
            reason: "worker-queue-paused",
            controlOutcome: "not-dispatched",
          });
          expect(
            await action(worker, "queue-delete", { queuedSubmissionId: queue.data[0].id }),
          ).toMatchObject({ status: 200 });
          expect((await http(`/managed/queue?sessionId=${worker}`)).body).toMatchObject({
            paused: false,
            data: [],
          });
          expect(await workerSend("Queue first task after deletion", 12)).toMatchObject({
            accepted: true,
            operation: "queue-add",
            controlOutcome: "accepted",
          });
          expect(taskInputs()).toEqual(["The first Worker turn"]);
          return;
        }
        if (userPaused) {
          const queuedBeforeStop = await action(worker, "queue-add", {
            text: "Keep the old queue",
          });
          expect(queuedBeforeStop.status).toBe(200);
          const stopped = await http("/stop", {
            bootId,
            sessionId: worker,
            requestId: randomUUID(),
            expectedRevision: state.revision,
            turnId: state.turnId,
          });
          expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
          expect(await live(worker)).toMatchObject({
            status: "idle",
            lastOutcome: "cancelled",
            schedule: { paused: true },
          });
          const readWhileIdle = await call(
            "tools/call",
            { name: "worker_read", arguments: { worker: "worker-1" } },
            10,
          );
          expect(JSON.parse((await readWhileIdle.json()).result.content[0].text)).toMatchObject({
            queue: { paused: true, reason: "user", requiresResume: true, canQueue: false },
          });
          expect(await workerSend("Keep the Worker busy", 11)).toMatchObject({
            accepted: true,
            operation: "send",
            controlOutcome: "accepted",
          });
          expect(await live(worker)).toMatchObject({ status: "running" });
        } else if (workerStopped) {
          const stopped = await call(
            "tools/call",
            { name: "worker_stop", arguments: { worker: "worker-1" } },
            11,
          );
          expect(JSON.parse((await stopped.json()).result.content[0].text)).toMatchObject({
            accepted: true,
          });
          expect(await live(worker)).toMatchObject({ status: "idle", lastOutcome: "cancelled" });
        } else if (pause === "system") {
          host.pause(worker, "turn-failed");
        } else {
          host.update(worker, (snapshot) => {
            snapshot.paused = true;
            snapshot.reason = "usage-limit";
            snapshot.usageLimit = {
              agent: "claude-code",
              resetsAt,
              continueAt: expired ? null : resetsAt,
              kind: "five-hour",
              scope: null,
              message: "Synthetic quota hold",
              manual: expired ? "off" : null,
              autoContinues: 0,
              deviceId: "agentkib-local-owner",
              bootId: state.runtimeBootId,
            };
          });
        }
        if (workerStopped || expired) {
          writeFileSync(modeFile, "ordinary");
          const task = "Dispatch once while the Worker is idle";
          await awaitTurnResult(worker, async () => {
            expect(await workerSend(task, 12)).toMatchObject({
              accepted: true,
              controlOutcome: "accepted",
              operation: "send",
            });
          });
          expect(
            taskInputs().filter((input) => typeof input === "string" && input.includes(task)),
          ).toHaveLength(1);
          return;
        }
        expect(await live(worker)).toMatchObject({
          status: userPaused ? "running" : "idle",
          schedule: { paused: userPaused, workerQueueRequiresResume: userPaused },
        });
        const queuedTask = await call(
          "tools/call",
          { name: "worker_send", arguments: { worker: "worker-1", text: "Worker follow-up" } },
          2,
        );
        expect(queuedTask.ok).toBe(true);
        const { result } = await queuedTask.json();
        const receipt = JSON.parse(result.content[0].text);
        if (userPaused)
          expect(receipt).toMatchObject({
            accepted: false,
            reason: "worker-queue-paused",
            controlOutcome: "not-dispatched",
          });
        else
          expect(receipt).toMatchObject({
            accepted: true,
            controlOutcome: "accepted",
            operation: "queue-add",
          });
        if (pause === "lead-held") {
          const registry = new LeadRegistry(data, state.runtimeBootId);
          registry.update(lead, (record) => {
            record.paused = true;
            record.reason = "user-paused";
          });
          host.personSent(worker);
          await awaitTurnResult(worker, async () => {
            expect(
              await send(worker, "Personal message while the Lead is paused", { allowQueue: true }),
            ).toMatchObject({
              status: 200,
            });
          });
          await shared.claudeScheduler!.tick();
          expect(taskInputs()).toEqual([
            "The first Worker turn",
            "Personal message while the Lead is paused",
          ]);
          expect(host.read(worker).work.filter(({ status }) => status === "pending")).toMatchObject(
            [{ input: expect.stringContaining("Worker follow-up") }],
          );
          return;
        }
        const read = await call(
          "tools/call",
          { name: "worker_read", arguments: { worker: "worker-1" } },
          3,
        );
        const summary = JSON.parse((await read.json()).result.content[0].text);
        const queue = {
          paused: true,
          reason: pause,
          requiresResume: userPaused,
          canQueue: !userPaused,
        };
        expect(summary.queue).toEqual(queue);
        const listed = await call("tools/call", { name: "worker_list", arguments: {} }, 4);
        expect(JSON.parse((await listed.json()).result.content[0].text)).toMatchObject({
          workers: [{ worker: "worker-1", queue }],
        });
        const accepted = await action(worker, "queue-add", { text: "Keep this queued draft" });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        expect(await live(worker)).toMatchObject({ schedule: { paused: userPaused } });
        expect((await http(`/managed/queue?sessionId=${worker}`)).body).toMatchObject({
          paused: userPaused,
          requiresResume: userPaused,
          data: [
            ...(userPaused
              ? [{ text: "Keep the old queue", status: "pending" }]
              : [{ text: expect.stringContaining("Worker follow-up"), status: "pending" }]),
            { text: "Keep this queued draft", status: "pending" },
          ],
        });
        const originalInputs = [
          "The first Worker turn",
          ...(userPaused ? [expect.stringContaining("Keep the Worker busy")] : []),
        ];
        expect(taskInputs()).toEqual(originalInputs);
        if (userPaused) return;

        if (pause === "usage-limit") {
          await shared.claudeScheduler!.tick();
          expect(taskInputs()).toEqual(originalInputs);
          const clock = vi.spyOn(Date, "now").mockReturnValue(resetsAt);
          try {
            await shared.claudeScheduler!.tick();
          } finally {
            clock.mockRestore();
          }
        }
        await awaitScheduledResult(worker);
        await awaitScheduledResult(worker);
        await shared.claudeScheduler!.tick();
        expect(taskInputs()).toEqual([
          ...originalInputs,
          expect.stringContaining("Worker follow-up"),
          "Keep this queued draft",
        ]);
      },
    );

    it.each([
      "read-only device",
      "revocation in flight",
      "another workspace",
      "invalid stop",
      "receipt replay",
    ])(
      "does not pause delegation after a stop denied or replayed by the host: %s",
      async (scenario) => {
        writeFileSync(modeFile, "hold");
        const sessionId = await createReportLead();
        expect((await send(sessionId)).status).toBe(200);
        const state = await live(sessionId);
        expect(state).toMatchObject({ status: "running", stopEnabled: true });
        const body = {
          bootId,
          sessionId,
          expectedRevision: state.revision,
          requestId: randomUUID(),
          turnId: state.turnId,
        };
        const status = async () =>
          (
            await rpc("claude.managed", {
              operation: "lead-status",
              sessionId,
              deviceId: "desktop-local",
            })
          ).lead;
        if (scenario === "read-only device") {
          await service.request({ operation: "set-access", id: deviceId, access: "read" });
          expect(await http("/stop", body)).toMatchObject({ status: 403 });
        } else if (scenario === "revocation in flight") {
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const currentScope = fetchWorkspaceScope;
          fetchWorkspaceScope = async () => {
            fetchWorkspaceScope = currentScope;
            entered.resolve();
            await release.promise;
            return currentScope();
          };
          const denied = http("/stop", body);
          await entered.promise;
          try {
            await service.request({ operation: "revoke", id: deviceId });
          } finally {
            release.resolve();
          }
          expect((await denied).status).toBeGreaterThanOrEqual(400);
        } else if (scenario === "another workspace") {
          fetchWorkspaceScope = async () => [
            { id: "another-workspace", name: "Another", path: workspace },
          ];
          expect(await http("/stop", body)).toMatchObject({ status: 403 });
        } else if (scenario === "invalid stop") {
          // The HTTP body validation cannot stand in for the provider's native turn check.
          expect((await http("/stop", { ...body, turnId: [] })).status).toBe(400);
          expect(
            await http("/stop", { ...body, requestId: randomUUID(), turnId: randomUUID() }),
          ).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
        } else {
          expect(await http("/stop", body)).toMatchObject({
            status: 200,
            body: { accepted: true },
          });
          expect(await status()).toMatchObject({ paused: true, reason: "user-paused" });
          await rpc("claude.managed", {
            operation: "lead-resume",
            sessionId,
            deviceId: "desktop-local",
          });
          expect(await http("/stop", body)).toMatchObject({
            status: 200,
            body: { accepted: true },
          });
        }
        expect(await status()).toMatchObject({ paused: false, reason: null });
      },
    );

    it.each(["desktop", "paired HTTP", "revoked at runtime"])(
      "leaves the Claude control queue free during send admission via %s",
      async (channel) => {
        const owner = deviceId;
        const revoked = channel === "revoked at runtime";
        writeFileSync(modeFile, "hold");
        const sessionId = await create();
        const first = await live(sessionId);
        const access = await service.localRequest("/access");
        const request = async (operation: string, fields: Record<string, unknown>) => {
          const body = { sessionId, requestId: randomUUID(), ...fields };
          if (revoked) {
            const result = await rpc("claude.managed", {
              ...body,
              operation,
              deviceId: owner,
              runtimeBootId: first.runtimeBootId,
              experimentalEnabled: true,
            });
            return { status: result.accepted ? 200 : 409, body: result };
          }
          return channel === "desktop"
            ? service.localRequest(`/${operation}`, {
                ...body,
                bootId: (access.body as { bootId: string }).bootId,
              })
            : http(`/${operation}`, { ...body, bootId });
        };
        const old = randomUUID();
        expect(
          await request("send", {
            requestId: old,
            expectedRevision: first.revision,
            text: "Original turn",
          }),
        ).toMatchObject({ status: 200 });
        const running = await live(sessionId);
        expect(running).toMatchObject({ status: "running", turnId: old, stopEnabled: true });
        const stopNative = ClaudeManagedRunnerProcess.prototype.stop;
        const stoppedTurns: string[] = [];
        const stopSpy = vi
          .spyOn(ClaudeManagedRunnerProcess.prototype, "stop")
          .mockImplementation(
            function (this: ClaudeManagedRunnerProcess, turnId, revision, beforeDispatch) {
              return stopNative.call(this, turnId, revision, () => {
                beforeDispatch?.();
                stoppedTurns.push(turnId);
              });
            },
          );
        const next = randomUUID();
        const waiting = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const wait = ClaudeSendHistory.prototype.waitForTurn;
        const gate = vi
          .spyOn(ClaudeSendHistory.prototype, "waitForTurn")
          .mockImplementation(async function (this: ClaudeSendHistory, id, input, observe) {
            if (input.requestId === next) {
              expect(observe()).toMatchObject({ status: "running", turnId: old });
              waiting.resolve();
              await release.promise;
            }
            if (!revoked) await wait.call(this, id, input, observe);
          });
        const pending = request("send", {
          requestId: next,
          expectedRevision: running.revision,
          text: "Send after waiting",
        });
        const marker = await Promise.race([
          waiting.promise.then(() => "waiting"),
          pending.then(() => "returned"),
        ]);
        try {
          expect(marker).toBe("waiting");
          if (revoked)
            await rpc("claude.managed", { operation: "schedule-invalidate", deviceId: owner });
          else {
            const stopped = await request("stop", {
              expectedRevision: running.revision,
              turnId: old,
            });
            expect(stopped, JSON.stringify(stopped.body)).toMatchObject({
              status: 200,
              body: { accepted: true },
            });
            expect(
              await rpc("claude.managed", {
                operation: "live",
                sessionId,
                experimentalEnabled: true,
              }),
            ).toMatchObject({
              status: "idle",
              turnId: old,
              lastOutcome: "cancelled",
            });
            expect(stoppedTurns).toEqual([old]);
          }
          expect(frames().filter(({ type, uuid }) => type === "user" && uuid === next)).toEqual([]);
          if (revoked) {
            release.resolve();
            expect(await pending).toMatchObject({
              status: 409,
              body: { error: "authorization-changed", controlOutcome: "not-dispatched" },
            });
          } else {
            writeFileSync(modeFile, "ordinary");
            await awaitTurnResult(sessionId, async () => {
              release.resolve();
              expect(await pending).toMatchObject({ status: 200, body: { accepted: true } });
            });
            expect(
              frames()
                .filter(({ type }) => type === "user")
                .map(({ uuid }) => uuid),
            ).toEqual([old, next]);
          }
        } finally {
          release.resolve();
          gate.mockRestore();
          stopSpy.mockRestore();
          await pending.catch(() => undefined);
        }
      },
    );

    it.each(["desktop", "paired HTTP"])(
      "stops an advancing turn once via %s and pauses its queue",
      async (channel) => {
        writeFileSync(modeFile, "hold-stream");
        const sessionId = await create();
        const subscription = await rpc("sessions.subscribe", { sessionId });
        const streamed = Promise.withResolvers<void>();
        sessionNotifications = (event) => {
          const frame = event as {
            sessionId: string;
            type: string;
            payload: { streamText?: string };
          };
          if (
            frame.sessionId === sessionId &&
            frame.type === "state" &&
            frame.payload.streamText === "delta ".repeat(32)
          )
            streamed.resolve();
        };
        const stop = ClaudeManagedRunnerProcess.prototype.stop;
        let nativeStops = 0;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "stop").mockImplementation(
          async function (this: ClaudeManagedRunnerProcess, turnId, revision, beforeDispatch) {
            return stop.call(this, turnId, revision, () => {
              beforeDispatch?.();
              nativeStops++;
            });
          },
        );
        const request = (body: Record<string, unknown>) =>
          channel === "desktop" ? service.localRequest("/stop", body) : http("/stop", body);
        try {
          const old = await live(sessionId);
          expect((await send(sessionId)).status).toBe(200);
          await streamed.promise;
          expect(
            (await action(sessionId, "queue-add", { text: "wait for confirmation" })).status,
          ).toBe(200);
          const state = await live(sessionId);
          expect(state).toMatchObject({ status: "running", stopEnabled: true });
          expect(state.revision).toBeGreaterThan(old.revision);
          const body = { bootId, sessionId, expectedRevision: old.revision, turnId: state.turnId };
          const stale = { ...body, requestId: randomUUID(), turnId: randomUUID() };
          const refused = { status: 409, body: { controlOutcome: "not-dispatched" } };
          expect(await request(stale)).toMatchObject(refused);
          expect(await request(stale)).toMatchObject(refused);
          expect(nativeStops).toBe(0);

          const clicks = await Promise.all([
            request({ ...body, requestId: randomUUID() }),
            request({ ...body, requestId: randomUUID() }),
          ]);
          expect(clicks.filter(({ status }) => status === 200)).toHaveLength(1);
          expect(clicks.find(({ status }) => status !== 200)).toMatchObject({
            status: 409,
            body: { controlOutcome: "not-dispatched" },
          });
          expect(nativeStops).toBe(1);
          expect(await live(sessionId)).toMatchObject({ status: "idle", turnId: state.turnId });
          await shared.claudeScheduler!.tick();
          expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
          expect((await http(`/managed/queue?sessionId=${sessionId}`)).body.paused).toBe(true);
        } finally {
          sessionNotifications = undefined;
          await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
        }
      },
    );

    it.each(["desktop", "paired HTTP"])(
      "steers an advancing Claude turn exactly once via %s",
      async (channel) => {
        writeFileSync(modeFile, "hold-stream");
        const sessionId = await create();
        const before = await live(sessionId);
        expect((await send(sessionId)).status).toBe(200);
        const current = await live(sessionId);
        expect(current).toMatchObject({ status: "running", turnId: expect.any(String) });
        expect(current.revision).toBeGreaterThan(before.revision);
        const request = (body: Record<string, unknown>) =>
          channel === "desktop"
            ? service.localRequest("/managed/action", body)
            : http("/managed/action", body);
        const resourcesRoute = `/managed/resources?sessionId=${sessionId}`;
        const resources =
          channel === "desktop"
            ? await service.localRequest(resourcesRoute)
            : await http(resourcesRoute);
        expect(resources.status).toBe(200);
        const file = (
          resources.body as { resources: { id: string; name: string }[] }
        ).resources.find((item: { name: string }) => item.name === "notes.txt");
        expect(file).toBeDefined();
        const body = {
          operation: "steer",
          agent: "claude-code",
          sessionId,
          bootId,
          requestId: randomUUID(),
          expectedRevision: before.revision,
          turnId: current.turnId,
          text: "Join the observed turn",
          resourceIds: [file!.id],
        };
        const refused = { status: 409, body: { controlOutcome: "not-dispatched" } };
        expect(await request({ ...body, turnId: randomUUID() })).toMatchObject(refused);
        expect(await request({ ...body, expectedRevision: current.revision + 1000 })).toMatchObject(
          refused,
        );
        const accepted = await request(body);
        expect(accepted).toMatchObject({
          status: 200,
          body: { accepted: true, requestId: body.requestId },
        });
        expect(await request(body)).toMatchObject({
          status: 200,
          body: { accepted: true, requestId: body.requestId },
        });
        expect(
          frames()
            .filter((frame) => frame.type === "user")
            .map((frame) => frame.uuid),
        ).toEqual([current.turnId, body.requestId]);
      },
    );

    it("freezes attachments in a queue entry while another turn is running", async () => {
      writeFileSync(modeFile, "hold");
      const sessionId = await create();
      expect((await send(sessionId)).status).toBe(200);
      const attachment = await upload(sessionId);
      const queued = await action(sessionId, "queue-add", {
        text: "after this turn",
        attachmentIds: [attachment.id],
      });
      expect(queued.status, JSON.stringify(queued.body)).toBe(200);
      const queue = (await http(`/managed/queue?sessionId=${sessionId}`)).body.data;
      expect(queue).toHaveLength(1);
      expect(queue[0].hasAttachments).toBe(true);
      expect(
        (
          await action(sessionId, "queue-update", {
            queuedSubmissionId: queue[0].id,
            text: "replace attachment",
          })
        ).status,
      ).toBe(409);
      const running = await live(sessionId);
      expect(
        (
          await action(sessionId, "steer", {
            turnId: running.turnId,
            text: "finish this turn",
            attachmentIds: [attachment.id],
          })
        ).status,
      ).toBe(200);
      await idle(sessionId);
      writeFileSync(modeFile, "ordinary");
      await shared.claudeScheduler!.tick();
      await idle(sessionId);
      expect(frames()).toContainEqual({ attachmentBytes: "persistent attachment" });
      const store = new AttachmentStore(join(directory, "host", "attachments"));
      expect(await store.pendingRequests(sessionId)).toHaveLength(0);
    });

    it("keeps the original Claude queue owner when a paired device edits the input", async () => {
      const sessionId = await create();
      const initial = await live(sessionId);
      expect(
        await service.localRequest("/managed/action", {
          operation: "queue-add",
          agent: "claude-code",
          sessionId,
          bootId,
          expectedRevision: initial.revision,
          requestId: randomUUID(),
          text: "before edit",
        }),
      ).toMatchObject({ status: 200 });
      const store = new ClaudeHostStateStore(data, initial.runtimeBootId);
      const original = store.peek(sessionId)!.work[0]!;
      const editId = randomUUID();
      expect(
        await action(sessionId, "queue-update", {
          requestId: editId,
          queuedSubmissionId: original.id,
          text: "after edit",
        }),
      ).toMatchObject({ status: 200 });
      expect(store.peek(sessionId)!.work[0]).toMatchObject({
        id: original.id,
        requestId: original.requestId,
        deviceId: original.deviceId,
        originDeviceId: original.originDeviceId,
        originRequestId: editId,
        editedByDeviceId: deviceId,
        input: "after edit",
      });
    });

    it("rejects adding attachments while editing a text queue entry without pinning them", async () => {
      const sessionId = await create();
      await action(sessionId, "queue-add", { text: "original text" });
      const queued = (await http(`/managed/queue?sessionId=${sessionId}`)).body.data[0];
      const attachment = await upload(sessionId);
      const changed = await action(sessionId, "queue-update", {
        queuedSubmissionId: queued.id,
        text: "replacement",
        attachmentIds: [attachment.id],
      });
      expect(changed.status).toBe(409);
      expect(changed.body.error).toBe("queue_attachments_edit_unsupported");
      const store = new AttachmentStore(join(directory, "host", "attachments"));
      expect(await store.pendingRequests(sessionId)).toHaveLength(0);
      const queue = (await http(`/managed/queue?sessionId=${sessionId}`)).body.data;
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({ text: "original text", hasAttachments: false });
      expect(frames().filter((row) => row.type === "user")).toHaveLength(0);
    });

    it("persists rejected queue mutations as not-dispatched without blocking later controls", async () => {
      const sessionId = await create();
      await action(sessionId, "queue-add", { text: "keep this pending" });
      const state = await live(sessionId);
      const rejected = {
        bootId,
        sessionId,
        operation: "queue-reorder",
        requestId: randomUUID(),
        expectedRevision: state.revision,
        queuedSubmissionIds: [],
      };
      const first = await http("/managed/action", rejected);
      expect(first.status, JSON.stringify(first.body)).toBe(409);
      expect(first.body.controlOutcome).toBe("not-dispatched");
      const receipt = await http(`/requests/${rejected.requestId}`);
      expect(receipt.body).toMatchObject({ found: true, status: "not-dispatched" });
      const replay = await http("/managed/action", rejected);
      expect(replay.status).toBe(409);
      expect(replay.body.controlOutcome).toBe("not-dispatched");
      const queue = (await http(`/managed/queue?sessionId=${sessionId}`)).body.data;
      const changed = await http("/managed/action", {
        ...rejected,
        queuedSubmissionIds: [queue[0].id],
      });
      expect(changed.body.error).toBe("request_id_conflict");
      expect(
        (await action(sessionId, "queue-reorder", { queuedSubmissionIds: [queue[0].id] })).status,
      ).toBe(200);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(0);
    });

    it("keeps dispatched queue entries immutable while reordering the remaining pending work", async () => {
      const sessionId = await create();
      for (const text of ["first", "second", "third"])
        expect((await action(sessionId, "queue-add", { text })).status).toBe(200);
      writeFileSync(modeFile, "hold");
      await shared.claudeScheduler!.tick();
      const queued = (await http(`/managed/queue?sessionId=${sessionId}`)).body.data;
      expect(queued.map((item: any) => item.status)).toEqual(["dispatched", "pending", "pending"]);
      expect(
        (
          await action(sessionId, "queue-reorder", {
            queuedSubmissionIds: [queued[2].id, queued[1].id],
          })
        ).status,
      ).toBe(200);
      const reordered = (await http(`/managed/queue?sessionId=${sessionId}`)).body.data;
      expect(reordered.map((item: any) => item.text)).toEqual(["first", "third", "second"]);
      for (const operation of ["queue-update", "queue-delete"])
        expect(
          (
            await action(sessionId, operation, {
              queuedSubmissionId: queued[0].id,
              ...(operation === "queue-update" ? { text: "cannot replace running input" } : {}),
            })
          ).status,
        ).toBe(409);
      const state = await live(sessionId);
      expect(
        (
          await http("/stop", {
            bootId,
            sessionId,
            requestId: randomUUID(),
            expectedRevision: state.revision,
            turnId: state.turnId,
          })
        ).status,
      ).toBe(200);
    });

    it("uses the same real owner, receipts and revocation on WebSocket frames and reconnect", async () => {
      const sessionId = await create();
      const client = await socket();
      const settings = await client.call("/managed/settings-prepare", {
        sessionId,
        bootId,
        expectedRevision: (await live(sessionId)).revision,
      });
      expect(settings.status).toBe(200);
      expect(settings.body.options.models[0].id).toBe("fixture-model");
      const queued = await client.call("/managed/action", {
        bootId,
        sessionId,
        requestId: randomUUID(),
        expectedRevision: (await live(sessionId)).revision,
        operation: "queue-add",
        text: "websocket queued input",
      });
      expect(queued.status, JSON.stringify(queued.body)).toBe(200);
      const list = await client.call(`/managed/queue?sessionId=${sessionId}`);
      expect(list.body.data[0].text).toBe("websocket queued input");
      expect(
        (
          await client.call("/managed/action", {
            bootId,
            sessionId,
            requestId: randomUUID(),
            expectedRevision: (await live(sessionId)).revision,
            operation: "queue-delete",
            queuedSubmissionId: list.body.data[0].id,
          })
        ).status,
      ).toBe(200);
      const requestId = randomUUID();
      const state = await live(sessionId);
      const body = {
        bootId,
        sessionId,
        requestId,
        expectedRevision: state.revision,
        text: "websocket input",
      };
      const result = await client.call("/send", body);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      await idle(sessionId);
      client.ws.close();
      await once(client.ws, "close");
      const reconnect = await socket();
      const receipt = await reconnect.call(`/requests/${requestId}`);
      expect(receipt.body).toMatchObject({ found: true, completionObserved: true });
      expect((await reconnect.call("/send", body)).status).toBe(200);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
      await service.request({ operation: "revoke", id: deviceId });
      const denied = await reconnect.call("/managed/action", {
        bootId,
        sessionId,
        requestId: randomUUID(),
        expectedRevision: state.revision,
        operation: "queue-add",
        text: "revoked",
      });
      expect(denied.status).toBe(401);
      reconnect.ws.close();
      await once(reconnect.ws, "close");
    });

    it("keeps a rejected native settings acknowledgement unknown and never replays its controls", async () => {
      const sessionId = await create();
      expect((await send(sessionId, "Initialize the session")).status).toBe(200);
      await idle(sessionId);
      await prepareSettings(sessionId);
      writeFileSync(modeFile, "settings-rejected");
      const requestId = randomUUID();
      const body = {
        bootId,
        sessionId,
        requestId,
        operation: "settings",
        expectedRevision: (await live(sessionId)).revision,
        permissionMode: "plan",
      };
      const result = await http("/managed/action", body);
      expect(result.body.controlOutcome).toBe("unknown");
      const receipt = await http(`/requests/${requestId}`);
      expect(receipt.body).toMatchObject({
        found: true,
        status: "unknown",
        completionObserved: false,
      });
      const controls = frames().filter((row) => row.type === "control_request").length;
      expect((await http("/managed/action", body)).body.controlOutcome).toBe("unknown");
      await shared.claudeScheduler!.tick();
      expect(frames().filter((row) => row.type === "control_request")).toHaveLength(controls);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
    });

    it("filters sensitive resources and rejects changed file and directory references before dispatch", async () => {
      const sessionId = await create();
      for (const name of [".env", "credentials", "id_rsa"])
        writeFileSync(join(workspace, name), "SYNTHETIC_PRIVATE_CONTENT");
      linkSync(join(workspace, ".env"), join(workspace, "public-alias.txt"));
      symlinkSync(join(workspace, ".env"), join(workspace, "public-link.txt"));
      mkdirSync(join(workspace, "context"));
      writeFileSync(join(workspace, "context", "file.txt"), "safe nested content");
      const resources = await http(`/managed/resources?sessionId=${sessionId}`);
      expect(resources.status, JSON.stringify(resources.body)).toBe(200);
      expect(resources.body.resources.map((item: any) => item.name).sort()).toEqual([
        "context",
        "notes.txt",
      ]);
      const file = resources.body.resources.find((item: any) => item.name === "notes.txt");
      writeFileSync(join(workspace, "notes.txt"), "changed since selection");
      const changed = await send(sessionId, "use selected file", { resourceIds: [file.id] });
      expect(changed.status, JSON.stringify(changed.body)).toBe(409);
      const folder = resources.body.resources.find((item: any) => item.name === "context");
      rmSync(join(workspace, "context"), { recursive: true });
      symlinkSync(directory, join(workspace, "context"));
      const replaced = await send(sessionId, "use selected directory", {
        resourceIds: [folder.id],
      });
      expect([403, 409]).toContain(replaced.status);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(0);
    });

    it("references actual workspace files, renames native history, forks lazily and offers no archive", async () => {
      const sessionId = await create();
      const resources = await http(`/managed/resources?sessionId=${sessionId}`);
      expect(resources.status, JSON.stringify(resources.body)).toBe(200);
      const reference = resources.body.resources.find((item: any) => item.name === "notes.txt");
      expect(reference).toBeDefined();
      const sent = await send(sessionId, "read the reference", { resourceIds: [reference.id] });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      await idle(sessionId);
      expect(JSON.stringify(frames().find((row) => row.type === "user").message.content)).toContain(
        "workspace reference",
      );
      const rename = await action(sessionId, "rename", { name: "Renamed fixture" });
      expect(rename.status, JSON.stringify(rename.body)).toBe(200);
      const nativeId = (await live(sessionId)).sourceSessionId;
      const transcript = join(
        environment.CLAUDE_CONFIG_DIR!,
        "projects",
        workspace.replace(/[^a-zA-Z0-9]/g, "-"),
        `${nativeId}.jsonl`,
      );
      expect(readFileSync(transcript, "utf8")).toContain('"customTitle":"Renamed fixture"');
      const before = frames().filter((row) => row.type === "user").length;
      const fork = await action(sessionId, "fork");
      expect(fork.status, JSON.stringify(fork.body)).toBe(200);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(before);
      const child = fork.body.sessionId;
      expect(child).not.toBe(sessionId);
      // A fresh fork has no child transcript yet. All normal page/settings reads remain
      // available and passive; a read failure must not be hidden by the conversation banner.
      const beforeReads = frames().length;
      for (const endpoint of [
        "live",
        "events",
        "managed/capabilities",
        "managed/inspect",
        "managed/context",
        "managed/settings",
        "managed/queue",
        "managed/goals",
        "managed/resources",
      ]) {
        const response = await http(
          `/${endpoint}?sessionId=${child}${endpoint.startsWith("managed/") ? "&agent=claude-code" : ""}`,
        );
        expect(response.status, `${endpoint}: ${JSON.stringify(response.body)}`).toBe(200);
      }
      expect(frames()).toHaveLength(beforeReads);
      const forkCatalog = await http("/catalog");
      expect(forkCatalog.status, JSON.stringify(forkCatalog.body)).toBe(200);
      expect(forkCatalog.body.sessions.find((row: any) => row.id === child)).toMatchObject({
        title: "Renamed fixture",
        forked_from_session_id: sessionId,
      });
      const forkRecord = JSON.parse(
        readFileSync(join(data, "claude-managed", `${child}.json`), "utf8"),
      );
      expect(forkRecord.nativeTitle).toBeUndefined();
      expect((await send(child, "fork continuation")).status).toBe(200);
      await idle(child);
      const completedCatalog = await http("/catalog");
      expect(completedCatalog.status, JSON.stringify(completedCatalog.body)).toBe(200);
      expect(completedCatalog.body.sessions.find((row: any) => row.id === child)).toMatchObject({
        title: "Renamed fixture",
        forked_from_session_id: sessionId,
      });
      expect(
        frames()
          .filter((row) => row.args)
          .at(-1).args,
      ).toEqual(expect.arrayContaining([`--resume=${nativeId}`, "--fork-session"]));
      // A parent's already-persisted rename must not suppress writing the same title to its child.
      expect((await action(child, "rename", { name: "Renamed fixture" })).status).toBe(200);
      const childTranscript = join(
        environment.CLAUDE_CONFIG_DIR!,
        "projects",
        workspace.replace(/[^a-zA-Z0-9]/g, "-"),
        `${fork.body.sourceSessionId}.jsonl`,
      );
      expect(readFileSync(childTranscript, "utf8")).toContain('"customTitle":"Renamed fixture"');
      // AgentKib keeps no archive of its own: only Claude Desktop archives Claude sessions.
      for (const operation of ["archive", "unarchive"]) {
        const refused = await action(sessionId, operation);
        expect(refused.status).toBe(409);
        expect(refused.body.controlOutcome).toBe("not-dispatched");
      }
      expect((await live(sessionId)).status).toBe("idle");
      expect(existsSync(transcript)).toBe(true);
    });

    it("preserves the native fork boundary when the first child send automatically resumes after release", async () => {
      const sessionId = await create();
      expect((await send(sessionId, "parent turn")).status).toBe(200);
      await idle(sessionId);
      const nativeId = (await live(sessionId)).sourceSessionId;
      const transcript = join(
        environment.CLAUDE_CONFIG_DIR!,
        "projects",
        workspace.replace(/[^a-zA-Z0-9]/g, "-"),
        `${nativeId}.jsonl`,
      );
      const cutoff = readFileSync(transcript, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .findLast((row) => row.type === "assistant").uuid;
      const fork = await action(sessionId, "fork");
      expect(fork.status, JSON.stringify(fork.body)).toBe(200);
      const child = fork.body.sessionId;
      const childState = await live(child);
      const release = await http("/managed/release", {
        agent: "claude-code",
        sessionId: child,
        bootId,
        expectedRevision: childState.revision,
        requestId: randomUUID(),
      });
      expect(release.status, JSON.stringify(release.body)).toBe(200);
      expect((await live(child)).sourceSessionId).toBe(childState.sourceSessionId);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
      expect((await send(child, "fork continuation after automatic resume")).status).toBe(200);
      await idle(child);
      expect(
        frames()
          .filter((row) => row.args)
          .at(-1).args,
      ).toEqual(
        expect.arrayContaining([
          `--resume=${nativeId}`,
          "--fork-session",
          `--session-id=${childState.sourceSessionId}`,
          `--resume-session-at=${cutoff}`,
        ]),
      );
    });

    it("keeps queued attachment pins across both host and backend restart, then settles the original receipt", async () => {
      const sessionId = await create();
      const attachment = await upload(sessionId);
      const requestId = randomUUID();
      const queued = await action(sessionId, "queue-add", {
        text: "attached",
        attachmentIds: [attachment.id],
        requestId,
      });
      expect(queued.status, JSON.stringify(queued.body)).toBe(200);
      const store = new AttachmentStore(join(directory, "host", "attachments"));
      expect(await store.pendingRequests(sessionId)).toEqual([
        expect.objectContaining({ deviceId, requestId }),
      ]);
      await service.dispose();
      await backend.close();
      await startBackend();
      await startService();
      const access = await http("/access");
      csrf = access.body.csrfToken;
      bootId = access.body.bootId;
      expect(await store.pendingRequests(sessionId)).toHaveLength(1);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(0);
      await awaitScheduledResult(sessionId);
      await shared.claudeScheduler!.tick();
      expect((await http(`/requests/${requestId}`)).body.completionObserved).toBe(true);
      expect(await store.pendingRequests(sessionId)).toHaveLength(0);
      expect(frames().filter((row) => row.type === "user")).toHaveLength(1);
      expect(frames().filter((row) => row.attachmentBytes)).toEqual([
        { attachmentBytes: "persistent attachment" },
      ]);
    });

    it("stops queue consumption when the native terminal is lost after input dispatch", async () => {
      // The macOS owner verifier requires evidence for the already exited root.
      // On Linux the supervisor can prove that no descendants remain after the CLI exits.
      expectUnknownCleanup = process.platform === "darwin";
      const sessionId = await create();
      writeFileSync(modeFile, "terminal-lost");
      const uncertain = await action(sessionId, "queue-add", { text: "uncertain" });
      const waiting = await action(sessionId, "queue-add", { text: "must wait" });
      expect(uncertain.status).toBe(200);
      expect(waiting.status).toBe(200);
      const subscription = await rpc("sessions.subscribe", { sessionId });
      const { promise: outcomeUnknown, resolve } = Promise.withResolvers<void>();
      sessionNotifications = (event) => {
        const value = event as { sessionId: string; type: string; payload: { status?: string } };
        if (
          value.sessionId === sessionId &&
          value.type === "state" &&
          value.payload.status === "outcome-unknown"
        )
          resolve();
      };
      try {
        await shared.claudeScheduler!.tick();
        await outcomeUnknown;
        // Only platforms without process-exit proof retain the session write fence.
        // The scheduler must still wait until the dispatched item is reconciled.
        expect((await live(sessionId)).status).toBe(
          expectUnknownCleanup ? "outcome-unknown" : "idle",
        );
        await shared.claudeScheduler!.tick();
        expect(
          frames()
            .filter((row) => row.type === "user")
            .map((row) => row.message.content),
        ).toEqual(["uncertain"]);
        expect((await http(`/managed/queue?sessionId=${sessionId}`)).body).toMatchObject({
          paused: true,
          requiresResume: true,
          data: [
            { id: uncertain.body.queuedSubmission.id, status: "unknown" },
            { id: waiting.body.queuedSubmission.id, status: "pending" },
          ],
        });
      } finally {
        sessionNotifications = undefined;
        await rpc("sessions.unsubscribe", { subscriptionId: subscription.subscriptionId });
      }
    });
  },
);
