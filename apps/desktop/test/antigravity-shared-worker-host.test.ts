import { prepareSharedWriteEvidence } from "../../../packages/backend/src/agents/antigravity/shared-write-evidence";
import {
  queuedLeadReportAuthority,
  type QueuedLeadReportAuthority,
} from "../../../packages/backend/src/orchestration/queued-lead-report";
import { issueDelegatedAcpRestart } from "../../../packages/backend/src/managed/effect-handoff";
import type { WorkerRestartRequest } from "../../../packages/backend/src/orchestration-service";
import type { SessionProviderRegistry } from "../../../packages/backend/src/session-provider";
import { delegatedWorkerControlOptions } from "../../../packages/backend/src/orchestration/worker-effect";
import * as quotaWrite from "../../../packages/backend/src/agents/antigravity/usage-limit-state";
import {
  acpWorkerLifetimeCases,
  acpWorkerStopCases,
  agyNativeDeadlineCases,
  connectAcpFixtureLead,
  expectAcpWorkerLifetime,
  expectAcpWorkerStop,
} from "./fixtures/acp-worker-lifetime";
import { persistScheduledClaimFixture } from "./fixtures/persist-scheduled-claim";
// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  existsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type SQLInputValue } from "node:sqlite";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { AttachmentStore } from "../electron/main/web/attachments";
import { ClaudeHostScheduler } from "../electron/main/web/claude-scheduler";
import { expect, it, vi, onTestFinished } from "vitest";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import { traceAntigravityFrame } from "../../../packages/backend/src/agents/antigravity/admission-trace";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import {
  AcpUndispatchedError,
  AntigravityAcp,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityTargets } from "../../../packages/backend/src/agents/antigravity/session-target";
import { AntigravityDispatchStore } from "../../../packages/backend/src/agents/antigravity/dispatch-store";
import { AntigravityManagedRunner } from "../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { AntigravityHistory } from "../../../packages/backend/src/agents/antigravity/antigravity-history";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { claimAntigravityCreate } from "../../../packages/backend/src/agents/antigravity/create-first-write";
import * as promptTerminal from "../../../packages/backend/src/agents/antigravity/prompt-terminal";
import { AntigravitySharedProcess } from "../../../packages/backend/src/agents/antigravity/shared-process";
import * as processHost from "../../../packages/backend/src/agents/antigravity/shared-process-host";
import { AntigravitySharedBindings } from "../../../packages/backend/src/agents/antigravity/shared-binding";
import {
  hasAntigravityUpgradeWork,
  antigravityUpgradeBlocker,
  antigravityResumeBlocker,
} from "../../../packages/backend/src/agents/antigravity/upgrade-work";
import { readAntigravityUpgradeBlockers } from "../../../packages/backend/src/agents/antigravity/upgrade-blocker-evidence";
import { antigravityQueueEvidenceKey } from "../../../packages/backend/src/agents/antigravity/upgrade-derived-work";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";
import * as processIdentity from "../../../packages/backend/src/mac-owned-process-tree";
import { Commands } from "../../../packages/backend/src/commands";
import {
  controlRequestFingerprint,
  currentWorkerSendRequestId,
  withWorkerSendTrace,
} from "../../../packages/backend/src/control-delivery-trace";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { PROJECT_AGENT_LOCAL_OWNER } from "../../../packages/backend/src/orchestration-request";
import {
  projectLocalWorkerRecovery,
  recheckLocalWorker,
} from "../../../packages/backend/src/orchestration/cold-worker-recovery";
import {
  LocalRuntimeTrace,
  localRuntimeTracePaths,
  parseLocalRuntimeTraceRow,
  type AntigravityAdmissionTrace,
} from "../../../packages/backend/src/local-runtime-trace";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  installManagedClaimObserver,
  type ManagedClaimObservation,
} from "../../../packages/backend/src/managed/d4-claim-observer";
import { D4ChainRecorder } from "./fixtures/d4-chain-recorder";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import {
  bindWorkerReportMessage,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { workerObserver } from "../../../packages/backend/src/orchestration-worker-observer";
import { workerQuotaTurnKey } from "../../../packages/backend/src/orchestration-report-keys";
import { workerCatalogSession } from "../../../packages/backend/src/orchestration/lane-host";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  installD4ReceiptObserver,
  type D4ReceiptObservation,
} from "../../../packages/backend/src/d4/receipt-observer";
import {
  installD4SettlementObserver,
  type D4SettlementObservation,
} from "../../../packages/backend/src/d4/settlement-observer";
import { observeScheduledPreflightRefusal } from "../../../packages/backend/src/sessions/control-claim-observation";
import { claudeCommandFingerprintInput } from "../../../packages/backend/src/sessions/control-fingerprint";

import {
  controlReceiptFingerprint as scheduledRequestFingerprint,
  stableJson,
} from "../../../packages/backend/src/sessions/control-receipts";
import { antigravityActivityOwner } from "../../../packages/backend/src/sessions/activity-identities";
import { readManagedActivity } from "../../../packages/backend/src/sessions/activity-ledger";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { WorkerReviewLedger } from "../../../packages/backend/src/worker-review/ledger";
import { reviewRequestId } from "../../../packages/backend/src/worker-review/state";
import * as managedLedger from "../../../packages/backend/src/managed-ledger";
import type { ClaudeHostState } from "../../../packages/backend/src/agents/claude/claude-host-state-record";
import type { AntigravitySessionProvider } from "../../../packages/backend/src/agents/antigravity/session-provider";
import {
  ActiveTurnHistoryBusy,
  streamHistoryForLive,
  streamObservedHistory,
} from "../../../packages/backend/src/session-stream-reconciliation";
import {
  SessionSnapshotHistory,
  snapshotHistoryFromPage,
} from "../../../packages/backend/src/session-snapshot-history";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { readSessionHistory } from "../../../packages/backend/src/session-history-errors";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import {
  validateEmbeddedControl,
  type HostControlValidationCall,
} from "@agentkib/backend/session-control-validation";
import { ACP_SEND_QUEUE_CAPABILITY, REMOTE_CAPABILITIES } from "@agentkib/runtime-protocol";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import { initializeProviderWork } from "../../../packages/backend/src/sessions/provider-policy-work";
import { activationWorkTable } from "../../../packages/backend/src/sessions/provider-activation-work";
import {
  managedBindingHostId,
  readManagedBinding,
  retireManagedBinding,
} from "../../../packages/backend/src/sessions/managed-bindings";
import * as runtimeActivity from "../../../packages/backend/src/local-runtime-activity";
import { workerControlResult } from "../../../packages/backend/src/orchestration-tool-results";
import {
  AntigravityWriter,
  AntigravitySharedWriterDomain,
  antigravityWriterPresent,
} from "../../../packages/backend/src/agents/antigravity/antigravity-writer";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { projectSettings } from "../electron/main/web/session-projection";
import { readRuntimeDiagnostics } from "../electron/main/runtime-diagnostics-report";
import { managedActionInputHash } from "../electron/main/web/conversation-transport";
import { WebAccessService } from "../electron/main/web/service";
import {
  acquirePortableFileLease,
  existingFileLeaseBusy,
} from "../../../packages/backend/src/managed-session-lock";

type Frame = {
  id: bigint;
  method: string;
  params: { cwd: string; sessionId: string; prompt?: unknown };
};
type PermissionOption = { optionId: string; name: string; kind: string };
type FixturePermissionOptions = { optionId: string; alternatives?: PermissionOption[] };
// Match the real shared transport's request budget; explicit expiry cases drive a test clock.
const ACP_FIXTURE_TIMEOUT_MS = 10_000;
const projectionWait = { timeout: 5_000 };
const runCommand = Commands.prototype.run;

const workspaceId = "work";
const deviceId = "desktop-local";
function protoVarint(value: number): Buffer {
  const bytes: number[] = [];
  let current = value;
  do {
    const byte = current & 127;
    current >>>= 7;
    bytes.push(current ? byte | 128 : byte);
  } while (current);
  return Buffer.from(bytes);
}
function protoText(text: string): Buffer {
  const value = Buffer.from(text);
  const nested = Buffer.concat([protoVarint(10), protoVarint(value.length), value]);
  return Buffer.concat([protoVarint(10), protoVarint(nested.length), nested]);
}

/** Fault injection writes to the isolated fixture without the current-writer guards. */
function seedQueueLedger(data: string, sql: string, ...args: SQLInputValue[]) {
  const database = new DatabaseSync(path.join(data, "codex-managed", "executions.sqlite"));
  try {
    return database.prepare(sql).run(...args);
  } finally {
    database.close();
  }
}

function seedSharedHistoryIndex(
  slot: string,
  nativeId: string,
  user = "Identity input",
  agent = "Identity reply",
) {
  const database = new DatabaseSync(path.join(slot, "conversation_summaries.db"));
  try {
    database.exec(
      "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED, user_body, agent_body, user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED)",
    );
    database
      .prepare("INSERT INTO conversations_fts VALUES(?,?,?,?,?,?,?,?)")
      .run(nativeId, 0, 0, 1, user, agent, "[[0,0]]", "[[1,0]]");
  } finally {
    database.close();
  }
}

function fixtureProcessTable(read = () => "1 0 /sbin/launchd\n") {
  if (process.platform !== "darwin") vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
  vi.spyOn(Commands.prototype, "run").mockImplementation(
    function (this: Commands, executable, args, options) {
      if (executable !== "/bin/ps") return runCommand.call(this, executable, args, options);
      return Promise.resolve({
        bytes: Buffer.from(read()),
        success: true,
        truncated: false,
        error: "",
        exitCode: 0,
      });
    },
  );
}

function nextQueuedPrompt() {
  const queued = Promise.withResolvers<void>();
  const prompt = AntigravityAcp.prototype.prompt;
  vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(function (
    this: AntigravityAcp,
    ...args
  ) {
    const pending = prompt.apply(this, args);
    queued.resolve();
    return pending;
  });
  return queued.promise;
}

function fixture(
  invalidWorkspace = false,
  resetOnResume = false,
  efforts?: Record<string, string[]>,
  realWriter = false,
  writerPid = 100,
  queuedAttachments = false,
  shallowSupport = false,
  retainedReports?: () => QueuedLeadReportAuthority | undefined,
  checkSharedWriteDomain?: NonNullable<
    ConstructorParameters<typeof AntigravityAcp>[2]
  >["checkSharedWriteDomain"],
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-agy-worker-host-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "work");
  const data = path.join(root, "data");
  for (const dir of [path.join(home, ".gemini"), workspace, data])
    mkdirSync(dir, { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
    ...(shallowSupport && { AGENTKIB_ANTIGRAVITY_SUPPORT: "shallow" }),
    ...(queuedAttachments && { AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS: "1" }),
  };
  const commands = new Commands();
  const store = new BackendStore(path.join(data, "catalog.sqlite"));
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    workspaceId,
    workspace,
    "Synthetic",
    "healthy",
    "2026-12-12T00:00:00Z",
  );
  const policy = new ProviderPolicy(data, env);
  const readers = new SessionReaders(
    store.sessions,
    commands,
    env,
    { profiles: () => [] },
    undefined,
    undefined,
    policy,
  );
  vi.spyOn(processHost, "antigravitySharedWriterDomain").mockReturnValue(
    new AntigravitySharedWriterDomain(),
  );
  if (!realWriter) vi.spyOn(readers.antigravityWriter, "sharedRefusal").mockResolvedValue(null);
  vi.spyOn(AntigravityHistory.prototype, "controlExecutable").mockReturnValue(
    realpathSync(process.execPath),
  );
  vi.spyOn(AntigravitySharedBindings.prototype, "supportsCreate", "get").mockReturnValue(true);
  const hostId = managedBindingHostId(store.sessions.identitySalt());
  const binding = (sessionId: string) =>
    readManagedBinding(data, { hostId, sessionId, provider: "antigravity" });
  const writes: Frame[] = [];
  const writeObservers = new Set<(frame: Frame) => void>();
  const commitsAtPrompt: string[] = [];
  const confirmed = new Set<string>();
  const promptReplies = new Map<string, Frame[]>();
  const promptWaiters = new Map<
    string,
    Array<{ resolve: (frame: Frame) => void; reject: (error: Error) => void }>
  >();
  let heldPrompt:
    | {
        started: () => void;
        release: Promise<void>;
      }
    | undefined;
  const publish = vi.fn();
  let owner: AntigravitySharedProcess | undefined;
  let closeOwner: (() => boolean) | undefined;
  let disconnect: (() => void) | undefined;
  let wakeAcpReader: (() => void) | undefined;
  let nextNativeId: string | undefined;
  let respond!: (value: unknown) => void;
  let launches = 0;
  let hostClosed = Promise.resolve();
  let slotDir = "";
  const trajectoryFile = (nativeId: string) =>
    path.join(slotDir, "conversations", nativeId + ".db");
  const readSlotLease = () => readSharedSlotLease(data, path.join(home, ".gemini"));
  let journalMode: "delete" | "wal" = "delete";
  let observeFirstPrompt: ((nativeId: string) => void) | undefined;
  let omitSettingsReadback = false;
  let beforeSpawn: (() => void) | undefined;
  let afterPermit: ((method: string) => void) | undefined;
  let duringResume: ((id: string) => void) | undefined;
  let resumeReply:
    | ((id: bigint, reply: (value: Record<string, unknown>) => void) => void)
    | undefined;
  let refuseNew = false;
  let cliVersion = "1.5.27";
  let holdClose: ((release: () => void) => void) | undefined;
  let holdCancel = false;
  let holdLoad: ((release: () => void) => void) | undefined;
  let storedReplyId: string | undefined;
  let historyFailure: "load" | "close" | undefined;
  let closeAfterHistory = false;
  // Exercise the real writer probe and its parser with a portable process table.
  // Individual ownership tests can supply their own process evidence.
  if (realWriter) fixtureProcessTable();
  const choices = [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: "synthetic",
      options: [
        { value: "synthetic", name: "Synthetic" },
        { value: "second", name: "Second" },
      ],
    },
    {
      id: "thought_level",
      name: "Reasoning",
      type: "select",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "request-review", name: "Review" },
      ],
    },
  ];
  if (efforts) {
    choices[0].options = Object.keys(efforts).map((value) => ({ value, name: value }));
    choices[2].options.push({ value: "auto", name: "Auto" });
  }
  vi.spyOn(processHost, "antigravitySharedProcess").mockImplementation((options, mode) => {
    if (mode === "existing" && !owner) return undefined;
    return (owner ??= new AntigravitySharedProcess(options, {
      lock: () => ({ unlock: () => {}, ownershipExisted: false }),
      scanOwnership: () => {},
      inspect: () => ({
        kind: "live",
        pid: writerPid,
        pgid: writerPid,
        executable: options.executable,
        startTime: "1797000000:000001",
      }),
      terminate: async () => true,
      now: () => 1_797_000_000_000,
      wait: async () => {},
      prepareWriteTarget: (options, slot) =>
        prepareSharedWriteEvidence(options.environment, slot, options.authBase),
      sampleRetiredWriteDomain: checkSharedWriteDomain,
      async spawn(_options, slot, lifecycle) {
        beforeSpawn?.();
        lifecycle.beforeSpawn();
        launches++;
        closeOwner = lifecycle.onExit;
        slotDir = slot;
        mkdirSync(path.join(slot, "conversations"), { recursive: true });
        const summary = new DatabaseSync(path.join(slot, "conversation_summaries.db"));
        summary.exec(`
            CREATE TABLE IF NOT EXISTS conversation_summaries(
              conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
              last_modified_time TEXT, raw_summary BLOB
            );
          `);
        const selections = new Map<string, Record<string, string>>();
        const optionsFor = (nativeId: string) => {
          const selected = selections.get(nativeId);
          const levels = efforts?.[selected?.model ?? "synthetic"];
          return choices.flatMap((option) => {
            const currentValue = selected?.[option.id] ?? option.currentValue;
            if (option.id !== "thought_level" || !levels) return [{ ...option, currentValue }];
            if (!levels.length) return [];
            return [
              {
                ...option,
                currentValue: levels.includes(currentValue) ? currentValue : levels[0],
                options: levels.map((value) => ({ value, name: value })),
              },
            ];
          });
        };
        const input = new PassThrough();
        wakeAcpReader = () => input.emit("readable");
        const closed = Promise.withResolvers<void>();
        hostClosed = closed.promise;
        respond = (frame: unknown) =>
          input.write(stringifyAcpJson({ jsonrpc: "2.0", ...(frame as object) }) + "\n");
        const sink = new Writable({
          write(chunk, _encoding, done) {
            const frame = parseAcpJson(chunk) as Frame;
            const { id, method, params } = frame;
            writes.push(frame);
            for (const observe of writeObservers) observe(frame);
            if (!method) return done();
            switch (method) {
              case "initialize":
                respond({
                  id,
                  result: {
                    protocolVersion: 1n,
                    agentInfo: { name: "Antigravity ACP Server", version: cliVersion },
                    agentCapabilities: {
                      ...(queuedAttachments && {
                        promptCapabilities: { embeddedContext: true, image: true },
                      }),
                      loadSession: true,
                      sessionCapabilities: { resume: {}, close: {} },
                    },
                  },
                });
                break;
              case "session/new": {
                if (refuseNew) {
                  refuseNew = false;
                  respond({ id, error: { code: -32000n, message: "Synthetic login refusal" } });
                  break;
                }
                const sessionId = nextNativeId ?? randomUUID();
                nextNativeId = undefined;
                const trajectory = new DatabaseSync(
                  path.join(slot, "conversations", sessionId + ".db"),
                );
                try {
                  if (journalMode === "wal") {
                    expect(trajectory.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode).toBe(
                      "wal",
                    );
                  }
                  trajectory.exec("CREATE TABLE IF NOT EXISTS proof(id INTEGER)");
                  trajectory.exec(
                    "CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)",
                  );
                  trajectory
                    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
                    .run(0, 14, protoText("Synthetic first turn"));
                  trajectory
                    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
                    .run(1, 15, protoText("Synthetic reply"));
                } finally {
                  trajectory.close();
                }
                summary
                  .prepare(
                    "INSERT OR REPLACE INTO conversation_summaries(conversation_id,workspace_uris) VALUES(?,?)",
                  )
                  .run(
                    sessionId,
                    JSON.stringify([pathToFileURL(invalidWorkspace ? home : params.cwd).href]),
                  );
                respond({ id, result: { sessionId, configOptions: optionsFor(sessionId) } });
                break;
              }
              case "session/prompt": {
                const deliverPrompt = () => {
                  const session = store.sessions.id("antigravity", params.sessionId);
                  commitsAtPrompt.push(binding(session).status);
                  expect(store.sessions.get(session)?.workspace_id).toBe(workspaceId);
                  confirmed.delete(params.sessionId);
                  const waiters = promptWaiters.get(params.sessionId);
                  const waiter = waiters?.shift();
                  if (waiters?.length === 0) promptWaiters.delete(params.sessionId);
                  if (waiter) waiter.resolve(frame);
                  else {
                    const queued = promptReplies.get(params.sessionId) ?? [];
                    queued.push(frame);
                    promptReplies.set(params.sessionId, queued);
                  }
                  const observe = observeFirstPrompt;
                  observeFirstPrompt = undefined;
                  observe?.(params.sessionId);
                };
                const barrier = heldPrompt;
                heldPrompt = undefined;
                if (barrier) {
                  barrier.started();
                  void barrier.release.then(deliverPrompt);
                } else deliverPrompt();
                break;
              }
              case "session/load": {
                respond({
                  method: "session/update",
                  params: {
                    sessionId: params.sessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      ...(storedReplyId && { messageId: storedReplyId }),
                      content: { type: "text", text: "Stored shared reply" },
                    },
                  },
                });
                const reply = () => {
                  if (historyFailure === "load") {
                    historyFailure = undefined;
                    respond({ id, error: { code: -32603n, message: "Fixture load failed" } });
                  } else {
                    closeAfterHistory = historyFailure === "close";
                    respond({ id, result: { configOptions: optionsFor(params.sessionId) } });
                  }
                };
                if (holdLoad) holdLoad(reply);
                else reply();
                holdLoad = undefined;
                break;
              }
              case "session/close":
                if (closeAfterHistory) {
                  closeAfterHistory = false;
                  historyFailure = undefined;
                  respond({ id, error: { code: -32603n, message: "Fixture close failed" } });
                } else if (holdClose) {
                  const hold = holdClose;
                  holdClose = undefined;
                  hold(() => respond({ id, result: {} }));
                } else respond({ id, result: { configOptions: choices } });
                break;
              case "session/resume":
                duringResume?.(params.sessionId);
                if (resumeReply) {
                  const reply = resumeReply;
                  resumeReply = undefined;
                  reply(id!, (value) => respond(value));
                  break;
                }
                respond({
                  id,
                  result: {
                    configOptions: resetOnResume
                      ? choices.map((option) =>
                          option.id === "mode"
                            ? { ...option, currentValue: "unverified-default" }
                            : option,
                        )
                      : optionsFor(params.sessionId),
                  },
                });
                break;
              case "session/set_config_option": {
                const { configId, value } = params as typeof params & {
                  configId: string;
                  value: string;
                };
                const available = optionsFor(params.sessionId).find(
                  (option) => option.id === configId,
                )?.options;
                if (
                  efforts &&
                  (!available?.some((choice) => choice.value === value) ||
                    (configId === "model" && value === "removed"))
                ) {
                  respond({ id, error: { code: -32602n, message: "not offered" } });
                  break;
                }
                expect(available).toContainEqual(expect.objectContaining({ value }));
                if (omitSettingsReadback) {
                  omitSettingsReadback = false;
                  respond({ id, result: { configOptions: [] } });
                  break;
                }
                selections.set(params.sessionId, {
                  ...selections.get(params.sessionId),
                  [configId]: value,
                });
                respond({ id, result: { configOptions: optionsFor(params.sessionId) } });
                break;
              }
              case "session/cancel":
                if (holdCancel) holdCancel = false;
                else {
                  const prompt = takePromptReply(params.sessionId);
                  if (!prompt) throw new Error(`Missing ACP prompt reply for ${params.sessionId}`);
                  respond({ id: prompt.id, result: { stopReason: "cancelled" } });
                }
                break;
              default:
                respond({ id, error: { code: -32601, message: "Unexpected synthetic method" } });
            }
            done();
          },
        });
        const acp = new AntigravityAcp(input, sink, {
          sharedSessions: {},
          timeout: ACP_FIXTURE_TIMEOUT_MS,
          traceRequest: traceAntigravityFrame,
          checkSharedWriteDomain,
          observeD4Write: (event) => {
            if (event.phase === "permit-consumed") afterPermit?.(event.method);
          },
        });
        disconnect = () => acp.shutdown();
        vi.spyOn(acp, "childPid", "get").mockReturnValue(writerPid);
        input.once("close", () => {
          summary.close();
          closed.resolve();
        });
        return acp;
      },
    }));
  });
  const restartHost = () =>
    new WebReadRequests(
      store,
      readers,
      data,
      () => 0n,
      env,
      publish,
      undefined,
      undefined,
      policy,
      undefined,
      undefined,
      undefined,
      undefined,
      retainedReports && {
        checkDeferredCodexSend: () => "revoked",
        deferredCodexSendResult: () => undefined,
        serialLeadReports: retainedReports,
      },
    );
  const restartProcess = () => {
    const nextCommands = new Commands();
    const nextReaders = new SessionReaders(
      store.sessions,
      nextCommands,
      env,
      { profiles: () => [] },
      undefined,
      undefined,
      policy,
    );
    vi.spyOn(nextReaders.antigravityWriter, "sharedRefusal").mockResolvedValue(null);
    const nextWeb = new WebReadRequests(
      store,
      nextReaders,
      data,
      () => 0n,
      env,
      publish,
      undefined,
      undefined,
      policy,
    );
    return { commands: nextCommands, readers: nextReaders, web: nextWeb };
  };
  const web = restartHost();
  onTestFinished(async () => {
    try {
      await web.closeAsync();
      closeOwner?.();
      readers.close();
      commands.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    } finally {
      vi.restoreAllMocks();
    }
  });
  const create = (requestId = randomUUID()) =>
    web.sessionProviderCreate("antigravity", {
      requestId,
      deviceId,
      workspaceId,
      prompt: "Synthetic first turn",
    }) as Promise<{
      sessionId: string;
      accepted: boolean;
      reason?: string;
      controlOutcome?: string;
    }>;
  const live = (sessionId: string) =>
    web.request({ operation: "live", experimentalEnabled: true, sessionId }) as Promise<{
      status: string;
      revision: number;
      runtimeBootId: string;
      turnId: string | null;
    }>;
  const reply = (sessionId: string, content: string, messageId?: string) => {
    respond({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          ...(messageId && { messageId }),
          content: { type: "text", text: content },
        },
      },
    });
  };
  const takePromptReply = (sessionId: string) => {
    const replies = promptReplies.get(sessionId);
    const reply = replies?.shift();
    if (replies?.length === 0) promptReplies.delete(sessionId);
    return reply;
  };
  const done = (sessionId: string, stopReason = "end_turn", prompt?: Frame) => {
    expect(confirmed.has(sessionId)).toBe(false);
    confirmed.add(sessionId);
    const reply = prompt ?? takePromptReply(sessionId);
    if (!reply) throw new Error(`Missing ACP prompt reply for ${sessionId}`);
    respond({ id: reply.id, result: { stopReason } });
  };
  const waitForPromptReply = (sessionId: string) => {
    const queued = takePromptReply(sessionId);
    if (queued) return Promise.resolve(queued);
    return new Promise<Frame>((resolve, reject) => {
      const waiters = promptWaiters.get(sessionId) ?? [];
      waiters.push({ resolve, reject });
      promptWaiters.set(sessionId, waiters);
    });
  };
  const nativeId = (sessionId: string) => store.sessions.nativeRefHint(sessionId)!;
  const requestPermission = (
    sessionId: string,
    id: bigint,
    toolCall: Record<string, unknown>,
    kind: string,
    options?: FixturePermissionOptions,
  ) =>
    respond({
      method: "session/request_permission",
      id,
      params: {
        sessionId,
        toolCall,
        options: options
          ? [
              { optionId: options.optionId, name: "Synthetic decision", kind },
              ...(options.alternatives ?? []),
            ]
          : [{ optionId: "deny", name: "Deny", kind }],
      },
    });
  return {
    workspace,
    create,
    setSupportTier(tier?: "shallow") {
      if (tier) env.AGENTKIB_ANTIGRAVITY_SUPPORT = tier;
      else delete env.AGENTKIB_ANTIGRAVITY_SUPPORT;
    },
    holdCancelReply() {
      holdCancel = true;
    },
    restartHost,
    restartProcess,
    trajectoryFile,
    slotDirectory: () => slotDir,
    readSlotLease,
    useWal() {
      journalMode = "wal";
    },
    onFirstPrompt(callback: (nativeId: string) => void) {
      observeFirstPrompt = callback;
    },
    omitNextSettingsReadback() {
      omitSettingsReadback = true;
    },
    refuseNextCreate() {
      refuseNew = true;
    },
    data,
    store,
    duringResume(callback: (id: string) => void) {
      duringResume = callback;
    },
    setCliVersion: (version: string) => {
      cliVersion = version;
    },
    holdResume() {
      const pending =
        Promise.withResolvers<(code: bigint | null, offset?: bigint, reported?: string) => void>();
      resumeReply = (id, reply) =>
        pending.resolve((code, offset = 0n, reported?: string) =>
          reply(
            code === null
              ? { id: id + offset, result: {} }
              : {
                  id: id + offset,
                  error: {
                    code,
                    message: "Synthetic repair refusal",
                    ...(reported !== undefined ? { data: { sessionId: reported } } : {}),
                  },
                },
          ),
        );
      return pending.promise;
    },
    holdNextPrompt() {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      heldPrompt = { started: started.resolve, release: release.promise };
      return { started: started.promise, release: release.resolve };
    },
    recordedActivity(sessionId: string) {
      const current = binding(sessionId);
      if (current.status !== "active") throw new Error("expected an active shared binding");
      return readManagedActivity(data, store.sessions.identitySalt(), [
        antigravityActivityOwner(current.binding),
      ])[0];
    },
    async activityAt(sessionId: string) {
      const catalog = (await web.request({ operation: "catalog" })) as {
        sessions: { id: string; updated_at: string | null }[];
      };
      return Date.parse(catalog.sessions.find(({ id }) => id === sessionId)?.updated_at ?? "");
    },
    observeUpdate(sessionId: string, send: () => void, status?: string) {
      const observed = Promise.withResolvers<void>();
      publish.mockImplementation((target, type, _payload, live) => {
        if (target === sessionId && type === "snapshot" && (!status || status === live.status))
          observed.resolve();
      });
      send();
      return observed.promise;
    },
    echo(sessionId: string, messageId: string, text: string) {
      respond({
        method: "session/update",
        params: {
          sessionId: nativeId(sessionId),
          update: {
            sessionUpdate: "user_message_chunk",
            messageId,
            content: { type: "text", text },
          },
        },
      });
    },
    tool(sessionId: string, toolCallId: string) {
      respond({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId, status: "completed" },
        },
      });
    },
    addLocalTrajectory(id: string, surface: "app" | "ide") {
      const dir = path.join(
        home,
        ".gemini",
        surface === "app" ? "antigravity" : "antigravity-ide",
        "conversations",
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, id + ".pb"), "Synthetic local trajectory");
    },
    replaceTrajectory(id: string) {
      const file = path.join(slotDir, "conversations", id + ".db");
      renameSync(file, file + ".previous");
      copyFileSync(file + ".previous", file);
    },
    update(sessionId: string, update: Record<string, unknown>) {
      respond({ method: "session/update", params: { sessionId: nativeId(sessionId), update } });
    },
    storeReplyIdentity(id: string) {
      storedReplyId = id;
    },
    failNextHistoryAt(phase: "load" | "close") {
      historyFailure = phase;
    },
    moveSummary(id: string) {
      const database = new DatabaseSync(path.join(slotDir, "conversation_summaries.db"));
      try {
        database
          .prepare("UPDATE conversation_summaries SET workspace_uris=? WHERE conversation_id=?")
          .run(JSON.stringify([pathToFileURL(home).href]), id);
      } finally {
        database.close();
      }
    },
    requestPermission,
    permission: (
      sessionId: string,
      id = 900n,
      kind = "reject_once",
      toolCallId = "fixture-tool",
      described = true,
      options?: FixturePermissionOptions,
    ) => {
      const toolCall = {
        sessionUpdate: "tool_call",
        toolCallId,
        ...(described && {
          name: "mcp_fixture_lookup",
          kind: "other",
          title: "Fixture lookup",
          status: "pending",
          args: { query: "fixture" },
          rawInput: { query: "fixture" },
        }),
      };
      respond({ method: "session/update", params: { sessionId, update: toolCall } });
      requestPermission(sessionId, id, toolCall, kind, options);
    },
    async awaitApproval(
      sessionId: string,
      id: bigint,
      kind?: string,
      toolCallId?: string,
      described?: boolean,
      options?: FixturePermissionOptions,
    ) {
      const waiting = Promise.withResolvers<void>();
      publish.mockImplementation((target, _type, _payload, live) => {
        if (
          target === sessionId &&
          Array.isArray(live?.approvals) &&
          live.approvals.some((approval) => approval.requestId === String(id))
        )
          waiting.resolve();
      });
      this.permission(nativeId(sessionId), id, kind, toolCallId, described, options);
      await waiting.promise;
    },
    badPromptReply: (sessionId: string) =>
      (() => {
        const prompt = takePromptReply(sessionId);
        if (!prompt) throw new Error(`Missing ACP prompt reply for ${sessionId}`);
        respond({ jsonrpc: "1.0", id: prompt.id, result: { stopReason: "end_turn" } });
      })(),
    beginRetirement: () => {
      const retire = owner?.beforeLoginRetirement();
      expect(retire).toBeTypeOf("function");
      retire?.();
    },
    confirmExit: () => {
      promptReplies.clear();
      const error = new Error("ACP host exited before prompt reply");
      for (const waiters of promptWaiters.values())
        for (const waiter of waiters) waiter.reject(error);
      promptWaiters.clear();
      return closeOwner?.();
    },
    dropSharedOwner: () => {
      owner = undefined;
    },
    duringSpawn: (run: () => void) => {
      beforeSpawn = run;
    },
    retireSlotLease() {
      const lease = readSharedSlotLease(data, path.join(home, ".gemini"));
      if (lease?.state !== "active") throw new Error("expected an active shared lease");
      expect(retireSharedSlotLease(data, lease)).toBe(true);
    },
    disconnect: () => disconnect?.(),
    async expireHeldAcpRequest<T>(pending: Promise<T>): Promise<T> {
      const now = performance.now.bind(performance);
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => now() + ACP_FIXTURE_TIMEOUT_MS + 1);
      try {
        // Wake the event pump after the held frame has been written, without replying to it.
        wakeAcpReader!();
        return await pending;
      } finally {
        clock.mockRestore();
      }
    },
    holdNextClose: () => {
      const started = Promise.withResolvers<() => void>();
      holdClose = started.resolve;
      return started.promise;
    },
    holdNextLoad: () => {
      const started = Promise.withResolvers<() => void>();
      holdLoad = started.resolve;
      return started.promise;
    },
    appendTrajectory(id: string) {
      const db = new DatabaseSync(path.join(slotDir, "conversations", id + ".db"));
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)",
        );
        const next = Number(
          (
            db.prepare("SELECT COALESCE(MAX(idx), -1) + 1 AS next FROM steps").get() as {
              next: number;
            }
          ).next,
        );
        db.prepare("INSERT INTO steps VALUES(?,?,?)").run(
          next,
          15,
          protoText("Synthetic appended reply"),
        );
      } finally {
        db.close();
      }
    },
    removeTrajectory: (id: string) => rmSync(path.join(slotDir, "conversations", id + ".db")),
    settings: (sessionId: string) =>
      web.sessionProviderSettingsState({ operation: "settings-state", sessionId }),
    async failPrompt(sessionId: string, message: string, code = -32603n) {
      const idle = Promise.withResolvers<Record<string, unknown>>();
      publish.mockImplementation((id, type, _payload, live) => {
        if (id === sessionId && type === "snapshot" && live.status === "idle") idle.resolve(live);
      });
      const frame = await waitForPromptReply(nativeId(sessionId));
      respond({ id: frame.id, error: { code, message } });
      return idle.promise;
    },
    async finishTurn(sessionId: string, stopReason?: string) {
      const idle = Promise.withResolvers<void>();
      publish.mockImplementation((id, type, _payload, live) => {
        if (id === sessionId && type === "snapshot" && live.status === "idle") idle.resolve();
      });
      const nativeSessionId = nativeId(sessionId);
      const prompt = await waitForPromptReply(nativeSessionId);
      done(nativeSessionId, stopReason, prompt);
      await idle.promise;
    },
    isRecoverableWriter: (identity: { pid: number; pgid: number; startTime: string }) => {
      const executable = realpathSync(process.execPath);
      vi.spyOn(processIdentity, "macProcessExecutableIdentity").mockReturnValue({
        ...identity,
        executable,
      });
      return new AntigravitySharedBindings({
        dataDir: data,
        environment: env,
        store,
        sessions: readers,
      }).recoverableProcess(identity.pid, executable);
    },
    leaveStaleIntent: (
      slotId: string,
      process?: { pid: number; pgid: number; startTime: string },
    ) => {
      const request = {
        authBase: path.join(home, ".gemini"),
        slotId,
        hostInstanceId: "interrupted-host",
        bindingHostId: hostId,
      };
      const reservation = beginSharedSlotLease(data, request);
      if (reservation.status !== "reserved") throw new Error("fixture lease not reserved");
      if (process) {
        expect(activateSharedSlotLease(data, reservation.lease, process)).toBe(true);
        expect(retireSharedSlotLease(data, { ...reservation.lease, state: "active" })).toBe(true);
      }
      return () => readSharedSlotLease(data, request.authBase);
    },
    reuseNextNativeId: (id: string) => {
      nextNativeId = id;
    },
    ledgerFile: path.join(data, "codex-managed", "executions.sqlite"),
    receipt: (requestId: string) => readControlReceipt(data, { requestId, deviceId }),
    workerResult: (request: Parameters<typeof workerControlResult>[1], reply: unknown) =>
      workerControlResult(data, request, reply),
    done,
    live,
    reply,
    web,
    nativeId,
    sessionForNative: (id: string) => store.sessions.id("antigravity", id),
    binding,
    readers,
    writes,
    observeWrite(observe: (frame: Frame) => void) {
      writeObservers.add(observe);
      return () => {
        writeObservers.delete(observe);
      };
    },
    publish,
    commitsAtPrompt,
    afterPermit(callback: (method: string) => void) {
      afterPermit = callback;
    },
    launches: () => launches,
    waitForHostExit: () => hostClosed,
    hasTrajectory: (id: string) => existsSync(path.join(slotDir, "conversations", id + ".db")),
  };
}

async function admissionFleet(f: ReturnType<typeof fixture>, counts: number[]) {
  let externalWriter = false;
  fixtureProcessTable(() => `1 0 /sbin/launchd\n${externalWriter ? "200 1 /fixture/agy\n" : ""}`);
  const groups = [];
  for (const [index, count] of counts.entries()) {
    const workers = [];
    for (let lane = 0; lane < count; lane++) {
      const created = await f.create();
      expect(
        created.accepted,
        `Lead ${index}, Worker ${lane}: ${created.controlOutcome ?? "no outcome"} / ${created.reason ?? "no reason"}`,
      ).toBe(true);
      await f.finishTurn(created.sessionId);
      workers.push(created.sessionId);
    }
    groups.push({ lead: `trace-lead-${index}`, workers });
  }
  const isLead = (id: string) => groups.some(({ lead }) => id === lead);
  const session = workerCatalogSession(
    f.web.store,
    (id) => (isLead(id) ? workspaceId : null),
    () => null,
  );
  const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
  const role = projectAgentRoleAdapters({
    session,
    antigravityEnabled: true,
    web: async (read) => read(f.web),
  });
  const orchestration = new OrchestrationService(
    f.data,
    "fixture-orchestration-boot",
    {
      session,
      projectAgentPlatform: "darwin",
      antigravityAcpEnabled: true,
      acpWorkerRuntimeBootId: () => f.web.runtimeBootId,
      workspaces: () => [{ id: workspaceId, name: "Synthetic" }],
      managed: async () => true,
      events: async () => [],
      live: (id) => f.web.projectAgentWorkerSendLive(id),
      observe: (id) => provider.workerLive(id),
      projectAgentRole: (id, who, snapshot, purpose) =>
        isLead(id)
          ? Promise.resolve({ executionSide: "agentkib" })
          : role(id, who, snapshot, purpose),
      workerRecovery: { antigravity: (...args) => provider.recheckAssignedWorker(...args) },
      control: (value, intent, _interaction, beforeWorkerDispatch) =>
        f.web.managedControl(value, false, {
          delegated: intent !== "person-stop",
          beforeWorkerDispatch,
        }),
    },
    isLead,
  );
  onTestFinished(() => orchestration.close());
  for (const { lead, workers } of groups)
    await orchestration.assignWorkers({ sessionId: lead, deviceId, workspaceId, workers });
  return {
    groups,
    provider,
    orchestration,
    readRole: role,
    setExternalWriter(value: boolean) {
      externalWriter = value;
    },
    local: (lead: string) =>
      projectLocalWorkerRecovery(
        orchestration,
        { deviceId: PROJECT_AGENT_LOCAL_OWNER, sessionId: lead, workspaceId },
        () => orchestration.overview(lead, workspaceId),
      ),
    paired: (lead: string) => orchestration.overview(lead, workspaceId, [workspaceId]),
  };
}

it("waits for the ACP prompt frame before injecting a terminal response", async () => {
  const f = fixture();
  const held = f.holdNextPrompt();
  const creating = f.create();
  await held.started;
  const created = await creating;
  let settled = false;
  const finishing = f.finishTurn(created.sessionId).then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  held.release();
  await finishing;
  expect(f.writes.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
  const second = await f.create();
  await f.finishTurn(second.sessionId);
  const worker = await assignedWorker(f, second.sessionId, new AsyncLocalStorage());
  f.appendTrajectory(f.nativeId(second.sessionId));
  const heldAgain = f.holdNextPrompt();
  const sending = worker.send();
  await heldAgain.started;
  let secondSettled = false;
  const secondFinishing = f.finishTurn(second.sessionId).then(() => {
    secondSettled = true;
  });
  await Promise.resolve();
  expect(secondSettled).toBe(false);
  heldAgain.release();
  await Promise.all([secondFinishing, sending]);

  const heldOnExit = f.holdNextPrompt();
  const creatingOnExit = f.create();
  await heldOnExit.started;
  const createdOnExit = await creatingOnExit;
  const finishingOnExit = expect(f.finishTurn(createdOnExit.sessionId)).rejects.toThrow(
    "ACP host exited before prompt reply",
  );
  f.confirmExit();
  await finishingOnExit;
});

it("feeds D4 prepared claims from the production create and control ledger paths", async () => {
  const f = fixture();
  const observations: ManagedClaimObservation[] = [];
  const restore = installManagedClaimObserver((observation) => observations.push(observation));
  try {
    const createRequestId = randomUUID();
    const created = await f.create(createRequestId);
    expect(created).toMatchObject({ accepted: true, sessionId: expect.any(String) });
    const createClaim = observations.find(({ requestId }) => requestId === createRequestId);
    expect(createClaim).toMatchObject({
      requestId: createRequestId,
      sessionId: `antigravity-create:${createRequestId}`,
      fingerprint: expect.any(String),
      deviceId,
      phase: "prepared",
      evidence: {
        operation: "create",
        workspaceId,
        runtimeBootId: expect.any(String),
        executionMode: "antigravity-acp-managed",
      },
    });

    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: createRequestId,
      action: "direct-send",
      payload: "Synthetic first turn",
    });
    recorder.recordPreparedClaim(intent, {
      requestId: createClaim!.requestId,
      fingerprint: createClaim!.fingerprint,
      runtimeBootId: String(createClaim!.evidence.runtimeBootId),
      deviceId: createClaim!.deviceId,
      workspaceId: String(createClaim!.evidence.workspaceId),
      executionMode: String(createClaim!.evidence.executionMode),
    });
    expect(recorder.events(createRequestId)).toHaveLength(2);
    await f.finishTurn(created.sessionId);

    const live = await f.live(created.sessionId);
    const controlRequestId = randomUUID();
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId: created.sessionId,
          requestId: controlRequestId,
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Second real control turn",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: true });
    const controlClaim = observations.find(({ requestId }) => requestId === controlRequestId);
    expect(controlClaim).toMatchObject({
      requestId: controlRequestId,
      sessionId: created.sessionId,
      fingerprint: expect.any(String),
      deviceId,
      phase: "prepared",
      evidence: {
        operation: "send",
        workspaceId,
        runtimeBootId: live.runtimeBootId,
        executionMode: "antigravity-acp-managed",
      },
    });
    await f.finishTurn(created.sessionId);
  } finally {
    restore();
  }
});

it("observes final write roots from create, send and reattach production boundaries", async () => {
  const f = fixture();
  const roots = f.web.antigravityD4SessionObservation.rootEvents;
  const requestId = randomUUID();
  const created = await f.create(requestId);
  expect(created.accepted).toBe(true);
  const trajectory = f.trajectoryFile(f.nativeId(created.sessionId));
  const { dev, ino } = statSync(trajectory, { bigint: true });
  const expectedPhysicalLibraryIdentity = `${dev}:${ino}`;
  const createRoot = roots.find((event) => event.operation === "create");
  expect(createRoot).toMatchObject({
    source: "antigravity-final-write-root",
    requestId,
    workspaceId,
    runtimeBootId: expect.any(String),
    deviceId,
    physicalLibraryIdentity: expectedPhysicalLibraryIdentity,
  });
  await f.finishTurn(created.sessionId);
  const live = await f.live(created.sessionId);
  const sendRequestId = randomUUID();
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: created.sessionId,
      requestId: sendRequestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "root witness send",
    }),
  ).resolves.toMatchObject({ accepted: true });
  const sendRoot = roots.find((event) => event.operation === "send");
  expect(sendRoot).toMatchObject({
    requestId: sendRequestId,
    sessionId: created.sessionId,
    physicalLibraryIdentity: expectedPhysicalLibraryIdentity,
  });
  await f.finishTurn(created.sessionId);
});

it("persists the real session origin from the production create settlement", async () => {
  const f = fixture(false, false, undefined, true);
  const requestId = randomUUID();
  const created = await f.create(requestId);
  // Assert outside the probe, which treats command failures as unavailable evidence.
  const probes = vi
    .mocked(Commands.prototype.run)
    .mock.calls.filter(([file]) => file === "/bin/ps");
  expect(probes.length).toBeGreaterThan(0);
  for (const [, args, options] of probes) {
    expect(args).toEqual(["-axww", "-o", "pid=", "-o", "ppid=", "-o", "comm="]);
    expect(options).toMatchObject({ timeout: 1_000, limit: 1024 * 1024, allowFailure: true });
  }
  expect(created).toMatchObject({ accepted: true, sessionId: expect.any(String) });
  const database = new DatabaseSync(f.ledgerFile, { readOnly: true });
  try {
    const origin = database
      .prepare(
        `SELECT session_id,create_request_id,native_id,device_id,workspace_id,runtime_boot_id,
          cli_database_identity,request_fingerprint,claim_id,origin_state
         FROM managed_session_origins WHERE session_id=?`,
      )
      .get(created.sessionId) as Record<string, unknown> | undefined;
    const claim = database
      .prepare("SELECT fingerprint FROM managed_commands WHERE request_id=?")
      .get(requestId) as { fingerprint?: string } | undefined;
    expect(origin).toMatchObject({
      session_id: created.sessionId,
      create_request_id: requestId,
      native_id: f.nativeId(created.sessionId),
      device_id: deviceId,
      workspace_id: workspaceId,
      runtime_boot_id: expect.any(String),
      cli_database_identity: expect.any(String),
      request_fingerprint: claim?.fingerprint,
      claim_id: `antigravity-create:${requestId}`,
      origin_state: "accepted-completed",
    });
  } finally {
    database.close();
  }
  await f.finishTurn(created.sessionId);
  const live = await f.live(created.sessionId);
  const before = f.writes.filter(({ method }) => method === "session/prompt").length;
  const continuation = await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "continue from durable origin",
  });
  expect(continuation).toMatchObject({ accepted: true });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(before + 1);
  await f.finishTurn(created.sessionId);
});

it("refuses continuation when the production origin binding is removed", async () => {
  const f = fixture();
  const createRequestId = randomUUID();
  const created = await f.create(createRequestId);
  await f.finishTurn(created.sessionId);
  f.setSupportTier("shallow");
  const database = new DatabaseSync(f.ledgerFile);
  try {
    const createClaim = database
      .prepare(
        "SELECT session_id,evidence FROM managed_commands WHERE request_id=? AND phase='resolved'",
      )
      .get(createRequestId) as { session_id: string; evidence: string } | undefined;
    expect(createClaim?.session_id).toBe(`antigravity-create:${createRequestId}`);
    expect(JSON.parse(createClaim?.evidence ?? "{}")).toMatchObject({
      operation: "create",
      agyCreateSessionId: created.sessionId,
    });
    database.exec("BEGIN IMMEDIATE");
    database
      .prepare("DELETE FROM managed_session_origins WHERE session_id=?")
      .run(created.sessionId);
    database.exec("COMMIT");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
  const live = await f.live(created.sessionId);
  const before = f.writes.filter(({ method }) => method === "session/prompt").length;
  const refusal = await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "origin removed",
  });
  expect(refusal).toMatchObject({ accepted: false, reason: "session-unavailable" });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(before);
});

it("retains a safe refusal when origin evidence is absent before the gate", async () => {
  const f = fixture(false, false, undefined, true);
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  f.setSupportTier("shallow");
  const database = new DatabaseSync(f.ledgerFile);
  database.prepare("DELETE FROM managed_session_origins WHERE session_id=?").run(created.sessionId);
  database
    .prepare(
      "UPDATE managed_commands SET evidence=json_remove(evidence,'$.operation') WHERE session_id=?",
    )
    .run(`antigravity-create:${created.requestId}`);
  database.close();
  const live = await f.live(created.sessionId);
  const refusal = await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "missing origin",
  });
  expect(refusal).toMatchObject({ accepted: false, reason: "control-outcome-unconfirmed" });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
});

it("refuses retired cold history when the production origin binding is removed", async () => {
  const f = fixture();
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  const database = new DatabaseSync(f.ledgerFile);
  try {
    database
      .prepare("DELETE FROM managed_session_origins WHERE session_id=?")
      .run(created.sessionId);
  } finally {
    database.close();
  }
  await f.web.closeAsync();
  f.confirmExit();
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  await expect(
    restarted.readers.events({ sessionId: created.sessionId, limit: 10 }),
  ).rejects.toThrow("control-outcome-unconfirmed");
});

it("refuses production continuation when the durable origin native identity changes", async () => {
  const f = fixture();
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  f.setSupportTier("shallow");
  const database = new DatabaseSync(f.ledgerFile);
  try {
    database.exec("BEGIN IMMEDIATE");
    database
      .prepare("UPDATE managed_session_origins SET native_id=? WHERE session_id=?")
      .run(randomUUID(), created.sessionId);
    database.exec("COMMIT");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
  const live = await f.live(created.sessionId);
  const refusal = await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "native identity changed",
  });
  expect(refusal).toMatchObject({ accepted: false, reason: "session-unavailable" });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
});

it.each(["device_id", "workspace_id", "runtime_boot_id"] as const)(
  "refuses production continuation when the durable origin %s changes",
  async (column) => {
    const f = fixture();
    const created = await f.create();
    await f.finishTurn(created.sessionId);
    f.setSupportTier("shallow");
    const database = new DatabaseSync(f.ledgerFile);
    try {
      database.exec("BEGIN IMMEDIATE");
      database
        .prepare(`UPDATE managed_session_origins SET ${column}=? WHERE session_id=?`)
        .run(column === "runtime_boot_id" ? randomUUID() : "origin-mismatch", created.sessionId);
      database.exec("COMMIT");
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    const live = await f.live(created.sessionId);
    const refusal = await f.web.managedControl({
      operation: "send",
      sessionId: created.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: `origin ${column} changed`,
    });
    expect(refusal).toMatchObject({ accepted: false, reason: "session-unavailable" });
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  },
);

it.each([
  "session_id",
  "cli_database_identity",
  "request_fingerprint",
  "claim_id",
  "create_request_id",
] as const)(
  "refuses production continuation when the durable origin %s changes",
  async (column) => {
    const f = fixture(false, false, undefined, true);
    const created = await f.create();
    await f.finishTurn(created.sessionId);
    f.setSupportTier("shallow");
    const database = new DatabaseSync(f.ledgerFile);
    try {
      database.exec("BEGIN IMMEDIATE");
      database
        .prepare(
          column === "create_request_id"
            ? "UPDATE managed_session_origins SET create_request_id=? WHERE session_id=?"
            : `UPDATE managed_session_origins SET ${column}=? WHERE session_id=?`,
        )
        .run(
          column === "session_id" || column === "create_request_id"
            ? randomUUID()
            : `origin-${column}`,
          created.sessionId,
        );
      database.exec("COMMIT");
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    const live = await f.live(created.sessionId);
    const refusal = await f.web.managedControl({
      operation: "send",
      sessionId: created.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: `origin ${column} changed`,
    });
    expect(refusal).toMatchObject({ accepted: false, reason: "session-unavailable" });
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  },
);

it("replays a production create without creating a second origin", async () => {
  const f = fixture();
  const requestId = randomUUID();
  const first = await f.create(requestId);
  const firstPromptCount = f.writes.filter(({ method }) => method === "session/prompt").length;
  const replay = await f.create(requestId);
  expect(replay).toEqual(first);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(
    firstPromptCount,
  );
  const database = new DatabaseSync(f.ledgerFile, { readOnly: true });
  try {
    const count = database
      .prepare("SELECT count(*) AS count FROM managed_session_origins WHERE create_request_id=?")
      .get(requestId) as { count: number };
    expect(count.count).toBe(1);
  } finally {
    database.close();
  }
});

it("rejects a production send after the physical trajectory source is replaced", async () => {
  const f = fixture();
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  const before = f.web.antigravityD4SessionObservation.rootEvents.filter(
    (event) => event.operation === "send",
  ).length;
  f.replaceTrajectory(f.nativeId(created.sessionId));
  const live = await f.live(created.sessionId);
  const result = await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "replaced physical source",
  });
  expect(result).toMatchObject({ accepted: false });
  expect(
    f.web.antigravityD4SessionObservation.rootEvents.filter((event) => event.operation === "send"),
  ).toHaveLength(before);
});

it.each([
  "external CLI",
  "incomplete process table",
  "same native App",
  "same native IDE",
] as const)("C2 refuses a shared send with %s and records no accepted result", async (conflict) => {
  const f = fixture(false, false, undefined, true);
  const { sessionId, accepted } = await f.create();
  expect(accepted).toBe(true);
  await f.finishTurn(sessionId);
  const localCollision = conflict === "same native App" || conflict === "same native IDE";
  const neighbor = localCollision ? await f.create() : undefined;
  if (neighbor) {
    expect(neighbor.accepted).toBe(true);
    await f.finishTurn(neighbor.sessionId);
  }
  const live = await f.live(sessionId);
  const requestId = randomUUID();
  const offset = f.writes.length;
  let claimObserved = false;
  if (localCollision)
    f.addLocalTrajectory(f.nativeId(sessionId), conflict === "same native App" ? "app" : "ide");
  else
    fixtureProcessTable(() => {
      if (!claimObserved) return "1 0 /sbin/launchd\n";
      return conflict === "external CLI" ? "1 0 /sbin/launchd\n200 1 /fixture/agy\n" : "1\n";
    });

  // Introduce the process conflict after the committed claim so early checks
  // cannot stand in for the writer check that authorizes this dispatch.
  const restore = installManagedClaimObserver((claim) => {
    if (claim.requestId === requestId && claim.phase === "prepared") claimObserved = true;
  });
  const result = await f.web
    .managedControl({
      operation: "send",
      sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Synthetic C2 conflict",
    })
    .finally(restore);
  if (!localCollision) expect(claimObserved).toBe(true);
  expect(f.writes.slice(offset).filter(({ method }) => method === "session/prompt")).toHaveLength(
    0,
  );
  expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
  expect(f.receipt(requestId)).not.toMatchObject({ found: true, status: "accepted" });

  if (neighbor) {
    const neighborLive = await f.live(neighbor.sessionId);
    expect(
      await f.web.managedControl({
        operation: "send",
        sessionId: neighbor.sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: neighborLive.runtimeBootId,
        expectedRevision: neighborLive.revision,
        experimentalEnabled: true,
        text: "Synthetic unaffected C2 neighbor",
      }),
    ).toMatchObject({ accepted: true });
    expect(f.writes.slice(offset).filter(({ method }) => method === "session/prompt")).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ sessionId: f.nativeId(neighbor.sessionId) }),
      }),
    ]);
    await f.finishTurn(neighbor.sessionId);
  }
});

it("C2 refuses a settings frame on a target replaced after its initial sample", async () => {
  const f = fixture();
  const { sessionId, accepted } = await f.create();
  expect(accepted).toBe(true);
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const requestId = randomUUID();
  const offset = f.writes.length;
  const setConfigOption = AntigravityAcp.prototype.setConfigOption;
  const replace = vi
    .spyOn(AntigravityAcp.prototype, "setConfigOption")
    .mockImplementationOnce(function (this: AntigravityAcp, ...args) {
      f.replaceTrajectory(f.nativeId(sessionId));
      return setConfigOption.apply(this, args);
    });
  const result = await f.web.managedControl({
    operation: "settings",
    sessionId,
    requestId,
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    model: "second",
  });
  expect(replace).toHaveBeenCalledTimes(1);
  expect(
    f.writes.slice(offset).filter(({ method }) => method === "session/set_config_option"),
  ).toHaveLength(0);
  expect(result).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  });
  expect(f.receipt(requestId)).not.toMatchObject({ found: true, status: "accepted" });
});

it.each([
  "unchanged",
  "replaced",
  "deadline during resample",
  "deadline on commit",
  "lost acknowledgement",
] as const)("C2 checks the committed prompt at handoff (%s)", async (scenario) => {
  const f = fixture();
  const { sessionId, accepted } = await f.create();
  expect(accepted).toBe(true);
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const nativeId = f.nativeId(sessionId);
  const requestId = randomUUID();
  const offset = f.writes.length;
  let delta = 0;
  const clocks = [...new Set([performance, globalThis.performance])].map((clock) => {
    const now = clock.now.bind(clock);
    return vi.spyOn(clock, "now").mockImplementation(() => now() + delta);
  });
  const exec = DatabaseSync.prototype.exec;
  let dispatch: DatabaseSync | undefined;
  let commits = 0;
  const database = vi
    .spyOn(DatabaseSync.prototype, "exec")
    .mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === "BEGIN IMMEDIATE" && new Error().stack?.includes("dispatchManagedCommand"))
        dispatch = this;
      exec.call(this, sql);
      if (this === dispatch && sql === "COMMIT") {
        commits++;
        if (scenario === "replaced") f.replaceTrajectory(nativeId);
        if (scenario === "deadline on commit") delta = ACP_FIXTURE_TIMEOUT_MS + 1;
      }
    });
  const trajectoryVersion = AntigravityLocalStore.prototype.trajectoryVersion;
  let lateReads = 0;
  const physical = vi
    .spyOn(AntigravityLocalStore.prototype, "trajectoryVersion")
    .mockImplementation(function (this: AntigravityLocalStore, ...args) {
      const version = trajectoryVersion.apply(this, args);
      const stack = new Error().stack;
      if (
        scenario === "deadline during resample" &&
        commits === 1 &&
        args[0] === nativeId &&
        stack?.includes("dispatch-store.ts") &&
        stack.includes("assertEffectSources")
      ) {
        lateReads++;
        delta = ACP_FIXTURE_TIMEOUT_MS + 1;
      }
      return version;
    });
  const stopWatching = f.observeWrite(({ method, params }) => {
    if (
      scenario === "lost acknowledgement" &&
      method === "session/prompt" &&
      params.sessionId === nativeId
    ) {
      f.replaceTrajectory(nativeId);
      throw new Error("Synthetic acknowledgement lost after receipt");
    }
  });
  try {
    const result = await f.web.managedControl({
      operation: "send",
      sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Synthetic C2 handoff",
    });
    expect(commits).toBe(1);
    if (scenario === "deadline during resample") expect(lateReads).toBe(1);
    const prompts = f.writes.slice(offset).filter(({ method }) => method === "session/prompt");
    if (scenario === "unchanged") {
      expect(prompts).toEqual([
        expect.objectContaining({ params: expect.objectContaining({ sessionId: nativeId }) }),
      ]);
      expect(result).toMatchObject({ accepted: true, requestId });
      await f.finishTurn(sessionId);
      return;
    }
    const unknown = scenario === "lost acknowledgement";
    expect(prompts).toHaveLength(unknown ? 1 : 0);
    const outcome = unknown ? "unknown" : "not-dispatched";
    expect(result).toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: outcome,
      ...(scenario === "replaced" && { reason: "session-open-elsewhere" }),
      ...(scenario.startsWith("deadline") && { reason: "operation_busy" }),
    });
    expect(f.receipt(requestId)).toMatchObject({ found: true, status: outcome });
  } finally {
    stopWatching();
    physical.mockRestore();
    database.mockRestore();
    clocks.forEach((clock) => clock.mockRestore());
  }
});

it.each(["App", "incomplete table"] as const)(
  "C2 contains an unbounded writer observation (%s) before the peer receives a settings frame",
  async (observation) => {
    const writerDomain = new AntigravitySharedWriterDomain();
    const f = fixture(false, false, undefined, false, 100, false, false, undefined, () =>
      writerDomain.sample(() => false),
    );
    const healthy = `1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`;
    fixtureProcessTable(() => healthy);
    const created = await f.create();
    expect(created.accepted).toBe(true);
    await f.finishTurn(created.sessionId);
    const live = await f.live(created.sessionId);
    const offset = f.writes.length;
    const requestId = randomUUID();
    const samples = vi.fn(() =>
      observation === "App"
        ? `${healthy}200 1 /Applications/Antigravity.app/Contents/MacOS/Antigravity\n`
        : "1 0 /sbin/launchd\n",
    );
    fixtureProcessTable(samples);
    const result = await f.web.managedControl({
      operation: "settings",
      sessionId: created.sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      model: "second",
    });
    expect(
      f.writes.slice(offset).filter(({ method }) => method === "session/set_config_option"),
    ).toHaveLength(0);
    expect(samples).toHaveBeenCalled();
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "writer-ownership-unverified",
    });
    expect(f.receipt(requestId)).toMatchObject({ found: true, status: "not-dispatched" });
    // Losing an observation before a conflict is established permits a fresh sample.
    // Losing sight of an observed external writer supplies no handback.
    fixtureProcessTable(() => healthy);
    const retryLive = await f.live(created.sessionId);
    const retry = await f.web.managedControl({
      operation: "settings",
      sessionId: created.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: retryLive.runtimeBootId,
      expectedRevision: retryLive.revision,
      experimentalEnabled: true,
      model: "second",
    });
    expect(
      f.writes.slice(offset).filter(({ method }) => method === "session/set_config_option"),
    ).toHaveLength(observation === "App" ? 0 : 1);
    expect(retry).toMatchObject({ accepted: observation !== "App" });
    if (observation === "App") {
      expect(f.confirmExit()).toBe(true);
      const retired = await f.live(created.sessionId);
      const requestId = randomUUID();
      await expect(
        f.web.managedControl({
          operation: "queue-add",
          sessionId: created.sessionId,
          requestId,
          deviceId,
          runtimeBootId: retired.runtimeBootId,
          expectedRevision: retired.revision,
          experimentalEnabled: true,
          text: "Synthetic C2 retired queue",
        }),
      ).rejects.toThrow("writer-ownership-unverified");
      expect(f.receipt(requestId)).not.toMatchObject({ status: "accepted" });
    }
  },
);

it.each([false, true])(
  "C2 rechecks each ordinary settings frame after its permit (prior frame: %s)",
  async (priorFrame) => {
    const f = fixture();
    const created = await f.create();
    expect(created.accepted).toBe(true);
    await f.finishTurn(created.sessionId);
    const live = await f.live(created.sessionId);
    const offset = f.writes.length;
    const requestId = randomUUID();
    let permits = 0;
    f.afterPermit((method) => {
      if (method !== "session/set_config_option") return;
      if (++permits === (priorFrame ? 2 : 1)) f.replaceTrajectory(f.nativeId(created.sessionId));
    });
    const result = await f.web.managedControl({
      operation: "settings",
      sessionId: created.sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      model: "second",
      ...(priorFrame && { effort: "high" }),
    });
    const expected = priorFrame ? "unknown" : "not-dispatched";
    const methods = f.writes.slice(offset).map(({ method }) => method);
    expect(permits).toBe(priorFrame ? 2 : 1);
    expect(methods.filter((method) => method === "session/set_config_option")).toHaveLength(
      priorFrame ? 1 : 0,
    );
    expect(result).toMatchObject({ accepted: false, controlOutcome: expected });
    expect(f.receipt(requestId)).toMatchObject({ found: true, status: expected });
  },
);

it.each(["external CLI", "incomplete table", "cold attach"] as const)(
  "C2 preserves an early shared writer observation across attempts (%s)",
  async (scenario) => {
    const domain = new AntigravitySharedWriterDomain();
    const f = fixture(false, false, undefined, true, 100, false, false, undefined, () =>
      domain.sample(() => false),
    );
    vi.mocked(processHost.antigravitySharedWriterDomain).mockReturnValue(domain);
    const quiet = `1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`;
    fixtureProcessTable(() => quiet);
    const { sessionId, accepted } = await f.create();
    expect(accepted).toBe(true);
    await f.finishTurn(sessionId);
    if (scenario === "cold attach") expect(f.confirmExit()).toBe(true);
    const live = await f.live(sessionId);
    const offset = f.writes.length;
    const send = (requestId: string, revision: number) =>
      f.web.managedControl({
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "C2 writer observation",
      });
    const incomplete = scenario === "incomplete table";
    fixtureProcessTable(() => (incomplete ? "1\n" : `${quiet}200 1 /fixture/agy\n`));
    const first = await send(randomUUID(), live.revision);
    expect(first).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(f.writes).toHaveLength(offset);
    fixtureProcessTable(() => quiet);
    const current = await f.live(sessionId);
    const requestId = randomUUID();
    const second = await send(requestId, current.revision);
    const prompts = f.writes.slice(offset).filter(({ method }) => method === "session/prompt");
    expect(prompts).toHaveLength(incomplete ? 1 : 0);
    expect(second).toMatchObject({ accepted: incomplete });
    expect(first).toMatchObject({
      reason: incomplete ? "session-unavailable" : "writer-ownership-unverified",
    });
    if (incomplete) {
      await f.finishTurn(sessionId);
      return;
    }
    expect(second).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "writer-ownership-unverified",
    });
    expect(f.receipt(requestId)).toMatchObject({ found: false, requestId });
    if (scenario === "external CLI") expect(f.confirmExit()).toBe(true);
    const retired = await f.live(sessionId);
    const queueId = randomUUID();
    await expect(
      f.web.managedControl({
        operation: "queue-add",
        sessionId,
        requestId: queueId,
        deviceId,
        runtimeBootId: retired.runtimeBootId,
        expectedRevision: retired.revision,
        experimentalEnabled: true,
        text: "C2 retain refusal for a retired slot",
      }),
    ).rejects.toThrow("writer-ownership-unverified");
    expect(f.receipt(queueId)).not.toMatchObject({ status: "accepted" });
    expect(f.writes).toHaveLength(offset);

    const neighbor = fixture(false, false, undefined, true);
    vi.mocked(processHost.antigravitySharedWriterDomain).mockReturnValue(domain);
    fixtureProcessTable(() => quiet);
    expect(await neighbor.create()).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "writer-ownership-unverified",
    });
    expect(neighbor.launches()).toBe(0);
    expect(neighbor.writes).toEqual([]);
  },
);

it.each(["session/close", "session/resume"] as const)(
  "C2 checks restart %s in the actual delivery permit",
  async (refusedMethod) => {
    const f = fixture();
    const created = await f.create();
    expect(created.accepted).toBe(true);
    await f.finishTurn(created.sessionId);
    const { runtimeBootId, revision, turnId } = await f.live(created.sessionId);
    const requestId = randomUUID();
    const offset = f.writes.length;
    let changed = false;
    f.afterPermit((method) => {
      if (method === refusedMethod && !changed) {
        changed = true;
        f.replaceTrajectory(f.nativeId(created.sessionId));
      }
    });
    const result = await restartFixtureWorker(
      f.web.sessionProviders,
      {
        sessionId: created.sessionId,
        workspaceId,
        requestId,
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        turnId,
        experimentalEnabled: true,
      },
      () => {},
    );
    const expected = refusedMethod === "session/close" ? "not-dispatched" : "unknown";
    expect(changed).toBe(true);
    expect(
      f.writes
        .slice(offset)
        .map(({ method }) => method)
        .filter((method) => method === "session/close" || method === "session/resume"),
    ).toEqual(refusedMethod === "session/close" ? [] : ["session/close"]);
    expect(result).toMatchObject({ accepted: false, controlOutcome: expected });
    expect(f.receipt(requestId)).toMatchObject({ found: true, status: expected });
  },
);

it.each(["stable", "ownership changed after new"] as const)(
  "C2 settles the original create after the native acknowledgement (%s)",
  async (scenario) => {
    const domain = new AntigravitySharedWriterDomain();
    const f = fixture(false, false, undefined, true, 100, false, false, undefined, () =>
      domain.sample(() => false),
    );
    vi.mocked(processHost.antigravitySharedWriterDomain).mockReturnValue(domain);
    const quiet = `1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`;
    const nativeId = randomUUID();
    const requestId = randomUUID();
    const changed = scenario !== "stable";
    let sawNew = false;
    let samplesAfterNew = 0;
    f.reuseNextNativeId(nativeId);
    f.observeWrite(({ method }) => {
      if (method === "session/new") sawNew = true;
    });
    fixtureProcessTable(() => {
      if (sawNew) samplesAfterNew++;
      return sawNew && changed ? `${quiet}205 1 /fixture/agy\n` : quiet;
    });

    const result = await f.create(requestId);
    const outcome = changed ? "unknown" : "accepted";
    expect(sawNew).toBe(true);
    expect(samplesAfterNew).toBeGreaterThan(0);
    expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(1);
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(
      changed ? 0 : 1,
    );
    expect(f.binding(f.sessionForNative(nativeId))).toMatchObject({
      status: changed ? "missing" : "active",
    });
    expect.soft(result).toMatchObject({ requestId, accepted: !changed, controlOutcome: outcome });
    expect.soft(f.receipt(requestId)).toMatchObject({ found: true, status: outcome });
    const frames = [...f.writes];
    expect(await f.create(requestId)).toMatchObject({ requestId, controlOutcome: outcome });
    expect(f.writes).toEqual(frames);
    if (!changed) await f.finishTurn(result.sessionId);
  },
);

it.each(["physical replacement", "retired lease", "moved workspace"] as const)(
  "C2 preserves the native create when registration loses %s evidence",
  async (scenario) => {
    const f = fixture(scenario === "moved workspace");
    const nativeId = randomUUID();
    const requestId = randomUUID();
    f.reuseNextNativeId(nativeId);
    const exec = DatabaseSync.prototype.exec;
    let swaps = 0;
    const write = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql) {
        const registering =
          sql === "BEGIN IMMEDIATE" && !swaps && new Error().stack?.includes("registerBinding");
        if (registering && scenario === "retired lease") {
          swaps++;
          f.retireSlotLease();
        }
        exec.call(this, sql);
        if (registering && scenario === "physical replacement") {
          swaps++;
          f.replaceTrajectory(nativeId);
        }
      });
    try {
      expect(await f.create(requestId)).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
      });
      expect(swaps).toBe(scenario === "moved workspace" ? 0 : 1);
      expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(1);
      expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(0);
      expect(f.binding(f.sessionForNative(nativeId))).toMatchObject({ status: "missing" });
      expect(f.receipt(requestId)).toMatchObject({ found: true, status: "unknown" });
      const frames = [...f.writes];
      expect(await f.create(requestId)).toMatchObject({ requestId, controlOutcome: "unknown" });
      expect(f.writes).toEqual(frames);
    } finally {
      write.mockRestore();
    }
  },
);

it.each(
  ["resident", "retired"].flatMap((state) =>
    ["unchanged", "missing library", "moved workspace", "replaced library"].map((change) => ({
      state,
      change,
    })),
  ),
)("C2 verifies a $state queue target after sampling ($change)", async ({ state, change }) => {
  const domain = new AntigravitySharedWriterDomain();
  let duringSample: (() => void) | undefined;
  const f = fixture(false, false, undefined, false, 100, false, false, undefined, async () => {
    duringSample?.();
    return domain.sample(() => false);
  });
  fixtureProcessTable(() => `1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`);
  const { sessionId, accepted } = await f.create();
  expect(accepted).toBe(true);
  await f.finishTurn(sessionId);
  if (state === "retired") expect(f.confirmExit()).toBe(true);
  expect(f.readSlotLease()?.state).toBe(state === "retired" ? "retired" : "active");
  const live = await f.live(sessionId);
  const nativeId = f.nativeId(sessionId);
  const requestId = randomUUID();
  const offset = f.writes.length;
  const launches = f.launches();
  let samples = 0;
  duringSample = () => {
    duringSample = undefined;
    samples++;
    if (change === "missing library") f.removeTrajectory(nativeId);
    if (change === "moved workspace") f.moveSummary(nativeId);
    if (change === "replaced library") f.replaceTrajectory(nativeId);
  };
  const request = {
    operation: "queue-add",
    sessionId,
    requestId,
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "C2 preserve original queue target",
  };
  const result = await f.web.managedControl(request).catch((error: Error) => ({
    accepted: false,
    reason: error.message,
  }));
  expect(samples).toBe(1);
  expect(result).toMatchObject({ accepted: change === "unchanged" });
  expect(f.writes).toHaveLength(offset);
  expect(f.launches()).toBe(launches);
  const row = (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId);
  if (change === "unchanged") {
    expect(row?.pending).toBe(true);
    f.removeTrajectory(nativeId);
    expect(await f.web.managedControl(request)).toEqual(result);
    expect(f.writes).toHaveLength(offset);
    expect(f.launches()).toBe(launches);
  } else {
    expect(row?.pending).not.toBe(true);
    expect(f.receipt(requestId)).not.toMatchObject({ status: "accepted" });
  }
});

it.each(
  (["queue-add", "send"] as const).flatMap((operation) =>
    (["resident", "retired"] as const).flatMap((state) =>
      (["unchanged", "trajectory", "summary", "prior trajectory"] as const).map((file) => ({
        operation,
        state,
        file,
      })),
    ),
  ),
)(
  "C2 anchors $operation for a $state target before its first live sample ($file)",
  async ({ operation, state, file }) => {
    const domain = new AntigravitySharedWriterDomain();
    const f = fixture(false, false, undefined, true, 100, false, false, undefined, () =>
      domain.sample(() => false),
    );
    vi.mocked(processHost.antigravitySharedWriterDomain).mockReturnValue(domain);
    const quiet = `1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`;
    fixtureProcessTable(() => quiet);
    const { sessionId, accepted } = await f.create();
    expect(accepted).toBe(true);
    await f.finishTurn(sessionId);
    if (state === "retired") expect(f.confirmExit()).toBe(true);
    const control = async (fields: Record<string, unknown>, requestId = randomUUID()) => {
      const live = await f.live(sessionId);
      return {
        sessionId,
        deviceId,
        requestId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...fields,
      };
    };
    if (operation === "send")
      expect(await f.web.managedControl(await control({ operation: "queue-pause" }))).toMatchObject(
        {
          accepted: true,
        },
      );
    const request = await control({
      operation,
      ...(operation === "send" && { allowQueue: true }),
      text: "C2 preserve queue input on source change",
    });
    const nativeId = f.nativeId(sessionId);
    const physical =
      file === "summary"
        ? path.join(f.slotDirectory(), "conversation_summaries.db")
        : f.trajectoryFile(nativeId);
    const inode = statSync(physical, { bigint: true }).ino;
    const replace = () => {
      renameSync(physical, physical + ".before-queue");
      copyFileSync(physical + ".before-queue", physical);
    };
    if (file === "prior trajectory") replace();
    const frames = f.writes.length;
    const launches = f.launches();
    let firstSample: string | undefined;
    fixtureProcessTable(() => {
      if (!firstSample) {
        firstSample = new Error().stack;
        if (file === "trajectory" || file === "summary") replace();
      }
      return quiet;
    });
    const result = await f.web.managedControl(request).catch((error: Error) => ({
      accepted: false,
      reason: error.message,
    }));
    expect(firstSample).toContain("AntigravitySessionProvider.#checkWritable");
    if (file !== "unchanged") expect(statSync(physical, { bigint: true }).ino).not.toBe(inode);
    expect(f.writes).toHaveLength(frames);
    expect(f.launches()).toBe(launches);
    expect.soft(result).toMatchObject({ accepted: file === "unchanged" });
    const queueItems = () => {
      const database = new DatabaseSync(f.ledgerFile, { readOnly: true });
      try {
        return database
          .prepare(`SELECT json_extract(item.value, '$.input') AS input
            FROM claude_host_states, json_each(record, '$.work') AS item
            WHERE json_extract(item.value, '$.originRequestId')=?`)
          .all(request.requestId);
      } finally {
        database.close();
      }
    };
    const receipt = f.receipt(request.requestId);
    const row = (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId);
    if (file === "unchanged") {
      expect(receipt).toMatchObject({ status: "accepted" });
      expect(row).toMatchObject({ pending: true });
      replace();
      expect(await f.web.managedControl(request)).toEqual(result);
      expect(queueItems()).toEqual([{ input: request.text }]);
    } else {
      expect.soft(receipt).not.toMatchObject({ status: "accepted" });
      expect.soft(row?.pending).not.toBe(true);
      expect.soft(queueItems()).toEqual([]);
    }
    expect(f.writes).toHaveLength(frames);
    expect(f.launches()).toBe(launches);
  },
);

it.each([
  { operation: "queue-add", evidence: "physical library" },
  { operation: "send", evidence: "physical library" },
  { operation: "queue-add", evidence: "native workspace" },
] as const)(
  "C2 rechecks $operation queue admission under its write lock ($evidence)",
  async ({ operation, evidence }) => {
    const f = fixture();
    const { sessionId, accepted } = await f.create();
    expect(accepted).toBe(true);
    const live = await f.live(sessionId);
    const requestId = randomUUID();
    const nativeId = f.nativeId(sessionId);
    const offset = f.writes.length;
    const exec = DatabaseSync.prototype.exec;
    const capture = AntigravityAcp.prototype.prepareSharedAction;
    let prepared = false;
    const prepare = vi
      .spyOn(AntigravityAcp.prototype, "prepareSharedAction")
      .mockImplementation(async function (this: AntigravityAcp, id) {
        const check = await capture.call(this, id);
        prepared = true;
        return check;
      });
    let swaps = 0;
    const write = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql) {
        exec.call(this, sql);
        if (
          sql === "BEGIN IMMEDIATE" &&
          prepared &&
          !swaps &&
          new Error().stack?.includes("commitClaudeHostTransaction")
        ) {
          swaps++;
          if (evidence === "native workspace") f.moveSummary(nativeId);
          else f.replaceTrajectory(nativeId);
        }
      });
    try {
      await expect(
        f.web.managedControl({
          operation,
          sessionId,
          requestId,
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...(operation === "send" && { allowQueue: true }),
          text: "Synthetic C2 queue refusal",
        }),
      ).rejects.toThrow();
      expect(swaps).toBe(1);
      expect(
        f.writes.slice(offset).filter(({ method }) => method === "session/prompt"),
      ).toHaveLength(0);
      expect(f.receipt(requestId)).not.toMatchObject({ found: true, status: "accepted" });
      expect(
        (await f.web.serialScheduleList()).find((row) => row.sessionId === sessionId)?.pending,
      ).not.toBe(true);
    } finally {
      write.mockRestore();
      prepare.mockRestore();
      await f.finishTurn(sessionId);
    }
  },
);

it("C2 samples the queue handoff again after a successful reservation", async () => {
  const writerDomain = new AntigravitySharedWriterDomain();
  const f = fixture(false, false, undefined, false, 100, false, false, undefined, () =>
    writerDomain.sample(() => false),
  );
  const quiet = `1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`;
  fixtureProcessTable(() => quiet);
  const { sessionId, accepted } = await f.create();
  expect(accepted).toBe(true);
  const live = await f.live(sessionId);
  const queued = await f.web.managedControl({
    operation: "queue-add",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "Synthetic C2 persistent queue",
  });
  expect(queued).toMatchObject({ accepted: true });
  await f.finishTurn(sessionId);
  const row = (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId);
  if (!row?.next) throw new Error("Expected original queue item");
  const fields = {
    sessionId,
    requestId: row.next.requestId,
    deviceId: row.next.deviceId,
    runtimeBootId: row.runtimeBootId,
    expectedRevision: row.revision,
    itemId: row.next.itemId,
  };
  const permit = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
  expect(permit).toMatchObject({ accepted: true });
  const offset = f.writes.length;
  const oldReceipt = f.receipt(fields.requestId);
  fixtureProcessTable(() => `${quiet}205 1 /fixture/agy\n`);
  expect(
    await f.web.serialSchedule({
      ...fields,
      operation: "schedule-dispatch",
      permitId: permit.permitId,
      restrictNativePolicy: false,
    }),
  ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
  expect(f.writes.slice(offset).filter(({ method }) => method === "session/prompt")).toHaveLength(
    0,
  );
  expect(f.receipt(fields.requestId)).toEqual(oldReceipt);
  const next = (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId);
  expect(next).toMatchObject({
    pending: true,
    next: { itemId: fields.itemId, requestId: fields.requestId },
  });
});

it.each(["reserveSerial", "dispatchSerial"] as const)(
  "C2 checks physical identity inside the %s transaction",
  async (point) => {
    const f = fixture();
    const { sessionId, accepted } = await f.create();
    expect(accepted).toBe(true);
    const live = await f.live(sessionId);
    const initial = await f.web.managedControl({
      operation: "queue-add",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "C2 verify the existing queue item under lock",
    });
    expect(initial).toMatchObject({ accepted: true });
    await f.finishTurn(sessionId);
    const current = () =>
      f.web.serialScheduleList().then((rows) => rows.find((row) => row.sessionId === sessionId));
    const row = await current();
    if (!row?.next) throw new Error("Expected original queue item");
    const fields = {
      sessionId,
      requestId: row.next.requestId,
      deviceId: row.next.deviceId,
      runtimeBootId: row.runtimeBootId,
      expectedRevision: row.revision,
      itemId: row.next.itemId,
    };
    const exec = DatabaseSync.prototype.exec;
    const offset = f.writes.length;
    const oldStackLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 60;
    let target: DatabaseSync | undefined;
    let dispatched = 0;
    const transaction = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql) {
        exec.call(this, sql);
        if (!target && sql === "BEGIN IMMEDIATE" && new Error().stack?.includes(point)) {
          target = this;
          const file = path.join(f.slotDirectory(), "conversation_summaries.db");
          renameSync(file, file + ".before-c2");
          copyFileSync(file + ".before-c2", file);
        }
        if (this === target && sql === "COMMIT") {
          const row = this.prepare(`SELECT json_extract(item.value,'$.status') AS status
            FROM claude_host_states, json_each(record,'$.work') AS item
            WHERE json_extract(item.value,'$.id')=?`).get(fields.itemId);
          if (row?.status === "dispatched") dispatched++;
        }
      });
    const refused = (error: Error) => ({
      accepted: false,
      reason: error.message,
      permitId: undefined,
    });
    try {
      const permit = await f.web
        .serialSchedule({ ...fields, operation: "schedule-prepare" })
        .catch(refused);
      if (point === "reserveSerial") {
        expect.soft(permit).toMatchObject({ accepted: false });
        expect.soft(permit.permitId).toBeUndefined();
      } else {
        expect(permit).toMatchObject({ accepted: true, permitId: expect.any(String) });
        const result = await f.web
          .serialSchedule({
            ...fields,
            operation: "schedule-dispatch",
            permitId: permit.permitId,
            restrictNativePolicy: false,
          })
          .catch(refused);
        expect.soft(result).toMatchObject({ accepted: false });
      }
    } finally {
      transaction.mockRestore();
      Error.stackTraceLimit = oldStackLimit;
    }
    expect(target).toBeDefined();
    expect(dispatched).toBe(0);
    expect(f.writes).toHaveLength(offset);
    expect(await current()).toMatchObject({ pending: true });
    const ledger = new DatabaseSync(f.ledgerFile, { readOnly: true });
    try {
      expect(
        ledger
          .prepare(`SELECT json_extract(item.value,'$.status') AS status
            FROM claude_host_states, json_each(record,'$.work') AS item
            WHERE json_extract(item.value,'$.id')=?`)
          .get(fields.itemId),
      ).toMatchObject({ status: "pending" });
    } finally {
      ledger.close();
    }
  },
);

it("C2 checks the reattached slot again before publishing its runner", async () => {
  const f = fixture();
  const { sessionId, accepted } = await f.create();
  expect(accepted).toBe(true);
  await f.finishTurn(sessionId);
  expect(f.confirmExit()).toBe(true);
  const live = await f.live(sessionId);
  const nativeId = f.nativeId(sessionId);
  const offset = f.writes.length;
  const capture = AntigravityAcp.prototype.prepareSharedAction;
  let swapped = false;
  const prepare = vi
    .spyOn(AntigravityAcp.prototype, "prepareSharedAction")
    .mockImplementation(async function (this: AntigravityAcp, id) {
      const check = await capture.call(this, id);
      if (id === nativeId && !swapped) {
        swapped = true;
        const summary = path.join(f.slotDirectory(), "conversation_summaries.db");
        renameSync(summary, summary + ".old");
        copyFileSync(summary + ".old", summary);
      }
      return check;
    });
  const requestId = randomUUID();
  try {
    const result = await f.web.managedControl({
      operation: "send",
      sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Synthetic C2 reattach write",
    });
    expect(swapped).toBe(true);
    const methods = f.writes.slice(offset).map(({ method }) => method);
    expect(methods.filter((method) => method === "session/resume")).toHaveLength(1);
    expect(methods.filter((method) => method === "session/prompt")).toHaveLength(0);
    expect(result).toMatchObject({ accepted: false });
    expect(f.receipt(requestId)).not.toMatchObject({ status: "accepted" });
  } finally {
    prepare.mockRestore();
  }
});

it("uses every production claim identity field in later D4 identity checks", async () => {
  const f = fixture();
  const observations: ManagedClaimObservation[] = [];
  const restore = installManagedClaimObserver((observation) => observations.push(observation));
  try {
    const requestId = randomUUID();
    const created = await f.create(requestId);
    const claim = observations.find(({ requestId: observed }) => observed === requestId);
    expect(claim).toBeDefined();
    const identity = {
      requestId,
      fingerprint: claim!.fingerprint,
      runtimeBootId: String(claim!.evidence.runtimeBootId),
      deviceId: claim!.deviceId,
      workspaceId: String(claim!.evidence.workspaceId),
      executionMode: String(claim!.evidence.executionMode),
    };
    const assertMismatch = (field: keyof typeof identity) => {
      const recorder = new D4ChainRecorder();
      const intent = recorder.recordIntent({
        intentId: requestId,
        action: "direct-send",
        payload: "D4 identity guard probe",
      });
      const prepared = recorder.recordPreparedClaim(intent, {
        ...identity,
      });
      const root = recorder.recordRoot(intent, {
        rootId: created.sessionId,
        evidence: {
          serialQueueBound: "claim-probe",
          physicalRoot: "claim-probe",
          workerDispatchCard: "claim-probe",
          leadTransferRevision: "claim-probe",
        },
      });
      const request = recorder.recordRequest(root, {
        payloadHash: intent.payloadHash,
        ...identity,
      });
      const frameIdentity = { ...identity, [field]: `${identity[field]}-mismatch` };
      const frame = recorder.recordNativeFrame(request, {
        frameId: "claim-probe-frame",
        payloadHash: intent.payloadHash,
        ...frameIdentity,
      });
      recorder.recordReceipt(frame, {
        frameId: frame.frameId,
        payloadHash: intent.payloadHash,
        status: "unknown",
        ...frameIdentity,
      });
      const report = recorder.assertChain(requestId, { terminal: "unknown" });
      expect(prepared.fingerprint).toBe(identity.fingerprint);
      expect(report.ok).toBe(false);
      expect(report.mismatches).toEqual(
        expect.arrayContaining([expect.objectContaining({ node: "native-frame", field })]),
      );
    };
    for (const field of [
      "requestId",
      "fingerprint",
      "runtimeBootId",
      "deviceId",
      "workspaceId",
    ] as const)
      assertMismatch(field);
    await f.finishTurn(created.sessionId);
  } finally {
    restore();
  }
});

it("keeps terminal, receipt readback, and observed history on one production requestId", async () => {
  const f = fixture();
  const requestId = randomUUID();
  const observations: D4ReceiptObservation[] = [];
  const restore = installD4ReceiptObserver((observation) => observations.push(observation));
  try {
    const created = await f.create(requestId);
    await f.observeUpdate(created.sessionId, () =>
      f.reply(f.nativeId(created.sessionId), "Observed while the same request is running"),
    );
    const provider = f.web.antigravitySessionProvider();
    const live = await f.live(created.sessionId);
    expect(provider.observedHistory(created.sessionId, live)).toBeDefined();
    await f.finishTurn(created.sessionId);
    expect(f.receipt(requestId)).toMatchObject({ found: true, requestId });

    expect(observations.map(({ source }) => source)).toEqual(
      expect.arrayContaining(["observed-history", "prompt-terminal", "control-receipt"]),
    );
    expect(new Set(observations.map(({ requestId: observed }) => observed))).toEqual(
      new Set([requestId]),
    );
    expect(observations.every(({ sessionId }) => typeof sessionId === "string" && sessionId)).toBe(
      true,
    );
  } finally {
    restore();
  }
});

it("carries the production runtime generation through every D4 receipt observation", async () => {
  const f = fixture();
  const requestId = randomUUID();
  const observations: D4ReceiptObservation[] = [];
  const restore = installD4ReceiptObserver((observation) => observations.push(observation));
  try {
    const created = await f.create(requestId);
    const live = await f.live(created.sessionId);
    await f.observeUpdate(created.sessionId, () =>
      f.reply(f.nativeId(created.sessionId), "Runtime generation probe"),
    );
    expect(
      f.web.antigravitySessionProvider().observedHistory(created.sessionId, live),
    ).toBeDefined();
    await f.finishTurn(created.sessionId);
    f.receipt(requestId);
    expect(observations.length).toBeGreaterThanOrEqual(3);
    expect(observations.every(({ runtimeBootId }) => runtimeBootId === live.runtimeBootId)).toBe(
      true,
    );
  } finally {
    restore();
  }
});

it("rejects observed history after the production runtime generation changes", async () => {
  const f = fixture();
  const requestId = randomUUID();
  const observations: D4ReceiptObservation[] = [];
  const restore = installD4ReceiptObserver((observation) => observations.push(observation));
  try {
    const created = await f.create(requestId);
    const provider = f.web.antigravitySessionProvider();
    const live = await f.live(created.sessionId);
    await f.finishTurn(created.sessionId);
    expect(provider.observedHistory(created.sessionId, live)).toBeDefined();
    const before = observations.filter(({ source }) => source === "observed-history");
    const host = provider.host as { runtimeBootId: string };
    host.runtimeBootId = `${live.runtimeBootId}-replacement`;
    expect(() => provider.observedHistory(created.sessionId, live)).toThrow("session-unavailable");
    expect(observations.filter(({ source }) => source === "observed-history")).toEqual(before);
    expect(observations.every(({ runtimeBootId }) => runtimeBootId !== host.runtimeBootId)).toBe(
      true,
    );
  } finally {
    restore();
  }
});

it("observes committed and refused create settlements from the production paths", async () => {
  const f = fixture();
  const observations: D4SettlementObservation[] = [];
  const restore = installD4SettlementObserver((observation) => observations.push(observation));
  try {
    const committedRequestId = randomUUID();
    const committed = await f.create(committedRequestId);
    await f.finishTurn(committed.sessionId);
    const refusedRequestId = randomUUID();
    f.refuseNextCreate();
    await expect(f.create(refusedRequestId)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(observations).toEqual(
      expect.arrayContaining([
        { source: "create", requestId: committedRequestId, status: "committed" },
        { source: "create", requestId: refusedRequestId, status: "refused" },
      ]),
    );
  } finally {
    restore();
  }
});

it("does not observe a committed settlement when the real ledger transaction rolls back", async () => {
  const f = fixture();
  const requestId = randomUUID();
  const observations: D4SettlementObservation[] = [];
  const restore = installD4SettlementObserver((observation) => observations.push(observation));
  const database = openManagedLedger(f.data, true)!;
  onTestFinished(() => database.close());
  database.exec(`CREATE TRIGGER d4_p5_fail_settlement BEFORE UPDATE OF result ON managed_commands
    WHEN NEW.request_id='${requestId}' BEGIN SELECT RAISE(ABORT, 'd4 p5 rollback'); END`);
  try {
    await expect(f.create(requestId)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(
      observations.some(
        ({ requestId: observed, status }) => observed === requestId && status === "committed",
      ),
    ).toBe(false);
    expect(f.receipt(requestId)).toMatchObject({ found: true, status: "unknown" });
  } finally {
    restore();
  }
});

it("pairs a committed settlement witness with a rolled-back production create", async () => {
  const f = fixture();
  const committedRequestId = randomUUID();
  const rollbackRequestId = randomUUID();
  const observations: D4SettlementObservation[] = [];
  const restore = installD4SettlementObserver((observation) => observations.push(observation));
  const database = openManagedLedger(f.data, true)!;
  onTestFinished(() => database.close());
  database.exec(`CREATE TRIGGER d4_p6_pair_rollback BEFORE UPDATE OF result ON managed_commands
    WHEN NEW.request_id='${rollbackRequestId}' BEGIN SELECT RAISE(ABORT, 'd4 p6 paired rollback'); END`);
  try {
    const committed = await f.create(committedRequestId);
    await f.finishTurn(committed.sessionId);
    await expect(f.create(rollbackRequestId)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(observations).toEqual(
      expect.arrayContaining([
        { source: "create", requestId: committedRequestId, status: "committed" },
      ]),
    );
    expect(f.receipt(rollbackRequestId)).toMatchObject({
      found: true,
      requestId: rollbackRequestId,
      status: "unknown",
    });
    expect(
      observations.some(
        ({ requestId, status }) => requestId === rollbackRequestId && status === "committed",
      ),
    ).toBe(false);
  } finally {
    restore();
  }
});

it("withholds control settlement when the real ledger row disappears before update", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const requestId = randomUUID();
  const observations: D4SettlementObservation[] = [];
  const restore = installD4SettlementObserver((observation) => observations.push(observation));
  const database = openManagedLedger(f.data, true)!;
  onTestFinished(() => database.close());
  database.exec(`CREATE TRIGGER d4_p5_delete_control BEFORE UPDATE OF result ON managed_commands
    WHEN NEW.request_id='${requestId}' BEGIN DELETE FROM managed_commands WHERE request_id=NEW.request_id; END`);
  try {
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId,
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Control row disappearance probe",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: false, controlOutcome: "unknown", requestId });
    expect(f.receipt(requestId)).toMatchObject({ found: true, status: "unknown" });
    expect(observations).toEqual([]);
    expect(
      observations.some(
        ({ requestId: observed, status }) => observed === requestId && status === "committed",
      ),
    ).toBe(false);
  } finally {
    restore();
  }
});

it("observes committed control and refusal settlements from the provider entry", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const observations: D4SettlementObservation[] = [];
  const restore = installD4SettlementObserver((observation) => observations.push(observation));
  try {
    const live = await f.live(sessionId);
    const controlRequestId = randomUUID();
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId: controlRequestId,
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Control settlement observer probe",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: true, requestId: controlRequestId });
    await f.finishTurn(sessionId);

    const refusalRequestId = randomUUID();
    await expect(
      f.web.antigravitySessionProvider().control(
        {
          operation: "send",
          sessionId,
          requestId: refusalRequestId,
          deviceId,
          runtimeBootId: (await f.live(sessionId)).runtimeBootId,
          expectedRevision: (await f.live(sessionId)).revision,
          experimentalEnabled: true,
          text: "Refusal settlement observer probe",
        },
        () => {
          throw new Error("session-busy");
        },
      ),
    ).resolves.toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(observations).toEqual(
      expect.arrayContaining([
        { source: "control", requestId: controlRequestId, status: "committed" },
        { source: "refusal", requestId: refusalRequestId, status: "refused" },
      ]),
    );
  } finally {
    restore();
  }
});

it("keeps a real claim receipt mismatched after production requestId mutation", async () => {
  const f = fixture();
  const originalRequestId = randomUUID();
  const replacementRequestId = randomUUID();
  const realClaimManagedCommand = managedLedger.claimManagedCommand;
  const claim = vi
    .spyOn(managedLedger, "claimManagedCommand")
    .mockImplementation(
      (dataDir, requestId, sessionId, fingerprint, deviceId, evidence, submittedIntentSnapshot) =>
        realClaimManagedCommand(
          dataDir,
          requestId === originalRequestId ? replacementRequestId : requestId,
          sessionId,
          fingerprint,
          deviceId,
          evidence,
          submittedIntentSnapshot,
        ),
    );
  try {
    await expect(f.create(originalRequestId)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(claim).toHaveBeenCalledWith(
      f.data,
      originalRequestId,
      expect.any(String),
      expect.any(String),
      deviceId,
      expect.objectContaining({ operation: "create" }),
      expect.objectContaining({ requestId: originalRequestId }),
    );
    expect(f.receipt(originalRequestId)).toEqual({ found: false, requestId: originalRequestId });
    expect(f.receipt(replacementRequestId)).toMatchObject({
      found: true,
      requestId: replacementRequestId,
      status: "unknown",
    });
  } finally {
    claim.mockRestore();
  }
});

it.each(["device", "session", "runtime"] as const)(
  "keeps a production receipt untrusted after %s claim identity mutation",
  async (kind) => {
    const f = fixture();
    const requestId = randomUUID();
    const realClaimManagedCommand = managedLedger.claimManagedCommand;
    const claim = vi
      .spyOn(managedLedger, "claimManagedCommand")
      .mockImplementation(
        (dataDir, claimedRequestId, sessionId, fingerprint, claimedDeviceId, evidence) =>
          realClaimManagedCommand(
            dataDir,
            claimedRequestId,
            kind === "session" ? `${sessionId}-mismatch` : sessionId,
            fingerprint,
            kind === "device" ? `${claimedDeviceId}-mismatch` : claimedDeviceId,
            kind === "runtime" ? { ...evidence, runtimeBootId: "mismatch" } : evidence,
          ),
      );
    try {
      const created = await f.create(requestId);
      expect(created.controlOutcome).toBe("unknown");
      expect(claim).toHaveBeenCalled();
      const receipt = f.receipt(requestId);
      expect(receipt).toMatchObject({ found: kind !== "device" ? true : false, requestId });
      if (kind !== "device") expect(receipt).not.toMatchObject({ status: "accepted" });
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.each([
  ["replace", "native-store-unverified"],
  ["remove", "native-store-unverified"],
  ["retire", "connection-unverified"],
  ["disconnect", "connection-unverified"],
] as const)("backs off a verified local shared Worker blocker after %s", async (fault, reason) => {
  const f = fixture(false, false, undefined, true);
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  expect(await fleet.local(lead)).toMatchObject({ workers: [{ sessionId, status: "idle" }] });
  const nativeId = f.nativeId(sessionId!);
  if (fault === "replace") f.replaceTrajectory(nativeId);
  else if (fault === "remove") f.removeTrajectory(nativeId);
  else if (fault === "retire") f.retireSlotLease();
  else f.disconnect();
  const frames = [...f.writes];
  const epoch = Date.now();
  let elapsed = 120_000;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  vi.spyOn(globalThis.performance, "now").mockImplementation(() => elapsed);
  vi.spyOn(Date, "now").mockImplementation(() => epoch + elapsed);
  const live = vi.spyOn(fleet.provider, "workerLive");
  const role = vi.spyOn(fleet.provider, "workerRefusal");
  const recovery = vi.spyOn(fleet.provider, "recheckAssignedWorker");
  const admission = {
    sessionId,
    status: "unavailable",
    recoveryRecheck: true,
    recoveryEvidence: { status: "blocked", blocker: { reason } },
    admissionRetryAt: Date.now() + 1000,
  };
  expect(await fleet.local(lead)).toMatchObject({ workers: [admission] });
  expect(recovery).toHaveBeenCalledTimes(1);
  const counts = [live, role, recovery].map((probe) => probe.mock.calls.length);
  elapsed += 700;
  const [local, again] = await Promise.all([fleet.local(lead), fleet.local(lead)]);
  for (const view of [local, again]) expect(view).toMatchObject({ workers: [admission] });
  expect([live, role, recovery].map((probe) => probe.mock.calls.length)).toEqual(counts);
  const paired = await fleet.paired(lead);
  const [worker] = paired!.workers as Array<Record<string, unknown>>;
  expect(worker).not.toHaveProperty("recoveryEvidence");
  expect(worker).not.toHaveProperty("recoveryScope");
  expect(worker).not.toHaveProperty("recoveryRecheck");
  await expect(
    recheckLocalWorker(
      fleet.orchestration,
      { deviceId: "paired-device", sessionId: lead },
      sessionId,
    ),
  ).rejects.toThrow("workspace_not_authorized");
  expect(recovery).toHaveBeenCalledTimes(1);
  await expect(
    recheckLocalWorker(
      fleet.orchestration,
      { deviceId: PROJECT_AGENT_LOCAL_OWNER, sessionId: lead },
      sessionId,
    ),
  ).resolves.toMatchObject({ status: "blocked", blocker: { reason } });
  expect(recovery).toHaveBeenCalledTimes(2);
  expect(f.writes).toEqual(frames);
});

it("keeps an earlier same-session request fenced when production settlement is retargeted", async () => {
  const f = fixture();
  const firstRequestId = randomUUID();
  const first = await f.create(firstRequestId);
  await f.finishTurn(first.sessionId);
  const secondRequestId = randomUUID();
  const realFinishManagedCommand = managedLedger.finishManagedCommand;
  const finish = vi
    .spyOn(managedLedger, "finishManagedCommand")
    .mockImplementation((dataDir, requestId, result) =>
      realFinishManagedCommand(
        dataDir,
        requestId === secondRequestId ? firstRequestId : requestId,
        result,
      ),
    );
  try {
    const live = await f.live(first.sessionId);
    await expect(
      f.web.managedControl({
        operation: "send",
        sessionId: first.sessionId,
        requestId: secondRequestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Retargeted production settlement probe",
      }),
    ).resolves.toMatchObject({ accepted: true, requestId: secondRequestId });
    await f.finishTurn(first.sessionId);
    expect(finish).toHaveBeenCalled();
    expect(f.receipt(firstRequestId)).toMatchObject({
      found: true,
      status: "unknown",
      ack: { controlOutcome: "unknown" },
    });
    expect(f.receipt(secondRequestId)).toMatchObject({
      found: true,
      requestId: secondRequestId,
      status: "unknown",
    });
  } finally {
    vi.restoreAllMocks();
  }
});

it("withholds a delayed local admission blocker after the Worker is removed", async () => {
  const f = fixture(false, false, undefined, true);
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  f.replaceTrajectory(f.nativeId(sessionId!));
  const before = [...f.writes];
  const received = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const recheck = fleet.provider.recheckAssignedWorker.bind(fleet.provider);
  vi.spyOn(fleet.provider, "recheckAssignedWorker").mockImplementationOnce(async (...args) => {
    const evidence = await recheck(...args);
    received.resolve();
    await finish.promise;
    return evidence;
  });
  const pending = fleet.local(lead);
  await received.promise;
  try {
    fleet.orchestration.removeWorker(lead, sessionId!);
  } finally {
    finish.resolve();
  }
  expect(await pending).toMatchObject({ workers: [] });
  expect(await fleet.paired(lead)).toMatchObject({ workers: [] });
  expect(f.writes).toEqual(before);
});

it.each(["external writer", "missing trajectory store"] as const)(
  "keeps full AGY admission traces in single digits per steady minute across four Workers with %s",
  verifyAdmissionTraceCadence,
  // Six virtual minutes exercise the real host and SQLite under concurrent test shards.
  120_000,
);

async function verifyAdmissionTraceCadence(fault: "external writer" | "missing trajectory store") {
  const f = fixture(false, false, undefined, true);
  const fleet = await admissionFleet(f, [2, 2]);
  const { groups, orchestration } = fleet;
  const epoch = Date.now();
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  vi.spyOn(globalThis.performance, "now").mockImplementation(() => elapsed);
  vi.spyOn(Date, "now").mockImplementation(() => epoch + elapsed);
  if (fault === "external writer") {
    fleet.setExternalWriter(true);
  } else {
    expect(f.confirmExit()).toBe(true);
    for (const { workers } of groups) {
      for (const id of workers) f.removeTrajectory(f.nativeId(id));
    }
  }
  const frames = [...f.writes];
  const rows = groups.flatMap(({ workers }) =>
    workers.map((id) => ({ id, workspace_id: workspaceId, agent: "antigravity" })),
  );
  const leadRows = new Map(
    groups.map(({ lead }) => [lead, JSON.stringify([lead, workspaceId, "claude-code"])]),
  );
  const poll = async () => {
    const [views] = await Promise.all([
      Promise.all(
        groups.map(async ({ lead }) => Promise.all([fleet.local(lead), fleet.paired(lead)])),
      ),
      orchestration.catchUp(),
    ]);
    for (const [index, pair] of views.entries()) {
      const workers = groups[index]!.workers.map((sessionId) => ({
        sessionId,
        status: "unavailable",
      }));
      for (const view of pair) expect(view).toMatchObject({ workers });
    }
    const catalog = orchestration.catalogLeadSummaries(rows, leadRows, new Map());
    expect(catalog.map(([, view]) => view.workers)).toEqual(
      groups.map(({ workers }) =>
        workers.map((id) => JSON.stringify([id, workspaceId, "antigravity"])),
      ),
    );
    for (const { lead } of groups) orchestration.notificationReportWait(lead, [workspaceId]);
    expect(orchestration.roles().size).toBe(groups.length + rows.length);
  };
  for (const second of [0, 1, 3, 7, 15, 31, 63, 127, 255, 511]) {
    elapsed = second * 1000;
    await poll();
  }

  const observe = vi.spyOn(fleet.provider, "workerLive");
  const record = LocalRuntimeTrace.prototype.record;
  const intake: Array<{ time: number; stage: AntigravityAdmissionTrace["stage"] }> = [];
  vi.spyOn(LocalRuntimeTrace.prototype, "record").mockImplementation(
    function (this: LocalRuntimeTrace, event) {
      if (event.kind === "antigravity-worker-admission")
        intake.push({ time: elapsed, stage: event.stage });
      record.call(this, event);
    },
  );
  const firstSecond = 800;
  const minutes = 6;
  const diagnostics = startLocalRuntimeDiagnostics(f.data);
  try {
    for (let second = firstSecond; second < firstSecond + 60 * minutes; second += 1) {
      elapsed = second * 1000;
      await poll();
    }
  } finally {
    await diagnostics.close();
  }
  const persisted = localRuntimeTracePaths(f.data).flatMap((file) =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)))
      : [],
  );
  expect(persisted.filter((row) => row?.kind === "dropped")).toEqual([]);
  expect(
    persisted.flatMap((row) => (row?.kind === "antigravity-worker-admission" ? [row.stage] : [])),
  ).toEqual(intake.map(({ stage }) => stage));
  const windows = Array.from(
    { length: minutes },
    (_, i) =>
      intake.filter(({ time }) => Math.floor((time / 1000 - firstSecond) / 60) === i).length,
  );
  const slidingPeak = Math.max(
    0,
    ...intake.map(
      ({ time: start }) =>
        intake.filter(({ time }) => time >= start && time < start + 60_000).length,
    ),
  );
  expect(slidingPeak, `minute counts: ${windows.join(", ")}`).toBeLessThan(10);
  expect(windows.filter((count) => count > 0).length).toBeGreaterThanOrEqual(3);
  expect(intake.some(({ stage }) => stage === "writer-evidence")).toBe(true);
  expect(new Set(observe.mock.calls.map(([id]) => id))).toEqual(
    new Set(groups.flatMap(({ workers }) => workers)),
  );
  expect(f.writes).toEqual(frames);

  // An explicit dispatch independently rechecks current writer and trajectory evidence.
  fleet.setExternalWriter(false);
  const {
    lead,
    workers: [sessionId],
  } = groups[0]!;
  const dispatch = await orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "The lead requests one turn after passive backoff",
  });
  if (fault === "missing trajectory store") {
    expect(JSON.parse(dispatch.text)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.writes).toEqual(frames);
    return;
  }
  expect(JSON.parse(dispatch.text)).toMatchObject({ accepted: true });
  expect(
    f.writes.slice(frames.length).filter(({ method }) => method === "session/prompt"),
  ).toHaveLength(1);
  await f.finishTurn(sessionId!);
}

it.each([
  ["current probe", "session-open-elsewhere"],
  ["copied value", undefined],
  ["different Worker", undefined],
  ["launch change", undefined],
  ["launch unavailable", "antigravity-acp-disabled"],
  ["retired binding", "session-unavailable"],
  ["dispatch", undefined],
] as const)(
  "only reuses a proven passive Worker refusal for the current probe (%s)",
  async (evidence, reason) => {
    const f = fixture(false, false, undefined, true);
    const fleet = await admissionFleet(f, [2]);
    const [sessionId, other] = fleet.groups[0]!.workers as [string, string];
    fleet.setExternalWriter(true);
    const live = await fleet.provider.workerLive(sessionId);
    expect(live).toMatchObject({ status: "unsupported", reason: "session-open-elsewhere" });
    fleet.setExternalWriter(false);
    const probe = vi.spyOn(fleet.provider, "workerRefusal");
    if (evidence === "launch change" || evidence === "launch unavailable") {
      const current = fleet.provider.host.launchRevision?.() ?? 0;
      vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockReturnValue(
        evidence === "launch change" ? current + 1 : undefined,
      );
    }
    if (evidence === "retired binding") {
      const current = f.binding(sessionId);
      if (current.status !== "active") throw new Error("Expected active binding");
      expect(retireManagedBinding(f.data, current.binding).status).toBe("retired");
    }
    const id = evidence === "different Worker" ? other : sessionId;
    const value = evidence === "copied value" ? { ...live } : live;
    const purpose = evidence === "dispatch" ? "dispatch" : "observe";
    expect((await fleet.readRole(id, "worker", value, purpose)).reason).toBe(reason);
    if (evidence === "current probe") {
      expect(probe).not.toHaveBeenCalled();
      expect((await fleet.readRole(id, "worker", value, purpose)).reason).toBeUndefined();
    }
    expect(probe).toHaveBeenCalledExactlyOnceWith(id);
  },
);

it("advances directory activity for a delegated shared turn only on native opening and settlement", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  await f.observeUpdate(sessionId, () =>
    f.reply(f.nativeId(sessionId), "Old reply", "previous-reply"),
  );
  await f.finishTurn(sessionId);
  expect(await f.activityAt(sessionId)).toBe(createdAt);

  clock.mockReturnValue(createdAt + 100);
  const live = await f.live(sessionId);
  const text = "Start this task";
  const requestId = randomUUID();
  await expect(
    f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text,
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  ).resolves.toMatchObject({ accepted: true });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  expect(await f.activityAt(sessionId)).toBe(createdAt);
  await f.observeUpdate(sessionId, () =>
    f.reply(f.nativeId(sessionId), "Delayed old reply chunk", "previous-reply"),
  );
  await f.observeUpdate(sessionId, () =>
    f.reply(f.nativeId(sessionId), "Another chunk of the same old reply", "previous-reply"),
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt);

  clock.mockReturnValue(createdAt + 200);
  await f.observeUpdate(sessionId, () => f.echo(sessionId, "opening-message", text));
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 300);
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Still running"));
  await f.observeUpdate(sessionId, () => f.tool(f.nativeId(sessionId), "fixture-tool"));
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 400);
  await f.finishTurn(sessionId);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 400);
  clock.mockReturnValue(createdAt + 500);
  await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
    events: [{ kind: "agent-message", content: "Stored shared reply" }],
  });
  expect(await f.activityAt(sessionId)).toBe(createdAt + 400);
});

it("counts native approvals and proven decisions without using the local permission write", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () =>
    f.echo(sessionId, "opening-message", "Synthetic first turn"),
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt + 100);

  clock.mockReturnValue(createdAt + 200);
  await f.awaitApproval(sessionId, 900n);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 300);
  const live = await f.live(sessionId);
  await expect(
    f.web.managedControl({
      operation: "approve",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      turnId: live.turnId,
      approvalId: "900",
      decision: "deny",
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 400);
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Unattributed text"));
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 450);
  await f.observeUpdate(sessionId, () =>
    f.update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "fixture-tool",
      status: "failed",
    }),
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt + 450);

  clock.mockReturnValue(createdAt + 500);
  await f.observeUpdate(
    sessionId,
    () => f.badPromptReply(f.nativeId(sessionId)),
    "outcome-unknown",
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt + 450);
});

async function sendActivityPrompt(f: ReturnType<typeof fixture>, sessionId: string) {
  const live = await f.live(sessionId);
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Independent new work",
    }),
  ).resolves.toMatchObject({ accepted: true });
}

function expectActivity(f: ReturnType<typeof fixture>, sessionId: string, at: number) {
  expect(f.recordedActivity(sessionId)).toBe(at);
  return expect(f.activityAt(sessionId)).resolves.toBe(at);
}

it.each([
  ["load", false],
  ["load", true],
  ["close", false],
] as const)(
  "keeps verified history exclusion after %s failure (process replaced: %s)",
  async (phase, reattach) => {
    const f = fixture();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { sessionId: a } = await f.create();
    clock.mockReturnValue(start + 100);
    await f.finishTurn(a);
    await expectActivity(f, a, start + 100);

    clock.mockReturnValue(start + 150);
    f.storeReplyIdentity("seen-only-in-history");
    f.failNextHistoryAt(phase);
    const beforeRead = f.writes.length;
    await expect(f.readers.events({ sessionId: a, limit: 10 })).rejects.toThrow();
    const historyMethods = f.writes.slice(beforeRead).map(({ method }) => method);
    expect(historyMethods).toContain("session/load");
    if (phase === "close") {
      const load = historyMethods.indexOf("session/load");
      expect(historyMethods.slice(load + 1)).toContain("session/close");
    }
    if (reattach) expect(f.confirmExit()).toBe(true);

    clock.mockReturnValue(start + 200);
    const { sessionId: b } = await f.create();
    await sendActivityPrompt(f, a);
    clock.mockReturnValue(start + 300);
    await f.observeUpdate(b, () => f.reply(f.nativeId(b), "B began", "b-live"));
    await expectActivity(f, a, start + 100);
    await expectActivity(f, b, start + 300);

    clock.mockReturnValue(start + 400);
    await f.observeUpdate(a, () =>
      f.reply(f.nativeId(a), "Stored shared reply", "seen-only-in-history"),
    );
    await expectActivity(f, a, start + 100);
    await expectActivity(f, b, start + 300);

    clock.mockReturnValue(start + 600);
    await f.finishTurn(a, "refusal");
    await expectActivity(f, a, start + 100);
    await expectActivity(f, b, start + 300);
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(3);
    await f.finishTurn(b);
  },
);

it.each(["", "   "])(
  "keeps the first reply pending until same-ID text arrives (%j)",
  async (empty) => {
    const f = fixture();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { sessionId: a } = await f.create();
    clock.mockReturnValue(start + 100);
    await f.finishTurn(a);
    clock.mockReturnValue(start + 200);
    const { sessionId: b } = await f.create();
    await sendActivityPrompt(f, a);
    clock.mockReturnValue(start + 300);
    await f.observeUpdate(b, () => f.reply(f.nativeId(b), "B began", "b-live"));

    const update = async (delta: number, text: string, expected: number) => {
      clock.mockReturnValue(start + delta);
      await f.observeUpdate(a, () => f.reply(f.nativeId(a), text, "first-a-reply"));
      await expectActivity(f, a, start + expected);
      await expectActivity(f, b, start + 300);
    };
    await update(400, empty, 100);
    await update(500, "First valid text", 500);
    await update(550, " Continued text", 500);
    clock.mockReturnValue(start + 600);
    await f.finishTurn(a);
    await expectActivity(f, a, start + 600);
    await expectActivity(f, b, start + 300);
    await f.finishTurn(b);
  },
);

it.each([
  { toolStatus: undefined, cardStatus: undefined, kind: "reject_once" },
  { toolStatus: undefined, cardStatus: undefined, kind: "allow_always" },
  { toolStatus: undefined, cardStatus: "pending", kind: "reject_once" },
  { toolStatus: "pending", cardStatus: "in_progress", kind: "reject_once" },
] as const)(
  "counts approval blocking and same-tool progress ($toolStatus, $cardStatus, $kind)",
  async ({ toolStatus, cardStatus, kind }) => {
    const f = fixture();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { sessionId } = await f.create();
    const tool = {
      toolCallId: "identified-tool",
      name: "mcp_fixture_lookup",
      title: "Fixture lookup",
      kind: "other",
      rawInput: { query: "fixture" },
    };
    clock.mockReturnValue(start + 100);
    await f.observeUpdate(sessionId, () => f.echo(sessionId, "live-user", "Synthetic first turn"));
    clock.mockReturnValue(start + 150);
    await f.observeUpdate(sessionId, () =>
      f.update(sessionId, {
        ...tool,
        sessionUpdate: "tool_call",
        ...(toolStatus === undefined ? {} : { status: toolStatus }),
      }),
    );
    await expectActivity(f, sessionId, start + 100);

    clock.mockReturnValue(start + 200);
    await f.observeUpdate(
      sessionId,
      () =>
        f.requestPermission(
          f.nativeId(sessionId),
          900n,
          { ...tool, ...(cardStatus === undefined ? {} : { status: cardStatus }) },
          kind,
        ),
      "waiting-approval",
    );
    const live = await f.live(sessionId);
    expect(live).toMatchObject({
      approvals: [{ requestId: "900", supported: kind === "reject_once" }],
    });
    await expectActivity(f, sessionId, start + 200);
    if (kind === "allow_always") {
      expect(f.writes.filter(({ id }) => id === 900n)).toEqual([]);
      await f.finishTurn(sessionId);
      return;
    }

    clock.mockReturnValue(start + 300);
    await expect(
      f.web.managedControl({
        operation: "approve",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        turnId: live.turnId,
        approvalId: "900",
        decision: "deny",
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.writes.filter(({ id }) => id === 900n)).toHaveLength(1);
    await expectActivity(f, sessionId, start + 200);

    const progress = (status?: string) =>
      f.observeUpdate(sessionId, () =>
        f.update(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: tool.toolCallId,
          ...(status === undefined ? {} : { status }),
        }),
      );
    clock.mockReturnValue(start + 400);
    await progress(cardStatus);
    await expectActivity(f, sessionId, start + 200);
    clock.mockReturnValue(start + 500);
    await progress("completed");
    await expectActivity(f, sessionId, start + 500);
    clock.mockReturnValue(start + 550);
    await progress("completed");
    await expectActivity(f, sessionId, start + 500);
    await f.finishTurn(sessionId);
  },
);

it("keeps activity unchanged when an approval's operation conflicts with the same-ID tool", async () => {
  const f = fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const { sessionId } = await f.create();
  clock.mockReturnValue(start + 100);
  await f.observeUpdate(sessionId, () => f.echo(sessionId, "live-user", "Synthetic first turn"));
  const tool = {
    toolCallId: "identified-tool",
    name: "mcp_fixture_lookup",
    title: "Fixture lookup",
    kind: "other",
    rawInput: { query: "target A" },
    status: "pending",
  };
  clock.mockReturnValue(start + 150);
  await f.observeUpdate(sessionId, () =>
    f.update(sessionId, { ...tool, sessionUpdate: "tool_call" }),
  );

  clock.mockReturnValue(start + 200);
  await f.observeUpdate(
    sessionId,
    () =>
      f.requestPermission(
        f.nativeId(sessionId),
        900n,
        { ...tool, rawInput: { query: "target B" } },
        "reject_once",
      ),
    "waiting-approval",
  );
  await expect(f.live(sessionId)).resolves.toMatchObject({ approvals: [{ requestId: "900" }] });
  await expectActivity(f, sessionId, start + 100);
  await f.finishTurn(sessionId);
});

it.each([
  "history reply",
  "unidentified replay",
  "reattached reply",
  "reattached user echo",
  "reattached tool",
  "empty tool ID",
  "tool without state",
])("does not treat %s as evidence that a shared prompt ran", async (stale) => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  const native = f.nativeId(sessionId);
  const firstText = "Synthetic first turn";
  const oldTool = {
    sessionUpdate: "tool_call",
    toolCallId: "old-tool",
    kind: "read",
    status: "completed",
  };

  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () => f.echo(sessionId, "old-user", firstText));
  await f.observeUpdate(sessionId, () => f.reply(native, "old reply", "old-reply"));
  await f.observeUpdate(sessionId, () => f.update(sessionId, oldTool));
  clock.mockReturnValue(createdAt + 200);
  await f.finishTurn(sessionId);

  if (stale === "history reply" || stale === "unidentified replay") {
    if (stale === "history reply") f.storeReplyIdentity("from-history");
    await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
      events: [{ kind: "agent-message", content: "Stored shared reply" }],
    });
  }
  if (stale.startsWith("reattached")) expect(f.confirmExit()).toBe(true);

  clock.mockReturnValue(createdAt + 300);
  const live = await f.live(sessionId);
  await expect(
    f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: stale === "reattached user echo" ? firstText : "next real task",
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  ).resolves.toMatchObject({ accepted: true });

  clock.mockReturnValue(createdAt + 400);
  await f.observeUpdate(sessionId, () => {
    switch (stale) {
      case "history reply":
      case "unidentified replay":
        f.reply(native, "Stored shared reply", "from-history");
        break;
      case "reattached reply":
        f.reply(native, "old reply", "old-reply");
        break;
      case "reattached user echo":
        f.echo(sessionId, "old-user", firstText);
        break;
      case "reattached tool":
        f.update(sessionId, oldTool);
        break;
      case "empty tool ID":
        f.update(sessionId, { ...oldTool, toolCallId: " ", status: "not-a-state" });
        break;
      case "tool without state":
        f.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "no-state" });
        break;
    }
  });
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 500);
  await f.finishTurn(sessionId, "refusal");
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
});

it.each(["reply", "tool"])(
  "lets the first verified native %s open a reattached prompt once",
  async (kind) => {
    const f = fixture();
    const createdAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
    const { sessionId } = await f.create();
    clock.mockReturnValue(createdAt + 100);
    await f.finishTurn(sessionId);
    expect(f.confirmExit()).toBe(true);

    clock.mockReturnValue(createdAt + 200);
    const live = await f.live(sessionId);
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "new activity",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);

    clock.mockReturnValue(createdAt + 300);
    await f.observeUpdate(sessionId, () => {
      if (kind === "reply") f.reply(f.nativeId(sessionId), "First real reply", "new-reply");
      else
        f.update(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "new-tool",
          kind: "read",
          status: "in_progress",
        });
    });
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 300);

    clock.mockReturnValue(createdAt + 400);
    await f.observeUpdate(sessionId, () =>
      f.reply(f.nativeId(sessionId), "No extra directory activity", "another-message"),
    );
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 300);
    await f.finishTurn(sessionId);
  },
);

it.each([false, true])(
  "binds native approval progress to its tool (other card: %s)",
  async (other) => {
    const f = fixture();
    const createdAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
    const { sessionId } = await f.create();
    clock.mockReturnValue(createdAt + 100);
    await f.observeUpdate(sessionId, () =>
      f.echo(sessionId, "opening-message", "Synthetic first turn"),
    );
    clock.mockReturnValue(createdAt + 200);
    await f.awaitApproval(sessionId, 900n);

    if (other) {
      clock.mockReturnValue(createdAt + 250);
      await f.awaitApproval(sessionId, 901n, "reject_once", "other-tool");
    }
    const previous = createdAt + (other ? 250 : 200);
    clock.mockReturnValue(createdAt + 300);
    const live = await f.live(sessionId);
    await expect(
      f.web.managedControl({
        operation: "approve",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        turnId: live.turnId,
        approvalId: "900",
        decision: "deny",
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.recordedActivity(sessionId)).toBe(previous);

    clock.mockReturnValue(createdAt + 400);
    await f.observeUpdate(sessionId, () => {
      f.update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: other ? "other-tool" : "fixture-tool",
        kind: "other",
        status: "pending",
      });
    });
    expect(f.recordedActivity(sessionId)).toBe(previous);

    clock.mockReturnValue(createdAt + 500);
    await f.observeUpdate(sessionId, () =>
      f.update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fixture-tool",
        status: "failed",
      }),
    );
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 500);
    await f.finishTurn(sessionId);
  },
);

it("records the native waiting state even when no local approval option is supported", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () =>
    f.echo(sessionId, "opening-message", "Synthetic first turn"),
  );
  clock.mockReturnValue(createdAt + 200);
  await f.awaitApproval(sessionId, 900n, "allow_always");

  expect(await f.live(sessionId)).toMatchObject({
    status: "waiting-approval",
    approvals: [{ requestId: "900", supported: false }],
    reason: "interaction-not-actionable",
  });
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);
  await f.awaitApproval(sessionId, 901n, "reject_once", "other-tool");
  expect(await f.live(sessionId)).toMatchObject({
    status: "waiting-approval",
    approvals: [
      { requestId: "900", supported: false },
      { requestId: "901", supported: true },
    ],
    reason: null,
  });
  await f.finishTurn(sessionId);
});

it.each(["decision-written", "cancelled"] as const)(
  "records one approval from host registration through %s",
  async (phase) => {
    const f = fixture();
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const { sessionId } = await f.create();
      await f.awaitApproval(sessionId, 901n, "reject_once", "private-approval-fixture");
      if (phase === "decision-written") {
        const live = await f.live(sessionId);
        await expect(
          f.web.managedControl({
            operation: "approve",
            sessionId,
            requestId: randomUUID(),
            deviceId,
            runtimeBootId: live.runtimeBootId,
            expectedRevision: live.revision,
            experimentalEnabled: true,
            turnId: live.turnId,
            approvalId: "901",
            decision: "deny",
          }),
        ).resolves.toMatchObject({ accepted: true });
      }
      // The native turn can finish without any local decision or a card ever rendering.
      await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }

    const approvals = readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ kind }) => kind === "antigravity-approval");
    expect(approvals).toEqual(
      ["requested", phase].map((phase) => ({
        v: 1,
        at: expect.any(Number),
        kind: "antigravity-approval",
        phase,
      })),
    );
  },
);

it("does not turn an unidentifiable approval tool into opening evidence", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.awaitApproval(sessionId, 900n, "reject_once", "bare-tool", false);

  expect(await f.live(sessionId)).toMatchObject({ status: "waiting-approval" });
  expect(await f.activityAt(sessionId)).toBe(createdAt);
  expect(f.recordedActivity(sessionId)).toBeUndefined();
  await f.finishTurn(sessionId, "refusal");
});

it("accepts a matching terminal as shared-turn evidence when no streaming update was received", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  expect(await f.activityAt(sessionId)).toBe(createdAt);
  clock.mockReturnValue(createdAt + 100);
  await f.finishTurn(sessionId);
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 100);
});

it("does not advance activity from a native report after the shared lease was retired", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () =>
    f.echo(sessionId, "opening-message", "Synthetic first turn"),
  );
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);

  clock.mockReturnValue(createdAt + 200);
  f.retireSlotLease();
  await f.finishTurn(sessionId);
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);
});

it("separates shared-turn activity when a new runner reuses a native prompt RPC ID", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.finishTurn(sessionId);
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);
  for (const step of [200, 400]) {
    expect(f.confirmExit()).toBe(true);
    clock.mockReturnValue(createdAt + step);
    const live = await f.live(sessionId);
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Run again with the same native session",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.recordedActivity(sessionId)).toBe(createdAt + step - 100);

    clock.mockReturnValue(createdAt + step + 100);
    await f.finishTurn(sessionId);
    expect(f.recordedActivity(sessionId)).toBe(createdAt + step + 100);
  }
  const prompts = f.writes.filter(({ method }) => method === "session/prompt");
  expect(f.launches()).toBe(3);
  expect(prompts).toHaveLength(3);
  expect(prompts[2].id).toBe(prompts[1].id);
});

it.each([
  ["before prompt", "settled", "not-dispatched"],
  ["before prompt", "changed device", "unknown"],
  ["after prompt", "settled", "unknown"],
  ["after prompt", "changed device", "unknown"],
  ["after prompt", "changed association", "unknown"],
] as const)(
  "keeps the original create command when its claim is %s / %s",
  async (when, change, controlOutcome) => {
    const f = fixture();
    const nativeId = randomUUID();
    f.reuseNextNativeId(nativeId);
    const request = {
      requestId: randomUUID(),
      deviceId,
      workspaceId,
      prompt: "Fixture first turn",
    };
    const create = () => f.web.sessionProviderCreate("antigravity", request);
    const row = (database: DatabaseSync) =>
      database.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(request.requestId);
    const reply = {
      requestId: request.requestId,
      accepted: false,
      completed: false,
      controlOutcome,
      reason: change === "settled" ? "access-changed" : "control-outcome-unconfirmed",
    };
    let recorded: ReturnType<typeof row>;
    const changeClaim = () => {
      const database = new DatabaseSync(f.ledgerFile);
      try {
        expect(row(database)).toMatchObject({
          phase: when === "before prompt" ? "prepared" : "dispatched",
          device_id: deviceId,
        });
        if (when === "after prompt")
          expect(JSON.parse(String(row(database)?.evidence))).toMatchObject({
            agyCreateSessionId: f.store.sessions.id("antigravity", nativeId),
            nativeId,
            agyLease: { leaseEpoch: expect.any(Number) },
          });
        if (change === "settled") {
          finishManagedCommand(f.data, request.requestId, reply);
        } else if (change === "changed association") {
          database
            .prepare(`UPDATE managed_commands
              SET evidence=json_set(evidence,'$.agyLease.leaseEpoch',json_extract(evidence,'$.agyLease.leaseEpoch')+1)
              WHERE request_id=?`)
            .run(request.requestId);
        } else {
          database
            .prepare("UPDATE managed_commands SET device_id=? WHERE request_id=?")
            .run("fixture-other-device", request.requestId);
        }
        recorded = row(database);
      } finally {
        database.close();
      }
    };
    const prompt = AntigravityAcp.prototype.prompt;
    const dispatch = vi
      .spyOn(AntigravityAcp.prototype, "prompt")
      .mockImplementationOnce(async function (this: AntigravityAcp, ...args) {
        if (when === "before prompt") changeClaim();
        const id = await prompt.apply(this, args);
        if (when === "after prompt") changeClaim();
        return id;
      });

    expect(await create()).toMatchObject(reply);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(
      when === "before prompt" ? 0 : 1,
    );
    const frames = f.writes.slice();
    expect(await create()).toMatchObject(change === "settled" ? reply : { controlOutcome });
    expect(f.writes).toEqual(frames);
    const database = new DatabaseSync(f.ledgerFile, { readOnly: true });
    try {
      expect(row(database)).toEqual(recorded);
    } finally {
      database.close();
    }
    if (when === "after prompt") await f.finishTurn(f.store.sessions.id("antigravity", nativeId));
  },
);

it("reports a busy first turn on expiry and replay without resending when capacity returns", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  const third = randomUUID();
  f.reuseNextNativeId(third);
  const request = { requestId: randomUUID(), deviceId, workspaceId, prompt: "Third turn" };
  const create = () => f.web.sessionProviderCreate("antigravity", request);
  const refusal = {
    requestId: request.requestId,
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "session-busy",
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const queued = nextQueuedPrompt();
    const creating = create();
    expect(await Promise.race([queued, creating])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(ACP_FIXTURE_TIMEOUT_MS + 1);
    expect(await creating).toMatchObject(refusal);
  } finally {
    vi.useRealTimers();
  }
  expect(f.receipt(request.requestId)).toMatchObject({
    operation: "create",
    status: "not-dispatched",
    ack: refusal,
  });
  expect(f.writes.filter(({ method }) => method === "session/close")).toMatchObject([
    { params: { sessionId: third } },
  ]);
  await f.finishTurn(a.sessionId);
  await f.finishTurn(b.sessionId);
  expect(await create()).toMatchObject(refusal);
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(3);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});

it("admits a busy first turn when the running peer finishes beside a pending approval", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  await f.awaitApproval(a.sessionId, 901n);
  const queued = nextQueuedPrompt();
  const third = f.create();
  expect(await Promise.race([queued, third])).toBeUndefined();
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  await f.finishTurn(b.sessionId);
  const c = await third;
  expect(c.accepted).toBe(true);
  expect(
    f.writes
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params.sessionId),
  ).toEqual([a, b, c].map(({ sessionId }) => f.nativeId(sessionId)));
  expect((await f.live(a.sessionId)).status).toBe("waiting-approval");
});

it("refuses a busy first turn before session/new only when every slot awaits approval", async () => {
  const f = fixture();
  const a = await f.create();
  await f.awaitApproval(a.sessionId, 901n);
  const b = await f.create();
  expect(b.accepted).toBe(true);
  await f.awaitApproval(b.sessionId, 902n);
  expect(await f.create()).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-busy",
  });
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  expect(f.writes.some(({ method }) => method === "session/close")).toBe(false);
  expect((await f.live(a.sessionId)).status).toBe("waiting-approval");
  expect((await f.live(b.sessionId)).status).toBe("waiting-approval");
  await f.finishTurn(b.sessionId);
  expect((await f.create()).accepted).toBe(true);
});

it("registers both Workers before their first prompt and closes or restarts only the selected session", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  expect(
    [a, b],
    JSON.stringify({ a, b, methods: f.writes.map(({ method }) => method) }),
  ).toMatchObject([{ accepted: true }, { accepted: true }]);
  const aId = f.nativeId(a.sessionId);
  const bId = f.nativeId(b.sessionId);
  expect(f.commitsAtPrompt).toEqual(["active", "active"]);
  f.reply(aId, "A synthetic progress");
  f.done(bId);
  await vi.waitFor(
    async () => expect(await f.live(b.sessionId)).toMatchObject({ status: "idle" }),
    projectionWait,
  );
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  expect(
    f.publish.mock.calls.some(([id, type]) => id === a.sessionId && type === "text-delta"),
  ).toBe(true);
  const { runtimeBootId, revision, turnId } = await f.live(b.sessionId);
  const authorize = vi.fn();
  expect(
    await restartFixtureWorker(
      f.web.sessionProviders,
      {
        sessionId: b.sessionId,
        workspaceId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        turnId,
        experimentalEnabled: true,
      },
      authorize,
    ),
  ).toMatchObject({ controlOutcome: "accepted" });
  expect(authorize).toHaveBeenCalled();
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  const ready = await f.live(b.sessionId);
  const requestId = randomUUID();
  const text = "Synthetic Worker dispatch";
  const offset = f.writes.length;
  const prompts = () => f.writes.slice(offset).filter(({ method }) => method === "session/prompt");
  const beforeDispatch = vi.fn(() => expect(prompts()).toHaveLength(0));
  expect(
    await f.web.managedControl(
      {
        operation: "send",
        sessionId: b.sessionId,
        requestId,
        deviceId,
        runtimeBootId,
        expectedRevision: ready.revision,
        experimentalEnabled: true,
        text,
      },
      false,
      { delegated: true, beforeWorkerDispatch: beforeDispatch },
    ),
  ).toMatchObject({ accepted: true, requestId, sessionId: b.sessionId });
  expect(beforeDispatch).toHaveBeenCalled();
  expect(prompts()).toMatchObject([
    { params: { sessionId: bId, prompt: [{ type: "text", text }] } },
  ]);
  expect(f.receipt(requestId)).toMatchObject({
    requestId,
    sessionId: b.sessionId,
    status: "unknown",
  });
  const running = await f.live(b.sessionId);
  expect(
    await f.web.managedControl(
      {
        operation: "stop",
        sessionId: b.sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: running.revision,
        experimentalEnabled: true,
        turnId: running.turnId,
      },
      false,
      { delegated: true, beforeWorkerDispatch: authorize },
    ),
  ).toMatchObject({ accepted: true });
  await vi.waitFor(
    async () => expect(await f.live(b.sessionId)).toMatchObject({ status: "idle" }),
    projectionWait,
  );
  const now = await f.live(b.sessionId);
  expect(
    await f.web.antigravitySessionProvider().managedDelete!({
      operation: "delete",
      sessionId: b.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId,
      expectedRevision: now.revision,
      experimentalEnabled: true,
    }),
  ).toMatchObject({ accepted: true });
  expect(f.binding(b.sessionId).status).toBe("retired");
  expect(f.hasTrajectory(bId)).toBe(true);
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  f.done(aId);
  await vi.waitFor(
    async () => expect(await f.live(a.sessionId)).toMatchObject({ status: "idle" }),
    projectionWait,
  );
  expect(f.launches()).toBe(1);
  expect(f.writes.filter(({ method }) => method === "session/list")).toHaveLength(0);
  expect(
    f.writes
      .filter(({ method }) => method === "session/close")
      .map(({ params }) => params.sessionId),
  ).toEqual([bId, bId]);
  expect(
    f.writes
      .filter(({ method }) => method === "session/resume")
      .map(({ params }) => params.sessionId),
  ).toEqual([bId]);
});

it("lets the writer gate pass a positively identified retired worker to the startup fence", () => {
  const f = fixture();
  const evidence = { pid: 7001, pgid: 7001, startTime: "old-start" };
  const readLease = f.leaveStaleIntent("prior-slot", evidence);
  expect(readLease()).toMatchObject({ state: "retired", process: evidence });
  expect(f.isRecoverableWriter(evidence)).toBe(true);
  expect(f.isRecoverableWriter({ ...evidence, startTime: "reused" })).toBe(false);
});

it("lets explicit deletion settle a stale intent without reopening the shared session", async () => {
  const f = fixture();
  const created = await f.create();
  expect(created.accepted).toBe(true);
  const nativeId = f.nativeId(created.sessionId);
  const active = f.binding(created.sessionId);
  if (active.status !== "active" || !active.binding.slotId)
    throw new Error("expected a shared binding");
  f.confirmExit();
  const readLease = f.leaveStaleIntent(active.binding.slotId);
  expect(readLease()?.state).toBe("intent");
  const live = await f.live(created.sessionId);

  await expect(
    f.web.antigravitySessionProvider().managedDelete!({
      operation: "delete",
      sessionId: created.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(readLease()).toMatchObject({ state: "retired", process: null });
  expect(f.binding(created.sessionId).status).toBe("retired");
  expect(f.hasTrajectory(nativeId)).toBe(true);
  expect(f.launches()).toBe(1);
});

it("refuses a native ID reused by session/new before sending its first prompt", async () => {
  const f = fixture();
  const old = await f.create();
  expect(old.accepted).toBe(true);
  const native = f.nativeId(old.sessionId);
  // Lose the in-memory ID fence without changing the durable binding.
  f.confirmExit();
  expect(f.binding(old.sessionId).status).toBe("active");
  f.reuseNextNativeId(native);

  await expect(f.create()).resolves.toMatchObject({
    accepted: false,
    reason: "session-unavailable",
  });
  expect(f.binding(old.sessionId).status).toBe("active");
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
});

it("records both shared turns as unknown on a bad ACP frame and resumes their original sessions without replay", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  expect([a, b]).toMatchObject([{ accepted: true }, { accepted: true }]);
  const sessions = [a.sessionId, b.sessionId];
  const nativeIds = sessions.map(f.nativeId);
  const prompts = () => f.writes.filter(({ method }) => method === "session/prompt");
  expect(prompts().map(({ params }) => params.sessionId)).toEqual(nativeIds);
  expect(f.launches()).toBe(1);

  const observeStatuses = (status: string) => {
    const pending = new Set(sessions);
    return new Promise<void>((resolve, reject) => {
      f.publish.mockImplementation((sessionId, _type, _payload, live) => {
        if (!live || !pending.delete(sessionId)) return;
        if (live.status !== status)
          reject(new Error(`Expected ${status}, got ${String(live.status)}`));
        else if (pending.size === 0) resolve();
      });
    });
  };
  const unknown = observeStatuses("outcome-unknown");
  f.badPromptReply(nativeIds[0]);
  await unknown;
  for (const sessionId of sessions)
    expect(await f.live(sessionId)).toMatchObject({
      status: "outcome-unknown",
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
    });
  expect(f.confirmExit()).toBe(true);
  // Do not start the replacement host while the old ACP transport still drains.
  await f.waitForHostExit();
  expect(prompts()).toHaveLength(2);

  for (const [index, sessionId] of sessions.entries()) {
    const { runtimeBootId, revision } = await f.live(sessionId);
    const receipt = await f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: `New work ${index + 1}`,
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    );
    expect(receipt, JSON.stringify(receipt)).toMatchObject({ accepted: true });
  }

  expect(f.launches()).toBe(2);
  expect(
    f.writes
      .filter(({ method }) => method === "session/resume")
      .map(({ params }) => params.sessionId),
  ).toEqual(nativeIds);
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(prompts()).toHaveLength(4);
  for (const [index, nativeId] of nativeIds.entries())
    expect(prompts()[index + 2].params).toMatchObject({
      sessionId: nativeId,
      prompt: [{ type: "text", text: `New work ${index + 1}` }],
    });

  const completed = observeStatuses("idle");
  for (const nativeId of nativeIds) f.done(nativeId);
  await completed;
  for (const sessionId of sessions)
    expect(await f.live(sessionId)).toMatchObject({ status: "idle" });
});

it("refuses the first prompt when the slot identifies a different workspace", async () => {
  const f = fixture(true);
  expect(await f.create()).toMatchObject({ accepted: false, controlOutcome: "unknown" });
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(1);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(0);
});

it("reads the idle session through the shared transport while leaving the running neighbor alone", async () => {
  const f = fixture(false, true);
  const a = await f.create();
  const b = await f.create();
  expect([a, b]).toMatchObject([{ accepted: true }, { accepted: true }]);
  f.done(f.nativeId(b.sessionId));
  await vi.waitFor(
    async () => expect(await f.live(b.sessionId)).toMatchObject({ status: "idle" }),
    projectionWait,
  );
  const page = await f.readers.events({ sessionId: b.sessionId, limit: 10 });
  expect(page.events).toMatchObject([{ kind: "agent-message", content: "Stored shared reply" }]);
  expect(
    f.writes
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => params),
  ).toMatchObject([{ sessionId: f.nativeId(b.sessionId), configId: "mode", value: "default" }]);
  // A failed/busy history read cannot close the running session.
  await expect(f.readers.events({ sessionId: a.sessionId, limit: 10 })).rejects.toThrow(
    "session-busy",
  );
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  expect(
    f.writes
      .filter(({ method }) => method === "session/close")
      .map(({ params }) => params.sessionId),
  ).toEqual([f.nativeId(b.sessionId), f.nativeId(b.sessionId)]);
  expect(f.launches()).toBe(1);
});

it("keeps an active shared history read retryable without sending native frames", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const read = () => readSessionHistory(() => f.readers.events({ sessionId, limit: 10 }));
  const writes = [...f.writes];
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(read()).rejects.toThrow("session-busy");
    expect(f.writes).toEqual(writes);
  }
  expect(await f.live(sessionId)).toMatchObject({ status: "running", stopEnabled: true });
  await f.finishTurn(sessionId);
  await expect(read()).resolves.toMatchObject({
    events: [expect.objectContaining({ content: "Stored shared reply" })],
  });
});

it("classifies shared history contention during a session restart as a busy read", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const { runtimeBootId, revision, turnId } = await f.live(sessionId);
  const closing = f.holdNextClose();
  const restarted = restartFixtureWorker(
    f.web.sessionProviders,
    {
      sessionId,
      workspaceId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId,
      expectedRevision: revision,
      turnId,
      experimentalEnabled: true,
    },
    vi.fn(),
  );
  const release = await closing;
  const read = () => readSessionHistory(() => f.readers.events({ sessionId, limit: 10 }));
  const writes = [...f.writes];
  try {
    await expect(read()).rejects.toThrow("operation_busy");
    expect(f.writes).toEqual(writes);
  } finally {
    release();
    await expect(restarted).resolves.toMatchObject({ accepted: true });
  }
  await expect(read()).resolves.toMatchObject({
    events: [expect.objectContaining({ content: "Stored shared reply" })],
  });
});

it("reads committed shared history from the physical slot after the host dies", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const physical = new DatabaseSync(path.join(f.slotDirectory(), "conversation_summaries.db"));
  physical.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT);",
  );
  const trajectory = new DatabaseSync(
    path.join(f.slotDirectory(), "conversations", `${f.nativeId(sessionId)}.db`),
  );
  trajectory.exec(
    "CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)",
  );
  trajectory
    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
    .run(0, 14, protoText("Cold restart input"));
  trajectory
    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
    .run(1, 15, protoText("Cold restart reply"));
  trajectory.close();
  physical.close();
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       let db;
       process.on("message", ({ file }) => {
         db = new DatabaseSync(file);
         db.exec("BEGIN IMMEDIATE");
         process.send({ ready: true });
       });`,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  let deathObservedAt: number | undefined;
  const exited = once(child, "exit").then(([exitCode, signal]) => {
    if (exitCode === null && signal === "SIGTERM") deathObservedAt = performance.now();
    return [exitCode, signal] as const;
  });
  child.send({ file: path.join(f.slotDirectory(), "conversation_summaries.db") });
  await once(child, "message");
  const deadPid = child.pid;
  expect(deadPid).toBeGreaterThan(0);
  child.kill("SIGTERM");
  const [exitCode, signal] = await exited;
  expect(exitCode).toBeNull();
  expect(signal).toBe("SIGTERM");
  expect(deathObservedAt).toBeDefined();
  await f.web.closeAsync();
  f.confirmExit();
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  const reboundAt = performance.now();
  expect(reboundAt).toBeGreaterThanOrEqual(deathObservedAt!);
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });

  const page = await restarted.readers.events({ sessionId, limit: 10 });
  expect(page.events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "user-message", content: "Cold restart input" }),
      expect.objectContaining({ kind: "agent-message", content: "Cold restart reply" }),
    ]),
  );
  expect(f.launches()).toBe(1);
});

it("opens the cold slot source read-only", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const physical = new DatabaseSync(path.join(f.slotDirectory(), "conversation_summaries.db"));
  physical.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT);",
  );
  physical.exec("PRAGMA journal_mode=WAL;");
  const trajectory = new DatabaseSync(
    path.join(f.slotDirectory(), "conversations", `${f.nativeId(sessionId)}.db`),
  );
  trajectory.exec(
    "CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)",
  );
  trajectory
    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
    .run(0, 14, protoText("Cold restart input"));
  trajectory
    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
    .run(1, 15, protoText("Cold restart reply"));
  trajectory.close();
  onTestFinished(() => physical.close());
  await f.web.closeAsync();
  f.confirmExit();
  const lease = readSharedSlotLease(f.data, path.join(f.data, "..", ".gemini"));
  if (lease?.state === "active") expect(retireSharedSlotLease(f.data, lease)).toBe(true);
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  const originalExec = DatabaseSync.prototype.exec;
  const writeAttempts: string[] = [];
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (sql: string) {
    if (!sql.includes("PRAGMA query_only=ON; BEGIN DEFERRED")) return originalExec.call(this, sql);
    const probe = (phase: "before-query-only" | "after-query-only") => {
      try {
        originalExec.call(this, "CREATE TABLE IF NOT EXISTS __cold_read_probe(value)");
        writeAttempts.push(`${phase}:allowed`);
      } catch {
        writeAttempts.push(`${phase}:denied`);
      }
    };
    probe("before-query-only");
    const result = originalExec.call(this, sql);
    probe("after-query-only");
    return result;
  });
  const page = await restarted.readers.events({ sessionId, limit: 10 });
  expect(page.events.length).toBeGreaterThan(0);
  expect(writeAttempts.length).toBeGreaterThanOrEqual(2);
  expect(writeAttempts.every((attempt) => attempt.endsWith(":denied"))).toBe(true);
});

it("rejects cold history when origin runtime evidence is changed without claim evidence", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const database = new DatabaseSync(f.ledgerFile);
  database
    .prepare("UPDATE managed_session_origins SET runtime_boot_id=? WHERE session_id=?")
    .run("stale-runtime", sessionId);
  database.close();
  f.dropSharedOwner();
  await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
    "control-outcome-unconfirmed",
  );
});

it("reads an active shared slot through a fenced local projection when no AgentKib owner is resident", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const frameCount = f.writes.length;
  const ledgerObservation = new DatabaseSync(f.ledgerFile, { readOnly: true });
  const snapshot = () => {
    const dataVersion = Number(ledgerObservation.prepare("PRAGMA data_version").get().data_version);
    const managedRows = Number(
      ledgerObservation.prepare("SELECT count(*) AS count FROM managed_commands").get().count,
    );
    const files = [
      path.join(f.slotDirectory(), "conversation_summaries.db"),
      path.join(f.slotDirectory(), "conversation_summaries.db-wal"),
      path.join(f.slotDirectory(), "conversation_summaries.db-shm"),
      path.join(f.slotDirectory(), "conversations", `${f.nativeId(sessionId)}.db`),
      path.join(f.slotDirectory(), "conversations", `${f.nativeId(sessionId)}.db-wal`),
      path.join(f.slotDirectory(), "conversations", `${f.nativeId(sessionId)}.db-shm`),
      path.join(path.dirname(f.slotDirectory()), ".agentkib", "shared-acp.lock"),
    ];
    return {
      lease: f.readSlotLease(),
      dataVersion,
      managedRows,
      files: files.map((file) => {
        try {
          const stat = statSync(file);
          return [file, stat.size, stat.mtimeMs, stat.ino] as const;
        } catch {
          return [file, null, null, null] as const;
        }
      }),
    };
  };
  const lockDir = path.join(path.dirname(f.slotDirectory()), ".agentkib");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(lockDir, "shared-acp.lock");
  const lockRelease = acquirePortableFileLease(lockPath);
  expect(existingFileLeaseBusy(lockPath)).toBe(true);
  const beforeRead = snapshot();
  const ledgerBefore = (() => {
    const database = openManagedLedger(f.data, true)!;
    try {
      return database
        .prepare(
          "SELECT request_id,phase,result,evidence FROM managed_commands ORDER BY request_id",
        )
        .all();
    } finally {
      database.close();
    }
  })();

  // The slot remains owned by the external AGY process. AgentKib loses its
  // in-memory owner, so the production history reader must use the proof-gated
  // local path without creating an ACP owner or sending a frame.
  f.dropSharedOwner();

  const page = await f.readers.events({ sessionId, limit: 10 });
  lockRelease();
  expect(existingFileLeaseBusy(lockPath)).toBe(false);
  expect(page.events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "user-message", content: "Synthetic first turn" }),
      expect.objectContaining({ kind: "agent-message", content: "Synthetic reply" }),
    ]),
  );
  expect(f.writes).toHaveLength(frameCount);
  expect(snapshot()).toEqual(beforeRead);
  ledgerObservation.close();
  const ledgerAfter = (() => {
    const database = openManagedLedger(f.data, true)!;
    try {
      return database
        .prepare(
          "SELECT request_id,phase,result,evidence FROM managed_commands ORDER BY request_id",
        )
        .all();
    } finally {
      database.close();
    }
  })();
  expect(ledgerAfter).toEqual(ledgerBefore);
});

it("keeps an active local projection fenced when its origin proof is missing", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const database = new DatabaseSync(f.ledgerFile);
  try {
    database.prepare("DELETE FROM managed_session_origins WHERE session_id=?").run(sessionId);
  } finally {
    database.close();
  }
  f.dropSharedOwner();

  await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
    "control-outcome-unconfirmed",
  );
  expect(f.writes).toHaveLength(3);
});

it("withholds an unproven shared turn after a real host restart", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const requestId = randomUUID();
  claimManagedCommand(f.data, requestId, sessionId, "restart-unknown", deviceId, {
    operation: "send",
    executionMode: "antigravity-acp-managed",
  });
  dispatchManagedCommand(f.data, requestId);
  f.retireSlotLease();
  await f.web.closeAsync();
  f.confirmExit();
  const lease = readSharedSlotLease(f.data, path.join(f.data, "..", ".gemini"));
  if (lease?.state === "active") expect(retireSharedSlotLease(f.data, lease)).toBe(true);
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  const result = await restarted.readers.events({ sessionId, limit: 10 }).then(
    () => "resolved",
    (error: Error) => error.message,
  );
  expect(result).toBe("control-outcome-unconfirmed");
});

it("withholds a resolved receipt whose outcome is still unknown", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const requestId = randomUUID();
  claimManagedCommand(f.data, requestId, sessionId, "resolved-unknown", deviceId, {
    operation: "send",
    executionMode: "antigravity-acp-managed",
  });
  const ledger = openManagedLedger(f.data, true)!;
  try {
    ledger
      .prepare("UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=?")
      .run(
        JSON.stringify({ accepted: false, completed: false, controlOutcome: "unknown" }),
        requestId,
      );
  } finally {
    ledger.close();
  }
  f.retireSlotLease();
  await f.web.closeAsync();
  f.confirmExit();
  const lease = readSharedSlotLease(f.data, path.join(f.data, "..", ".gemini"));
  if (lease?.state === "active") expect(retireSharedSlotLease(f.data, lease)).toBe(true);
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  const result = await restarted.readers.events({ sessionId, limit: 10 }).then(
    () => "resolved",
    (error: Error) => error.message,
  );
  expect(result).toBe("control-outcome-unconfirmed");
});

it("reads a legacy resolved receipt without controlOutcome when completion is explicit", async () => {
  const f = fixture();
  const requestId = randomUUID();
  const created = await f.create(requestId);
  expect(created.accepted).toBe(true);
  const sessionId = created.sessionId;
  await f.finishTurn(sessionId);
  const ledger = openManagedLedger(f.data, true)!;
  try {
    ledger
      .prepare(
        "UPDATE managed_commands SET result=json_remove(result,'$.controlOutcome') WHERE request_id=?",
      )
      .run(requestId);
  } finally {
    ledger.close();
  }
  await f.web.closeAsync();
  f.confirmExit();
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  await expect(restarted.readers.events({ sessionId, limit: 10 })).resolves.toBeDefined();
});

it("withholds a contradictory legacy unknown outcome beside accepted controlOutcome", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const requestId = randomUUID();
  claimManagedCommand(f.data, requestId, sessionId, "contradictory", deviceId, {
    operation: "send",
    executionMode: "antigravity-acp-managed",
  });
  const ledger = openManagedLedger(f.data, true)!;
  try {
    ledger.prepare("UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=?").run(
      JSON.stringify({
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        outcome: "unknown",
      }),
      requestId,
    );
  } finally {
    ledger.close();
  }
  await f.web.closeAsync();
  f.confirmExit();
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  await expect(restarted.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
    "control-outcome-unconfirmed",
  );
});

it("reads a settled not-dispatched receipt without a native message", async () => {
  const f = fixture();
  const created = await f.create();
  expect(created.accepted).toBe(true);
  const { sessionId } = created;
  await f.finishTurn(sessionId);
  const requestId = randomUUID();
  const originalDb = openManagedLedger(f.data, true)!;
  const originalEvidence = JSON.parse(
    String(
      (
        originalDb
          .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
          .get(created.requestId) as { evidence: string }
      ).evidence,
    ),
  ) as Record<string, unknown>;
  originalDb.close();
  claimManagedCommand(f.data, requestId, sessionId, "clear-refusal", deviceId, {
    operation: "send",
    executionMode: "antigravity-acp-managed",
    requestId,
    sessionId,
    workspaceId,
    runtimeBootId: originalEvidence.runtimeBootId,
    nativeId: originalEvidence.nativeId,
    agyLease: originalEvidence.agyLease,
    cliDatabaseIdentity: originalEvidence.cliDatabaseIdentity,
    agyFirstPromptWritten: false,
  });
  finishManagedCommand(f.data, requestId, {
    requestId,
    sessionId,
    deviceId,
    workspaceId,
    runtimeBootId: originalEvidence.runtimeBootId,
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
  });
  const physical = new DatabaseSync(path.join(f.slotDirectory(), "conversation_summaries.db"));
  const trajectory = new DatabaseSync(
    path.join(f.slotDirectory(), "conversations", `${f.nativeId(sessionId)}.db`),
  );
  trajectory.exec(
    "CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)",
  );
  trajectory
    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
    .run(0, 14, protoText("Clear input"));
  trajectory
    .prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?)")
    .run(1, 15, protoText("Clear reply"));
  trajectory.close();
  physical.close();
  await f.web.closeAsync();
  f.confirmExit();
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  await expect(restarted.readers.events({ sessionId, limit: 10 })).resolves.toBeDefined();
});

it("blocks a cold receipt with a native refusal counterevidence", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const requestId = randomUUID();
  claimManagedCommand(f.data, requestId, sessionId, "counterevidence", deviceId, {
    operation: "send",
    executionMode: "antigravity-acp-managed",
  });
  finishManagedCommand(f.data, requestId, {
    requestId,
    sessionId,
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
  });
  const ledger = openManagedLedger(f.data, true)!;
  try {
    ledger
      .prepare(
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.nativeRequestId',?) WHERE request_id=?",
      )
      .run("native-request", requestId);
  } finally {
    ledger.close();
  }
  await f.web.closeAsync();
  f.confirmExit();
  f.dropSharedOwner();
  const restarted = f.restartProcess();
  onTestFinished(async () => {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  });
  await expect(restarted.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
    "control-outcome-unconfirmed",
  );
});

it.each(["requestId", "sessionId", "both", "wrong requestId"] as const)(
  "rejects a cold receipt with missing or mismatched %s identity",
  async (variant) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const requestId = randomUUID();
    claimManagedCommand(f.data, requestId, sessionId, "identity", deviceId, {
      operation: "send",
      executionMode: "antigravity-acp-managed",
    });
    const result: Record<string, unknown> = {
      requestId,
      sessionId,
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
    };
    if (variant === "requestId") delete result.requestId;
    if (variant === "sessionId") delete result.sessionId;
    if (variant === "both") {
      delete result.requestId;
      delete result.sessionId;
    }
    if (variant === "wrong requestId") result.requestId = randomUUID();
    finishManagedCommand(f.data, requestId, result);
    seedSharedHistoryIndex(f.slotDirectory(), f.nativeId(sessionId));
    const ledger = openManagedLedger(f.data, true)!;
    try {
      ledger
        .prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.nativeMessageId',?) WHERE request_id=?",
        )
        .run("native-id", requestId);
    } finally {
      ledger.close();
    }
    await f.web.closeAsync();
    f.confirmExit();
    f.dropSharedOwner();
    const restarted = f.restartProcess();
    onTestFinished(async () => {
      await restarted.web.closeAsync();
      restarted.readers.close();
      restarted.commands.close();
    });
    await expect(restarted.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
      "control-outcome-unconfirmed",
    );
  },
);

it("reopens a waiting Worker with live controls when native history would interrupt its turn", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const waiting = Promise.withResolvers<void>();
  f.publish.mockImplementation((id, _type, _payload, live) => {
    if (id === sessionId && live?.status === "waiting-approval") waiting.resolve();
  });
  f.reply(f.nativeId(sessionId), "Synthetic progress");
  f.permission(f.nativeId(sessionId));
  await waiting.promise;
  const live = await f.live(sessionId);
  expect(live).toMatchObject({
    status: "waiting-approval",
    approvals: [{ requestId: "900", supported: true }],
  });
  const history = async () => {
    await f.web.request({
      operation: "events",
      sessionId,
      cursor: null,
      limit: 100,
      retainCursor: false,
    });
    return { items: [], completeItems: true };
  };
  const hub = new SessionStreamHub(
    live.runtimeBootId,
    async () => ({
      live,
      ...(await streamHistoryForLive(live, history, (page) =>
        snapshotHistoryFromPage(page, f.web.dataDir, sessionId),
      )),
    }),
    vi.fn(),
  );
  onTestFinished(() => hub.close());
  const [subscription, settings] = await Promise.all([
    hub.subscribe(sessionId),
    f.settings(sessionId),
  ]);
  expect(projectSettings(settings, undefined, true)).toMatchObject({
    options: composerChoices,
    writable: { model: { available: false } },
  });
  expect(subscription.events).toMatchObject([
    {
      type: "snapshot",
      payload: {
        items: expect.arrayContaining([
          expect.objectContaining({ content: "Synthetic progress", turn_id: live.turnId }),
        ]),
        replaceItems: false,
        preserveItemsOutsideCoverage: true,
        live: { status: "waiting-approval", approvals: [{ requestId: "900", supported: true }] },
      },
    },
  ]);
  expect(f.writes.map((frame) => frame.method)).not.toContain("session/close");
  const decision = {
    operation: "approve",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    turnId: live.turnId,
    experimentalEnabled: true,
    approvalId: "900",
    decision: "deny",
  };
  expect(await f.web.managedControl(decision, false)).toMatchObject({ accepted: true });
  expect(f.writes.filter((frame) => frame.id === 900n)).toMatchObject([
    { result: { outcome: { outcome: "selected", optionId: "deny" } } },
  ]);
  f.done(f.nativeId(sessionId));
});

it.each(["none", "serial", "parallel"] as const)(
  "reads the last settled turn during the next shared Worker turn (%s readers)",
  async (readers) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const first = await f.live(sessionId);
    await f.observeUpdate(sessionId, () => f.echo(sessionId, "echo-a", "Synthetic first turn"));
    await f.observeUpdate(sessionId, () => f.tool(f.nativeId(sessionId), "previous-tool"));
    await f.observeUpdate(sessionId, () =>
      f.reply(f.nativeId(sessionId), "First answer", "assistant-row"),
    );
    await f.finishTurn(sessionId);
    await sendActivityPrompt(f, sessionId);
    await f.observeUpdate(sessionId, () =>
      f.reply(f.nativeId(sessionId), "Still working", "assistant-row"),
    );
    const second = await f.live(sessionId);
    expect(second).toMatchObject({ status: "running", stopEnabled: true });
    expect(second.turnId).not.toBe(first.turnId);
    const before = f.writes.slice();
    const provider = f.web.antigravitySessionProvider();
    const nativeRead = vi.spyOn(f.readers, "events");
    const notify = vi.fn();
    const hub = new SessionStreamHub(
      "observed-history-fixture",
      async (id) => {
        const live = await f.live(id);
        return streamObservedHistory(live, provider.observedHistory(id, live)!);
      },
      notify,
    );
    try {
      const check = (view: Awaited<ReturnType<typeof hub.subscribe>>) => {
        const payload = view.events[0]?.payload as Record<string, unknown>;
        expect(payload.live).toMatchObject({ status: "running", turnId: second.turnId });
        expect(payload.items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "user-message",
              content: "Synthetic first turn",
              turn_id: first.turnId,
            }),
            expect.objectContaining({
              kind: "agent-message",
              content: "First answer",
              turn_id: first.turnId,
            }),
            expect.objectContaining({
              kind: "user-message",
              content: "Independent new work",
              turn_id: second.turnId,
            }),
            expect.objectContaining({
              kind: "agent-message",
              content: "Still working",
              turn_id: second.turnId,
            }),
          ]),
        );
        hub.unsubscribe(view.subscriptionId);
        expect(f.writes).toEqual(before);
      };
      if (readers === "serial") for (let i = 0; i < 2; i++) check(await hub.subscribe(sessionId));
      else if (readers === "parallel")
        (await Promise.all([hub.subscribe(sessionId), hub.subscribe(sessionId)])).forEach(check);
      else check(await hub.subscribe(sessionId));
      expect(nativeRead).not.toHaveBeenCalled();
      const stillOpen = await hub.subscribe(sessionId);
      f.publish.mockImplementation((key, type, payload, live) =>
        hub.publish(key, type, payload, live),
      );
      f.reply(f.nativeId(sessionId), " on B", "assistant-row");
      await vi.waitFor(
        () =>
          expect(notify.mock.calls.map(([event]) => event)).toContainEqual(
            expect.objectContaining({
              type: "snapshot",
              payload: expect.objectContaining({
                items: expect.arrayContaining([
                  expect.objectContaining({
                    turn_id: first.turnId,
                    content: expect.stringContaining("First answer"),
                  }),
                  expect.objectContaining({
                    turn_id: second.turnId,
                    content: "Still working on B",
                  }),
                ]),
              }),
            }),
          ),
        projectionWait,
      );
      hub.unsubscribe(stillOpen.subscriptionId);
    } finally {
      hub.close();
    }
  },
);

it("runs the captured dispatch fingerprint through the production observed window", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  await fleet.orchestration.call(lead, "worker_settings", {
    worker: "worker-1",
    role: { label: "Production role", description: "Production role context" },
  });
  const dispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Production observed task",
  });
  const receipt = JSON.parse(dispatch.text) as { accepted?: boolean; requestId?: string };
  expect(receipt).toMatchObject({ accepted: true, requestId: expect.any(String) });
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Production reply"));
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const observed = fleet.provider.observedHistory(sessionId, live);
  expect(observed).toBeDefined();
  const item = observed!.items.find(
    (row) => row.kind === "user-message" && row.worker_report_request_id === receipt.requestId,
  );
  expect(item).toBeDefined();
  expect(item).toMatchObject({ worker_report_request_id: receipt.requestId });
  expect(item!.content).toBe("Production observed task");
});

it.each(["session-busy", "stale-or-disabled-control"] as const)(
  "replans a real Antigravity provider %s return into one queue item",
  async (reason) => {
    const f = fixture();
    const fleet = await admissionFleet(f, [1]);
    const {
      workers: [sessionId],
    } = fleet.groups[0]!;
    const nativeSend = vi
      .spyOn(AntigravityManagedRunner.prototype, "send")
      .mockRejectedValueOnce(new Error(reason));
    try {
      const live = await f.live(sessionId);
      const originalRequestId = randomUUID();
      const result = (await f.web.managedControl({
        operation: "send",
        sessionId,
        requestId: originalRequestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: `Provider returned ${reason}`,
        allowQueue: true,
      })) as Record<string, unknown>;
      expect(result).toMatchObject({
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
      });
      expect(result.requestId).not.toBe(originalRequestId);
      expect(nativeSend).toHaveBeenCalledTimes(1);
      const queue = await f.web.managedQueueList({
        operation: "queue-list",
        sessionId,
        deviceId,
      });
      expect(queue.data).toHaveLength(1);
      expect(queue.data).toMatchObject([{ text: `Provider returned ${reason}` }]);
    } finally {
      nativeSend.mockRestore();
    }
  },
);

it("binds the AGY Worker send to the provider generation through managedControl", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  const assignment = fleet.orchestration.registry.leadOfLane(sessionId);
  const { runtimeBootId } = await f.live(sessionId);
  expect(runtimeBootId).not.toBe(fleet.orchestration.registry.bootId);
  expect(assignment?.lane).toMatchObject({
    sessionId,
    workspaceId,
  });
  const writesBeforeSend = f.writes.length;
  const managedControl = vi.spyOn(f.web, "managedControl");
  const dispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Provider generation production chain",
  });
  const receipt = JSON.parse(dispatch.text) as {
    accepted?: boolean;
    requestId?: string;
    controlOutcome?: string;
  };
  expect(receipt).toMatchObject({ accepted: true, requestId: expect.any(String) });
  const requestId = receipt.requestId!;
  expect(managedControl).toHaveBeenCalledTimes(1);
  const promptFrames = f.writes
    .slice(writesBeforeSend)
    .filter(({ method }) => method === "session/prompt");
  expect(promptFrames).toHaveLength(1);
  const expectNonEmpty = (value: unknown, label: string): asserts value is string => {
    expect(typeof value, `${label} type`).toBe("string");
    expect((value as string).length, `${label} non-empty`).toBeGreaterThan(0);
  };

  const database = openManagedLedger(f.data, false)!;
  try {
    const dispatchRow = database
      .prepare(
        `SELECT request_id,lead_id,lane_id,worker_id,workspace_id,device_id,operation,status
         FROM worker_dispatches WHERE request_id=?`,
      )
      .get(requestId) as
      | {
          request_id: string;
          lead_id: string;
          lane_id: string;
          worker_id: string;
          workspace_id: string;
          device_id: string;
          operation: string;
          status: string;
        }
      | undefined;
    expect(dispatchRow).toMatchObject({
      request_id: requestId,
      lead_id: lead,
      lane_id: assignment!.lane.id,
      worker_id: sessionId,
      workspace_id: workspaceId,
      device_id: deviceId,
      operation: "send",
      status: expect.any(String),
    });
    for (const field of [
      "request_id",
      "lead_id",
      "lane_id",
      "worker_id",
      "workspace_id",
      "device_id",
    ] as const)
      expectNonEmpty(dispatchRow?.[field], `dispatch ${field}`);

    const command = database
      .prepare(
        `SELECT request_id,session_id,device_id,fingerprint,phase,evidence
         FROM managed_commands WHERE request_id=?`,
      )
      .get(requestId) as
      | {
          request_id: string;
          session_id: string;
          device_id: string;
          fingerprint: string;
          phase: string;
          evidence: string;
        }
      | undefined;
    expect(command).toMatchObject({
      request_id: requestId,
      session_id: sessionId,
      device_id: deviceId,
      fingerprint: expect.any(String),
      phase: expect.any(String),
      evidence: expect.any(String),
    });
    const evidence = JSON.parse(command!.evidence) as Record<string, unknown>;
    for (const [field, value] of Object.entries({
      requestId,
      sessionId,
      deviceId,
      workspaceId,
      runtimeBootId,
      operation: "send",
    })) {
      expectNonEmpty(value, field);
      expectNonEmpty(evidence[field], `evidence ${field}`);
      expect(evidence[field], `evidence ${field}`).toEqual(value);
    }
    expectNonEmpty(command!.fingerprint, "command fingerprint");
  } finally {
    database.close();
  }

  const storedReceipt = f.receipt(requestId) as Record<string, unknown> | null;
  expect(storedReceipt).toMatchObject({ found: true, requestId, sessionId });
  expect(storedReceipt?.requestId).toBe(requestId);
  expect(receipt.controlOutcome).toBe("accepted");
});

it("refuses a persisted Worker provider mismatch before registration or a native frame", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  fleet.orchestration.registry.update(lead, (record) => {
    record.lanes[0]!.agent = "devin";
  });
  expect(fleet.orchestration.registry.leadOfLane(sessionId)?.lane.agent).toBe("devin");
  const writes = [...f.writes];
  const register = vi.spyOn(WorkerDispatchLedger.prototype, "registerTask");

  const reply = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Do not route with a mismatched provider",
  });

  expect.soft(JSON.parse(reply.text)).toMatchObject({
    accepted: false,
    reason: "worker-assignment-changed",
    controlOutcome: "not-dispatched",
  });
  expect.soft(register).not.toHaveBeenCalled();
  expect(f.writes).toEqual(writes);
});

it.each([
  { scenario: "unchanged request" },
  {
    scenario: "stale runtimeBootId",
    patch: { runtimeBootId: "stale-runtime-boot" },
    reason: "stale-or-disabled-control",
  },
  {
    scenario: "missing sessionId",
    omitSessionId: true,
    reason: "worker-assignment-changed",
  },
  {
    scenario: "mismatched laneId",
    patch: { laneId: "wrong-lane" },
    reason: "worker-assignment-changed",
  },
  {
    scenario: "mismatched workspaceId",
    patch: { workspaceId: "wrong-workspace" },
    reason: "worker-assignment-changed",
  },
  {
    scenario: "different host generation",
    hostRuntime: "different-host-generation",
    reason: "stale-or-disabled-control",
  },
  {
    scenario: "missing host generation",
    hostRuntime: undefined,
    reason: "stale-or-disabled-control",
  },
])("classifies $scenario at the real worker_send admission boundary", async (input) => {
  const f = fixture();
  const { orchestration, provider, groups } = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = groups[0]!;
  const { lane } = orchestration.registry.leadOfLane(sessionId)!;
  const { runtimeBootId } = await f.live(sessionId);
  expect(orchestration.lanes.acpWorkerRuntimeBootId?.()).toBe(runtimeBootId);
  const hostRuntime = "hostRuntime" in input ? vi.fn(() => input.hostRuntime) : undefined;
  if (hostRuntime) orchestration.lanes.acpWorkerRuntimeBootId = hostRuntime;

  const original = WorkerDispatchLedger.prototype.registerTask;
  const registration = vi
    .spyOn(WorkerDispatchLedger.prototype, "registerTask")
    .mockImplementation(function (this: WorkerDispatchLedger, ...args) {
      const [lead, worker, request, ...rest] = args;
      const amended = { ...request, ...input.patch };
      if (input.omitSessionId) delete amended.sessionId;
      return original.call(this, lead, worker, amended, ...rest);
    });
  const remember = vi.spyOn(orchestration.registry, "rememberWorkerTask");
  const control = vi.spyOn(f.web, "managedControl");
  const baselineFrames = f.writes.length;
  const baselineLaunches = f.launches();
  const ledgerCounts = () => {
    const db = openManagedLedger(f.data, false)!;
    try {
      return ["orchestration_worker_tasks", "worker_dispatches", "managed_commands"].map((table) =>
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
          ? db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count
          : 0,
      );
    } finally {
      db.close();
    }
  };
  const before = ledgerCounts();

  const reply = JSON.parse(
    (
      await orchestration.call(lead, "worker_send", {
        worker: "worker-1",
        text: "Admission identity",
      })
    ).text,
  );
  expect(reply.requestId).toEqual(expect.stringMatching(/.+/));
  expect(registration).toHaveBeenCalledOnce();
  const receiptRequest = registration.mock.calls[0]![2];
  expect(receiptRequest).toMatchObject({
    requestId: reply.requestId,
    sessionId,
    deviceId,
    laneId: lane.id,
    workspaceId,
    runtimeBootId,
  });
  if (hostRuntime) expect(hostRuntime).toHaveBeenCalledOnce();
  const readReceipt = async () =>
    JSON.parse(
      (
        await orchestration.call(lead, "worker_read", {
          worker: "worker-1",
          requestId: reply.requestId,
        })
      ).text,
    ).receipt;
  const dispatchFrames = f.writes.slice(baselineFrames);

  if (!input.reason) {
    expect(reply).toMatchObject({ accepted: true, controlOutcome: "accepted" });
    expect(remember).toHaveBeenCalledOnce();
    expect(control).toHaveBeenCalledOnce();
    expect(dispatchFrames.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    expect(await readReceipt()).toMatchObject({
      requestId: reply.requestId,
      controlOutcome: "accepted",
    });
    return;
  }

  expect(remember).not.toHaveBeenCalled();
  expect(control).not.toHaveBeenCalled();
  expect(dispatchFrames).toEqual([]);
  expect(f.launches()).toBe(baselineLaunches);

  expect
    .soft(reply)
    .toMatchObject({ accepted: false, reason: input.reason, controlOutcome: "not-dispatched" });
  expect.soft(reply).not.toHaveProperty("unknownSince");
  expect.soft(orchestration.registry.get(lead)?.records).toContainEqual(
    expect.objectContaining({
      requestId: reply.requestId,
      laneId: lane.id,
      kind: "send",
      outcome: "refused",
    }),
  );
  expect
    .soft(await readReceipt())
    .toMatchObject({ requestId: reply.requestId, controlOutcome: "not-dispatched" });
  orchestration.lanes.workerReads = {
    antigravity: (...args) => provider.workerReadSnapshot(...args),
  };
  expect(await readReceipt()).toMatchObject({
    requestId: reply.requestId,
    controlOutcome: "not-dispatched",
  });
  expect(ledgerCounts()).toEqual(before);
});

it("fails closed when the real Worker dispatch request is removed", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  await fleet.orchestration.call(lead, "worker_settings", {
    worker: "worker-1",
    role: { label: "Production role", description: "Production role context" },
  });
  const dispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Production observed task",
  });
  const receipt = JSON.parse(dispatch.text) as { requestId?: string };
  expect(receipt.requestId).toEqual(expect.any(String));
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Production reply"));
  const db = openManagedLedger(f.data, false)!;
  try {
    const row = db
      .prepare(
        "SELECT request_id,worker_id,body_start,body_fingerprint FROM worker_dispatches WHERE request_id=?",
      )
      .get(receipt.requestId) as
      | { request_id?: string; worker_id?: string; body_start?: number; body_fingerprint?: string }
      | undefined;
    expect(row).toMatchObject({
      request_id: receipt.requestId,
      worker_id: sessionId,
      body_start: expect.any(Number),
      body_fingerprint: expect.any(String),
    });
    db.prepare("DELETE FROM worker_dispatches WHERE request_id=?").run(receipt.requestId);
  } finally {
    db.close();
  }
  await f.finishTurn(sessionId);
  const observed = fleet.provider.observedHistory(sessionId, await f.live(sessionId));
  expect(observed?.items.some((row) => row.worker_report_request_id === receipt.requestId)).toBe(
    false,
  );
});

it("fails closed when the real Worker dispatch fingerprint changes", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  await fleet.orchestration.call(lead, "worker_settings", {
    worker: "worker-1",
    role: { label: "Production role", description: "Production role context" },
  });
  const dispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Production observed task",
  });
  const receipt = JSON.parse(dispatch.text) as { requestId?: string };
  expect(receipt.requestId).toEqual(expect.any(String));
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Production reply"));
  const db = openManagedLedger(f.data, false)!;
  try {
    const row = db
      .prepare(
        "SELECT request_id,worker_id,body_start,body_fingerprint FROM worker_dispatches WHERE request_id=?",
      )
      .get(receipt.requestId) as
      | { request_id?: string; worker_id?: string; body_start?: number; body_fingerprint?: string }
      | undefined;
    expect(row).toMatchObject({
      request_id: receipt.requestId,
      worker_id: sessionId,
      body_start: expect.any(Number),
      body_fingerprint: expect.any(String),
    });
    db.prepare("UPDATE worker_dispatches SET body_fingerprint=? WHERE request_id=?").run(
      "wrong-fingerprint",
      receipt.requestId,
    );
  } finally {
    db.close();
  }
  await f.finishTurn(sessionId);
  const observed = fleet.provider.observedHistory(sessionId, await f.live(sessionId));
  expect(observed?.items.some((row) => row.worker_report_request_id === receipt.requestId)).toBe(
    false,
  );
});

it("fences an observed Worker request after the production assignment is replaced", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  const firstDispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Generation-positive observed task",
  });
  const firstReceipt = JSON.parse(firstDispatch.text) as { requestId?: string };
  expect(firstReceipt.requestId).toEqual(expect.any(String));
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Production reply"));
  await f.finishTurn(sessionId);
  const positive = fleet.provider.observedHistory(sessionId, await f.live(sessionId));
  expect(
    positive?.items.find(
      (row) =>
        row.kind === "user-message" && row.worker_report_request_id === firstReceipt.requestId,
    ),
  ).toMatchObject({ content: "Generation-positive observed task" });

  const dispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Generation-fenced observed task",
  });
  const receipt = JSON.parse(dispatch.text) as { requestId?: string };
  expect(receipt.requestId).toEqual(expect.any(String));
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Production reply 2"));
  const before = fleet.orchestration.registry.leadOfLane(sessionId);
  expect(before).toBeDefined();
  await fleet.orchestration.release(lead);
  await fleet.orchestration.assignWorkers({
    sessionId: lead,
    deviceId,
    workspaceId,
    workers: [sessionId],
  });
  const after = fleet.orchestration.registry.leadOfLane(sessionId);
  expect(after?.lane.id).toBeDefined();
  expect(after?.lane.id).not.toBe(before!.lane.id);
  await f.finishTurn(sessionId);
  const observed = fleet.provider.observedHistory(sessionId, await f.live(sessionId));
  expect(
    observed?.items.some(
      (row) => row.kind === "user-message" && row.worker_report_request_id === receipt.requestId,
    ),
  ).toBe(false);
});

it("invalidates observed history when the shared source changes", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  await fleet.orchestration.call(lead, "worker_settings", {
    worker: "worker-1",
    role: { label: "Production role", description: "Production role context" },
  });
  const dispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Observed before source change",
  });
  const receipt = JSON.parse(dispatch.text) as { requestId?: string };
  expect(receipt.requestId).toEqual(expect.any(String));
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Production reply"));
  await f.finishTurn(sessionId);
  const provider = fleet.provider;
  const live = await f.live(sessionId);
  const observed = provider.observedHistory(sessionId, live);
  expect(observed?.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        content: "Production reply",
      }),
    ]),
  );
  f.replaceTrajectory(f.nativeId(sessionId));
  expect(() => observed?.verify()).toThrow("session-unavailable");
});

it("rejects a physical trajectory swap between production proof and cold read", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const before = (() => {
    const db = openManagedLedger(f.data)!;
    try {
      return db
        .prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name")
        .all();
    } finally {
      db.close();
    }
  })();
  f.retireSlotLease();
  expect(f.confirmExit()).toBe(true);
  f.dropSharedOwner();
  const proveSharedWorkspace = AntigravityLocalStore.prototype.proveSharedWorkspace;
  vi.spyOn(AntigravityLocalStore.prototype, "proveSharedWorkspace").mockImplementation(function (
    ...args
  ) {
    const version = proveSharedWorkspace.apply(this, args);
    f.replaceTrajectory(f.nativeId(sessionId));
    return version;
  });
  const outcome = await f.readers.events({ sessionId, limit: 10 }).then(
    () => "resolved",
    (error: Error) => error.message,
  );
  expect([
    "session-history-source-changed",
    "session-unavailable",
    "control-outcome-unconfirmed",
  ]).toContain(outcome);
  const after = (() => {
    const db = openManagedLedger(f.data)!;
    try {
      return db
        .prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name")
        .all();
    } finally {
      db.close();
    }
  })();
  expect(after).toEqual(before);
});

it("keeps cold history physical files and managed ledger unchanged", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const files = [
    path.join(f.slotDirectory(), "conversation_summaries.db"),
    f.trajectoryFile(f.nativeId(sessionId)),
  ];
  const physicalSnapshot = (file: string) => {
    const stat = statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  };
  const sidecars = files.flatMap((file) =>
    ["-wal", "-shm", "-journal"].map((suffix) => file + suffix),
  );
  const snapshot = files.map((file) => {
    return `${file}:${physicalSnapshot(file)}`;
  });
  const ledgerBefore = (() => {
    const db = openManagedLedger(f.data)!;
    try {
      return db
        .prepare(
          "SELECT request_id,phase,result,evidence FROM managed_commands ORDER BY request_id",
        )
        .all();
    } finally {
      db.close();
    }
  })();
  f.retireSlotLease();
  expect(f.confirmExit()).toBe(true);
  f.dropSharedOwner();
  const sidecarSnapshot = sidecars.map((file) => [
    file,
    existsSync(file) ? physicalSnapshot(file) : null,
  ]);
  const leaseBefore = f.readSlotLease();
  const framesBefore = f.writes.length;
  const page = await f.readers.events({ sessionId, limit: 10 });
  expect(page.events).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: "agent-message" })]),
  );
  expect(
    files.map((file) => {
      const stat = statSync(file, { bigint: true });
      return `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    }),
  ).toEqual(snapshot);
  const ledgerAfter = (() => {
    const db = openManagedLedger(f.data)!;
    try {
      return db
        .prepare(
          "SELECT request_id,phase,result,evidence FROM managed_commands ORDER BY request_id",
        )
        .all();
    } finally {
      db.close();
    }
  })();
  expect(ledgerAfter).toEqual(ledgerBefore);
  expect(sidecars.map((file) => [file, existsSync(file) ? physicalSnapshot(file) : null])).toEqual(
    sidecarSnapshot,
  );
  expect(f.readSlotLease()).toEqual(leaseBefore);
  expect(f.writes.length).toBe(framesBefore);
});

it("does not expose an observed window for an unknown outcome", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.reply(f.nativeId(sessionId), "Observed before unknown");
  await f.finishTurn(sessionId);
  f.disconnect();
  const provider = f.web.antigravitySessionProvider();
  const live = await f.live(sessionId);
  expect(() => provider.observedHistory(sessionId, live)).toThrow("session-unavailable");
});

it("does not expose the prior observed window for an online unknown turn", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.reply(f.nativeId(sessionId), "Observed before online unknown");
  await f.finishTurn(sessionId);
  await sendActivityPrompt(f, sessionId);
  f.badPromptReply(f.nativeId(sessionId));
  await vi.waitFor(
    async () => expect(await f.live(sessionId)).toMatchObject({ status: "outcome-unknown" }),
    projectionWait,
  );
  const live = await f.live(sessionId);
  expect(f.web.antigravitySessionProvider().observedHistory(sessionId, live)).toBeUndefined();
});

it("persists a submitted AGY intent snapshot before the native prompt", async () => {
  const f = fixture();
  const createRequestId = randomUUID();
  const created = await f.create(createRequestId);
  await f.finishTurn(created.sessionId);
  const live = await f.live(created.sessionId);
  const requestId = randomUUID();
  const text = "snapshot input";
  let snapshotBeforeFirstFrame: Record<string, unknown> | undefined;
  f.onFirstPrompt(() => {
    const frameDb = openManagedLedger(f.data, true)!;
    try {
      const frameRow = frameDb
        .prepare("SELECT submitted_intent_snapshot FROM managed_commands WHERE request_id=?")
        .get(requestId) as { submitted_intent_snapshot: string | null } | undefined;
      snapshotBeforeFirstFrame = frameRow?.submitted_intent_snapshot
        ? (JSON.parse(frameRow.submitted_intent_snapshot) as Record<string, unknown>)
        : undefined;
    } finally {
      frameDb.close();
    }
  });
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: created.sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text,
      model: "synthetic",
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(snapshotBeforeFirstFrame).toMatchObject({
    requestId,
    sessionId: created.sessionId,
    text,
  });
  const db = openManagedLedger(f.data, true)!;
  try {
    const row = db
      .prepare(
        "SELECT submitted_intent_snapshot,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
      )
      .get(requestId) as Record<string, unknown>;
    const snapshot = JSON.parse(String(row.submitted_intent_snapshot)) as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      intentId: requestId,
      requestId,
      attemptId: requestId,
      fingerprint: expect.any(String),
      sessionId: created.sessionId,
      productionEntry: "session-provider.control",
      text,
      targetIdentity: {
        nativeId: expect.any(String),
        physicalLibraryIdentity: expect.any(String),
      },
    });
    expect(row.ledger_row_state).toBe("resolved");
    expect(row.preservation_state).toBe("unknown-unproven");
    expect(row.settlement_state).toBe("withheld");
    expect(() =>
      db
        .prepare("UPDATE managed_commands SET submitted_intent_snapshot=? WHERE request_id=?")
        .run("{}", requestId),
    ).toThrow("submitted-intent-snapshot-immutable");
    expect(() =>
      db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(requestId),
    ).toThrow("submitted-intent-snapshot-delete-forbidden");

    const createRow = db
      .prepare(
        "SELECT submitted_intent_snapshot,ledger_row_state FROM managed_commands WHERE request_id=?",
      )
      .get(createRequestId) as Record<string, unknown>;
    const createSnapshot = JSON.parse(String(createRow.submitted_intent_snapshot)) as Record<
      string,
      unknown
    >;
    expect(createSnapshot).toMatchObject({
      operation: "create",
      intentId: createRequestId,
      requestId: createRequestId,
      sessionId: "antigravity-create:" + createRequestId,
      text: "Synthetic first turn",
    });
    expect(createRow.ledger_row_state).toBe("resolved");
  } finally {
    db.close();
  }
});

it("rejects an AGY replay whose snapshot or state proof is missing", async () => {
  const f = fixture();
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  const live = await f.live(created.sessionId);
  const requestId = randomUUID();
  await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId,
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "replay proof",
  });
  const db = openManagedLedger(f.data, true)!;
  try {
    db.exec("DROP TRIGGER IF EXISTS managed_commands_submitted_intent_snapshot_immutable");
    db.prepare("UPDATE managed_commands SET submitted_intent_snapshot=NULL WHERE request_id=?").run(
      requestId,
    );
    const read = readControlReceipt(f.data, { requestId, deviceId });
    expect(read).toMatchObject({
      found: true,
      status: "unknown",
      reason: "submitted-intent-unproven",
    });
  } finally {
    db.close();
  }
});

it("reopens only this turn, retaining its input and the newest 99 rows on overflow", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const id = f.nativeId(sessionId);
  f.reply(id, "previous reply");
  await f.finishTurn(sessionId);
  const { runtimeBootId, revision } = await f.live(sessionId);
  expect(
    await f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "current input",
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  ).toMatchObject({ accepted: true });
  const live = await f.live(sessionId);
  const reopen = async () => {
    const project = (page: unknown) => snapshotHistoryFromPage(page, f.web.dataDir, sessionId);
    const snapshot = await streamHistoryForLive(
      live,
      async () => project(await f.readers.events({ sessionId, limit: 100 })),
      project,
    );
    expect(snapshot.completeItems).toBe(false);
    return snapshot.items;
  };
  const input = { turn_id: live.turnId, kind: "user-message", content: "current input" };
  expect(await reopen()).toMatchObject([input]);
  const end = Promise.withResolvers<void>();
  f.publish.mockImplementation((key, type) => {
    if (key === sessionId && type === "text-delta") end.resolve();
  });
  for (let i = 0; i < 100; i++) f.tool(id, `tool-${i}`);
  f.reply(id, "latest reply");
  await end.promise;
  const items = await reopen();
  expect(items).toHaveLength(100);
  expect(items[0]).toMatchObject(input);
  expect(items[1]).toMatchObject({ id: "tool-2" });
  expect(items.at(-1)).toMatchObject({ content: "latest reply" });
  expect(items.every((item) => item.turn_id === live.turnId)).toBe(true);
});

it("reopens a timed-out turn read-only with its last verified progress and no native replay", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const id = f.nativeId(sessionId);
  const text = Promise.withResolvers<void>();
  const unknown = Promise.withResolvers<void>();
  f.publish.mockImplementation((key, type, _data, live) => {
    if (key !== sessionId) return;
    if (type === "text-delta") text.resolve();
    if (live?.status === "outcome-unknown") unknown.resolve();
  });
  f.reply(id, "Confirmed before silence");
  await text.promise;
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 301_000);
  // Wake the event pump after the deadline without fabricating a prompt reply.
  f.reply(id, "");
  await unknown.promise;
  clock.mockRestore();
  const live = await f.live(sessionId);
  expect(live).toMatchObject({
    status: "outcome-unknown",
    sendEnabled: false,
    stopEnabled: false,
    approvals: [],
  });
  const project = (page: unknown) => snapshotHistoryFromPage(page, f.web.dataDir, sessionId);
  const read = async () =>
    project(
      await f.web.request({
        operation: "events",
        sessionId,
        cursor: null,
        limit: 100,
        retainCursor: false,
      }),
    );
  await expect(read()).rejects.toMatchObject({ reason: "session-busy" });
  const snapshot = await streamHistoryForLive(live, read, project);
  expect(snapshot).toMatchObject({
    completeItems: false,
    stateOnly: true,
    items: expect.arrayContaining([
      expect.objectContaining({ content: "Confirmed before silence", turn_id: live.turnId }),
    ]),
  });
  expect(
    f.writes.map((frame) => frame.method).filter((name) => name?.startsWith("session/")),
  ).toEqual(["session/new", "session/prompt"]);
});

it("observes verified AGY history and only clears a stale read after all old commands settle", async () => {
  const f = fixture();
  const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
  const read = (id: string, workspace = workspaceId) =>
    provider.workerReadSnapshot(id, workspace, 3);
  expect(read("cold-session")).toBeUndefined();
  expect(f.writes).toHaveLength(0);

  const { sessionId } = await f.create();
  const id = f.nativeId(sessionId);
  f.reply(id, "Previously seen reply");
  await f.finishTurn(sessionId);
  const data = f.web.dataDir;
  const before = f.writes.slice();
  const evidence = {
    operation: "send",
    workspaceId,
    executionMode: "antigravity-acp-managed",
    runtimeBootId: provider.host.runtimeBootId,
  };
  const pending = [randomUUID(), randomUUID()];
  for (const requestId of pending) {
    expect(
      managedLedger.claimManagedCommand(data, requestId, sessionId, requestId, deviceId, evidence),
    ).toBeNull();
    managedLedger.dispatchManagedCommand(data, requestId);
  }
  expect(read(sessionId, "another-workspace")).toBeUndefined();
  expect(read(sessionId)).toMatchObject({
    live: { status: "outcome-unknown", reason: "control-outcome-unconfirmed", sendEnabled: false },
    replies: [expect.objectContaining({ content: "Previously seen reply" })],
  });
  const settleWithoutWrite = (requestId: string) =>
    managedLedger.finishManagedCommand(data, requestId, {
      requestId,
      sessionId,
      runtimeBootId: evidence.runtimeBootId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
    });
  settleWithoutWrite(pending[0]!);
  expect(read(sessionId)?.live).toMatchObject({ status: "outcome-unknown" });
  settleWithoutWrite(pending[1]!);
  const recovered = read(sessionId)?.live;
  expect(recovered).toMatchObject({ status: "idle", reason: null });
  expect(f.writes).toEqual(before);
  const request = {
    operation: "send",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: recovered?.runtimeBootId,
    expectedRevision: recovered?.revision,
    experimentalEnabled: true,
    text: "A separately authorized next turn",
  };
  const send = () =>
    f.web.managedControl(request, false, { delegated: true, beforeWorkerDispatch: () => {} });
  expect(await send()).toMatchObject({ accepted: true });
  expect(await send()).toMatchObject({
    accepted: false,
    completed: false,
    controlOutcome: "unknown",
    requestId: request.requestId,
    sessionId,
    runtimeBootId: recovered?.runtimeBootId,
  });
  expect(
    f.writes.slice(before.length).filter(({ method }) => method === "session/prompt"),
  ).toMatchObject([{ params: { sessionId: id } }]);
});

it("settles an upgrade refusal before preparation and replays it by request", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const binding = f.binding(sessionId);
  if (binding.status !== "active") throw new Error("expected an active shared binding");
  const oldRequestId = randomUUID();
  expect(
    managedLedger.claimManagedCommand(f.data, oldRequestId, sessionId, oldRequestId, deviceId, {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      runtimeBootId: "old-boot",
      workspaceId,
      nativeId: f.nativeId(sessionId),
      agyLease: {
        bindingHostId: binding.binding.hostId,
        slotId: binding.binding.slotId,
        leaseEpoch: 1,
      },
    }),
  ).toBeNull();
  managedLedger.dispatchManagedCommand(f.data, oldRequestId);
  const request = {
    operation: "send",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "must remain settled after the old work clears",
  } as const;
  const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
  const first = await provider.control(request);
  expect(first).toMatchObject({
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  managedLedger.finishManagedCommand(f.data, oldRequestId, {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
  });
  await expect(provider.control(request)).resolves.toMatchObject(first);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
});

it("preserves the shared first-write identity when the create result is lost", async () => {
  const f = fixture();
  const { sessionId: neighbor } = await f.create();
  await f.finishTurn(neighbor);
  const otherBinding = f.binding(neighbor);
  if (otherBinding.status !== "active") throw new Error("expected active neighbor");
  const id = randomUUID();
  const ledger = openManagedLedger(f.data, true)!;
  onTestFinished(() => ledger.close());
  ledger.exec(`CREATE TRIGGER fail_create_result BEFORE UPDATE OF result ON managed_commands
    WHEN NEW.request_id='${id}' BEGIN SELECT RAISE(ABORT, 'fixture lost create result'); END`);

  const beforeCreate = f.writes.length;
  await expect(f.create(id)).resolves.toMatchObject({ controlOutcome: "unknown" });
  const frames = f.writes.slice(beforeCreate).filter(({ method }) => method === "session/prompt");
  expect(frames).toHaveLength(1);
  const nativeId = frames[0].params.sessionId;
  const sessionId = f.sessionForNative(nativeId);
  const binding = f.binding(sessionId);
  if (binding.status !== "active") throw new Error("expected active binding");
  const row = ledger
    .prepare("SELECT session_id,phase,result,evidence FROM managed_commands WHERE request_id=?")
    .get(id)!;
  expect(row).toMatchObject({
    session_id: `antigravity-create:${id}`,
    phase: "dispatched",
    result: null,
  });
  expect(JSON.parse(String(row.evidence))).toMatchObject({
    agyCreateSessionId: sessionId,
    workspaceId,
    nativeId,
    agyLease: {
      bindingHostId: binding.binding.hostId,
      bindingCreatedAt: binding.binding.createdAt,
      slotId: binding.binding.slotId,
      leaseEpoch: 1,
      hostInstanceId: expect.any(String),
    },
  });
  const nextBoot = { dataDir: f.data, runtimeBootId: randomUUID() };
  expect(hasAntigravityUpgradeWork(nextBoot, binding.binding)).toBe(true);
  expect(hasAntigravityUpgradeWork(nextBoot, otherBinding.binding)).toBe(false);
  const beforeReplay = f.writes.length;
  await expect(f.create(id)).resolves.toMatchObject({ controlOutcome: "unknown" });
  expect(f.writes).toHaveLength(beforeReplay);
});

it("refuses the first prompt when the ledger cannot bind the original create claim", async () => {
  const f = fixture();
  const ledger = openManagedLedger(f.data, true)!;
  onTestFinished(() => ledger.close());
  ledger.exec(`CREATE TRIGGER fail_create_association BEFORE UPDATE OF evidence ON managed_commands
    WHEN OLD.session_id='antigravity-create:' || OLD.request_id
    BEGIN SELECT RAISE(ABORT, 'fixture cannot store create evidence'); END`);
  const id = randomUUID();
  const outcome = await f.create(id);
  expect(outcome).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(1);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(0);
  const beforeReplay = f.writes.length;
  await expect(f.create(id)).resolves.toEqual(outcome);
  expect(f.writes).toHaveLength(beforeReplay);
});

it("rechecks upgrade work at the final ACP frame boundary", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const binding = f.binding(sessionId);
  if (binding.status !== "active") throw new Error("expected an active shared binding");
  const requestId = randomUUID();
  const oldRequestId = randomUUID();
  const nativeId = f.nativeId(sessionId);
  const injectOldWork = () => {
    expect(
      managedLedger.claimManagedCommand(f.data, oldRequestId, sessionId, oldRequestId, deviceId, {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        runtimeBootId: "old-boot",
        workspaceId,
        nativeId,
        agyLease: {
          bindingHostId: binding.binding.hostId,
          slotId: binding.binding.slotId,
          leaseEpoch: 1,
        },
      }),
    ).toBeNull();
    managedLedger.dispatchManagedCommand(f.data, oldRequestId);
  };
  const promptsBefore = f.writes.filter(({ method }) => method === "session/prompt").length;
  const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
  await expect(
    provider.control(
      {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "must stay undispatched after upgrade work appears",
      },
      injectOldWork,
    ),
  ).resolves.toMatchObject({
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(promptsBefore);
});

it.each(["append", "replacement", "missing", "moved"] as const)(
  "checks the resident Worker observation against the shared source after %s",
  async (change) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
    f.reply(nativeId, "Verified reply");
    await f.finishTurn(sessionId);
    const before = [...f.writes];

    if (change === "append") f.appendTrajectory(nativeId);
    if (change === "replacement") f.replaceTrajectory(nativeId);
    if (change === "missing") f.removeTrajectory(nativeId);
    if (change === "moved") f.moveSummary(nativeId);

    const snapshot = provider.workerReadSnapshot(sessionId, workspaceId, 3);
    if (change === "append") {
      expect(snapshot?.live).toMatchObject({ status: "idle" });
      expect(snapshot?.replies).toEqual([expect.objectContaining({ content: "Verified reply" })]);
    } else {
      expect(snapshot).toBeUndefined();
    }
    expect(f.writes).toEqual(before);
  },
);

it.each(["exit", "replacement", "retired"] as const)(
  "keeps only independently proven Worker evidence when the source changes at delivery (%s)",
  async (change) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    f.reply(nativeId, "Original reply");
    await f.finishTurn(sessionId);
    const live = await f.live(sessionId);
    expect(
      await f.web.managedControl({
        operation: "queue-pause",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
      }),
    ).toMatchObject({ accepted: true });
    const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
    const initial = provider.workerReadSnapshot(sessionId, workspaceId, 3);
    expect(initial?.live).toMatchObject({ status: "idle" });
    const frames = [...f.writes];
    if (change === "exit") expect(f.confirmExit()).toBe(true);
    if (change === "replacement") f.replaceTrajectory(nativeId);
    if (change === "retired") {
      const original = f.binding(sessionId);
      if (original.status !== "active") throw new Error("expected active binding");
      expect(retireManagedBinding(f.web.dataDir, original.binding).status).toBe("retired");
    }
    const after = initial?.refresh?.();
    if (change === "retired") {
      expect(after).toBeUndefined();
    } else {
      expect(after).toMatchObject({
        live: null,
        queue: { paused: true, reason: "user", requiresResume: true, canQueue: false },
        historyComplete: false,
      });
      if (change === "replacement") expect(after?.replies).toEqual([]);
    }
    expect(f.writes).toEqual(frames);
  },
);

it.each(["paused", "previous boot", "unverified restart"] as const)(
  "keeps the durable Worker queue guard read-only after %s",
  async (state) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
    const live = await f.live(sessionId);
    const queueControl = (fields: Record<string, unknown>) =>
      f.web.managedControl({
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...fields,
      });
    expect(
      await queueControl({ operation: "queue-add", text: "Durable queue entry" }),
    ).toMatchObject({
      accepted: true,
    });
    if (state !== "unverified restart") {
      expect(await queueControl({ operation: "queue-pause" })).toMatchObject({ accepted: true });
    }
    const database = managedLedger.openManagedLedger(f.web.dataDir)!;
    try {
      if (state !== "paused") {
        seedQueueLedger(
          f.data,
          "UPDATE claude_host_states SET record=json_set(record,'$.bootId','old-boot')",
        );
      }
      database.exec(`CREATE TRIGGER require_read_only BEFORE UPDATE ON claude_host_states
        BEGIN SELECT RAISE(ABORT, 'unexpected queue write'); END`);
      const before = database.prepare("SELECT record FROM claude_host_states").all();
      const frames = [...f.writes];
      const requestId = randomUUID();
      expect(
        managedLedger.claimManagedCommand(
          f.web.dataDir,
          requestId,
          sessionId,
          requestId,
          deviceId,
          {
            operation: "send",
            workspaceId,
          },
        ),
      ).toBeNull();
      managedLedger.dispatchManagedCommand(f.web.dataDir, requestId);
      const pausedQueue = { paused: true, reason: "user", requiresResume: true, canQueue: false };
      expect(provider.workerReadSnapshot(sessionId, workspaceId, 3)?.live).toMatchObject({
        status: "outcome-unknown",
        ...(state !== "unverified restart" && { workerQueue: pausedQueue }),
      });
      managedLedger.finishManagedCommand(f.web.dataDir, requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      const snapshot = provider.workerReadSnapshot(sessionId, workspaceId, 3);
      if (state === "unverified restart") {
        expect(snapshot?.live).toBeNull();
      } else {
        expect(snapshot?.live).toMatchObject({ status: "idle", workerQueue: pausedQueue });
      }
      expect(database.prepare("SELECT record FROM claude_host_states").all()).toEqual(before);
      expect(f.writes).toEqual(frames);
    } finally {
      database.close();
    }
  },
);

it.each(["paused", "clear", "retired"] as const)(
  "keeps only a proven Worker queue pause after a cold host start when %s",
  async (mode) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const leadId = "fixture-cold-lead";
    const originalBinding = f.binding(sessionId);
    if (originalBinding.status !== "active") throw new Error("expected active binding");
    const nativeControl = vi.fn(async () => {
      throw new Error("unexpected native control");
    });
    const orchestration = (web: WebReadRequests) => {
      const provider = web.antigravitySessionProvider();
      const session = workerCatalogSession(
        web.store,
        (id) => (id === leadId ? workspaceId : null),
        (id) => web.managedWorkspace(id),
      );
      return new OrchestrationService(
        f.data,
        provider.host.runtimeBootId,
        {
          projectAgentPlatform: "darwin",
          antigravityAcpEnabled: true,
          acpWorkerRuntimeBootId: () => web.runtimeBootId,
          workerReads: { antigravity: (...args) => provider.workerReadSnapshot(...args) },
          session,
          workspaces: () => [{ id: workspaceId, name: "Synthetic" }],
          managed: async () => true,
          control: nativeControl,
          live: () => f.live(sessionId),
          events: async () => {
            throw new Error("unexpected history fallback");
          },
        },
        (id) => id === leadId,
      );
    };

    const warm = orchestration(f.web);
    const warmBoot = f.web.antigravitySessionProvider().host.runtimeBootId;
    try {
      await warm.assignWorkers({ sessionId: leadId, deviceId, workspaceId, workers: [sessionId] });
      if (mode !== "clear") {
        const live = await f.live(sessionId);
        expect(
          await f.web.managedControl({
            operation: "queue-pause",
            sessionId,
            deviceId,
            requestId: randomUUID(),
            runtimeBootId: live.runtimeBootId,
            expectedRevision: live.revision,
            experimentalEnabled: true,
          }),
        ).toMatchObject({ accepted: true });
      }
    } finally {
      await warm.close();
      await f.web.closeAsync();
    }
    f.confirmExit();
    if (mode === "retired") {
      expect(retireManagedBinding(f.data, originalBinding.binding).status).toBe("retired");
    } else {
      expect(f.binding(sessionId)).toEqual(originalBinding);
    }

    const web = f.restartHost();
    const cold = orchestration(web);
    try {
      const provider = web.antigravitySessionProvider();
      expect(provider.host.runtimeBootId).not.toBe(warmBoot);
      if (mode === "paused") {
        expect(provider.host.observeWorkerQueuePause(sessionId)).toEqual({
          paused: true,
          reason: "user",
          requiresResume: true,
          canQueue: false,
        });
      }
      const db = managedLedger.openManagedLedger(f.data)!;
      try {
        const before = db.prepare("PRAGMA data_version").get();
        const frames = [...f.writes];
        const read = async () =>
          JSON.parse((await cold.call(leadId, "worker_read", { worker: "worker-1" })).text);
        const first = await read();
        const list = JSON.parse((await cold.call(leadId, "worker_list", {})).text);
        expect(list.workers).toHaveLength(1);
        for (const view of [first, list.workers[0], await read()]) {
          expect(view.status).toBe("unavailable");
          if (mode === "paused") {
            expect(view.queue).toEqual({
              paused: true,
              reason: "user",
              requiresResume: true,
              canQueue: false,
            });
          } else {
            expect(view.queue).toBeUndefined();
          }
        }
        expect(first.replies).toEqual([]);
        expect(db.prepare("PRAGMA data_version").get()).toEqual(before);
        expect(f.writes).toEqual(frames);
        expect(nativeControl).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    } finally {
      await cold.close();
      await web.closeAsync();
    }
  },
);

it("never substitutes live controls for another turn, an idle session or an unverified read", async () => {
  const busy = new ActiveTurnHistoryBusy("42");
  const live = { status: "running", turnId: "42" };
  await expect(
    streamHistoryForLive(live, async () => {
      throw busy;
    }),
  ).resolves.toMatchObject({
    stateOnly: true,
    completeItems: false,
  });
  for (const stale of [
    { ...live, turnId: "43" },
    { ...live, status: "idle" },
  ]) {
    await expect(
      streamHistoryForLive(stale, async () => {
        throw busy;
      }),
    ).rejects.toBe(busy);
  }
  for (const error of [new Error("session-busy"), new Error("session-unavailable")]) {
    await expect(
      streamHistoryForLive(live, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  }
});

it("does not detach a resident idle Worker on every subscription poll and rechecks native evidence", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  const cache = new SessionSnapshotHistory();
  const version = async () => {
    const provider = f.web.sessionProviders.require("antigravity");
    return provider.snapshotHistoryVersion?.(sessionId, await f.live(sessionId), 0n) ?? null;
  };
  const read = () =>
    cache.read(sessionId, version, async () =>
      snapshotHistoryFromPage(
        await f.web.request({
          operation: "events",
          sessionId,
          cursor: null,
          limit: 100,
          retainCursor: false,
        }),
        f.web.dataDir,
        sessionId,
      ),
    );
  expect(await version()).toBeNull();
  await f.finishTurn(sessionId);
  const first = await read();
  expect(first.items).toMatchObject([{ content: "Stored shared reply" }]);
  for (let n = 0; n < 4; n++) expect(await read()).toEqual(first);
  const loads = () => f.writes.filter((frame) => frame.method === "session/load");
  expect(loads()).toHaveLength(1);
  f.appendTrajectory(nativeId);
  await read();
  expect(loads()).toHaveLength(2);
  f.removeTrajectory(nativeId);
  await expect(read()).rejects.toThrow("session-unavailable");
  expect(loads()).toHaveLength(2);
});

it("invalidates idle history on revision, launch or database identity changes", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const provider = f.web.sessionProviders.require("antigravity");
  const version = (snapshot = live) => provider.snapshotHistoryVersion!(sessionId, snapshot, 0n);
  const initial = version();
  expect(initial).toEqual(expect.any(String));
  expect(version({ ...live, revision: live.revision + 1 })).toBeNull();

  const launch = vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockReturnValue(42);
  expect(version()).toBeNull();
  launch.mockRestore();
  expect(version()).toBe(initial);

  f.replaceTrajectory(f.nativeId(sessionId));
  expect(version()).toBeNull();
});

it("rejects the prior idle snapshot when the original binding is retired", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const provider = f.web.sessionProviders.require("antigravity");
  const version = () => provider.snapshotHistoryVersion!(sessionId, live, 0n);
  expect(version()).toEqual(expect.any(String));
  const current = f.binding(sessionId);
  if (current.status !== "active") throw new Error("Expected active binding");
  expect(retireManagedBinding(f.web.dataDir, current.binding).status).toBe("retired");
  expect(version).toThrow("session-unavailable");
});

it.each([false, true])(
  "rechecks the first dispatch after an overlapping idle replay (revoked=%s)",
  async (revoked) => {
    const f = fixture(false, true);
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { runtimeBootId, revision } = await f.live(sessionId);
    const started = f.holdNextLoad();
    const reading = f.readers.events({ sessionId, limit: 10 });
    const release = await started;
    const requestId = randomUUID();
    const text = "dispatch during replay";
    const nativeId = f.nativeId(sessionId);
    const offset = f.writes.length;
    const prompts = () =>
      f.writes
        .slice(offset)
        .filter(
          ({ method, params }) => method === "session/prompt" && params.sessionId === nativeId,
        );
    const revalidate = vi.fn(() => expect(prompts()).toHaveLength(0));
    let other: Awaited<ReturnType<typeof f.create>>;
    let result: Awaited<ReturnType<typeof f.web.managedControl>>;
    // Keep the overlap below the real 250 ms replay cap. A separate case advances past it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId,
          deviceId,
          runtimeBootId,
          expectedRevision: revision,
          experimentalEnabled: true,
          text,
        },
        false,
        { delegated: true, beforeWorkerDispatch: revalidate },
      );
      // The synthetic transport still holds this session while the host handles another one.
      other = await f.create();
      expect(other.accepted).toBe(true);
      expect(revalidate).not.toHaveBeenCalled();
      if (revoked)
        vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(
          "session-open-elsewhere",
        );
      release();
      await reading;
      result = await pending;
    } finally {
      vi.useRealTimers();
      release();
    }
    expect(result).toMatchObject(
      revoked
        ? {
            accepted: false,
            requestId,
            controlOutcome: "not-dispatched",
            reason: "session-open-elsewhere",
          }
        : { accepted: true, requestId, sessionId },
    );
    if (revoked) expect(revalidate).not.toHaveBeenCalled();
    else expect(revalidate).toHaveBeenCalled();
    expect(prompts()).toMatchObject(
      revoked ? [] : [{ params: { prompt: [{ type: "text", text }] } }],
    );
    expect(f.receipt(requestId)).toMatchObject(
      revoked ? { requestId, found: false } : { requestId, sessionId, status: "unknown" },
    );
    if (!revoked) await f.finishTurn(sessionId);
    await f.finishTurn(other.sessionId);
  },
);

it("reports a closing shared connection through the delegated send acknowledgement", async () => {
  const f = fixture();
  const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.beginRetirement();
  const { runtimeBootId, revision } = await f.live(sessionId);
  const request = { operation: "send", requestId: randomUUID(), sessionId, deviceId } as const;
  const before = f.writes.slice();
  const revalidate = vi.fn();

  try {
    const ack = await f.web.managedControl(
      {
        ...request,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "private fixture prompt",
      },
      false,
      { delegated: true, beforeWorkerDispatch: revalidate },
    );

    expect(ack).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      requestId: request.requestId,
      reason: "operation_busy",
      reasonDetail: "session-retiring",
    });
    expect(f.workerResult(request, ack)).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      requestId: request.requestId,
      reason: "operation_busy",
      reasonDetail: "session-retiring",
    });
    expect(trace).toHaveBeenCalledWith({
      kind: "antigravity-worker-admission",
      stage: "dispatch-refusal",
      result: "connection-closing",
      durationMs: expect.any(Number),
    });
    expect(revalidate).not.toHaveBeenCalled();
    expect(f.writes).toEqual(before);
    expect(f.launches()).toBe(1);
  } finally {
    f.confirmExit();
  }
});

it.each([
  ["prepared", "not-dispatched", "session-busy"],
  ["settled", "not-dispatched", "access-changed"],
  ["dispatched", "unknown", "control-outcome-unconfirmed"],
  ["different device", "unknown", "control-outcome-unconfirmed"],
  ["different evidence", "unknown", "control-outcome-unconfirmed"],
] as const)(
  "settles a late AGY refusal only against its original claim (%s)",
  async (stage, controlOutcome, reason) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { runtimeBootId, revision } = await f.live(sessionId);
    const requestId = randomUUID();
    const frames = f.writes.slice();
    const database = new DatabaseSync(f.ledgerFile);
    try {
      const read = database.prepare(
        "SELECT phase, device_id, evidence, result FROM managed_commands WHERE request_id=?",
      );
      let atRefusal: ReturnType<typeof read.get>;
      const refuse = vi.fn(() => {
        expect(read.get(requestId)).toMatchObject({ phase: "prepared", device_id: deviceId });
        if (stage === "settled") {
          finishManagedCommand(f.data, requestId, {
            sessionId,
            requestId,
            runtimeBootId,
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            reason: "access-changed",
          });
        } else if (stage === "dispatched") {
          dispatchManagedCommand(f.data, requestId);
        } else if (stage === "different device") {
          database
            .prepare("UPDATE managed_commands SET device_id=? WHERE request_id=?")
            .run("fixture-other-device", requestId);
        } else if (stage === "different evidence") {
          database
            .prepare(
              "UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',?) WHERE request_id=?",
            )
            .run(revision + 1, requestId);
        }
        atRefusal = read.get(requestId);
        throw new Error("session-busy");
      });
      const request = {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "Fixture input",
      };
      const provider = f.web.antigravitySessionProvider();
      expect(await provider.control(request, refuse)).toMatchObject({
        accepted: false,
        controlOutcome,
        reason,
      });
      expect(refuse).toHaveBeenCalledOnce();
      expect(f.writes).toEqual(frames);
      if (stage === "prepared") {
        expect(f.receipt(requestId)).toMatchObject({
          status: "not-dispatched",
          ack: { reason },
        });
      } else {
        expect(read.get(requestId)).toEqual(atRefusal);
      }
    } finally {
      database.close();
    }
  },
);

it.each([
  ["still closing", "operation_busy", "connection-closing"],
  ["retirement unconfirmed", "session-unavailable", "slot-retirement-unconfirmed"],
  ["retired", "stale-or-disabled-control", undefined],
  ["lease changed", "stale-or-disabled-control", undefined],
  ["authorization revoked", "authorization-changed", undefined],
] as const)(
  "settles the original delegated send when the resident connection is %s after claim",
  async (stage, reason, category) => {
    const f = fixture();
    const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { runtimeBootId, revision } = await f.live(sessionId);
    const request = { operation: "send", requestId: randomUUID(), sessionId, deviceId } as const;
    const before = f.writes.slice();
    const launches = f.launches();
    const guard = vi.fn(() => {
      if (stage === "authorization revoked") throw new Error("authorization-changed");
    });
    let beganClosing = false;
    vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockImplementation(async () => {
      if (beganClosing) return null;
      const database = new DatabaseSync(f.ledgerFile, {
        readOnly: true,
      });
      try {
        if (
          database
            .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
            .get(request.requestId)?.phase !== "prepared"
        )
          return null;
      } finally {
        database.close();
      }
      beganClosing = true;
      f.beginRetirement();
      if (stage === "retired") expect(f.confirmExit()).toBe(true);
      if (stage === "lease changed") {
        const changed = new DatabaseSync(f.ledgerFile);
        try {
          changed.exec("UPDATE managed_shared_slot_leases SET lease_epoch=lease_epoch+1");
        } finally {
          changed.close();
        }
      }
      if (stage === "retirement unconfirmed") {
        const hold = new DatabaseSync(f.ledgerFile);
        try {
          hold.exec("BEGIN IMMEDIATE");
          expect(f.confirmExit()).toBe(false);
        } finally {
          hold.close();
        }
      }
      return null;
    });

    try {
      const ack = await f.web.managedControl(
        {
          ...request,
          runtimeBootId,
          expectedRevision: revision,
          experimentalEnabled: true,
          text: "offered task remains unsent",
        },
        false,
        { delegated: true, beforeWorkerDispatch: guard },
      );
      expect(beganClosing, JSON.stringify(ack)).toBe(true);
      const refusal = {
        accepted: false,
        controlOutcome: "not-dispatched",
        requestId: request.requestId,
        reason,
        ...(category && { reasonDetail: "session-retiring" }),
      };
      expect(ack).toMatchObject(refusal);
      expect(f.workerResult(request, ack)).toEqual(refusal);
      expect(f.receipt(request.requestId)).toMatchObject({
        found: true,
        status: "not-dispatched",
        ack: refusal,
      });
      if (category) {
        expect(trace).toHaveBeenCalledWith(
          expect.objectContaining({
            stage: "dispatch-refusal",
            result: category,
          }),
        );
      } else {
        expect(ack).not.toHaveProperty("reasonDetail");
      }
      expect(f.writes).toEqual(before);
      expect(f.launches()).toBe(launches);
    } finally {
      f.confirmExit();
    }
  },
  10_000,
);

it("records the pending approval that blocks a shared send before the native write", async () => {
  const f = fixture();
  const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
  const { sessionId } = await f.create();
  await f.awaitApproval(sessionId, 900n);
  const { runtimeBootId, revision } = await f.live(sessionId);
  const request = { operation: "send", requestId: randomUUID(), sessionId, deviceId } as const;
  const before = f.writes.slice();

  await expect(
    f.web.managedControl(
      {
        ...request,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "private fixture prompt",
      },
      false,
      { delegated: true, beforeWorkerDispatch: vi.fn() },
    ),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    requestId: request.requestId,
    reason: "session-busy",
  });
  expect(trace).toHaveBeenCalledWith({
    kind: "antigravity-worker-admission",
    stage: "dispatch-refusal",
    result: "approval-blocked",
    durationMs: expect.any(Number),
  });
  expect(f.writes).toEqual(before);
});

it("refuses a stalled replay before dispatch and never sends when it later completes", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const { runtimeBootId, revision } = await f.live(sessionId);
  const started = f.holdNextLoad();
  const reading = f.readers.events({ sessionId, limit: 10 });
  const release = await started;
  const revalidate = vi.fn();
  const entered = Promise.withResolvers<void>();
  const waitForReplay = AntigravityTargets.prototype.waitForIdleReplay;
  vi.spyOn(AntigravityTargets.prototype, "waitForIdleReplay").mockImplementationOnce(function (
    this: AntigravityTargets,
    ...args
  ) {
    const waiting = waitForReplay.apply(this, args);
    entered.resolve();
    return waiting;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "stalled replay",
      },
      false,
      { delegated: true, beforeWorkerDispatch: revalidate },
    );
    expect(await Promise.race([entered.promise, pending])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(251);
    await expect(pending).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "operation_busy",
    });
  } finally {
    vi.useRealTimers();
    release();
    await reading;
  }
  expect(revalidate).not.toHaveBeenCalled();
  expect(f.writes.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
});

it("dispatches the first task to B after its history refresh restores the same control state", async () => {
  const f = fixture(false, true);
  const [a, b] = [await f.create(), await f.create()];
  expect([a, b]).toMatchObject([{ accepted: true }, { accepted: true }]);
  const bId = f.nativeId(b.sessionId);
  const idle = Promise.withResolvers<void>();
  const aIdle = Promise.withResolvers<void>();
  f.publish.mockImplementation((id, type, _payload, live) => {
    if (type !== "snapshot" || live.status !== "idle") return;
    if (id === b.sessionId) idle.resolve();
    if (id === a.sessionId) aIdle.resolve();
  });
  const priorTurn = await f.live(b.sessionId);
  expect(priorTurn.status).toBe("running");
  f.done(bId);
  await idle.promise;
  const sampled = await f.web.projectAgentWorkerSendLive(b.sessionId);
  const request = {
    operation: "send",
    sessionId: b.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: sampled.runtimeBootId,
    expectedRevision: sampled.revision,
    experimentalEnabled: true,
    text: "Synthetic first delegated task for B",
  };

  // The UI opens B after the dispatch snapshot and restores its settings before admission.
  await expect(f.readers.events({ sessionId: b.sessionId, limit: 10 })).resolves.toMatchObject({
    events: [{ kind: "agent-message", content: "Stored shared reply" }],
  });
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  f.done(f.nativeId(a.sessionId));
  await aIdle.promise;
  const offset = f.writes.length;
  const prompts = () => f.writes.slice(offset).filter(({ method }) => method === "session/prompt");
  const revalidate = vi.fn(() => expect(prompts()).toHaveLength(0));
  const delegated = { delegated: true, beforeWorkerDispatch: revalidate };
  await expect(
    f.web.managedControl(
      { ...request, requestId: randomUUID(), expectedRevision: priorTurn.revision },
      false,
      delegated,
    ),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "stale-or-disabled-control",
  });
  expect(revalidate).not.toHaveBeenCalled();
  const receipt = await f.web.managedControl(request, false, delegated);
  expect(receipt, JSON.stringify(receipt)).toMatchObject({
    accepted: true,
    requestId: request.requestId,
    sessionId: b.sessionId,
  });
  expect(revalidate).toHaveBeenCalled();
  expect(prompts()).toMatchObject([
    { params: { sessionId: bId, prompt: [{ type: "text", text: request.text }] } },
  ]);
  expect(f.receipt(request.requestId)).toMatchObject({
    requestId: request.requestId,
    sessionId: b.sessionId,
    status: "unknown",
  });
  expect(
    f.writes
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params.sessionId),
  ).toEqual([f.nativeId(a.sessionId), bId, bId]);
  expect(f.launches()).toBe(1);
});

it("permits the App and positively identified orphan only for shared-storage writers", () => {
  const app = "101 1 /Applications/Antigravity.app/Contents/MacOS/Antigravity";
  const owner = "102 1 /usr/local/bin/agy";
  const unrelated = "103 1 /usr/local/bin/agy";
  const scoped = (pid: number, exe: string) => pid === 102 && exe === "/usr/local/bin/agy";
  expect(antigravityWriterPresent(app, () => false)).toBe(true);
  expect(antigravityWriterPresent(app, () => false, true)).toBe(false);
  expect(antigravityWriterPresent([app, owner].join("\n"), () => false, true, scoped)).toBe(false);
  expect(
    antigravityWriterPresent([app, owner, unrelated].join("\n"), () => false, true, scoped),
  ).toBe(true);
});

const composerChoices = {
  models: [
    { id: "synthetic", efforts: ["low", "high"] },
    { id: "second", efforts: ["low", "high"] },
  ],
  permissionModes: [{ id: "default" }, { id: "request-review" }],
};

it("keeps shared Worker choices after the turn and applies settings for the next turn", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  expect(projectSettings(await f.settings(sessionId), undefined, true)).toMatchObject({
    options: composerChoices,
    writable: { model: { available: false } },
  });
  await f.finishTurn(sessionId);
  const settings = await f.settings(sessionId);
  expect(projectSettings(settings, undefined, true)).toMatchObject({
    available: true,
    options: composerChoices,
    writable: {
      model: { available: true },
      effort: { available: true },
      permissionMode: { available: true },
    },
  });
  expect(
    await f.web.managedControl(
      {
        operation: "settings",
        sessionId,
        deviceId,
        requestId: randomUUID(),
        experimentalEnabled: true,
        runtimeBootId: settings.runtimeBootId,
        expectedRevision: settings.revision,
        expectedSettingsScope: settings.settingsScope,
        model: "second",
        effort: "high",
        permissionMode: "request-review",
      },
      true,
    ),
  ).toMatchObject({ accepted: true, completed: true, appliesTo: "next-turn" });
  expect(
    f.writes
      .filter((frame) => frame.method === "session/set_config_option")
      .map((frame) => frame.params),
  ).toMatchObject([
    { sessionId: f.nativeId(sessionId), configId: "model", value: "second" },
    { sessionId: f.nativeId(sessionId), configId: "thought_level", value: "high" },
    { sessionId: f.nativeId(sessionId), configId: "mode", value: "request-review" },
  ]);
  const updated = await f.settings(sessionId);
  expect(projectSettings(updated, undefined, true)).toMatchObject({
    options: composerChoices,
    current: { modelId: "second", effort: "high", permissionMode: "request-review" },
  });
  expect(
    await f.web.managedControl(
      {
        operation: "send",
        sessionId,
        deviceId,
        requestId: randomUUID(),
        experimentalEnabled: true,
        runtimeBootId: updated.runtimeBootId,
        expectedRevision: updated.revision,
        text: "Next synthetic turn",
      },
      false,
    ),
  ).toMatchObject({ accepted: true });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  expect(f.writes.some(({ method }) => method === "session/resume")).toBe(false);
});

it("rejects resident settings when the shared Worker database disappears", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.removeTrajectory(f.nativeId(sessionId));
  expect(await f.settings(sessionId)).toMatchObject({
    available: false,
    reason: "session-unavailable",
  });
});

it.each(["history first", "history during attach"] as const)(
  "reads shared Worker choices during a cold history load (%s)",
  async (order) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    expect(f.confirmExit()).toBe(true);
    const before = f.writes.length;
    const history = f.readers.events({ sessionId, limit: 10 });
    await expect(history).resolves.toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ content: "Synthetic reply" })]),
    });
    expect(f.writes.slice(before)).toEqual([]);
    expect(f.launches()).toBe(1);
    expect(order).toMatch(/history/);
  },
);

it("rechecks the writer before exposing shared settings after a resident history replay", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const started = f.holdNextLoad();
  const history = f.readers.events({ sessionId, limit: 10 });
  const release = await started;
  const settings = f.settings(sessionId);
  const other = await f.create();
  expect(projectSettings(await f.settings(other.sessionId), undefined, true)).toMatchObject({
    options: composerChoices,
  });
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue("session-open-elsewhere");
  release();
  await history;
  expect(await settings).toMatchObject({ available: false, reason: "session-open-elsewhere" });
});

const levelsByModel = {
  synthetic: ["low", "medium", "high", "xhigh"],
  automatic: [],
  second: ["low", "medium", "high"],
};

it("reads per-model efforts in one throwaway session without changing the creation defaults", async () => {
  const f = fixture(false, false, levelsByModel);
  const read = () => f.web.sessionProviderOptions("antigravity");
  const [catalog, concurrent] = await Promise.all([read(), read()]);
  expect(catalog).toMatchObject({
    available: true,
    defaults: { model: "synthetic", effort: "low", permissionMode: "default" },
    models: Object.entries(levelsByModel).map(([id, efforts]) => ({ id, efforts })),
    permissionModes: expect.arrayContaining([
      expect.objectContaining({ id: "auto", name: "Auto" }),
    ]),
  });
  expect(concurrent).toEqual(catalog);
  expect(await read()).toEqual(catalog);
  expect(f.writes.map(({ method }) => method)).toEqual([
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/set_config_option",
    "session/close",
  ]);
  expect(f.writes.slice(2, 4).map(({ params }) => params)).toMatchObject([
    { configId: "model", value: "automatic" },
    { configId: "model", value: "second" },
  ]);
});

const createWithAuto = (effort: string) => ({
  requestId: randomUUID(),
  deviceId,
  workspaceId,
  prompt: "Synthetic first turn",
  model: "second",
  effort,
  permissionMode: "auto",
});

it("refuses an unoffered effort before writing it or Auto and replays the refusal without a prompt", async () => {
  const f = fixture(false, false, levelsByModel);
  const request = createWithAuto("xhigh");
  for (let i = 0; i < 2; i++) {
    expect(await f.web.sessionProviderCreate("antigravity", request)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-effort",
    });
  }
  expect(f.writes.map(({ method }) => method)).toEqual([
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/close",
  ]);
  expect(f.writes[2].params).toMatchObject({ configId: "model", value: "second" });
});

it("applies a valid effort and native Auto in order before the first prompt", async () => {
  const f = fixture(false, false, levelsByModel);
  expect(await f.web.sessionProviderCreate("antigravity", createWithAuto("high"))).toMatchObject({
    accepted: true,
  });
  expect(
    f.writes
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => params),
  ).toMatchObject([
    { configId: "model", value: "second" },
    { configId: "thought_level", value: "high" },
    { configId: "mode", value: "auto" },
  ]);
  expect(f.commitsAtPrompt).toEqual(["active"]);
});

it("drops a model refused by the CLI without losing later models", async () => {
  const f = fixture(false, false, {
    synthetic: levelsByModel.synthetic,
    removed: ["high"],
    second: levelsByModel.second,
  });
  expect(await f.web.sessionProviderOptions("antigravity")).toMatchObject({
    available: true,
    models: [
      { id: "synthetic", efforts: levelsByModel.synthetic },
      { id: "second", efforts: levelsByModel.second },
    ],
  });
  expect(f.writes.at(-1)?.method).toBe("session/close");
});

it("stops probing if the writer changes and never caches the incomplete catalog", async () => {
  const f = fixture(false, false, levelsByModel);
  const neighbor = await f.create();
  const initial = f.writes.length;
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockImplementation(async () => {
    const switched = f.writes
      .slice(initial)
      .some(({ method }) => method === "session/set_config_option");
    return switched ? "session-open-elsewhere" : null;
  });
  expect(await f.web.sessionProviderOptions("antigravity")).toMatchObject({
    available: false,
    reason: "session-open-elsewhere",
  });
  expect(f.writes.slice(initial).map(({ method }) => method)).toEqual([
    "session/new",
    "session/set_config_option",
    "session/close",
  ]);
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(null);
  expect(await f.web.sessionProviderOptions("antigravity")).toMatchObject({ available: true });
  expect(f.writes.slice(initial).filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(await f.live(neighbor.sessionId)).toMatchObject({ status: "running" });
  expect(f.commitsAtPrompt).toEqual(["active"]);
});

it("never probes a reused native ID after losing the in-memory session registry", async () => {
  const f = fixture(false, false, levelsByModel);
  const original = await f.create();
  const id = f.nativeId(original.sessionId);
  const binding = f.binding(original.sessionId);
  expect(binding.status).toBe("active");
  expect(f.confirmExit()).toBe(true);
  f.reuseNextNativeId(id);
  const start = f.writes.length;
  const result = await f.web.sessionProviderOptions("antigravity");
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual([
    "initialize",
    "session/new",
    "session/close",
  ]);
  expect(result).toMatchObject({ available: false, reason: "session-unavailable" });
  expect(f.binding(original.sessionId)).toEqual(binding);
});

function readRequestTrace(data: string, requestId: string) {
  const raw = readFileSync(localRuntimeTracePaths(data)[0]!, "utf8");
  const fingerprint = controlRequestFingerprint(requestId);
  expect(raw).not.toContain(requestId);
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)))
    .filter((row) => row && "requestFingerprint" in row && row.requestFingerprint === fingerprint);
}

function readAdmissionTrace(data: string, requestId: string) {
  return readRequestTrace(data, requestId).filter(
    (row): row is AntigravityAdmissionTrace & { v: 1; at: number } =>
      row?.kind === "antigravity-worker-admission",
  );
}

async function assignedWorker(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  phase: AsyncLocalStorage<"initial-live" | "eligibility" | "control">,
  beforeControl?: () => void,
  authorId?: string,
  web = f.web,
  leadAgent: "codex" | "claude-code" = "codex",
) {
  const lead = "fixture-lead";
  const session = (id: string) =>
    id === sessionId || id === authorId
      ? { workspaceId, agent: "antigravity", title: null }
      : id === lead
        ? { workspaceId, agent: leadAgent, title: null }
        : null;
  const role = projectAgentRoleAdapters({
    session,
    antigravityEnabled: true,
    web: async (read) => read(web),
  });
  let traceId: string | undefined;
  const control = vi.fn<OrchestrationService["lanes"]["control"]>(
    (request, intent, _interaction, beforeWorkerDispatch) => {
      beforeControl?.();
      return phase.run("control", () =>
        web.managedControl(
          request,
          false,
          intent === "person-stop"
            ? undefined
            : delegatedWorkerControlOptions(beforeWorkerDispatch),
        ),
      );
    },
  );
  const service = new OrchestrationService(
    f.data,
    "fixture-boot",
    {
      session,
      projectAgentPlatform: "darwin",
      antigravityAcpEnabled: true,
      acpWorkerRuntimeBootId: () => web.runtimeBootId,
      workspaces: () => [{ id: workspaceId, name: "Synthetic" }],
      managed: async () => true,
      events: async () => [],
      live: async (id, intent) => {
        if (id !== sessionId && id !== authorId) return { status: "idle", workspaceId };
        if (intent !== "send")
          return web.request({ operation: "live", sessionId: id, experimentalEnabled: true });
        if (id === sessionId) traceId = currentWorkerSendRequestId() ?? traceId;
        return phase.run("initial-live", () => web.projectAgentWorkerSendLive(id));
      },
      projectAgentRole: (id, who, snapshot, purpose) =>
        id === lead
          ? Promise.resolve({ executionSide: "agentkib" })
          : phase.run("eligibility", () => role(id, who, snapshot, purpose)),
      control,
    },
    (id) => id === lead,
  );
  onTestFinished(() => service.close());
  const workers = authorId ? [sessionId, authorId] : [sessionId];
  await service.assignWorkers({ sessionId: lead, deviceId, workspaceId, workers });
  const [lane, author] = service.status(lead).lanes;
  expect(lane?.sessionId).toBe(sessionId);
  const worker = lane!.name;
  return {
    service,
    control,
    catchUp: () => service.catchUp(),
    reviewStatus: async (exchange: string) =>
      JSON.parse((await service.call(lead, "worker_review", { exchange })).text).status,
    traceId() {
      if (!traceId) throw new Error("missing worker send trace");
      return traceId;
    },
    async send() {
      const reply = await service.call(lead, "worker_send", {
        worker,
        text: "Synthetic trace task",
      });
      return JSON.parse(reply.text);
    },
    async review() {
      if (!author) throw new Error("missing fixture review author");
      const reply = await service.call(lead, "worker_review", {
        reviewer: worker,
        author: author.name,
        subject: "Synthetic review subject",
        text: "Synthetic trace task",
      });
      expect(reply.isError).toBeFalsy();
      expect(JSON.parse(reply.text)).toMatchObject({
        accepted: true,
        exchange: expect.any(String),
      });
      await service.catchUp();
      return JSON.parse(reply.text).exchange as string;
    },
    async read(requestId: string) {
      const reply = await service.call(lead, "worker_read", { worker, requestId });
      return JSON.parse(reply.text);
    },
  };
}

it.each([
  { conflict: null, outcome: "accepted" },
  { conflict: null, outcome: "not-dispatched" },
  { conflict: "operation", outcome: "accepted" },
  { conflict: "operation", outcome: "not-dispatched" },
  { conflict: "workspace", outcome: "accepted" },
  { conflict: "workspace", outcome: "not-dispatched" },
  { conflict: "request", outcome: "accepted" },
  { conflict: "request", outcome: "not-dispatched" },
  { conflict: "empty-result", outcome: "not-dispatched" },
  { conflict: "contradictory-result", outcome: "not-dispatched" },
  { conflict: "missing-dispatch", outcome: "not-dispatched" },
  { conflict: "wrong-source", outcome: "not-dispatched" },
  { conflict: "wrong-mode", outcome: "not-dispatched" },
  { conflict: "missing-mode", outcome: "not-dispatched" },
  { conflict: "missing-command-boot", outcome: "not-dispatched" },
  { conflict: "missing-ack-boot", outcome: "not-dispatched" },
] as const)(
  "gates an AGY review retry on its own late receipt ($conflict, $outcome)",
  async ({ conflict, outcome }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { sessionId: author } = await f.create();
    await f.finishTurn(author);
    expect(f.launches()).toBe(1);
    const sentBefore = f.writes.filter((frame) => frame.method === "session/prompt").length;
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    const worker = await assignedWorker(f, sessionId, phase, undefined, author);
    worker.control.mockResolvedValueOnce({ accepted: false, controlOutcome: "unknown" });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const exchange = await worker.review();
      expect(worker.control).toHaveBeenCalledTimes(1);
      const requestId = String(worker.control.mock.calls[0]?.[0].requestId);
      expect(await worker.reviewStatus(exchange)).toBe("unknown");
      expect(await worker.read(requestId)).toMatchObject({
        receipt: { requestId, controlOutcome: "unknown" },
      });

      const { runtimeBootId } = await f.live(sessionId);
      claimManagedCommand(f.data, requestId, sessionId, "fixture", deviceId, {
        operation: conflict === "operation" ? "queue-add" : "send",
        workspaceId: conflict === "workspace" ? "another-workspace" : workspaceId,
        runtimeBootId: conflict === "missing-command-boot" ? undefined : runtimeBootId,
        executionMode:
          conflict === "wrong-mode"
            ? "codex-managed"
            : conflict === "missing-mode"
              ? undefined
              : "antigravity-acp-managed",
      });
      dispatchManagedCommand(f.data, requestId);
      finishManagedCommand(
        f.data,
        requestId,
        conflict === "empty-result"
          ? {}
          : {
              accepted: outcome === "accepted",
              controlOutcome: outcome,
              requestId: conflict === "request" ? randomUUID() : requestId,
              sessionId,
              runtimeBootId: conflict === "missing-ack-boot" ? undefined : runtimeBootId,
              ...(conflict === "contradictory-result" && { outcome: "unknown" }),
            },
      );
      if (conflict === "missing-dispatch" || conflict === "wrong-source") {
        const db = managedLedger.openManagedLedger(f.data)!;
        try {
          db.prepare(
            conflict === "missing-dispatch"
              ? "DELETE FROM worker_dispatches WHERE request_id=?"
              : "UPDATE worker_dispatches SET source='worker-send' WHERE request_id=?",
          ).run(requestId);
        } finally {
          db.close();
        }
      }
      const expected = "unknown";
      expect(await worker.read(requestId)).toMatchObject({
        receipt: { requestId, controlOutcome: expected },
      });

      vi.setSystemTime(Date.now() + 20_000);
      await worker.catchUp();
      expect(await worker.reviewStatus(exchange)).toBe("unknown");

      vi.setSystemTime(Date.now() + 40_000);
      await worker.catchUp();
      const canRetry = false;
      const prompts = f.writes
        .filter((frame) => frame.method === "session/prompt")
        .slice(sentBefore);
      expect(prompts.map((frame) => frame.params.sessionId)).toEqual(
        canRetry ? [f.nativeId(sessionId)] : [],
      );
      expect(worker.control).toHaveBeenCalledTimes(canRetry ? 2 : 1);
      if (canRetry) {
        const newId = String(worker.control.mock.calls[1]?.[0].requestId);
        expect(newId).not.toBe(requestId);
        expect(await worker.read(newId)).toMatchObject({
          receipt: { requestId: newId, controlOutcome: "accepted" },
        });
        await f.finishTurn(sessionId);
      }
      expect(await worker.read(requestId)).toMatchObject({
        receipt: { requestId, controlOutcome: expected },
      });
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["receipt cleared", "task source changed", "task removed"] as const)(
  "keeps the original review attempt when its evidence changes before replacement (%s)",
  async (change) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { sessionId: author } = await f.create();
    await f.finishTurn(author);
    const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage(), undefined, author);
    const firstFrame = f.writes.length;
    worker.control.mockResolvedValueOnce({ accepted: false, controlOutcome: "unknown" });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const exchange = await worker.review();
      const requestId = String(worker.control.mock.calls[0]?.[0].requestId);
      const { runtimeBootId } = await f.live(sessionId);
      claimManagedCommand(f.data, requestId, sessionId, "fixture", deviceId, {
        operation: "send",
        workspaceId,
        runtimeBootId,
        executionMode: "antigravity-acp-managed",
      });
      dispatchManagedCommand(f.data, requestId);
      finishManagedCommand(f.data, requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
        requestId,
        sessionId,
        runtimeBootId,
      });
      const replace = WorkerReviewLedger.prototype.replace;
      let invalidated = false;
      vi.spyOn(WorkerReviewLedger.prototype, "replace").mockImplementation(function (
        this: WorkerReviewLedger,
        ...args
      ) {
        if (
          args[0].delivery.requestId === requestId &&
          args[1].delivery.attempt > args[0].delivery.attempt
        ) {
          const db = openManagedLedger(f.data)!;
          try {
            const changeSql = {
              "receipt cleared": "UPDATE managed_commands SET result=NULL WHERE request_id=?",
              "task source changed":
                "UPDATE orchestration_worker_tasks SET source='worker-send' WHERE request_id=?",
              "task removed": "DELETE FROM orchestration_worker_tasks WHERE request_id=?",
            };
            expect(db.prepare(changeSql[change]).run(requestId).changes).toBe(1);
            invalidated = true;
          } finally {
            db.close();
          }
        }
        return replace.apply(this, args);
      });
      vi.setSystemTime(Date.now() + 20_000);
      await worker.catchUp();
      expect(invalidated).toBe(false);
      expect(await worker.reviewStatus(exchange)).toBe("unknown");
      vi.setSystemTime(Date.now() + 40_000);
      await worker.catchUp();
      expect(worker.control).toHaveBeenCalledOnce();
      expect(
        f.writes.slice(firstFrame).filter(({ method }) => method === "session/prompt"),
      ).toEqual([]);
      expect(await worker.read(requestId)).toMatchObject({
        receipt: { requestId, controlOutcome: "unknown" },
      });
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  { review: false, cold: false, disconnect: false },
  { review: false, cold: false, disconnect: true },
  { review: false, cold: true, disconnect: false },
  { review: false, cold: true, disconnect: true },
  { review: true, cold: false, disconnect: false },
  { review: true, cold: false, disconnect: true },
  { review: true, cold: true, disconnect: false },
  { review: true, cold: true, disconnect: true },
])(
  "keeps the late ACP result linked to its original dispatch (review=$review, cold=$cold, disconnect=$disconnect)",
  async ({ review, cold, disconnect }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const author = review ? await f.create() : undefined;
    if (author) await f.finishTurn(author.sessionId);
    const worker = await assignedWorker(
      f,
      sessionId,
      new AsyncLocalStorage(),
      undefined,
      author?.sessionId,
    );
    if (cold) expect(f.confirmExit()).toBe(true);
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    let requestId: string;
    try {
      if (review) await worker.review();
      else await expect(worker.send()).resolves.toMatchObject({ accepted: true });
      requestId = worker.traceId();
      expect(worker.control).toHaveBeenCalledOnce();
      expect(worker.control.mock.calls[0]?.[0]).toMatchObject({ requestId, sessionId });
      expect(requestId.at(14)).toBe(review ? "8" : "4");
      expect(await worker.read(requestId)).toMatchObject({
        receipt: { controlOutcome: "accepted" },
      });
      if (disconnect) f.disconnect();
      else await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    expect(
      f.writes
        .slice(start)
        .filter(({ method }) => method === "session/prompt")
        .map(({ params }) => params.sessionId),
    ).toEqual([f.nativeId(sessionId)]);
    expect(await worker.read(requestId)).toMatchObject({ receipt: { controlOutcome: "accepted" } });
    const fingerprint = createHash("sha256").update(requestId).digest("hex").slice(0, 16);
    const raw = readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8");
    const exported = await readRuntimeDiagnostics(f.data);
    for (const trace of [raw, JSON.stringify(exported)]) {
      expect(trace).not.toContain(requestId);
      expect(trace).not.toContain("Synthetic trace task");
    }
    const businessFrames = (rows: typeof exported.recentAntigravityAdmissions) =>
      rows
        .filter(({ stage }) => stage === "business-frame")
        .map(({ requestFingerprint, result }) => [requestFingerprint, result]);
    const expected = [
      [fingerprint, "possibly-written"],
      [fingerprint, disconnect ? "unconfirmed" : "acknowledged"],
    ];
    expect(businessFrames(exported.recentAntigravityAdmissions.toReversed())).toEqual(expected);
    expect(
      businessFrames(
        raw
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ),
    ).toEqual(expected);
  },
);

async function tracedWorkerSend(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  beforeEligibility?: () => void,
  control: (run: () => Promise<unknown>) => Promise<unknown> = (run) => run(),
) {
  const requestId = currentWorkerSendRequestId();
  if (!requestId) throw new Error("missing worker send trace");
  const live = await f.web.projectAgentWorkerSendLive(sessionId);
  beforeEligibility?.();
  const reason = await f.web.antigravityWorkerRefusal(sessionId, live);
  if (reason) return { accepted: false, reason, controlOutcome: "not-dispatched" };
  return control(() =>
    f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Synthetic trace task",
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  );
}

it.each([
  ["replaced file", "identity-changed", "session-open-elsewhere"],
  ["missing file", "unverified", "session-unavailable"],
  ["same file", "unchanged", null],
] as const)(
  "records cold resume's %s at the check that decides dispatch",
  async (scenario, evidence, reason) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    expect(f.confirmExit()).toBe(true);
    const nativeId = f.nativeId(sessionId);
    f.duringResume((id) => {
      expect(id).toBe(nativeId);
      if (scenario === "replaced file") f.replaceTrajectory(id);
      if (scenario === "missing file") f.removeTrajectory(id);
      if (scenario === "same file") f.appendTrajectory(id);
    });
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    let requestId: string | undefined;
    const start = f.writes.length;
    try {
      const outcome = await withWorkerSendTrace(() => {
        requestId = currentWorkerSendRequestId();
        return tracedWorkerSend(f, sessionId);
      });
      expect(outcome).toMatchObject(
        reason ? { accepted: false, reason, controlOutcome: "not-dispatched" } : { accepted: true },
      );
      if (!reason) await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    const frames = f.writes.slice(start);
    expect(
      frames
        .filter(({ method }) => method === "session/resume")
        .map(({ params }) => params.sessionId),
    ).toEqual([nativeId]);
    expect(
      frames
        .filter(({ method }) => method === "session/prompt")
        .map(({ params }) => params.sessionId),
    ).toEqual(reason ? [] : [nativeId]);
    if (!requestId) throw new Error("missing worker send trace");
    const trace = readAdmissionTrace(f.data, requestId);
    expect(trace).toContainEqual(
      expect.objectContaining({
        stage: "store-evidence",
        result: evidence,
        check: "dispatch-check",
      }),
    );
    expect(trace).toContainEqual(
      expect.objectContaining({ stage: "management-frame", result: "acknowledged" }),
    );
  },
);

it("retains the rejected claim phase when the AGY command transaction fails", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  let requestId: string | undefined;
  const ledger = openManagedLedger(f.data)!;
  onTestFinished(() => ledger.close());
  const diagnostics = startLocalRuntimeDiagnostics(f.data);
  const start = f.writes.length;
  try {
    await expect(
      withWorkerSendTrace(() => {
        requestId = currentWorkerSendRequestId();
        ledger.exec(`CREATE TRIGGER reject_worker_claim BEFORE INSERT ON managed_commands
          WHEN NEW.request_id='${requestId}' BEGIN SELECT RAISE(ABORT,'private claim error'); END`);
        return tracedWorkerSend(f, sessionId);
      }),
    ).rejects.toThrow();
    expect(f.writes.slice(start)).toEqual([]);
    if (!requestId) throw new Error("missing worker send trace");
    expect(f.receipt(requestId)).toMatchObject({ found: false });
  } finally {
    await diagnostics.close();
  }
  const trace = readAdmissionTrace(f.data, requestId);
  expect(
    trace.filter(({ stage }) => stage === "command-claim").map(({ result }) => result),
  ).toEqual(["unverified"]);
  expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toContain(
    "private claim error",
  );
});

it.each(["eligibility read", "retired at write", "unreadable at write"] as const)(
  "records the final binding evidence when it is %s",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("missing fixture binding");
    let requestId: string | undefined;
    const failLookup = () =>
      vi.spyOn(f.store.sessions, "identitySalt").mockImplementation(() => {
        throw new Error("private binding read failed");
      });
    if (scenario !== "eligibility read") {
      const prompt = AntigravityAcp.prototype.prompt;
      vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(function (...args) {
        if (scenario === "retired at write")
          expect(retireManagedBinding(f.data, binding.binding).status).toBe("retired");
        else failLookup();
        return prompt.apply(this, args);
      });
    }
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const outcome = await withWorkerSendTrace(() => {
        requestId = currentWorkerSendRequestId();
        return tracedWorkerSend(
          f,
          sessionId,
          scenario === "eligibility read" ? failLookup : undefined,
        );
      });
      expect(outcome).toMatchObject({
        accepted: false,
        reason: "session-unavailable",
        controlOutcome: "not-dispatched",
      });
    } finally {
      await diagnostics.close();
    }
    expect(f.writes.slice(start)).toEqual([]);
    const stage = scenario === "eligibility read" ? "eligibility" : "dispatch-check";
    const result = scenario === "retired at write" ? "changed" : "unverified";
    if (!requestId) throw new Error("missing worker send trace");
    const bindingTrace = readAdmissionTrace(f.data, requestId).filter(
      ({ stage }) => stage === "binding-evidence",
    );
    expect(bindingTrace.at(-1)).toMatchObject({ check: stage, result });
    expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toContain(
      "private binding read failed",
    );
  },
);

it.each(["eligibility", "last initial-live read"] as const)(
  "records binding evidence in order when %s fails before control",
  async (failure) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let checking = false;
    let sampledInitial = false;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (checking && phase.getStore() === "initial-live") sampledInitial = true;
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const identity = f.store.sessions.identitySalt.bind(f.store.sessions);
    vi.spyOn(f.store.sessions, "identitySalt").mockImplementation(() => {
      if (
        failure === "eligibility"
          ? phase.getStore() === "eligibility"
          : phase.getStore() === "initial-live" && sampledInitial
      )
        throw new Error("Synthetic binding read failure");
      return identity();
    });
    checking = true;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    const start = f.writes.length;
    try {
      await expect(worker.send()).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-unavailable",
      });
    } finally {
      await diagnostics.close();
    }
    expect(worker.control).not.toHaveBeenCalled();
    expect(f.writes.slice(start)).toEqual([]);
    const timeline = readAdmissionTrace(f.data, worker.traceId())
      .filter(({ stage }) => ["binding-evidence", "initial-live", "eligibility"].includes(stage))
      .map(({ stage, check, result }) => [stage, check, result]);
    expect(timeline).toEqual([
      ["binding-evidence", "initial-live", "verified"],
      ...(failure === "eligibility"
        ? [
            ["binding-evidence", "initial-live", "verified"],
            ["initial-live", undefined, "read"],
            ["binding-evidence", "eligibility", "unverified"],
          ]
        : [
            ["binding-evidence", "initial-live", "unverified"],
            ["initial-live", undefined, "refused"],
          ]),
      ["eligibility", undefined, "refused"],
    ]);
  },
);

it.each([
  { scenario: "only App", probe: 0, evidence: "clear", reason: null },
  {
    scenario: "bundled CLI before claim",
    probe: 1,
    evidence: "ownership-unverified",
    reason: "session-open-elsewhere",
  },
  {
    scenario: "bundled CLI after claim",
    probe: 2,
    evidence: "ownership-unverified",
    reason: "session-open-elsewhere",
  },
  {
    scenario: "truncated processes before claim",
    probe: 1,
    evidence: "process-table-unverified",
    reason: "session-unavailable",
  },
  {
    scenario: "truncated processes after claim",
    probe: 2,
    evidence: "process-table-unverified",
    reason: "session-unavailable",
  },
] as const)(
  "links actual writer evidence to the delegated receipt: $scenario",
  async ({ probe, evidence, reason }) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let dispatchProbes = 0;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      const inject = phase.getStore() === "control" && ++dispatchProbes === probe;
      const executable =
        inject && evidence === "ownership-unverified"
          ? "/fixture/Antigravity.app/Contents/Resources/bin/agy"
          : "/fixture/Antigravity.app/Contents/MacOS/Antigravity";
      return {
        success: true,
        truncated: inject && evidence === "process-table-unverified",
        bytes: Buffer.from("1 0 /system/init\n208 1 " + executable),
      };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const outcome = reason ? "not-dispatched" : "accepted";
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const reply = await worker.send();
      expect(reply).toMatchObject(
        reason
          ? { accepted: false, reason, controlOutcome: outcome }
          : { accepted: true, controlOutcome: outcome },
      );
      expect(reply.requestId).toBe(worker.traceId());
      await expect(worker.read(reply.requestId)).resolves.toMatchObject({
        receipt: { requestId: reply.requestId, controlOutcome: outcome },
      });
      if (!reason) await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    expect(
      f.writes
        .slice(start)
        .filter(({ method }) => method === "session/prompt")
        .map(({ params }) => params.sessionId),
    ).toEqual(reason ? [] : [f.nativeId(sessionId)]);
    const trace = readAdmissionTrace(f.data, worker.traceId());
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: "initial-live", result: "read" }),
        expect.objectContaining({
          stage: "writer-evidence",
          check: "initial-live",
          result: "clear",
        }),
        expect.objectContaining({ stage: "eligibility", result: "ready" }),
        expect.objectContaining({
          stage: "writer-evidence",
          check: "eligibility",
          result: "clear",
        }),
        expect.objectContaining({
          stage: "writer-evidence",
          check: "dispatch-check",
          result: evidence,
        }),
      ]),
    );
    expect(
      trace.filter(({ stage }) => stage === "business-frame").map(({ result }) => result),
    ).toEqual(reason ? [] : ["possibly-written", "acknowledged"]);
    expect(readRequestTrace(f.data, worker.traceId())).toContainEqual(
      expect.objectContaining({
        kind: "control-delivery",
        stage: "worker-receipt",
        state: outcome,
        evidence: probe === 1 ? "orchestration-refusal" : "ledger",
      }),
    );
    expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toMatch(
      /fixture\/Antigravity|Synthetic trace task/,
    );
  },
);

it.each([
  "app on resume",
  "ide on resume",
  "app replaces CLI on resume",
  "app after claim",
] as const)(
  "keeps read-only evidence and reason with the original request: %s",
  async (scenario) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let dispatchProbes = 0;
    let nativeId: string;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (
        phase.getStore() === "control" &&
        ++dispatchProbes === 2 &&
        scenario === "app after claim"
      )
        f.addLocalTrajectory(nativeId, "app");
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    nativeId = f.nativeId(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const cold = scenario !== "app after claim";
    if (cold) {
      expect(f.confirmExit()).toBe(true);
      f.duringResume((id) => {
        expect(id).toBe(nativeId);
        if (scenario === "app replaces CLI on resume") f.removeTrajectory(id);
        f.addLocalTrajectory(id, scenario === "ide on resume" ? "ide" : "app");
      });
    }
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const reply = await worker.send();
      expect(reply).toMatchObject({
        accepted: false,
        reason: "antigravity-acp-disabled",
        controlOutcome: "not-dispatched",
        requestId: worker.traceId(),
      });
      await expect(worker.read(reply.requestId)).resolves.toMatchObject({
        receipt: { requestId: reply.requestId, controlOutcome: "not-dispatched" },
      });
    } finally {
      await diagnostics.close();
    }
    const trace = readAdmissionTrace(f.data, worker.traceId());
    expect(trace).toContainEqual(
      expect.objectContaining({
        stage: "store-evidence",
        result: scenario === "app replaces CLI on resume" ? "read-only" : "source-conflict",
        check: "dispatch-check",
      }),
    );
    expect(readRequestTrace(f.data, worker.traceId())).toContainEqual(
      expect.objectContaining({
        kind: "control-delivery",
        stage: "worker-receipt",
        state: "not-dispatched",
        evidence: cold ? "orchestration-refusal" : "ledger",
      }),
    );
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(
      cold ? ["initialize", "session/resume"] : [],
    );
  },
);

it.each(["unchanged", "identity-changed", "version-changed"] as const)(
  "records %s at the resident reuse decision, before any reattachment",
  async (change) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const nativeId = f.nativeId(sessionId);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    const worker = await assignedWorker(f, sessionId, phase, () => {
      if (change === "identity-changed") f.replaceTrajectory(nativeId);
      if (change === "version-changed") f.appendTrajectory(nativeId);
    });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const reply = await worker.send();
      expect(reply).toMatchObject({
        accepted: change !== "identity-changed",
        controlOutcome: change === "identity-changed" ? "not-dispatched" : "accepted",
        requestId: worker.traceId(),
      });
      await expect(worker.read(reply.requestId)).resolves.toMatchObject({
        receipt: { requestId: reply.requestId, controlOutcome: reply.controlOutcome },
      });
      if (reply.accepted) await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    const frames = f.writes.slice(start);
    expect(frames.map(({ method }) => method)).toEqual(
      change === "unchanged"
        ? ["session/prompt"]
        : change === "identity-changed"
          ? []
          : [
              "session/close",
              "session/resume",
              "session/set_config_option",
              "session/set_config_option",
              "session/prompt",
            ],
    );
    expect(frames.every(({ params }) => params.sessionId === nativeId)).toBe(true);
    const trace = readAdmissionTrace(f.data, worker.traceId());
    const evidence = trace.filter(({ stage }) => stage === "store-evidence");
    expect(evidence.map(({ check, result }) => [check, result])).toEqual(
      change === "unchanged"
        ? [["dispatch-check", "unchanged"]]
        : change === "identity-changed"
          ? [
              ["dispatch-check", change],
              ["reattach-check", change],
            ]
          : [
              ["dispatch-check", change],
              ["reattach-check", change],
              ["dispatch-check", "unchanged"],
              ["dispatch-check", "unchanged"],
            ],
    );
    if (change === "version-changed") {
      expect(evidence[0]).toMatchObject({ check: "dispatch-check" });
      expect(trace.indexOf(evidence[0]!)).toBeLessThan(
        trace.findIndex(
          ({ stage, result }) => stage === "management-frame" && result === "possibly-written",
        ),
      );
    }
  },
);

it.each(["main database", "WAL only"] as const)(
  "reattaches once after the original lease holder advances the %s",
  async (journal) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
        const { DatabaseSync } = require("node:sqlite");
        let db;
        process.on("message", ({ file }) => {
          if (file) {
            db = new DatabaseSync(file);
            db.exec("PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE");
            db.prepare("INSERT INTO proof VALUES(?)").run(process.pid);
            process.send({ locked: process.pid });
          } else {
            db.exec("COMMIT");
            process.send({ committed: db.prepare("SELECT id FROM proof").get().id });
          }
        });
        process.once("disconnect", () => db?.close());
      `,
      ],
      { detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    const exited = once(child, "exit");
    const requestWriter = (message: { file?: string }) => {
      const response = Promise.race([
        once(child, "message").then(([reply]) => reply),
        exited.then(() => {
          throw new Error("fixture SQLite writer exited before replying");
        }),
      ]);
      child.send(message);
      return response;
    };
    const sourceVersion = (file: string) => {
      const { dev, ino, size, ctimeNs, mtimeNs } = statSync(file, { bigint: true });
      return { identity: `${dev}:${ino}`, size, ctimeNs, mtimeNs };
    };
    try {
      const pid = child.pid;
      if (!pid) throw new Error("fixture SQLite writer has no PID");
      const f = fixture(false, false, undefined, false, pid);
      if (journal === "WAL only") f.useWal();
      const createId = randomUUID();
      const firstWrite = vi.fn((nativeId: string) => {
        const row = managedLedger.withManagedLedgerReader(f.data, (db) =>
          db
            .prepare("SELECT phase,evidence FROM managed_commands WHERE request_id=?")
            .get(createId),
        );
        const lease = f.readSlotLease();
        const binding = f.binding(f.sessionForNative(nativeId));
        if (binding.status !== "active" || lease?.state !== "active")
          throw new Error("fixture binding or lease was not active at first write");
        expect(lease.process).toMatchObject({ pid, pgid: pid });
        expect(lease.slotId).toBe(binding.binding.slotId);
        const file = f.trajectoryFile(nativeId);
        const original = sourceVersion(file);
        expect(row).toMatchObject({ phase: "dispatched" });
        expect(JSON.parse(String(row?.evidence))).toMatchObject({
          nativeId,
          agyCreateSessionId: binding.binding.sessionId,
          cliDatabaseIdentity: original.identity,
          agyLease: {
            slotId: lease.slotId,
            leaseEpoch: lease.leaseEpoch,
            hostInstanceId: lease.hostInstanceId,
            bindingHostId: binding.binding.hostId,
            bindingCreatedAt: binding.binding.createdAt,
          },
        });
        return { lease, binding, original, file };
      });
      f.onFirstPrompt(firstWrite);
      const { sessionId } = await f.create(createId);
      await f.finishTurn(sessionId);
      expect(firstWrite).toHaveBeenCalledOnce();
      const { lease, binding, original, file } = firstWrite.mock.results[0]!.value;
      if (journal === "WAL only") expect(existsSync(file + "-wal")).toBe(false);

      expect(await requestWriter({ file })).toEqual({ locked: pid });
      const contender = new DatabaseSync(file);
      try {
        contender.exec("PRAGMA busy_timeout=0");
        expect(() => contender.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
      } finally {
        contender.close();
      }
      expect(f.readSlotLease()).toEqual(lease);
      expect(await requestWriter({})).toEqual({ committed: pid });
      const updated = sourceVersion(file);
      expect(updated.identity).toBe(original.identity);
      if (journal === "WAL only") {
        expect(updated).toEqual(original);
        expect(sourceVersion(file + "-wal").size).toBeGreaterThan(0n);
      } else {
        expect(updated).not.toEqual(original);
      }

      const start = f.writes.length;
      const launches = f.launches();
      const live = await f.live(sessionId);
      const send = {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Synthetic continuation after a SQLite commit",
      };
      const accepted = await f.web.managedControl(send);
      expect(accepted).toMatchObject({ accepted: true, requestId: send.requestId });
      await f.finishTurn(sessionId);
      const end = f.writes.length;
      // The old assertion expected an unknown receipt after a completed native turn.
      expect(await f.web.managedControl(send)).toMatchObject({
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        requestId: send.requestId,
        sessionId,
        runtimeBootId: live.runtimeBootId,
      });
      expect(f.writes).toHaveLength(end);
      const frames = f.writes.slice(start);
      expect(frames.map(({ method }) => method)).toEqual([
        "session/close",
        "session/resume",
        "session/set_config_option",
        "session/set_config_option",
        "session/prompt",
      ]);
      expect(frames.every(({ params }) => params.sessionId === binding.binding.nativeId)).toBe(
        true,
      );
      expect(f.binding(sessionId)).toEqual(binding);
      expect(f.readSlotLease()).toEqual(lease);
      expect(f.launches()).toBe(launches);
      expect(sharedSlotRows(f).repairs).toMatchObject([{ state: "settled" }]);
    } finally {
      if (child.connected) child.disconnect();
      expect(await exited).toEqual([0, null]);
    }
  },
);

it.each([
  { scenario: "failed readback on the original database", replaced: false, omitReadback: true },
  { scenario: "failed readback on a replacement database", replaced: true, omitReadback: true },
  { scenario: "replacement before the next option", replaced: true, omitReadback: false },
])("settles settings cleanup and its receipt: $scenario", async ({ replaced, omitReadback }) => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const nativeId = f.nativeId(sessionId);
  const cleanup = vi.spyOn(AntigravityManagedRunner.prototype, "closeShared");
  const request = {
    operation: "settings",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    model: "second",
    ...(!omitReadback && { permissionMode: "request-review" }),
  };
  const heldClose = replaced ? undefined : f.holdNextClose();
  if (omitReadback) f.omitNextSettingsReadback();
  if (replaced) {
    const setConfig = AntigravityAcp.prototype.setConfigOption;
    vi.spyOn(AntigravityAcp.prototype, "setConfigOption").mockImplementationOnce(async function (
      ...args
    ) {
      const rpcId = await setConfig.apply(this, args);
      f.replaceTrajectory(nativeId);
      return rpcId;
    });
  }
  const start = f.writes.length;
  const reply = await f.web.managedControl(request);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(cleanup.mock.contexts[0]?.sessionId).toBe(nativeId);
  const completion = cleanup.mock.results[0]!.value;
  if (heldClose) {
    const acknowledge = await heldClose;
    acknowledge();
    await expect(completion).resolves.toBeUndefined();
  } else {
    await expect(completion).rejects.toMatchObject({ reason: "session-open-elsewhere" });
  }

  expect(reply).toMatchObject({
    accepted: false,
    completed: false,
    controlOutcome: "unknown",
    requestId: request.requestId,
    sessionId,
  });
  expect(f.receipt(request.requestId)).toMatchObject({
    found: true,
    operation: "settings",
    requestId: request.requestId,
    status: "unknown",
    ack: reply,
  });
  const end = f.writes.length;
  expect(await f.web.managedControl(request)).toEqual(reply);
  expect(f.writes).toHaveLength(end);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(f.writes.slice(start).map(({ method, params }) => [method, params.sessionId])).toEqual(
    replaced
      ? [["session/set_config_option", nativeId]]
      : [
          ["session/set_config_option", nativeId],
          ["session/close", nativeId],
        ],
  );
});

it.each(["send", "settings", "read settings", "neighbor holds connection", "cold slot"] as const)(
  "keeps the original physical store across ordinary reattachment (%s)",
  async (operation) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    await f.finishTurn(sessionId);

    f.appendTrajectory(nativeId);
    const beforeRepair = f.writes.length;
    expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({ accepted: true });
    expect(f.writes.slice(beforeRepair).map(({ method }) => method)).toEqual([
      "session/close",
      "session/resume",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    await f.finishTurn(sessionId);
    let peer: string | undefined;
    if (operation === "neighbor holds connection" || operation === "cold slot") {
      expect(f.confirmExit()).toBe(true);
      if (operation === "neighbor holds connection") {
        peer = (await f.create()).sessionId;
        expect(peer).not.toBe(sessionId);
      }
    }
    f.replaceTrajectory(nativeId);

    const start = f.writes.length;
    const launches = f.launches();
    const repairs = sharedSlotRows(f).repairs;
    if (operation === "read settings") {
      expect(await f.settings(sessionId)).toMatchObject({ available: false });
    } else if (operation === "settings") {
      const live = await f.live(sessionId);
      expect(
        await f.web.managedControl({
          operation: "settings",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          model: "b",
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    } else {
      expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
    }
    expect(f.writes.slice(start)).toEqual([]);
    expect(f.launches()).toBe(launches);
    expect(sharedSlotRows(f).repairs).toEqual(repairs);
    if (peer) await f.finishTurn(peer);
  },
);

it.each([1, 2] as const)(
  "records binding loss when the %s workspace lookup after the writer sample fails",
  async (lookup) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let sampled = false;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      sampled ||= phase.getStore() === "initial-live";
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const workspacePath = f.store.workspacePath.bind(f.store);
    let checks = 0;
    vi.spyOn(f.store, "workspacePath").mockImplementation((id) => {
      if (sampled && phase.getStore() === "initial-live" && ++checks === lookup)
        return workspacePath("unregistered-workspace");
      return workspacePath(id);
    });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      await expect(worker.send()).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: lookup === 1 ? "worker-not-controllable" : "session-unavailable",
      });
    } finally {
      await diagnostics.close();
    }
    expect(checks).toBe(lookup);
    expect(worker.control).not.toHaveBeenCalled();
    expect(f.writes.slice(start)).toEqual([]);
    expect(
      readAdmissionTrace(f.data, worker.traceId())
        .filter(({ stage }) => stage === "binding-evidence" || stage === "initial-live")
        .map(({ stage, check, result }) => [stage, check, result]),
    ).toEqual([
      ["binding-evidence", "initial-live", "verified"],
      ["binding-evidence", "initial-live", "unverified"],
      ["initial-live", undefined, "refused"],
    ]);
  },
);

it.each([
  ["file replaced before first turn settles", "identity-changed"],
  ["launch revision and replaced file", "identity-changed"],
  ["launch revision and updated database", "version-changed"],
  ["App appeared after target lookup", "source-conflict"],
  ["IDE appeared after target lookup", "source-conflict"],
  ["database lost after target lookup", "unverified"],
] as const)(
  "traces the last store evidence when a resident send must reattach: %s",
  async (scenario, evidence) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    if (scenario === "file replaced before first turn settles") f.replaceTrajectory(nativeId);
    await f.finishTurn(sessionId);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    const losesSource = scenario.endsWith("after target lookup");
    const replaced = evidence === "identity-changed";
    const worker = await assignedWorker(f, sessionId, phase, () => {
      if (scenario.startsWith("launch revision")) {
        vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockReturnValue(42);
        if (evidence === "identity-changed") f.replaceTrajectory(nativeId);
      }
      if (evidence === "version-changed" || losesSource) f.appendTrajectory(nativeId);
    });
    const executable = f.readers.antigravityControlExecutable.bind(f.readers);
    let changedAfterLookup = false;
    vi.spyOn(f.readers, "antigravityControlExecutable").mockImplementation(() => {
      if (losesSource && phase.getStore() === "control" && !changedAfterLookup) {
        changedAfterLookup = true;
        if (scenario.startsWith("App")) f.addLocalTrajectory(nativeId, "app");
        else if (scenario.startsWith("IDE")) f.addLocalTrajectory(nativeId, "ide");
        else f.removeTrajectory(nativeId);
      }
      return executable();
    });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const result = await worker.send();
      expect(result).toMatchObject(
        losesSource
          ? {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason:
                evidence === "unverified" ? "session-unavailable" : "antigravity-acp-disabled",
            }
          : replaced
            ? {
                accepted: false,
                controlOutcome: "not-dispatched",
                reason: "session-open-elsewhere",
              }
            : { accepted: true, controlOutcome: "accepted" },
      );
      expect(result.requestId).toBe(worker.traceId());
      await expect(worker.read(result.requestId)).resolves.toMatchObject({
        receipt: { requestId: result.requestId, controlOutcome: result.controlOutcome },
      });
      if (result.accepted) await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    const frames = f.writes.slice(start);
    expect(frames.map(({ method }) => method)).toEqual(
      losesSource || replaced
        ? []
        : [
            "session/close",
            "session/resume",
            "session/set_config_option",
            "session/set_config_option",
            "session/prompt",
          ],
    );
    expect(frames.every(({ params }) => params.sessionId === nativeId)).toBe(true);
    const trace = readAdmissionTrace(f.data, worker.traceId());
    const observed = trace.findIndex(
      ({ stage, check, result }) =>
        stage === "store-evidence" && check === "reattach-check" && result === evidence,
    );
    expect(observed).toBeGreaterThanOrEqual(0);
    if (replaced) {
      expect(
        trace.some(
          ({ stage, result }) => stage === "management-frame" && result === "possibly-written",
        ),
      ).toBe(false);
      return;
    }
    const boundary = trace.findIndex(({ stage, result }) =>
      losesSource
        ? stage === "dispatch-check" && result === "refused"
        : stage === "management-frame" && result === "possibly-written",
    );
    expect(observed).toBeLessThan(boundary);
  },
);

it.each(["during send", "after receipt"] as const)(
  "records truncated writer evidence %s as observation after the prompt writes",
  async (timing) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let promptStart = Infinity;
    const sampled = Promise.withResolvers<void>();
    const releaseProbe = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const promptWritten = () =>
      f.writes.slice(promptStart).some(({ method }) => method === "session/prompt");
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      const afterWrite = phase.getStore() === "control" && promptWritten();
      if (afterWrite) {
        sampled.resolve();
        if (timing === "after receipt") await releaseProbe.promise;
      }
      return { success: true, truncated: afterWrite, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const original = f.readers.antigravityWriter.sharedRefusal.bind(f.readers.antigravityWriter);
    vi.spyOn(f.readers.antigravityWriter, "sharedRefusal").mockImplementation(async (...args) => {
      const afterWrite = phase.getStore() === "control" && promptWritten();
      const result = await original(...args);
      if (afterWrite) observed.resolve();
      return result;
    });
    promptStart = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const sending = worker.send();
      await sampled.promise;
      const result = await sending;
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      await expect(worker.read(result.requestId)).resolves.toMatchObject({
        receipt: { requestId: result.requestId, controlOutcome: "accepted" },
      });
      releaseProbe.resolve();
      await observed.promise;
      await f.finishTurn(sessionId);
    } finally {
      releaseProbe.resolve();
      await diagnostics.close();
    }
    expect(f.writes.slice(promptStart).map(({ method }) => method)).toEqual(["session/prompt"]);
    expect(
      readAdmissionTrace(f.data, worker.traceId())
        .filter(
          ({ stage, result }) =>
            stage === "business-frame" ||
            (stage === "writer-evidence" && result === "process-table-unverified"),
        )
        .map(({ stage, check, result }) => [stage, check, result]),
    ).toEqual([
      ["business-frame", undefined, "possibly-written"],
      ["writer-evidence", "post-dispatch", "process-table-unverified"],
      ["business-frame", undefined, "acknowledged"],
    ]);
  },
);

it.each(["removed", "unreadable", "temporarily missing"] as const)(
  "records the result of the initial resident catalog recheck when the row is %s",
  async (change) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let sessionId: string;
    const defaultWriter = vi.spyOn(f.readers.antigravityWriter, "refusal");
    let sampled = false;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (phase.getStore() === "initial-live" && !sampled) {
        sampled = true;
        if (change === "removed") f.store.sessions.forget([sessionId]);
        else if (change === "unreadable")
          f.store.sql.run(
            "UPDATE conversation_sessions SET availability=? WHERE id=?",
            "private-invalid-catalog-value",
            sessionId,
          );
      }
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const created = await f.create();
    expect(created).toMatchObject({ accepted: true });
    sessionId = created.sessionId;
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    defaultWriter.mockClear();
    const get = f.store.sessions.get.bind(f.store.sessions);
    let missed = false;
    if (change === "temporarily missing")
      vi.spyOn(f.store.sessions, "get").mockImplementation((id) => {
        if (sampled && !missed && phase.getStore() === "initial-live" && id === sessionId) {
          missed = true;
          return null;
        }
        return get(id);
      });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const result = await worker.send();
      expect(sampled).toBe(true);
      expect(f.binding(sessionId).status).toBe("active");
      if (change === "temporarily missing") {
        expect(missed).toBe(true);
        expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
        expect(worker.control).toHaveBeenCalledOnce();
        expect(f.writes.slice(start)).toMatchObject([
          { method: "session/prompt", params: { sessionId: f.nativeId(sessionId) } },
        ]);
        await f.finishTurn(sessionId);
      } else {
        expect(result).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: change === "removed" ? "session-workspace-mismatch" : "worker-probe-failed",
        });
        expect(worker.control).not.toHaveBeenCalled();
        expect(f.writes.slice(start)).toEqual([]);
      }
      expect(defaultWriter).not.toHaveBeenCalled();
    } finally {
      await diagnostics.close();
    }
    const timeline = readAdmissionTrace(f.data, worker.traceId())
      .filter(
        ({ stage, check }) =>
          stage === "initial-live" || (stage === "binding-evidence" && check === "initial-live"),
      )
      .map(({ stage, result }) => [stage, result]);
    if (change === "temporarily missing") {
      expect(timeline[0]).toEqual(["binding-evidence", "verified"]);
      expect(timeline.slice(1, -1)).toContainEqual(["binding-evidence", "verified"]);
      expect(timeline.at(-1)).toEqual(["initial-live", "read"]);
      expect(timeline).not.toContainEqual(["binding-evidence", "unverified"]);
    } else {
      expect(timeline).toEqual([
        ["binding-evidence", "verified"],
        ["binding-evidence", "unverified"],
        ["initial-live", "refused"],
      ]);
    }
    expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toContain(
      "private-invalid-catalog-value",
    );
  },
);

it.each(["revoked", "removed", "new device"] as const)(
  "keeps an uncertain review untouched after its original authority is %s",
  async (authority) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { sessionId: author } = await f.create();
    await f.finishTurn(author);
    const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage(), undefined, author);
    const leadId = "fixture-lead";
    const db = openManagedLedger(f.data)!;
    onTestFinished(() => db.close());
    const ledger = new WorkerReviewLedger(db);
    const frameCount = f.writes.length;
    worker.control.mockImplementationOnce(async (request) => {
      const refusal = await f.web.managedControl(request, false, {
        delegated: true,
        beforeWorkerDispatch: () => {
          throw new Error("session-open-elsewhere");
        },
      });
      expect(refusal).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      return { accepted: false, controlOutcome: "unknown", requestId: request.requestId };
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const exchange = await worker.review();
      const before = ledger.get(leadId, exchange)!;
      expect(before.delivery).toMatchObject({ status: "unknown", attempt: 0 });
      if (authority === "revoked") worker.service.invalidateDevice(deviceId);
      else if (authority === "removed") worker.service.removeWorker(leadId, sessionId);
      else worker.service.resume(leadId, "new-device");
      const reports = worker.service.registry.observeLead(leadId)!.pendingReports;

      vi.setSystemTime(Date.now() + 20_000);
      await worker.catchUp();
      expect.soft(ledger.get(leadId, exchange)).toEqual(before);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      await worker.catchUp();
      expect(ledger.get(leadId, exchange)).toEqual(before);
      expect(worker.service.registry.observeLead(leadId)!.pendingReports).toEqual(reports);
      expect(worker.control).toHaveBeenCalledOnce();
      expect(
        f.writes.slice(frameCount).filter(({ method }) => method === "session/prompt"),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["before lookup", "before settlement"] as const)(
  "never uses a prior review refusal to settle the current accepted attempt (%s)",
  async (when) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { sessionId: author } = await f.create();
    await f.finishTurn(author);
    const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage(), undefined, author);
    const control = worker.control.getMockImplementation()!;
    const db = openManagedLedger(f.data)!;
    onTestFinished(() => db.close());
    const ledger = new WorkerReviewLedger(db);
    const leadId = "fixture-lead";
    const frameCount = f.writes.length;
    worker.control.mockImplementationOnce(async (request) => {
      expect(
        await f.web.managedControl(request, false, {
          delegated: true,
          beforeWorkerDispatch: () => {
            throw new Error("session-open-elsewhere");
          },
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      return { accepted: false, controlOutcome: "unknown", requestId: request.requestId };
    });
    worker.control.mockImplementationOnce(async (...args) => {
      expect(await control(...args)).toMatchObject({ accepted: true });
      return { accepted: false, controlOutcome: "unknown", requestId: args[0].requestId };
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const exchange = await worker.review();
      const first = ledger.get(leadId, exchange)!;
      expect(first.delivery).toMatchObject({ status: "unknown", attempt: 0 });
      vi.setSystemTime(Date.now() + 20_000);
      await worker.catchUp();
      const second = ledger.get(leadId, exchange)!;
      const secondId = first.delivery.requestId;
      expect(second.delivery).toMatchObject({
        requestId: first.delivery.requestId,
        status: "unknown",
        attempt: 0,
      });
      vi.setSystemTime(Date.now() + 40_000);
      await worker.catchUp();
      expect(await worker.read(first.delivery.requestId)).toMatchObject({
        receipt: { controlOutcome: "unknown" },
      });
      let corrupted = false;
      const corrupt = () => {
        // Both real receipts stay valid. The revision does not detect the changed request ID.
        expect(
          db
            .prepare(`UPDATE orchestration_worker_reviews SET record=json_set(record,'$.delivery.requestId',?)
            WHERE lead_id=? AND exchange=?`)
            .run(first.delivery.requestId, leadId, exchange).changes,
        ).toBe(1);
        corrupted = true;
      };
      if (when === "before lookup") corrupt();
      else {
        const replace = WorkerReviewLedger.prototype.replace;
        vi.spyOn(WorkerReviewLedger.prototype, "replace").mockImplementation(function (
          this: WorkerReviewLedger,
          ...args
        ) {
          if (
            !corrupted &&
            args[0].delivery.requestId === secondId &&
            args[1].delivery.status === "queued"
          )
            corrupt();
          return replace.apply(this, args);
        });
      }

      vi.setSystemTime(Date.now() + 80_000);
      await Promise.all([worker.catchUp(), worker.catchUp()]);
      vi.setSystemTime(Date.now() + 160_000);
      await Promise.all([worker.catchUp(), worker.catchUp()]);
      expect(corrupted).toBe(when === "before lookup");
      expect(ledger.get(leadId, exchange)!.delivery).toMatchObject({
        status: "unknown",
        attempt: 0,
        requestId: first.delivery.requestId,
      });
      expect(worker.control).toHaveBeenCalledTimes(1);
      expect(
        f.writes
          .slice(frameCount)
          .filter(({ method }) => method === "session/prompt")
          .map(({ params }) => params.sessionId),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["missing projection", "crossed execution"] as const)(
  "keeps a queued Worker receipt unknown when the host has %s",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    const worker = await assignedWorker(f, sessionId, phase);
    const provider = f.web.antigravitySessionProvider();
    worker.service.lanes.workerReads = {
      antigravity: (...args) => provider.workerReadSnapshot(...args),
    };
    expect(await worker.send()).toMatchObject({ accepted: true, operation: "send" });
    const db = managedLedger.openManagedLedger(f.data)!;
    try {
      const first = await worker.send();
      expect(first).toMatchObject({ accepted: true, operation: "queue-add" });
      const second = await worker.send();
      expect(second).toMatchObject({ accepted: true, operation: "queue-add" });
      const result = (id: string) =>
        JSON.parse(
          String(
            db.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id)?.result,
          ),
        );
      const firstAck = result(first.requestId);
      const secondAck = result(second.requestId);
      const work = db
        .prepare("SELECT record FROM claude_host_states")
        .all()
        .flatMap(({ record }) => JSON.parse(String(record)).work);
      expect(work).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            originRequestId: first.requestId,
            status: "pending",
            id: firstAck.queuedSubmission.id,
            requestId: firstAck.queuedSubmission.requestId,
          }),
          expect.objectContaining({
            originRequestId: second.requestId,
            status: "pending",
            id: secondAck.queuedSubmission.id,
            requestId: secondAck.queuedSubmission.requestId,
          }),
        ]),
      );
      const setResult = (ack: object) =>
        db
          .prepare("UPDATE managed_commands SET result=? WHERE request_id=?")
          .run(JSON.stringify(ack), first.requestId);
      const before = f.writes.length;
      const read = async (expected: "accepted" | "unknown") =>
        expect(await worker.read(first.requestId)).toMatchObject({
          receipt: { requestId: first.requestId, controlOutcome: expected },
        });
      await read("accepted");
      if (scenario === "missing projection") {
        db.prepare("DELETE FROM worker_dispatch_queue_items WHERE dispatch_id=?").run(
          first.requestId,
        );
        setResult({
          ...firstAck,
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-open-elsewhere",
          queuedSubmission: undefined,
        });
        await read("unknown");
        await worker.catchUp();
        await read("unknown");
        expect(
          db
            .prepare("SELECT status FROM worker_dispatches WHERE request_id=?")
            .get(first.requestId),
        ).toMatchObject({ status: "queued" });
      } else {
        for (const executionId of [
          second.requestId,
          secondAck.queuedSubmission.id,
          secondAck.queuedSubmission.requestId,
          " ",
        ]) {
          setResult({
            ...firstAck,
            queuedSubmission: { ...firstAck.queuedSubmission, requestId: executionId },
          });
          await read("unknown");
        }
      }
      expect(f.writes.slice(before)).toEqual([]);
    } finally {
      db.close();
    }
  },
);

it("reports the current local review refusal and withdraws that conclusion while its number is in flight", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const { sessionId: author } = await f.create();
  await f.finishTurn(author);
  const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
  const worker = await assignedWorker(f, sessionId, phase, undefined, author);
  const provider = f.web.antigravitySessionProvider();
  worker.service.lanes.workerReads = {
    antigravity: (...args) => provider.workerReadSnapshot(...args),
  };
  const refusal = {
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  worker.control.mockResolvedValueOnce(refusal).mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return refusal;
  });
  const frames = f.writes.length;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await worker.review();
    const requestId = String(worker.control.mock.calls[0]?.[0].requestId);
    expect(await worker.read(requestId)).toMatchObject({
      receipt: { requestId, controlOutcome: "not-dispatched" },
    });
    vi.setSystemTime(Date.now() + 20_000);
    const retry = worker.catchUp();
    await Promise.race([
      entered.promise,
      retry.then(() => {
        throw new Error("the same-number retry never reached the control boundary");
      }),
    ]);
    try {
      expect(worker.control.mock.calls[1]?.[0].requestId).toBe(requestId);
      expect(await worker.read(requestId)).toMatchObject({
        receipt: { requestId, controlOutcome: "unknown" },
      });
    } finally {
      release.resolve();
      await retry;
    }
    expect(await worker.read(requestId)).toMatchObject({
      receipt: { requestId, controlOutcome: "not-dispatched" },
    });
    expect(f.writes.slice(frames)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not publish a shared replacement whose repair settlement fails", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.appendTrajectory(f.nativeId(sessionId));
  f.duringResume(() => {
    const db = openManagedLedger(f.data)!;
    try {
      db.exec(`CREATE TRIGGER synthetic_repair_settlement_failure
        BEFORE UPDATE OF state ON managed_antigravity_repairs_v1
        WHEN NEW.state='settled' BEGIN SELECT RAISE(ABORT, 'fixture refused settlement'); END`);
    } finally {
      db.close();
    }
  });
  f.publish.mockClear();
  const start = f.writes.length;
  const reply = await sendSharedFixture(f.web, sessionId);
  expect(reply).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual([
    "session/close",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
  ]);
  expect(sharedSlotRows(f).repairs).toMatchObject([{ state: "attaching" }]);
  expect(
    f.publish.mock.calls.filter(([id, type]) => id === sessionId && type === "snapshot"),
  ).toEqual([]);
  const recovered = openManagedLedger(f.data)!;
  try {
    recovered.exec("DROP TRIGGER synthetic_repair_settlement_failure");
  } finally {
    recovered.close();
  }
  const retryStart = f.writes.length;
  expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({ accepted: true });
  expect(
    f.writes.slice(retryStart).filter(({ method }) => method === "session/prompt"),
  ).toHaveLength(1);
});

it.each(["same generation", "changed generation"] as const)(
  "retries a failed repair settlement without publishing before the %s probe",
  async (shape) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    f.appendTrajectory(f.nativeId(sessionId));
    f.duringResume(() => {
      const db = openManagedLedger(f.data)!;
      try {
        db.exec(`CREATE TRIGGER synthetic_retry_settlement_failure
          BEFORE UPDATE OF state ON managed_antigravity_repairs_v1
          WHEN NEW.state='settled' BEGIN SELECT RAISE(ABORT, 'fixture refused settlement'); END`);
      } finally {
        db.close();
      }
    });
    const first = await sendSharedFixture(f.web, sessionId);
    expect(first).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    const db = openManagedLedger(f.data)!;
    try {
      db.exec("DROP TRIGGER synthetic_retry_settlement_failure");
      if (shape === "changed generation") {
        db.prepare(
          "UPDATE managed_antigravity_repairs_v1 SET host_instance_id=? WHERE session_id=?",
        ).run(randomUUID(), sessionId);
      }
    } finally {
      db.close();
    }
    const before = f.writes.length;
    const second = await sendSharedFixture(f.web, sessionId);
    const prompts = f.writes.slice(before).filter(({ method }) => method === "session/prompt");
    if (shape === "same generation") {
      expect(second).toMatchObject({ accepted: true });
      expect(prompts).toHaveLength(1);
      const thirdStart = f.writes.length;
      const third = await sendSharedFixture(f.web, sessionId);
      expect(third).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(
        f.writes.slice(thirdStart).filter(({ method }) => method === "session/prompt"),
      ).toHaveLength(0);
    } else {
      expect(second).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(prompts).toHaveLength(0);
    }
  },
);

it("consumes the only repair retry after two consecutive settlement failures", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.appendTrajectory(f.nativeId(sessionId));
  f.duringResume(() => {
    const db = openManagedLedger(f.data)!;
    try {
      db.exec(`CREATE TRIGGER synthetic_two_retry_settlement_failures
        BEFORE UPDATE OF state ON managed_antigravity_repairs_v1
        WHEN NEW.state='settled' BEGIN SELECT RAISE(ABORT, 'fixture refused settlement'); END`);
    } finally {
      db.close();
    }
  });
  expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  const db = openManagedLedger(f.data)!;
  try {
    db.exec("DROP TRIGGER synthetic_two_retry_settlement_failures");
  } finally {
    db.close();
  }
  const before = f.writes.length;
  expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(f.writes.slice(before).filter(({ method }) => method === "session/prompt")).toHaveLength(
    0,
  );
});

it("keeps a committed repair unpublished if its binding changes at settlement", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.appendTrajectory(f.nativeId(sessionId));
  f.duringResume(() => {
    const db = openManagedLedger(f.data)!;
    try {
      db.exec(`CREATE TRIGGER synthetic_retirement_after_settlement
        AFTER UPDATE OF state ON managed_antigravity_repairs_v1
        WHEN NEW.state='settled' BEGIN
          UPDATE managed_bindings SET retired_at=9999999999999
          WHERE session_id=NEW.session_id;
        END`);
    } finally {
      db.close();
    }
  });
  f.publish.mockClear();
  const start = f.writes.length;
  expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(sharedSlotRows(f).repairs).toMatchObject([{ state: "settled" }]);
  expect(f.binding(sessionId).status).toBe("retired");
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual([
    "session/close",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
  ]);
  expect(
    f.publish.mock.calls.filter(([id, type]) => id === sessionId && type === "snapshot"),
  ).toEqual([]);
});

it.each([
  ["on-time login", -32000n, true],
  ["late login", -32000n, true],
  ["late unavailable", -32002n, true],
  ["adjacent code", -32001n, false],
  ["internal error", -32603n, false],
  ["unverified refusal semantics", -32000n, false],
  ["wrong ID", -32000n, false],
  ["retired lease", -32000n, false],
  ["replaced database", -32000n, false],
  ["first answer success", -32000n, false],
  ["first answer unknown", -32000n, false],
] as const)(
  "settles only the original confirmed repair refusal (%s)",
  async (shape, code, settled) => {
    const f = fixture();
    if (shape === "unverified refusal semantics") f.setCliVersion("1.5.31");
    const { sessionId } = await f.create();
    const peer = (await f.create()).sessionId;
    await f.finishTurn(sessionId);
    f.appendTrajectory(f.nativeId(sessionId));
    const held = f.holdResume();
    const start = f.writes.length;
    const send = sendSharedFixture(f.web, sessionId);
    const respond = await held;
    if (shape === "on-time login") respond(code);
    const result = shape === "on-time login" ? await send : await f.expireHeldAcpRequest(send);
    expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    if (shape === "retired lease") f.retireSlotLease();
    if (shape === "replaced database") f.replaceTrajectory(f.nativeId(sessionId));
    if (shape === "first answer success") respond(null);
    if (shape === "first answer unknown") respond(-32603n);
    if (shape !== "on-time login") respond(code, shape === "wrong ID" ? -1n : 0n);
    // The peer's later terminal is an event-pump barrier for all preceding replies.
    await f.finishTurn(peer);
    expect(sharedSlotRows(f).repairs).toMatchObject([{ state: settled ? "settled" : "attaching" }]);
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual([
      "session/close",
      "session/resume",
    ]);
  },
);

it.each(["on time", "late"] as const)(
  "reserves a shared Worker repair before close and settles the %s original receipt",
  async (timing) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const registry = new LeadRegistry(f.data, "new-host");
    const send = async () => {
      const live = await f.live(sessionId);
      return f.web.managedControl({
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Independent new turn",
      });
    };
    await f.finishTurn(sessionId);
    f.appendTrajectory(f.nativeId(sessionId));

    const start = f.writes.length;
    const closing = f.holdNextClose();
    const result = send();
    const release = await closing;
    expect(registry.workerRestartWindow(sessionId)).toMatchObject({ repairPending: true });
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);

    if (timing === "late") {
      expect(await f.expireHeldAcpRequest(result)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      const newer = new LeadRegistry(f.data, "another-host");
      expect(newer.workerRestartWindow(sessionId, Date.now() + 3_600_001)).toMatchObject({
        retryAt: null,
        repairPending: true,
      });
      await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
        "control-outcome-unconfirmed",
      );
      const restarted = f.restartHost();
      try {
        const live = await restarted.request({
          operation: "live",
          experimentalEnabled: true,
          sessionId,
        });
        expect(
          await restarted.managedControl({
            operation: "send",
            sessionId,
            requestId: randomUUID(),
            deviceId,
            runtimeBootId: live.runtimeBootId,
            expectedRevision: live.revision,
            experimentalEnabled: true,
            text: "Must not repeat the uncertain repair",
          }),
        ).toMatchObject({ accepted: false, reason: "control-outcome-unconfirmed" });
      } finally {
        await restarted.closeAsync();
      }
      expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
    }
    release();
    if (timing === "on time") {
      expect(await result).toMatchObject({ accepted: true });
      await f.finishTurn(sessionId);
    } else {
      await vi.waitFor(
        () => expect(registry.workerRestartWindow(sessionId).repairPending).toBeUndefined(),
        projectionWait,
      );
      expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
    }
    expect(registry.workerRestartWindow(sessionId).repairPending).toBeUndefined();
  },
);

it("charges confirmed shared repairs to the same restart window and refuses a fourth before close", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  for (let index = 0; index < 4; index++) {
    await f.finishTurn(sessionId);
    const live = await f.live(sessionId);
    f.appendTrajectory(f.nativeId(sessionId));
    const start = f.writes.length;
    const result = await f.web.managedControl({
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Independent turn after a store change",
    });
    if (index < 3) {
      expect(result).toMatchObject({ accepted: true });
      expect(f.writes.slice(start).filter(({ method }) => method === "session/close")).toHaveLength(
        1,
      );
    } else {
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "worker-restart-rate-limit",
      });
      expect(f.writes.slice(start)).toEqual([]);
    }
  }
  const window = new LeadRegistry(f.data, "new-host").workerRestartWindow(sessionId);
  expect(window.retryAt).toBeGreaterThan(Date.now());
});

it.each([false, true])(
  "leaves restart budget untouched when no close can write (full: %s)",
  async (full) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const live = await f.live(sessionId);
    if (full) {
      expect((await f.create()).accepted).toBe(true);
      expect((await f.create()).accepted).toBe(true);
    }
    f.appendTrajectory(f.nativeId(sessionId));

    const ledger = openManagedLedger(f.data)!;
    try {
      if (!full) ledger.exec("BEGIN IMMEDIATE");
      const start = f.writes.length;
      const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
      expect(
        await provider.control({
          operation: "send",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Must be refused before changing the existing attachment",
        }),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: full ? "operation_busy" : "control-outcome-unconfirmed",
      });
      expect(f.writes.slice(start)).toEqual([]);
    } finally {
      ledger.close();
    }
    expect(new LeadRegistry(f.data, "new-host").workerRestartWindow(sessionId)).toEqual({
      retryAt: null,
      pending: null,
    });
  },
);

it("counts a prior explicit restart against automatic repair in the same window", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
  const lead = worker.service.status("fixture-lead");
  const lane = lead.lanes[0]!;
  for (let index = 0; index < 3; index++) {
    const requestId = randomUUID();
    expect(
      worker.service.registry.reserveWorkerRestart("fixture-lead", lane, deviceId, requestId),
    ).toEqual({ pending: null, retryAt: null });
    worker.service.registry.finishWorkerRestart("fixture-lead", lane, requestId, "accepted");
  }
  const live = await f.live(sessionId);
  f.appendTrajectory(f.nativeId(sessionId));
  const start = f.writes.length;
  expect(
    await f.web.managedControl({
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Must share the explicit restart window",
    }),
  ).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "worker-restart-rate-limit",
  });
  expect(f.writes.slice(start)).toEqual([]);
});

it.each(["cold send", "warm send", "warm settings", "warm second send"] as const)(
  "allows same-workspace healthy controls after an unrelated settled create refusal (%s)",
  async (scenario) => {
    const f = fixture();
    const refusedId = randomUUID();
    f.refuseNextCreate();
    expect(await f.create(refusedId)).toMatchObject({
      accepted: false,
      completed: false,
      requestId: refusedId,
      controlOutcome: "not-dispatched",
    });
    expect(f.writes.map(({ method }) => method)).toEqual(["initialize", "session/new"]);
    await f.web.closeAsync();
    f.confirmExit();
    const web = f.restartHost();
    const provider = web.antigravitySessionProvider();
    const create = () =>
      web.sessionProviderCreate("antigravity", {
        operation: "antigravity-create",
        requestId: randomUUID(),
        deviceId,
        workspaceId,
        prompt: "Synthetic healthy creation",
      });
    try {
      const result = await create();
      expect(result).toMatchObject({ accepted: true });
      const sessionId = String(result.sessionId);
      await f.finishTurn(sessionId);
      expect(f.confirmExit()).toBe(true);
      const neighbor = scenario.startsWith("warm") ? await create() : undefined;
      const send = async (operation: "send" | "settings") => {
        const live = (await web.request({
          operation: "live",
          sessionId,
          experimentalEnabled: true,
        })) as {
          revision: number;
          runtimeBootId: string;
        };
        return provider.control({
          operation,
          sessionId,
          deviceId,
          requestId: randomUUID(),
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...(operation === "send" ? { text: "Synthetic new turn" } : { model: "second" }),
        });
      };
      const baseline = f.writes.length;
      const operation =
        scenario.endsWith("settings") || scenario.endsWith("second send") ? "settings" : "send";
      expect(await send(operation)).toMatchObject({ accepted: true });
      if (scenario.endsWith("second send"))
        expect(await send("send")).toMatchObject({ accepted: true });
      const prompts = f.writes
        .slice(baseline)
        .filter(
          ({ method, params }) =>
            method === "session/prompt" && params.sessionId === f.nativeId(sessionId),
        );
      expect(prompts).toHaveLength(scenario === "warm settings" ? 0 : 1);
      if (prompts.length) await f.finishTurn(sessionId);
      if (neighbor?.accepted) await f.finishTurn(String(neighbor.sessionId));
    } finally {
      await web.closeAsync();
    }
  },
);

const coldRecoveryContradictions = [
  "create terminal",
  "queue terminal",
  "missing native",
  "wrong slot and missing native",
  "missing epoch",
  "missing instance",
  "unversioned claim",
  "completed parent still has descendants",
] as const;

const ordinaryColdEntries = [
  "cold settings read",
  "cold settings write",
  "cold send",
  "cold legacy settings read",
  "cold replaced database settings read",
] as const;

const reusedSlotEntries = [
  "warm legacy settings read",
  "warm legacy settings write",
  "warm legacy send",
  "warm replaced database settings read",
  "warm replaced database settings write",
  "warm replaced database send",
] as const;

const attributedCreateCases = [
  "second create missing workspace",
  "second create missing mode",
  "second create wrong workspace",
  "second create wrong mode",
  "second zero write create missing mode",
  "second create linked only by receipt",
  "second create native match with null session",
  "second create native match with empty session",
  "second create native match with other session",
] as const;

it.each([
  "verified",
  "legacy send",
  "replaced database",
  "revoked lease",
  ...coldRecoveryContradictions,
  ...ordinaryColdEntries,
  ...reusedSlotEntries,
  ...attributedCreateCases,
  "reattached replaced database settings read",
  "reattached replaced database settings write",
  "reattached replaced database send",
] as const)(
  "checks the original binding before resuming an assigned session without a prompt (%s)",
  async (state) => {
    const f = fixture();
    const recoveryMayAttach = state === "verified" || state.startsWith("reattached ");
    const nativeId = randomUUID();
    f.reuseNextNativeId(nativeId);
    const refusal = vi
      .spyOn(AntigravityManagedRunner.prototype, "send")
      .mockRejectedValueOnce(new AcpUndispatchedError("operation-busy"));
    expect(await f.create()).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(refusal).toHaveBeenCalledOnce();
    refusal.mockRestore();
    const sessionId = f.store.sessions.id("antigravity", nativeId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture binding missing");
    const leadId = "fixture-p0-lead";
    const oldRequestId = randomUUID();
    const otherDeviceRequestId = randomUUID();
    const orchestration = (web: WebReadRequests) => {
      const provider = web.antigravitySessionProvider();
      return new OrchestrationService(
        f.data,
        provider.host.runtimeBootId,
        {
          projectAgentPlatform: "darwin",
          antigravityAcpEnabled: true,
          acpWorkerRuntimeBootId: () => web.runtimeBootId,
          workerReads: { antigravity: (...args) => provider.workerReadSnapshot(...args) },
          workerRecovery: { antigravity: (...args) => provider.recheckAssignedWorker(...args) },
          session: (id) =>
            id === leadId
              ? { workspaceId, agent: "codex", title: null }
              : id === sessionId
                ? { workspaceId, agent: "antigravity", title: null }
                : null,
          workspaces: () => [{ id: workspaceId, name: "Synthetic" }],
          managed: async () => true,
          events: async () => [],
          live: (id) => web.projectAgentWorkerSendLive(id),
          // Supervision uses the provider's read-only snapshot in the real host.
          observe: (id) => provider.workerLive(id),
          control: (request, _intent, _interaction, verify) =>
            web.managedControl(request, false, { delegated: true, beforeWorkerDispatch: verify }),
          restart: (request, verify, source, grant) =>
            web.sessionProviders.restartWorker("antigravity", request, verify, source, grant),
        },
        (id) => id === leadId,
      );
    };
    const warm = orchestration(f.web);
    try {
      await warm.assignWorkers({ sessionId: leadId, deviceId, workspaceId, workers: [sessionId] });
      warm.setWorkerRole(leadId, sessionId, { label: "Fixture role", description: "Synthetic" });
      const live = await f.live(sessionId);
      const queue = (operation: string, extra = {}) =>
        f.web.managedControl({
          operation,
          sessionId,
          deviceId,
          requestId: randomUUID(),
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...extra,
        });
      expect(await queue("queue-pause")).toMatchObject({ accepted: true });
      expect(await queue("queue-add", { text: "Keep this queued draft" })).toMatchObject({
        accepted: true,
      });
      if (state === "legacy send") {
        const runtimeBootId = f.web.antigravitySessionProvider().host.runtimeBootId;
        for (const [requestId, origin] of [
          [oldRequestId, "agentkib-local-owner"],
          [otherDeviceRequestId, "other-device"],
        ]) {
          expect(
            claimManagedCommand(f.data, requestId, sessionId, requestId, origin, {
              operation: "send",
              workspaceId,
              runtimeBootId,
              executionMode: "antigravity-acp-managed",
            }),
          ).toBeNull();
          dispatchManagedCommand(f.data, requestId);
          finishManagedCommand(f.data, requestId, {
            requestId,
            sessionId,
            runtimeBootId,
            accepted: true,
            completed: false,
          });
        }
      }
    } finally {
      await warm.close();
      await f.web.closeAsync();
    }
    f.confirmExit();
    const web = f.restartHost();
    const cold = orchestration(web);
    try {
      const provider = web.antigravitySessionProvider();
      expect(f.binding(sessionId)).toEqual(binding);
      const queueRows = () => {
        const db = openManagedLedger(f.data)!;
        try {
          return db.prepare("SELECT * FROM claude_host_states").all();
        } finally {
          db.close();
        }
      };
      const beforeRead = queueRows();
      const persistedRows = () => {
        const db = openManagedLedger(f.data)!;
        try {
          return {
            commands: db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
            lead: db.prepare("SELECT * FROM orchestration_leads").all(),
            queue: queueRows(),
          };
        } finally {
          db.close();
        }
      };
      const check = (owner = "agentkib-local-owner", worker = sessionId) =>
        recheckLocalWorker(cold, { deviceId: owner, sessionId: leadId }, worker);
      if (
        state.includes("replaced database") &&
        state !== "replaced database" &&
        !state.startsWith("reattached ")
      )
        f.replaceTrajectory(nativeId);
      if (state.includes("legacy") && state !== "legacy send") {
        const db = openManagedLedger(f.data)!;
        try {
          db.prepare(`UPDATE managed_commands SET evidence=json_remove(evidence,
            '$.agyCreateSessionId','$.agyLease','$.cliDatabaseIdentity','$.agyFirstPromptWritten','$.nativeId')
            WHERE json_extract(evidence,'$.agyCreateSessionId')=?`).run(sessionId);
        } finally {
          db.close();
        }
      }
      const checkOrdinaryEntrypoints = async () => {
        const beforeOperations = persistedRows();
        const frames = [...f.writes];
        const launches = f.launches();
        for (const outcome of await Promise.all([check(), check(), check()]))
          expect(outcome).toMatchObject({
            status: "blocked",
            blocker: {
              reason: state.includes("replaced database")
                ? "native-store-unverified"
                : state.includes("legacy")
                  ? "first-write-unverified"
                  : "slot-startup-unverified",
            },
          });
        expect(f.writes).toEqual(frames);
        expect(f.launches()).toBe(launches);
        expect(persistedRows()).toEqual(beforeOperations);
        const live = (await web.request({
          operation: "live",
          sessionId,
          experimentalEnabled: true,
        })) as {
          revision: number;
          runtimeBootId: string;
        };
        if (state.endsWith("settings write") || state.endsWith("send")) {
          const changes = state.endsWith("settings write")
            ? { operation: "settings", model: "second" }
            : { operation: "send", text: "Must wait for startup evidence" };
          const result = await provider.control({
            ...changes,
            sessionId,
            deviceId,
            requestId: randomUUID(),
            runtimeBootId: live.runtimeBootId,
            expectedRevision: live.revision,
            experimentalEnabled: true,
          });
          if (state === "cold send") {
            expect(result).toMatchObject({ accepted: true });
            expect(
              f.writes
                .slice(frames.length)
                .filter(
                  ({ params, method }) =>
                    params.sessionId === nativeId && method !== "session/set_config_option",
                )
                .map(({ method }) => method),
            ).toEqual(["session/resume", "session/prompt"]);
            expect(f.launches()).toBe(launches + 1);
            expect(f.binding(sessionId)).toEqual(binding);
            expect(queueRows()).toEqual(beforeRead);
            await f.finishTurn(sessionId);
            return;
          }
          expect(result).toMatchObject({ accepted: false, reason: "control-outcome-unconfirmed" });
        } else {
          expect(
            await web.sessionProviderSettingsState({ operation: "settings-state", sessionId }),
          ).toMatchObject({ available: false, reason: "control-outcome-unconfirmed" });
          expect(persistedRows()).toEqual(beforeOperations);
        }
        expect(f.writes).toEqual(frames);
        expect(f.launches()).toBe(launches);
        expect(f.binding(sessionId)).toEqual(binding);
      };
      if (state.startsWith("cold ")) {
        await checkOrdinaryEntrypoints();
        return;
      }
      const diagnosticFrames = [...f.writes];
      const beforeCheck = persistedRows();
      if (state === "legacy send") {
        const launches = f.launches();
        await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
          "control-outcome-unconfirmed",
        );
        expect(f.writes).toEqual(diagnosticFrames);
        expect(f.launches()).toBe(launches);
        expect(persistedRows()).toEqual(beforeCheck);
      }
      await expect(check("paired-device")).rejects.toThrow("workspace_not_authorized");
      await expect(check(undefined, randomUUID())).rejects.toThrow("worker-not-assigned");
      const diagnostics = startLocalRuntimeDiagnostics(f.data);
      const expected =
        state === "legacy send"
          ? {
              reason: "old-binding-unverified",
              blockingRequestId: oldRequestId,
              outcomeUnconfirmed: true,
            }
          : state.startsWith("warm ")
            ? {
                reason: state.includes("replaced database")
                  ? "native-store-unverified"
                  : "first-write-unverified",
              }
            : { reason: "slot-startup-unverified" };
      try {
        const result = await check();
        expect(result).toMatchObject({ status: "blocked", blocker: expected });
        expect(await check()).toEqual(result);
        if (state === "legacy send") {
          expect(result).toMatchObject({
            evidence: {
              status: "readable",
              blockers: expect.arrayContaining([
                expect.objectContaining({
                  acceptance: "accepted",
                  receiptRequestId: oldRequestId,
                  missing: expect.arrayContaining([
                    "execution-identity",
                    "descendant-write-rights",
                    "resume-no-revival",
                  ]),
                }),
              ]),
            },
          });
          expect(JSON.stringify(result)).not.toContain(otherDeviceRequestId);
        }
      } finally {
        await diagnostics.close();
      }
      const projected = await projectLocalWorkerRecovery(
        cold,
        { deviceId: "agentkib-local-owner", sessionId: leadId },
        { workers: [{ sessionId, status: "unavailable" }] },
      );
      expect(projected?.workers).toMatchObject([
        {
          recoveryRecheck: true,
          recoveryEvidence: { status: "blocked", blocker: { reason: expected.reason } },
        },
      ]);
      if (state === "legacy send")
        expect(projected?.workers).toMatchObject([
          {
            recoveryEvidence: {
              blocker: { blockingRequestId: oldRequestId },
              evidence: {
                status: "readable",
                blockers: [
                  {
                    acceptance: "accepted",
                    receiptRequestId: oldRequestId,
                    missing: expect.arrayContaining([
                      "execution-identity",
                      "parent-terminal",
                      "descendant-write-rights",
                      "startup-no-revival",
                      "resume-no-revival",
                    ]),
                  },
                ],
                waitFor: expect.arrayContaining(["descendant-write-rights", "resume-no-revival"]),
              },
            },
          },
        ]);
      expect(JSON.stringify(projected)).not.toContain(otherDeviceRequestId);
      const remote = { workers: [{ sessionId, status: "unavailable" }] };
      expect(
        await projectLocalWorkerRecovery(
          cold,
          { deviceId: "paired-device", sessionId: leadId },
          remote,
        ),
      ).toEqual(remote);
      expect(
        await projectLocalWorkerRecovery(
          { registry: cold.registry, lanes: { ...cold.lanes, workerRecovery: undefined } },
          { deviceId: "agentkib-local-owner", sessionId: leadId },
          remote,
        ),
      ).toEqual(remote);
      expect(f.writes).toEqual(diagnosticFrames);
      expect(persistedRows()).toEqual(beforeCheck);
      const trace = readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8");
      expect(trace).not.toContain(oldRequestId);
      expect(trace).not.toContain(sessionId);
      expect(trace).not.toContain(f.data);
      if (state === "legacy send") {
        expect(trace).toContain(
          `"blockingRequestFingerprint":"${controlRequestFingerprint(oldRequestId)}"`,
        );
      }
      expect(trace).toContain(`"stage":"recovery-recheck","result":"${expected.reason}"`);
      expect(provider.workerReadSnapshot(sessionId, workspaceId, 0)).toMatchObject({
        sessionId,
        workspaceId,
        live: null,
      });
      const read = () =>
        cold
          .call(leadId, "worker_read", { worker: "worker-1" })
          .then((res) => JSON.parse(res.text));
      const frames = [...f.writes];
      expect(await read()).toMatchObject({
        status: "unavailable",
        reason: "worker-state-unavailable",
        role: { label: "Fixture role" },
        queue: { paused: true },
      });
      expect(f.writes).toEqual(frames);
      expect(queueRows()).toEqual(beforeRead);
      await cold.catchUp();
      expect(f.writes).toEqual(frames);
      expect(queueRows()).toEqual(beforeRead);
      const peer = await web.sessionProviderCreate("antigravity", {
        operation: "antigravity-create",
        requestId: randomUUID(),
        deviceId,
        workspaceId,
        prompt: "Independent synthetic neighbor",
      });
      expect(peer).toMatchObject({ accepted: true });
      if (state.startsWith("warm ")) {
        await checkOrdinaryEntrypoints();
        await f.finishTurn(String(peer.sessionId));
        return;
      }
      if (state.startsWith("second ")) {
        const db = openManagedLedger(f.data)!;
        try {
          const original = db
            .prepare(
              "SELECT evidence FROM managed_commands WHERE json_extract(evidence,'$.agyCreateSessionId')=?",
            )
            .get(sessionId)!;
          const evidence = JSON.parse(String(original.evidence));
          if (state.endsWith("missing workspace")) delete evidence.workspaceId;
          if (state.endsWith("missing mode")) delete evidence.executionMode;
          if (state.endsWith("wrong workspace")) evidence.workspaceId = "another-workspace";
          if (state.endsWith("wrong mode")) evidence.executionMode = "another-mode";
          if (state.endsWith("with null session")) evidence.agyCreateSessionId = null;
          if (state.endsWith("with empty session")) evidence.agyCreateSessionId = "";
          if (state.endsWith("with other session")) evidence.agyCreateSessionId = peer.sessionId;
          const linkedOnlyByReceipt = state === "second create linked only by receipt";
          if (linkedOnlyByReceipt) {
            delete evidence.agyCreateSessionId;
            delete evidence.executionMode;
          }
          const requestId = randomUUID();
          expect(
            claimManagedCommand(
              f.data,
              requestId,
              `antigravity-create:${requestId}`,
              requestId,
              deviceId,
              evidence,
            ),
          ).toBeNull();
          dispatchManagedCommand(f.data, requestId);
          if (linkedOnlyByReceipt)
            finishManagedCommand(f.data, requestId, {
              requestId,
              sessionId,
              runtimeBootId: evidence.runtimeBootId,
              accepted: true,
              completed: false,
            });
          else if (state.startsWith("second zero write "))
            finishManagedCommand(f.data, requestId, {
              requestId,
              runtimeBootId: evidence.runtimeBootId,
              accepted: false,
              completed: false,
              controlOutcome: "not-dispatched",
            });
        } finally {
          db.close();
        }
        const frames = [...f.writes];
        const result = await check();
        await cold.catchUp(Date.now() + 5_000);
        expect(f.writes).toEqual(frames);
        expect(result).toMatchObject({ status: "blocked" });
        await f.finishTurn(String(peer.sessionId));
        return;
      }
      const queueContents = () =>
        queueRows().map(({ record }) => {
          const { work, paused, reason } = JSON.parse(String(record));
          return { work, paused, reason };
        });
      const queued = queueContents();
      if (state === "replaced database") f.replaceTrajectory(nativeId);
      if (state === "revoked lease") f.retireSlotLease();
      if (state === "completed parent still has descendants") {
        const db = openManagedLedger(f.data)!;
        try {
          const original = db
            .prepare(
              "SELECT evidence FROM managed_commands WHERE json_extract(evidence,'$.agyCreateSessionId')=?",
            )
            .get(sessionId)!;
          const evidence = JSON.parse(String(original.evidence));
          delete evidence.agyCreateSessionId;
          delete evidence.agyFirstPromptWritten;
          Object.assign(evidence, {
            operation: "send",
            agyPromptTerminal: { rpcId: "42", outcome: "completed", at: Date.now() },
          });
          expect(
            claimManagedCommand(f.data, oldRequestId, sessionId, oldRequestId, deviceId, evidence),
          ).toBeNull();
          dispatchManagedCommand(f.data, oldRequestId);
          finishManagedCommand(f.data, oldRequestId, {
            requestId: oldRequestId,
            sessionId,
            runtimeBootId: evidence.runtimeBootId,
            accepted: true,
            completed: false,
          });
        } finally {
          db.close();
        }
      }
      if (
        !recoveryMayAttach &&
        state !== "legacy send" &&
        state !== "replaced database" &&
        state !== "revoked lease" &&
        state !== "completed parent still has descendants"
      ) {
        const db = openManagedLedger(f.data)!;
        try {
          const op = state === "queue terminal" ? "queue-add" : "create";
          const row = db
            .prepare(`SELECT request_id, evidence, result FROM managed_commands
            WHERE json_extract(evidence,'$.operation')=? AND
              (session_id=? OR json_extract(evidence,'$.agyCreateSessionId')=?)`)
            .get(op, sessionId, sessionId)!;
          const evidence = JSON.parse(String(row.evidence));
          const terminal = { rpcId: "42", outcome: "completed", at: Date.now() };
          if (state === "create terminal" || state === "queue terminal")
            evidence.agyPromptTerminal = terminal;
          if (state === "missing native" || state === "wrong slot and missing native")
            delete evidence.nativeId;
          if (state === "wrong slot and missing native") evidence.agyLease.slotId = "other";
          if (state === "missing epoch") delete evidence.agyLease.leaseEpoch;
          if (state === "missing instance") delete evidence.agyLease.hostInstanceId;
          db.prepare(
            "UPDATE managed_commands SET evidence=?,claim_version=? WHERE request_id=?",
          ).run(JSON.stringify(evidence), state === "unversioned claim" ? 0 : 1, row.request_id);
        } finally {
          db.close();
        }
      }
      const residentFrames = [...f.writes];
      const ordinaryControl = async (operation: "send" | "settings") => {
        const live = (await web.request({
          operation: "live",
          sessionId,
          experimentalEnabled: true,
        })) as { revision: number; runtimeBootId: string };
        return provider.control({
          operation,
          sessionId,
          deviceId,
          requestId: randomUUID(),
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...(operation === "send"
            ? { text: "Independent new prompt with current authorization" }
            : { model: "second" }),
        });
      };
      const checked = persistedRows();
      const result = await check();
      if (recoveryMayAttach)
        expect(result).toEqual({ status: "verified", attachment: "eligible-for-send" });
      else expect(result).toMatchObject({ status: "blocked" });
      await cold.catchUp(Date.now() + 5_000);
      expect(f.writes).toEqual(residentFrames);
      expect(persistedRows()).toEqual(checked);

      if (!recoveryMayAttach) {
        expect(await ordinaryControl("send")).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
        });
        expect(f.writes).toEqual(residentFrames);
        if (state !== "revoked lease") await f.finishTurn(String(peer.sessionId));
        return;
      }

      // Only the independently authorized send can issue one resume and one prompt.
      await f.finishTurn(String(peer.sessionId));
      expect(await ordinaryControl("send")).toMatchObject({ accepted: true });
      expect(
        f.writes
          .slice(residentFrames.length)
          .filter(
            ({ params, method }) =>
              params.sessionId === nativeId &&
              (method === "session/resume" || method === "session/prompt"),
          )
          .map(({ method }) => method),
      ).toEqual(["session/resume", "session/prompt"]);
      await f.finishTurn(sessionId);
      expect(await check()).toEqual({ status: "verified", attachment: "resident" });
      expect(f.binding(sessionId)).toEqual(binding);
      expect(queueContents()).toEqual(queued);

      if (state.startsWith("reattached ")) {
        f.replaceTrajectory(nativeId);
        const frames = [...f.writes];
        if (state.endsWith("settings read")) {
          expect(
            await web.sessionProviderSettingsState({ operation: "settings-state", sessionId }),
          ).toMatchObject({ available: false });
        } else {
          expect(await ordinaryControl(state.endsWith("send") ? "send" : "settings")).toMatchObject(
            {
              accepted: false,
              controlOutcome: "not-dispatched",
            },
          );
        }
        expect(f.writes).toEqual(frames);
      }
    } finally {
      await cold.close();
      await web.closeAsync();
    }
  },
);

async function preparedSharedQueue() {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
  worker.service.lanes.workerReads = {
    antigravity: (...args) => f.web.antigravitySessionProvider().workerReadSnapshot(...args),
  };
  expect(await worker.send()).toMatchObject({ accepted: true, operation: "send" });
  const origin = await worker.send();
  expect(origin).toMatchObject({ accepted: true, operation: "queue-add" });
  await f.finishTurn(sessionId);
  const start = f.writes.length;
  const attempts = async () =>
    (await f.web.serialScheduleList()).find((row) => row.sessionId === sessionId);
  const prepare = async (row: NonNullable<Awaited<ReturnType<typeof attempts>>>) => {
    const next = row.next;
    if (!next) throw new Error("expected the queued attempt");
    const { requestId, itemId, deviceId } = next;
    const scope = {
      sessionId,
      requestId,
      itemId,
      deviceId,
      runtimeBootId: row.runtimeBootId,
      expectedRevision: row.revision,
    };
    const permit = await f.web.serialSchedule({ ...scope, operation: "schedule-prepare" });
    expect(permit).toMatchObject({ accepted: true });
    return {
      ...scope,
      submit: () =>
        f.web.serialSchedule({
          ...scope,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
          restrictNativePolicy: false,
        }),
    };
  };
  const schedule = (await attempts())!;
  const permit = await prepare(schedule);
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const queue = () => {
    const row = db
      .prepare(`SELECT session_id,record FROM claude_host_states
      WHERE json_extract(record,'$.work[0].id')=?`)
      .get(permit.itemId)!;
    return { key: row.session_id, state: JSON.parse(String(row.record)) };
  };
  const receipt = () =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(permit.requestId);
  const methods = () => f.writes.slice(start).map(({ method }) => method);
  const control = async (operation: "queue-pause" | "queue-resume") =>
    f.web.managedControl({
      sessionId,
      operation,
      deviceId: permit.deviceId,
      runtimeBootId: permit.runtimeBootId,
      expectedRevision: (await f.live(sessionId)).revision,
      requestId: randomUUID(),
      experimentalEnabled: true,
    });
  expect(queue().state.work[0]).toMatchObject({
    status: "claimed",
    originRequestId: origin.requestId,
  });
  return { f, db, queue, receipt, permit, methods, attempts, control, prepare };
}

it.each([
  "session pause",
  "item pause",
  "expiry",
  "unresolved",
  "replacement",
  "persisted mode conflict",
] as const)("reconciles an exact late queue refusal after %s", async (scenario) => {
  const { f, db, queue, receipt, permit, methods, attempts, control, prepare } =
    await preparedSharedQueue();
  const original = structuredClone(queue().state.work[0]);
  const ready = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const originalAdmit = AntigravityDispatchStore.prototype.admitPrompt;
  const gate = vi
    .spyOn(AntigravityDispatchStore.prototype, "admitPrompt")
    .mockImplementation(async function (this: AntigravityDispatchStore, ...args) {
      if (receipt()?.phase === "prepared") {
        ready.resolve();
        await release.promise;
      }
      return originalAdmit.apply(this, args);
    });
  const send = permit.submit();
  let replaced;
  try {
    expect(await Promise.race([ready.promise.then(() => "claimed"), send.then(() => "done")])).toBe(
      "claimed",
    );
    expect(receipt()).toMatchObject({ phase: "prepared", result: null });
    if (scenario === "item pause")
      expect(
        await f.web.serialSchedule({
          operation: "schedule-pause",
          sessionId: permit.sessionId,
          deviceId: permit.deviceId,
          runtimeBootId: permit.runtimeBootId,
          requestId: randomUUID(),
          itemId: permit.itemId,
          scheduledRequestId: permit.requestId,
        }),
      ).toMatchObject({ accepted: true, schedulePaused: true });
    else if (scenario === "expiry") {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_001);
      try {
        await f.web.serialScheduleList();
      } finally {
        clock.mockRestore();
      }
    } else {
      expect(await control("queue-pause")).toMatchObject({ accepted: true });
    }
    expect(queue().state.work[0]).toEqual({ ...original, status: "unknown" });
    expect(await attempts()).toMatchObject({ paused: true, next: null });
    expect(methods()).toEqual([]);
    if (scenario === "unresolved") {
      // Simulate storage losing the refusal, without inventing a new terminal state.
      db.exec(`CREATE TRIGGER leave_pending BEFORE UPDATE OF result ON managed_commands
        WHEN OLD.request_id='${permit.requestId}' BEGIN SELECT RAISE(IGNORE); END`);
      await expect(control("queue-resume")).rejects.toThrow("control-outcome-unconfirmed");
    }
    if (scenario === "replacement") {
      const { key, state } = queue();
      state.work[0].originRequestId = randomUUID();
      replaced = state.work[0];
      seedQueueLedger(
        f.data,
        "UPDATE claude_host_states SET record=? WHERE session_id=?",
        JSON.stringify(state),
        key,
      );
    }
    if (scenario === "persisted mode conflict")
      db.exec(`CREATE TRIGGER contradictory_late_mode AFTER UPDATE OF result ON managed_commands
          WHEN OLD.request_id='${permit.requestId}' AND NEW.phase='resolved'
          BEGIN UPDATE managed_commands SET result=json_set(result,'$.executionMode','devin-print')
          WHERE request_id=NEW.request_id; END`);
  } finally {
    release.resolve();
  }
  expect(await send).toMatchObject({ accepted: false, reason: "schedule-permit-unavailable" });
  gate.mockRestore();
  expect(methods()).toEqual([]);
  const before = receipt()!;
  const resume = () => control("queue-resume");
  if (
    scenario === "unresolved" ||
    scenario === "replacement" ||
    scenario === "persisted mode conflict"
  ) {
    expect(before.phase).toBe(scenario === "unresolved" ? "prepared" : "resolved");
    expect(queue().state.work[0]).toEqual(replaced ?? { ...original, status: "unknown" });
    await expect(resume()).rejects.toThrow("control-outcome-unconfirmed");
    expect(await attempts()).toMatchObject({ paused: true, next: null });
    expect(methods()).toEqual([]);
    if (scenario === "persisted mode conflict")
      expect(JSON.parse(String(before.result))).toMatchObject({ executionMode: "devin-print" });
    return;
  }
  expect(before.phase).toBe("resolved");
  expect(JSON.parse(String(before.result))).toMatchObject({
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    sessionId: permit.sessionId,
    requestId: permit.requestId,
    runtimeBootId: permit.runtimeBootId,
  });
  const paused = queue().state;
  expect(paused.paused).toBe(true);
  const next = paused.work[0];
  expect(next.requestId).not.toBe(permit.requestId);
  expect(next).toEqual({ ...original, requestId: next.requestId, status: "pending" });
  expect(await permit.submit()).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(methods()).toEqual([]);
  expect(receipt()).toEqual(before);
  expect(await attempts()).toMatchObject({ paused: true, next: null });
  expect(await resume()).toMatchObject({ accepted: true });
  const nextPermit = await prepare((await attempts())!);
  expect(nextPermit.requestId).toBe(next.requestId);
  expect(await nextPermit.submit()).toMatchObject({ accepted: true });
  expect(methods()).toEqual(["session/prompt"]);
  expect(receipt()).toEqual(before);
  await f.finishTurn(permit.sessionId);
});

it.each(["preflight", "claimed"] as const)(
  "holds the original queue attempt across permit expiry in %s",
  async (stage) => {
    const { f, queue, receipt, permit, methods, attempts, control, prepare } =
      await preparedSharedQueue();
    const original = structuredClone(queue().state.work[0]);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pause = async () => {
      entered.resolve();
      await release.promise;
    };
    const waitForReplay = AntigravityTargets.prototype.waitForIdleReplay;
    const admitPrompt = AntigravityDispatchStore.prototype.admitPrompt;
    const hold =
      stage === "preflight"
        ? vi
            .spyOn(AntigravityTargets.prototype, "waitForIdleReplay")
            .mockImplementationOnce(async function (this: AntigravityTargets, ...args) {
              await pause();
              return waitForReplay.apply(this, args);
            })
        : vi
            .spyOn(AntigravityDispatchStore.prototype, "admitPrompt")
            .mockImplementation(async function (this: AntigravityDispatchStore, ...args) {
              if (receipt()?.phase === "prepared") await pause();
              return admitPrompt.apply(this, args);
            });
    const starts = f.launches();
    const sending = permit.submit();
    let clock: ReturnType<typeof vi.spyOn<typeof Date, "now">> | undefined;
    try {
      expect(
        await Promise.race([entered.promise.then(() => "held"), sending.then(() => "done")]),
      ).toBe("held");
      clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_001);
      expect(receipt()?.phase).toBe(stage === "preflight" ? undefined : "prepared");
      await expect(control("queue-resume")).rejects.toThrow("control-outcome-unconfirmed");
      expect(queue().state.work[0]).toEqual(original);
      expect(methods()).toEqual([]);
    } finally {
      release.resolve();
    }
    try {
      expect(await sending).toMatchObject({
        accepted: false,
        reason: "schedule-permit-unavailable",
      });
    } finally {
      hold.mockRestore();
      clock?.mockRestore();
    }
    const settled = receipt();
    const item = queue().state.work[0];
    expect(item).toEqual({
      ...original,
      status: "pending",
      requestId: expect.not.stringMatching(permit.requestId),
    });
    expect(queue().state).toMatchObject({ paused: true, queueResumeRequired: true });
    expect(await attempts()).toMatchObject({ paused: true, next: null });
    expect(await attempts()).toMatchObject({ paused: true, next: null });
    if (stage === "preflight")
      await expect(permit.submit()).rejects.toThrow("schedule-permit-unavailable");
    else expect(await permit.submit()).toMatchObject({ accepted: false });
    expect(methods()).toEqual([]);
    expect(await control("queue-resume")).toMatchObject({ accepted: true });
    const next = await prepare((await attempts())!);
    expect(next.requestId).toBe(item.requestId);
    expect(await next.submit()).toMatchObject({ accepted: true });
    expect(methods()).toEqual(["session/prompt"]);
    expect(receipt()).toEqual(settled);
    expect(f.launches()).toBe(starts);
    await f.finishTurn(permit.sessionId);
  },
);

function expectOnlyQueueTailAdvanced(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  requestId?: unknown,
) {
  const initial = JSON.parse(String(before?.evidence));
  const current = JSON.parse(String(after?.evidence));
  expect(current.queueTailV1).toMatchObject({
    requestId: requestId ?? expect.any(String),
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(current.queueTailV1).not.toEqual(initial.queueTailV1);
  expect({ ...after, evidence: { ...current, queueTailV1: initial.queueTailV1 } }).toEqual({
    ...before,
    evidence: initial,
  });
}

const knownUnwrittenBeforeRegistration = async (request: Record<string, unknown>) => {
  observeScheduledPreflightRefusal(String(request.requestId));
  return {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "operation-busy",
  };
};

it.each(
  (["send", "queue-add"] as const).flatMap((operation) =>
    (["running", "prior-claimed", "paused"] as const).flatMap((sequence) =>
      [true, false].map((diagnose) => ({ operation, sequence, diagnose })),
    ),
  ),
)(
  "dispatches each $operation after local queue acceptance ($sequence, diagnose=$diagnose)",
  async ({ operation, sequence, diagnose }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("Expected a bound fixture");
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    const read = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
    const starts = f.launches();
    const offset = f.writes.length;
    const control = async (
      kind: "send" | "queue-add" | "queue-pause" | "queue-resume",
      requestId = randomUUID(),
      text?: string,
    ) => {
      const live = await f.live(sessionId);
      return f.web.managedControl({
        operation: kind,
        sessionId,
        deviceId,
        requestId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...(text && { text }),
        ...(kind === "send" && { allowQueue: true }),
      });
    };
    const schedule = () => f.web.serialScheduleList();
    const prepare = async () => {
      const row = (await schedule()).find((entry) => entry.sessionId === sessionId);
      if (!row?.next) throw new Error("Expected a queue candidate");
      const fields = {
        sessionId,
        requestId: row.next.requestId,
        deviceId: row.next.deviceId,
        runtimeBootId: row.runtimeBootId,
        expectedRevision: row.revision,
        itemId: row.next.itemId,
      };
      const permit = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
      expect(permit).toMatchObject({ accepted: true });
      return {
        requestId: fields.requestId,
        submit: () =>
          f.web.serialSchedule({
            ...fields,
            operation: "schedule-dispatch",
            permitId: permit.permitId,
            restrictNativePolicy: false,
          }),
      };
    };

    let earlier: Awaited<ReturnType<typeof prepare>> | undefined;
    let firstOrigin: string | undefined;
    let savedFirst: ReturnType<typeof read>;
    if (sequence !== "running") await f.finishTurn(sessionId);
    if (sequence === "paused") await control("queue-pause");
    if (sequence === "prior-claimed") {
      firstOrigin = randomUUID();
      const first = await control("queue-add", firstOrigin, "First");
      expect(first).toMatchObject({ accepted: true });
      savedFirst = read(firstOrigin);
      earlier = await prepare();
      expect(first.queuedSubmission).toMatchObject({ requestId: earlier.requestId });
    }
    const original = diagnose ? randomUUID() : "019b4307-0412-78a9-91b1-5dc091ee9021";
    const queued = await control(operation, original, "Next");
    expect(queued).toMatchObject({ accepted: true, completed: false, requestId: original });
    if (operation === "send")
      expect(queued).toMatchObject({
        status: "queued",
        queuedSubmission: { id: original, clientUserMessageId: original },
      });
    const stored = read(original);
    expect(stored).toBeDefined();
    if (sequence === "running") await f.finishTurn(sessionId);
    if (sequence === "paused")
      expect(await control("queue-resume")).toMatchObject({ accepted: true });
    const host = {
      dataDir: f.data,
      runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
    };
    if (diagnose)
      expect(
        readAntigravityUpgradeBlockers(host, binding.binding, { receiptDeviceId: deviceId })
          .blockers,
      ).toEqual([]);
    if (earlier) {
      expect(await earlier.submit()).toMatchObject({ accepted: true });
      expect(read(earlier.requestId)).toMatchObject({ phase: "resolved" });
      await f.finishTurn(sessionId);
    }
    const next = await prepare();
    expect(next.requestId).not.toBe(original);
    expect(queued.queuedSubmission).toMatchObject({ requestId: next.requestId });
    expect(await next.submit()).toMatchObject({ accepted: true });
    expect(read(next.requestId)).toMatchObject({ phase: "resolved" });
    expectOnlyQueueTailAdvanced(stored, read(original), next.requestId);
    if (firstOrigin && earlier)
      expectOnlyQueueTailAdvanced(savedFirst, read(firstOrigin), earlier.requestId);
    expect(f.launches()).toBe(starts);
    const expected = earlier ? ["First", "Next"] : ["Next"];
    expect(f.writes.slice(offset).map(({ method }) => method)).toEqual(
      expected.map(() => "session/prompt"),
    );
    expect(f.writes.slice(offset).map(({ params }) => params.prompt)).toEqual(
      expected.map((text) => [{ type: "text", text }]),
    );
    await f.finishTurn(sessionId);
  },
);

it("refuses production continuation when the durable origin result CLI identity changes", async () => {
  const f = fixture(false, false, undefined, true);
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  f.setSupportTier("shallow");
  const database = new DatabaseSync(f.ledgerFile);
  database
    .prepare(
      "UPDATE managed_commands SET result=json_set(result,'$.cliDatabaseIdentity',?) WHERE request_id=?",
    )
    .run("result-mismatch", created.requestId);
  database.close();
  const live = await f.live(created.sessionId);
  const refusal = await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "result cli identity changed",
  });
  expect(refusal).toMatchObject({ accepted: false, reason: "session-unavailable" });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
});

it.each([
  "other dispatch",
  "other origin",
  "other item",
  "first write",
  "other device",
  "between permit and dispatch",
  "later receipt points to head",
] as const)("fences a personal queue receipt with %s conflict", async (fault) => {
  const f = fixture();
  const { sessionId } = await f.create();
  const active = f.binding(sessionId);
  if (active.status !== "active") throw new Error("Expected a fixture binding");
  const database = openManagedLedger(f.data, true)!;
  onTestFinished(() => database.close());
  const control = async (text: string) =>
    f.web.managedControl({
      operation: "send",
      allowQueue: true,
      text,
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
      expectedRevision: (await f.live(sessionId)).revision,
      experimentalEnabled: true,
    });
  const first = await control("First");
  const second = await control("Second");
  const head = first.queuedSubmission as { id: string; requestId: string };
  const other = second.queuedSubmission as typeof head;
  expect(new Set([head.id, head.requestId, other.id, other.requestId]).size).toBe(4);
  await f.finishTurn(sessionId);
  const starts = f.launches();
  const before = f.writes.length;
  const live = await f.live(sessionId);
  const fields = {
    sessionId,
    itemId: head.id,
    requestId: head.requestId,
    deviceId,
    runtimeBootId: String(live.runtimeBootId),
    expectedRevision: Number(live.revision),
  };
  const prepare = () => f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
  const permit = fault === "between permit and dispatch" ? await prepare() : undefined;
  const resultFault =
    fault === "other item"
      ? ["$.queuedSubmission.id", other.id]
      : fault === "first write"
        ? ["$.agyFirstPromptWritten", true]
        : [
            "$.queuedSubmission.requestId",
            fault === "other origin"
              ? other.id
              : fault === "later receipt points to head"
                ? head.requestId
                : other.requestId,
          ];
  if (fault === "other device")
    expect(
      database
        .prepare("UPDATE managed_commands SET device_id='other-device' WHERE request_id=?")
        .run(head.id).changes,
    ).toBe(1);
  else
    expect(
      database
        .prepare("UPDATE managed_commands SET result=json_set(result,?,json(?)) WHERE request_id=?")
        .run(
          String(resultFault[0]),
          JSON.stringify(resultFault[1]),
          fault === "later receipt points to head" ? other.id : head.id,
        ).changes,
    ).toBe(1);
  if (permit)
    expect(
      await f.web.serialSchedule({
        ...fields,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
      }),
    ).toMatchObject({ accepted: false, controlOutcome: "unknown" });
  else await expect(prepare()).rejects.toThrow("control-outcome-unconfirmed");
  expect(
    (await f.web.serialScheduleList()).find((row) => row.sessionId === sessionId)?.next,
  ).toBeNull();
  const snapshot = database
    .prepare("SELECT record FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?")
    .get(head.id)!;
  expect(
    JSON.parse(String(snapshot.record)).work.map(({ id, requestId }: typeof head) => [
      id,
      requestId,
    ]),
  ).toEqual([
    [head.id, head.requestId],
    [other.id, other.requestId],
  ]);
  const host = { dataDir: f.data, runtimeBootId: fields.runtimeBootId };
  for (const match of [undefined, { requestId: head.id }])
    expect(
      readAntigravityUpgradeBlockers(
        host,
        active.binding,
        { receiptDeviceId: fault === "other device" ? "other-device" : deviceId },
        match,
      ).blockers.length,
    ).toBeGreaterThan(0);
  expect(f.launches()).toBe(starts);
  expect(f.writes.slice(before)).toEqual([]);
});

it.each([
  "clean",
  "immediate mode",
  "result mode",
  "claim mode",
  "missing claim",
  "accepted queue",
  "replacement",
] as const)(
  "settles a successful serial callback only with matching evidence (%s)",
  async (fault) => {
    const { f, db, queue, receipt, permit, methods, attempts } = await preparedSharedQueue();
    const provider = f.web.antigravitySessionProvider();
    const control = provider.control.bind(provider);
    const initial = structuredClone(queue().state.work[0]);
    const { sessionId, deviceId, runtimeBootId, expectedRevision } = permit;
    expect(
      await f.web.managedControl({
        sessionId,
        deviceId,
        runtimeBootId,
        expectedRevision,
        operation: "queue-add",
        requestId: randomUUID(),
        text: "Next",
        experimentalEnabled: true,
      }),
    ).toMatchObject({ accepted: true });
    const spy = vi.spyOn(provider, "control").mockImplementation(async (...args) => {
      const reply = await control(...args);
      if (args[0].requestId !== permit.requestId) return reply;
      if (fault === "immediate mode") return { ...(reply as object), executionMode: "devin-print" };
      if (fault === "accepted queue")
        return { ...(reply as object), status: "queued", queuedSubmission: { id: permit.itemId } };
      if (fault === "result mode" || fault === "claim mode") {
        const column = fault === "result mode" ? "result" : "evidence";
        expect(
          db
            .prepare(
              `UPDATE managed_commands SET ${column}=json_set(${column},'$.executionMode','devin-print') WHERE request_id=?`,
            )
            .run(permit.requestId).changes,
        ).toBe(1);
      } else if (fault === "missing claim") {
        db.exec("DROP TRIGGER IF EXISTS managed_commands_submitted_intent_snapshot_delete");
        expect(
          db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(permit.requestId)
            .changes,
        ).toBe(1);
      } else if (fault === "replacement") {
        const { key, state } = queue();
        state.work[0].input = "Replacement";
        seedQueueLedger(
          f.data,
          "UPDATE claude_host_states SET record=? WHERE session_id=?",
          JSON.stringify(state),
          key,
        );
      }
      return reply;
    });
    const before = f.launches();
    const reply = await permit.submit();
    spy.mockRestore();
    const state = queue().state;
    expect(reply).toMatchObject(
      fault === "clean" ? { accepted: true } : { accepted: false, controlOutcome: "unknown" },
    );
    expect(state.work[0]).toMatchObject({
      requestId: initial.requestId,
      status: fault === "clean" ? "succeeded" : fault === "replacement" ? "dispatched" : "unknown",
      input: fault === "clean" ? "" : fault === "replacement" ? "Replacement" : initial.input,
    });
    expect(state.settledRequests.includes(initial.originRequestId)).toBe(fault === "clean");
    expect(receipt()?.phase).toBe(fault === "missing claim" ? undefined : "resolved");
    await f.finishTurn(permit.sessionId);
    expect(!!(await attempts())?.next).toBe(fault === "clean");
    expect(methods()).toEqual(["session/prompt"]);
    expect(f.launches()).toBe(before);
  },
);

it.each(
  (["send", "queue-add"] as const).flatMap((operation) =>
    (["item id", "dispatch id", "origin id", "held permit", "clean"] as const).map((fault) => ({
      operation,
      fault,
    })),
  ),
)(
  "keeps $operation at the original head across scheduling passes ($fault)",
  async ({ operation, fault }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("Expected a fixture binding");
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    const enqueue = async (kind: string, text: string) => {
      const live = await f.live(sessionId);
      return f.web.managedControl({
        operation: kind,
        sessionId,
        deviceId,
        requestId: randomUUID(),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text,
        ...(kind === "send" && { allowQueue: true }),
      });
    };
    const first = await enqueue(operation, "First");
    const second = await enqueue(
      operation === "send" || fault !== "origin id" ? "send" : "queue-add",
      "Second",
    );
    const head = first.queuedSubmission as {
      id: string;
      requestId: string;
      clientUserMessageId: string;
    };
    const other = second.queuedSubmission as typeof head;
    await f.finishTurn(sessionId);
    const query = () =>
      db
        .prepare(
          "SELECT record FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?",
        )
        .get(head.id)!;
    const initial = JSON.parse(String(query().record)).work;
    const corrupt = () => {
      expect(
        db
          .prepare(
            "UPDATE managed_commands SET result=json_set(result,'$.queuedSubmission.requestId',?) WHERE request_id=?",
          )
          .run(
            fault === "item id"
              ? head.id
              : fault === "origin id"
                ? head.clientUserMessageId
                : head.requestId,
            other.clientUserMessageId,
          ).changes,
      ).toBe(1);
    };
    if (fault !== "clean" && fault !== "held permit") corrupt();
    const originResult = (id: string) =>
      db.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id)?.result;
    const starts = f.launches();
    const offset = f.writes.length;
    const attempts: string[] = [];
    const replies: Record<string, unknown>[] = [];
    let scans = 0;
    const scheduler = new ClaudeHostScheduler(async (value) => {
      if (value.operation === "schedule-list") {
        scans++;
        return { sessions: await f.web.serialScheduleList() };
      }
      if (value.operation === "schedule-dispatch") {
        attempts.push(String(value.requestId));
        if (fault === "held permit" && attempts.length === 1) corrupt();
        const result = await f.web.serialSchedule(value);
        replies.push(result);
        return result;
      }
      return f.web.serialSchedule(value);
    }, true);
    const unregister = scheduler.register({
      owns: () => true,
      authorize: async () => ({ restrictNativePolicy: false }),
      reserve: () => true,
      release: () => {},
      settled: async () => {},
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const firstReceipt = originResult(head.clientUserMessageId);
    try {
      await scheduler.tick();
      clock.mockReturnValue(now + 7_500);
      await scheduler.tick();
    } finally {
      clock.mockRestore();
      unregister();
    }
    expect(scans).toBe(2);
    const frames = f.writes.slice(offset);
    if (fault === "clean") {
      expect(attempts).toEqual([head.requestId]);
      expect(frames).toMatchObject([
        {
          method: "session/prompt",
          params: {
            prompt: [{ type: "text", text: "First" }],
          },
        },
      ]);
      await f.finishTurn(sessionId);
    } else {
      expect.soft(attempts).toEqual(fault === "held permit" ? [head.requestId] : []);
      expect.soft(frames).toEqual([]);
      expect
        .soft((await f.web.serialScheduleList()).find((row) => row.sessionId === sessionId)?.next)
        .toBeNull();
      const work = JSON.parse(String(query().record)).work;
      expect
        .soft(
          work.map(({ id, requestId, input }: typeof head & { input: string }) => ({
            id,
            requestId,
            input,
          })),
        )
        .toEqual(
          initial.map(({ id, requestId, input }: typeof head & { input: string }) => ({
            id,
            requestId,
            input,
          })),
        );
      if (fault === "held permit")
        expect.soft(replies).toMatchObject([
          {
            accepted: false,
            controlOutcome: "unknown",
            schedulePaused: true,
          },
        ]);
      for (const match of [undefined, { requestId: other.clientUserMessageId }]) {
        const diagnostics = readAntigravityUpgradeBlockers(
          {
            dataDir: f.data,
            runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
          },
          binding.binding,
          { receiptDeviceId: deviceId },
          match,
        );
        expect.soft(diagnostics.blockers.length).toBeGreaterThan(0);
      }
    }
    expect(originResult(head.clientUserMessageId)).toBe(firstReceipt);
    expect(f.launches()).toBe(starts);
  },
);

it.each(["edited and retried", "withdrawn and reopened", "refused before registration"] as const)(
  "keeps personal enqueue receipts local after the queue item is %s",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const active = f.binding(sessionId);
    if (active.status !== "active") throw new Error("Expected a fixture binding");
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    const read = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
    const origin = randomUUID();
    const control = async (value: Record<string, unknown>) => {
      const live = await f.live(sessionId);
      return f.web.managedControl({
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...value,
      });
    };
    expect(
      await control({ operation: "send", allowQueue: true, requestId: origin, text: "Original" }),
    ).toMatchObject({ status: "queued", queuedSubmission: { id: origin } });
    const saved = read(origin);
    await f.finishTurn(sessionId);
    const writes = f.writes.length;
    const initial = (await f.web.serialScheduleList()).find(
      (row) => row.sessionId === sessionId,
    )?.next;
    expect(initial).toMatchObject({ itemId: origin });
    if (scenario === "withdrawn and reopened") {
      expect(
        await control({ operation: "queue-delete", queuedSubmissionId: origin }),
      ).toMatchObject({ accepted: true });
      await f.web.closeAsync();
      f.confirmExit();
      const next = f.restartHost();
      onTestFinished(() => next.closeAsync());
      const host = {
        dataDir: f.data,
        runtimeBootId: next.antigravitySessionProvider().host.runtimeBootId,
      };
      expect(
        readAntigravityUpgradeBlockers(host, active.binding, { receiptDeviceId: deviceId })
          .blockers,
      ).toEqual([]);
      expect(await next.serialScheduleList()).toEqual([]);
      expect(f.writes.slice(writes).filter(({ method }) => method === "session/prompt")).toEqual(
        [],
      );
      expectOnlyQueueTailAdvanced(saved, read(origin));
      return;
    }
    const edit = await control({
      operation: "queue-update",
      queuedSubmissionId: origin,
      text: "Edited",
    });
    expect(edit).toMatchObject({ accepted: true });
    const dispatch = async () => {
      const row = (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId);
      if (!row?.next) throw new Error("Expected a candidate");
      const { itemId, requestId } = row.next;
      const fields = {
        sessionId,
        itemId,
        requestId,
        deviceId,
        runtimeBootId: row.runtimeBootId,
        expectedRevision: row.revision,
      };
      const permit = await f.web.serialSchedule({ operation: "schedule-prepare", ...fields });
      return {
        requestId,
        reply: await f.web.serialSchedule({
          operation: "schedule-dispatch",
          ...fields,
          permitId: permit.permitId,
          restrictNativePolicy: false,
        }),
      };
    };
    const refuse =
      scenario === "refused before registration"
        ? vi
            .spyOn(f.web.antigravitySessionProvider(), "control")
            .mockImplementationOnce(knownUnwrittenBeforeRegistration)
        : vi
            .spyOn(AntigravityManagedRunner.prototype, "send")
            .mockRejectedValueOnce(new AcpUndispatchedError("operation-busy"));
    const refused = await dispatch();
    refuse.mockRestore();
    expect(refused.requestId).toBe(initial?.requestId);
    expect(refused.reply).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(f.writes).toHaveLength(writes);
    const firstReceipt = read(refused.requestId);
    expect(firstReceipt).toMatchObject({ phase: "resolved" });
    const sent = await dispatch();
    expect(sent.requestId).not.toBe(refused.requestId);
    expect(sent.reply).toMatchObject({ accepted: true });
    expect(f.writes.slice(writes)).toMatchObject([
      { method: "session/prompt", params: { prompt: [{ type: "text", text: "Edited" }] } },
    ]);
    expect(read(refused.requestId)).toEqual(firstReceipt);
    expectOnlyQueueTailAdvanced(saved, read(origin), sent.requestId);
    await f.finishTurn(sessionId);
  },
);

it("delivers a personal queued send exactly once across scheduler retry passes", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const live = await f.live(sessionId);
  const origin = randomUUID();
  const queued = await f.web.managedControl({
    operation: "send",
    allowQueue: true,
    text: "Scheduled",
    sessionId,
    requestId: origin,
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
  });
  expect(queued).toMatchObject({
    accepted: true,
    status: "queued",
    queuedSubmission: { id: origin },
  });
  const admission = queued.queuedSubmission as { id: string; requestId: string };
  await f.finishTurn(sessionId);
  const requests: unknown[] = [];
  let scans = 0;
  const starts = f.launches();
  const offset = f.writes.length;
  const scheduler = new ClaudeHostScheduler(async (value) => {
    if (value.operation === "schedule-list") {
      scans++;
      return { sessions: await f.web.serialScheduleList() };
    }
    if (value.operation === "schedule-dispatch") requests.push(value.requestId);
    return f.web.serialSchedule(value);
  }, true);
  const unregister = scheduler.register({
    owns: () => true,
    authorize: async () => ({ restrictNativePolicy: false }),
    reserve: () => true,
    release: () => {},
    settled: async () => {},
  });
  const time = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  try {
    await scheduler.tick();
    expect(requests).toEqual([admission.requestId]);
    await f.finishTurn(sessionId);
    clock.mockReturnValue(time + 7_500);
    await scheduler.tick();
    expect(scans).toBe(2);
    expect(requests).toEqual([admission.requestId]);
    expect(f.writes.slice(offset)).toMatchObject([
      { method: "session/prompt", params: { prompt: [{ type: "text", text: "Scheduled" }] } },
    ]);
    expect(f.launches()).toBe(starts);
  } finally {
    clock.mockRestore();
    unregister();
  }
});

const conflictingQueueReceipts = [
  ["accepted queue item", { queuedSubmission: { status: "pending" } }],
  ["queued status", { status: "queued" }],
  ["unknown status", { status: "unknown" }],
  ["old accepted outcome", { outcome: "accepted" }],
  ["old completed outcome", { outcome: "completed" }],
  ["other device", { deviceId: "different-device" }],
  ["other operation", { operation: "queue-add" }],
  ["other revision", { expectedRevision: -1 }],
  ["other workspace", { workspaceId: "different-workspace" }],
  ["other execution mode", { executionMode: "devin-print" }],
  [
    "terminal recorded in the result",
    { agyPromptTerminal: { rpcId: "1", outcome: "completed", at: 1 } },
  ],
  ["first prompt recorded in the result", { agyFirstPromptWritten: true }],
] as const;

it.each(
  (["send", "queue-add"] as const).flatMap((operation) =>
    (
      [
        "withdrawn",
        "completed",
        "wrong turn",
        "withdraw after early refusal",
        "withdraw after runner refusal",
        "withdraw with contradictory original",
        "withdraw with wrong attempt",
        "withdraw with wrong reverse origin",
      ] as const
    ).map((terminal) => ({
      operation,
      terminal,
    })),
  ),
)("checks $operation attachment custody after $terminal", async ({ operation, terminal }) => {
  const f = fixture(false, false, undefined, false, undefined, true);
  const { sessionId } = await f.create();
  const active = f.binding(sessionId);
  if (active.status !== "active") throw new Error("Expected a fixture binding");
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const store = new AttachmentStore(path.join(f.data, "attachments"));
  async function* image() {
    yield Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=",
      "base64",
    );
  }
  const upload = await store.upload(
    image(),
    { deviceId, sessionId },
    "test.png",
    "image/png",
    () => {},
  );
  const requestId = randomUUID();
  const input = await store.inputForAgent(
    deviceId,
    sessionId,
    [upload.id],
    "With attachment",
    "acp",
    requestId,
  );
  const control = async (request: Record<string, unknown>) => {
    const live = await f.live(sessionId);
    return f.web.managedControl({
      sessionId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      requestId: randomUUID(),
      ...request,
    });
  };
  const queued = await control({
    operation,
    requestId,
    input,
    ...(operation === "send" && { allowQueue: true }),
  });
  expect(queued).toMatchObject({ accepted: true });
  const item = queued.queuedSubmission as { id: string; requestId: string };
  const receipt = () =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId)!;
  const original = receipt().result;
  await f.finishTurn(sessionId);
  const starts = f.launches();
  const sent = f.writes.length;
  const rotated = terminal.startsWith("withdraw ");
  const withdrew = rotated || terminal === "withdrawn";
  const firstAttempt = item.requestId;
  if (rotated) {
    const row = (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId)!;
    const fields = {
      sessionId,
      requestId: firstAttempt,
      itemId: item.id,
      deviceId,
      runtimeBootId: row.runtimeBootId,
      expectedRevision: row.revision,
    };
    const permit = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
    const refusal =
      terminal === "withdraw after early refusal"
        ? vi
            .spyOn(f.web.antigravitySessionProvider(), "control")
            .mockImplementationOnce(knownUnwrittenBeforeRegistration)
        : vi
            .spyOn(AntigravityManagedRunner.prototype, "send")
            .mockRejectedValueOnce(new AcpUndispatchedError("operation-busy"));
    try {
      expect(
        await f.web.serialSchedule({
          ...fields,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
          restrictNativePolicy: false,
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    } finally {
      refusal.mockRestore();
    }
    expect(f.writes.slice(sent)).toEqual([]);
    const next = (await f.web.serialScheduleList()).find(
      (entry) => entry.sessionId === sessionId,
    )?.next;
    expect(next).toMatchObject({ itemId: item.id });
    expect(next?.requestId).not.toBe(firstAttempt);
    item.requestId = next!.requestId;
  }
  if (withdrew) {
    expect(await control({ operation: "queue-delete", queuedSubmissionId: item.id })).toMatchObject(
      { accepted: true },
    );
  } else {
    const row = (await f.web.serialScheduleList()).find((row) => row.sessionId === sessionId)!;
    const fields = {
      sessionId,
      requestId: item.requestId,
      itemId: item.id,
      deviceId,
      runtimeBootId: row.runtimeBootId,
      expectedRevision: row.revision,
    };
    expect(row.next).toMatchObject({ requestId: item.requestId });
    const permit = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
    const dispatch = await f.web.serialSchedule({
      ...fields,
      operation: "schedule-dispatch",
      permitId: permit.permitId,
      restrictNativePolicy: false,
    });
    expect(dispatch).toMatchObject({ accepted: true });
    await f.finishTurn(sessionId);
  }
  expect(f.writes.slice(sent).map(({ method }) => method)).toEqual(
    withdrew ? [] : ["session/prompt"],
  );
  const marker = JSON.parse(String(receipt().evidence)).queuedSubmission;
  expect(marker).toMatchObject({
    id: item.id,
    requestId: item.requestId,
    status: withdrew ? "cancelled" : "completed",
  });
  if (withdrew) {
    const deletion = db
      .prepare("SELECT evidence FROM managed_commands WHERE request_id=? AND phase='resolved'")
      .get(marker.withdrawalRequestId);
    expect(JSON.parse(String(deletion?.evidence)).queuedWithdrawal).toEqual({
      originRequestId: requestId,
      itemId: item.id,
      initialRequestId: firstAttempt,
      attemptRequestId: item.requestId,
    });
  }
  if (terminal === "wrong turn") {
    expect(
      seedQueueLedger(
        f.data,
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.queuedSubmission.turnId','0') WHERE request_id=?",
        requestId,
      ).changes,
    ).toBe(1);
  }
  if (terminal === "withdraw with contradictory original")
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyFirstPromptWritten',json('true')) WHERE request_id=?",
        )
        .run(firstAttempt).changes,
    ).toBe(1);
  if (terminal === "withdraw with wrong attempt")
    expect(
      seedQueueLedger(
        f.data,
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.queuedSubmission.requestId',?) WHERE request_id=?",
        randomUUID(),
        requestId,
      ).changes,
    ).toBe(1);
  if (terminal === "withdraw with wrong reverse origin")
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.queuedWithdrawal.originRequestId',?) WHERE request_id=?",
        )
        .run(randomUUID(), marker.withdrawalRequestId).changes,
    ).toBe(1);
  const position = f.writes.length;
  const outcome = await sendSharedFixture(f.web, sessionId);
  const unsafe =
    terminal === "wrong turn" ||
    terminal === "withdraw with contradictory original" ||
    terminal === "withdraw with wrong attempt" ||
    terminal === "withdraw with wrong reverse origin";
  expect(outcome.accepted).toBe(!unsafe);
  expect(f.writes.slice(position).map(({ method }) => method)).toEqual(
    unsafe ? [] : ["session/prompt"],
  );
  expect(receipt().result).toBe(original);
  expect(f.launches()).toBe(starts);
  if (!unsafe) await f.finishTurn(sessionId);
});

it.each(conflictingQueueReceipts)(
  "keeps the original queued attempt with a %s receipt",
  async (_label, contradiction) => {
    const { f, queue, receipt, permit, methods, attempts } = await preparedSharedQueue();
    const { sessionId, requestId, deviceId, runtimeBootId, expectedRevision } = permit;
    const previous = structuredClone(queue().state.work[0]);
    const request = {
      operation: "send",
      sessionId,
      requestId,
      deviceId,
      runtimeBootId,
      expectedRevision,
      experimentalEnabled: true,
      text: previous.input,
    };
    expect(
      persistScheduledClaimFixture(
        f.data,
        requestId,
        sessionId,
        scheduledRequestFingerprint(stableJson(request)),
        deviceId,
        {
          operation: "send",
          runtimeBootId,
          workspaceId,
          expectedRevision,
          executionMode: "antigravity-acp-managed",
        },
      ),
    ).toBeNull();
    finishManagedCommand(f.data, requestId, {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "session-busy",
      sessionId,
      requestId,
      runtimeBootId,
      ...contradiction,
    });
    const before = receipt();
    expect(await permit.submit()).toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect(queue().state.work[0]).toEqual({ ...previous, status: "unknown" });
    expect(await attempts()).toMatchObject({ paused: true, next: null });
    expect(receipt()).toEqual(before);
    expect(methods()).toEqual([]);
  },
);

it.each(["hot", "cold", "history"] as const)(
  "retains completion-observed refusal evidence through an independent %s action",
  async (route) => {
    const { f, db, queue, receipt, permit, methods, attempts, control } =
      await preparedSharedQueue();
    const { sessionId, requestId, deviceId, runtimeBootId, expectedRevision } = permit;
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("Expected a bound fixture");
    const origin = structuredClone(queue().state.work[0]);
    const request = {
      operation: "send",
      sessionId,
      requestId,
      deviceId,
      runtimeBootId,
      expectedRevision,
      experimentalEnabled: true,
      text: origin.input,
    };
    const evidence = {
      operation: "send",
      workspaceId,
      runtimeBootId,
      expectedRevision,
      executionMode: "antigravity-acp-managed",
    };
    expect(
      persistScheduledClaimFixture(
        f.data,
        requestId,
        sessionId,
        scheduledRequestFingerprint(stableJson(request)),
        deviceId,
        evidence,
      ),
    ).toBeNull();
    finishManagedCommand(f.data, requestId, {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "session-busy",
      sessionId,
      requestId,
      runtimeBootId,
      completionObserved: true,
    });
    const saved = receipt();
    const launches = f.launches();
    expect
      .soft(await permit.submit())
      .toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect.soft(queue().state.work[0]).toEqual({ ...origin, status: "unknown" });
    expect.soft(await attempts()).toMatchObject({ paused: true, next: null });
    await expect.soft(control("queue-resume")).rejects.toThrow("control-outcome-unconfirmed");
    const source = db
      .prepare(`SELECT json_extract(evidence,'$.cliDatabaseIdentity') AS source
      FROM managed_commands WHERE json_extract(evidence,'$.agyCreateSessionId')=?`)
      .get(sessionId)?.source;
    if (typeof source !== "string") throw new Error("Expected the original physical identity");
    const host = { dataDir: f.data, runtimeBootId };
    expect.soft(antigravityResumeBlocker(host, binding.binding, source)).toMatchObject({
      reason: "old-outcome-unconfirmed",
    });
    const scope = { receiptDeviceId: deviceId };
    const summary = readAntigravityUpgradeBlockers(host, binding.binding, scope);
    // This fixture bypassed provider registration. Its modern queue admission must
    // also show an incomplete chain; diagnosis for the exact D still returns D alone.
    expect.soft(summary.blockers).toHaveLength(2);
    expect.soft(summary.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          receiptRequestId: origin.originRequestId,
          operation: "control",
        }),
        expect.objectContaining({
          receiptRequestId: requestId,
          acceptance: "possibly-dispatched",
        }),
      ]),
    );
    expect
      .soft(readAntigravityUpgradeBlockers(host, binding.binding, scope, { requestId }))
      .toMatchObject({
        blockers: [{ receiptRequestId: requestId, acceptance: "possibly-dispatched" }],
      });
    if (route !== "hot") expect(f.confirmExit()).toBe(true);
    if (route === "history") {
      const result = await f.readers.events({ sessionId, limit: 10 }).then(
        () => "accepted",
        (error: Error) => error.message,
      );
      expect.soft(result).toBe("control-outcome-unconfirmed");
    } else {
      const reply = await sendSharedFixture(f.web, sessionId);
      expect.soft(reply).toMatchObject({ accepted: false, reason: "control-outcome-unconfirmed" });
      if (reply.accepted) await f.finishTurn(sessionId);
    }
    expect.soft(f.launches()).toBe(launches);
    expect.soft(methods()).toEqual([]);
    expect(receipt()).toEqual(saved);
  },
);

it("settles a successful shared prompt terminal into its receipt and ledger state", async () => {
  const f = fixture();
  const createId = randomUUID();
  const { sessionId } = await f.create(createId);
  const read = (id: string) => {
    const db = openManagedLedger(f.data)!;
    try {
      const row = db
        .prepare("SELECT evidence,result FROM managed_commands WHERE request_id=?")
        .get(id)!;
      return {
        evidence: JSON.parse(row.evidence as string),
        result: JSON.parse(row.result as string),
      };
    } finally {
      db.close();
    }
  };
  const createReceipt = read(createId).result;
  expect(read(createId).evidence.agyPromptTerminal).toBeUndefined();
  await f.finishTurn(sessionId);
  expect(read(createId)).toMatchObject({
    evidence: { agyPromptTerminal: { outcome: "completed", rpcId: expect.any(String) } },
    result: createReceipt,
  });
  const live = await f.live(sessionId);
  const request = {
    operation: "send",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "Synthetic second turn",
  };
  const provider = f.web.antigravitySessionProvider();
  const accepted = await provider.control(request);
  expect(accepted).toMatchObject({ accepted: true, completed: false });
  const sendReceipt = read(request.requestId).result;
  expect(read(request.requestId).evidence.agyPromptTerminal).toBeUndefined();
  await f.finishTurn(sessionId);
  expect(read(request.requestId)).toMatchObject({
    evidence: { agyPromptTerminal: { outcome: "completed", rpcId: expect.any(String) } },
    result: {
      ...sendReceipt,
      accepted: true,
      completed: true,
      completionObserved: true,
      controlOutcome: "accepted",
    },
  });
  expect(readControlReceipt(f.data, { requestId: request.requestId, deviceId })).toMatchObject({
    status: "accepted",
    completionObserved: true,
    ack: { accepted: true, completed: true, completionObserved: true },
  });
});

it.each(["late-audit-first", "reconcile-first"] as const)(
  "keeps a dispatched AGY command withheld through a real late terminal and %s interleave",
  async (order) => {
    const f = fixture();
    const created = await f.create();
    await f.finishTurn(created.sessionId);
    const live = await f.live(created.sessionId);
    const requestId = randomUUID();
    const request = {
      operation: "send" as const,
      sessionId: created.sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "late terminal production-chain turn",
    };
    const hold = f.holdNextPrompt();
    const control = f.web.managedControl(request);
    await hold.started;

    const registry = new LeadRegistry(f.data, `late-terminal-${order}`);
    const lead = registry.create({
      sessionId: `late-terminal-lead-${order}`,
      deviceId,
      createdAt: "2026-12-30T00:00:00.000Z",
      paused: false,
      reason: null,
      scope: defaultLeadScope([workspaceId]),
    });
    const worker = {
      id: `late-terminal-worker-${order}`,
      name: "AGY late terminal",
      sessionId: created.sessionId,
      agent: "antigravity" as const,
      workspaceId,
      policyId: null,
      title: null,
      reportedTurns: [],
      lastReport: null,
      createdAt: "2026-12-30T00:00:00.000Z",
    };
    registry.registerWorkers(lead.sessionId, () => [worker], null);
    const dispatchLedger = new WorkerDispatchLedger(registry);
    const task = { requestId, operation: "send" as const, text: request.text };
    dispatchLedger.registerTask(lead, worker, task, undefined, task.text.length, undefined)!();
    dispatchLedger.initial(task, { controlOutcome: "unknown" }, undefined);
    onTestFinished(() => dispatchLedger.close());

    const observations: D4ReceiptObservation[] = [];
    const restoreReceiptObserver = installD4ReceiptObserver((observation) =>
      observations.push(observation),
    );
    onTestFinished(restoreReceiptObserver);

    // The transport stays open only to deliver the already-dispatched terminal
    // after the persisted lease is retired. This is the trusted death simulation
    // used to preserve the real provider callback path without a synthetic spy.
    expect(f.retireSlotLease()).toBeUndefined();
    f.dropSharedOwner();
    const restarted = f.restartProcess();
    onTestFinished(async () => {
      await restarted.web.closeAsync();
      restarted.readers.close();
      restarted.commands.close();
    });
    expect(restarted.web.antigravitySessionProvider().host.runtimeBootId).not.toBe(
      live.runtimeBootId,
    );

    if (order === "reconcile-first") {
      // This constructor invokes the production reconcileWorkerUnknownStates path
      // before the real terminal event arrives.
      const beforeLate = new WorkerDispatchLedger(registry);
      beforeLate.close();
    }
    await hold.release();
    await f.finishTurn(created.sessionId);
    await control;
    if (order === "late-audit-first") {
      // The second construction runs reconcile after the production late audit.
      const afterLate = new WorkerDispatchLedger(registry);
      afterLate.close();
    }

    const database = new DatabaseSync(f.ledgerFile, { readOnly: true });
    try {
      const row = database
        .prepare(
          `SELECT phase,result,ledger_row_state,preservation_state,settlement_state,evidence
             FROM managed_commands WHERE request_id=?`,
        )
        .get(requestId) as Record<string, unknown>;
      expect(row).toMatchObject({
        phase: "dispatched",
        ledger_row_state: "dispatched",
        preservation_state: "unknown-fenced",
        settlement_state: "withheld",
      });
      expect(JSON.parse(String(row.result))).toMatchObject({
        accepted: false,
        completed: false,
        completionObserved: false,
        controlOutcome: "unknown",
        reason: "owner-death-late-terminal",
      });
      expect(JSON.parse(String(row.evidence))).toMatchObject({
        agyLateTerminalObserved: true,
        agyLateTerminal: { outcome: "completed" },
      });
    } finally {
      database.close();
    }
    const lateObservation = observations.find(
      (observation) => observation.requestId === requestId && observation.status === "audit-only",
    );
    expect(lateObservation).toMatchObject({
      source: "prompt-terminal",
      requestId,
      runtimeBootId: live.runtimeBootId,
    });
  },
);

it.each([
  "single cold",
  "first cold",
  "second cold",
  "second warm",
  "first after warm read",
] as const)("keeps healthy shared history equivalent to main (%s)", async (scenario) => {
  const f = fixture();
  const first = await f.create();
  expect(first.accepted).toBe(true);
  const a = String(first.sessionId);
  await f.finishTurn(a);
  const b = scenario === "single cold" ? a : String((await f.create()).sessionId);
  if (b !== a) await f.finishTurn(b);
  const target = scenario.startsWith("second") ? b : a;
  if (scenario === "first after warm read")
    await f.readers.events({ sessionId: target, limit: 10 });
  const cold = scenario !== "second warm";
  if (cold) expect(f.confirmExit()).toBe(true);
  const start = f.writes.length;
  const launches = f.launches();
  await expect(f.readers.events({ sessionId: target, limit: 10 })).resolves.toMatchObject({
    events: expect.arrayContaining([expect.objectContaining({ kind: "agent-message" })]),
  });
  expect(f.launches() - launches).toBe(0);
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual(
    cold ? [] : ["session/close", "session/load", "session/close", "session/resume"],
  );
});

it.each([
  "cold dispatch",
  "warm dispatch",
  "withdrawn during admission",
  "withdrawn before spawn",
  "withdrawn before initialize",
  "close after first",
  "append after first",
  "replace after first",
  "unlocated history",
  "unlocated settings",
  "unlocated dispatch",
  "unlocated after replacement",
  "other pending task",
] as const)(
  "checks proof and current authorization independently on a shared slot (%s)",
  async (scenario) => {
    const f = fixture();
    const native = randomUUID();
    const sessionId = f.store.sessions.id("antigravity", native);
    f.reuseNextNativeId(native);
    const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
    const unlocated = scenario.startsWith("unlocated");
    if (unlocated) {
      writer.mockImplementation(async () =>
        f.binding(sessionId).status === "active" ? "session-open-elsewhere" : null,
      );
    } else {
      const send = AntigravityManagedRunner.prototype.send;
      vi.spyOn(AntigravityManagedRunner.prototype, "send").mockImplementationOnce(function (
        ...args
      ) {
        f.appendTrajectory(native);
        return send.apply(this, args);
      });
    }
    expect(await f.create()).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(f.writes.map(({ method }) => method)).not.toContain("session/prompt");
    expect(f.binding(sessionId).status).toBe("active");
    writer.mockResolvedValue(null);
    await f.web.closeAsync();
    f.confirmExit();
    const web = f.restartHost();
    onTestFinished(() => web.closeAsync());
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    const worker = await assignedWorker(f, sessionId, phase, undefined, undefined, web);
    const lead = "fixture-lead";
    worker.service.setWorkerRole(lead, sessionId, {
      label: "Synthetic",
      description: "Fixture role",
    });
    let peer: string | undefined;
    if (scenario === "warm dispatch") {
      const created = await web.sessionProviderCreate("antigravity", {
        operation: "antigravity-create",
        requestId: randomUUID(),
        deviceId,
        workspaceId,
        prompt: "Neighbor",
      });
      expect(created.accepted).toBe(true);
      peer = String(created.sessionId);
    }
    if (scenario === "withdrawn during admission") {
      writer.mockImplementation(async () => {
        if (
          phase.getStore() === "control" &&
          worker.service.registry.observeLead(lead)?.lanes.length
        )
          worker.service.removeWorker(lead, sessionId);
        return null;
      });
    }
    const leases = () => {
      const db = openManagedLedger(f.data)!;
      try {
        return db.prepare("SELECT * FROM managed_shared_slot_leases").all();
      } finally {
        db.close();
      }
    };
    const initialLeases = leases();
    if (scenario === "withdrawn before spawn")
      f.duringSpawn(() => worker.service.removeWorker(lead, sessionId));
    if (scenario === "withdrawn before initialize") {
      const initialize = AntigravityAcp.prototype.initialize;
      const launches = f.launches();
      const frames = f.writes.length;
      vi.spyOn(AntigravityAcp.prototype, "initialize").mockImplementationOnce(function (...args) {
        expect(f.launches() - launches).toBe(1);
        expect(f.writes.slice(frames)).toEqual([]);
        worker.service.removeWorker(lead, sessionId);
        return initialize.apply(this, args);
      });
    }
    if (scenario === "other pending task") {
      const lane = worker.service.status(lead).lanes[0]!;
      worker.service.registry.rememberWorkerTask(lead, lane.id, randomUUID());
    }
    if (scenario === "unlocated after replacement") f.replaceTrajectory(native);
    if (scenario.endsWith("after first")) {
      expect(await worker.send()).toMatchObject({ accepted: true });
      await f.finishTurn(sessionId);
      if (scenario.startsWith("close")) expect(f.confirmExit()).toBe(true);
      else if (scenario.startsWith("append")) f.appendTrajectory(native);
      else f.replaceTrajectory(native);
    }
    const start = f.writes.length;
    const launches = f.launches();
    if (scenario === "unlocated history") {
      await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
        "control-outcome-unconfirmed",
      );
    } else if (scenario === "unlocated settings") {
      expect(
        await web.sessionProviderSettingsState({ operation: "settings-state", sessionId }),
      ).toMatchObject({ available: false, reason: "control-outcome-unconfirmed" });
    } else {
      const reply = await worker.send();
      const refused =
        unlocated ||
        [
          "withdrawn during admission",
          "withdrawn before spawn",
          "withdrawn before initialize",
          "replace after first",
          "other pending task",
        ].includes(scenario);
      if (!refused) {
        expect(reply).toMatchObject({ accepted: true });
        expect(
          f.writes.slice(start).filter(({ method }) => method === "session/prompt"),
        ).toHaveLength(1);
        await f.finishTurn(sessionId);
      } else {
        expect(reply).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        if (scenario.startsWith("withdrawn")) {
          expect(reply.reason).toBe("worker-not-assigned");
          if (scenario !== "withdrawn before initialize") expect(leases()).toEqual(initialLeases);
        }
      }
    }
    if (
      unlocated ||
      [
        "withdrawn during admission",
        "withdrawn before spawn",
        "replace after first",
        "other pending task",
      ].includes(scenario)
    ) {
      expect(f.launches()).toBe(launches);
      expect(f.writes.slice(start)).toEqual([]);
    }
    if (scenario === "withdrawn before initialize") {
      expect(f.launches() - launches).toBe(1);
      expect(f.writes.slice(start)).toEqual([]);
      expect(f.confirmExit()).toBe(true);
      expect(leases()).toMatchObject([{ state: "retired" }]);
    }
    if (peer) await f.finishTurn(peer);
  },
);

function sharedSlotRows(f: ReturnType<typeof fixture>) {
  const db = openManagedLedger(f.data)!;
  try {
    return {
      leases: db.prepare("SELECT * FROM managed_shared_slot_leases").all(),
      repairs: db.prepare("SELECT * FROM managed_antigravity_repairs_v1 ORDER BY id").all(),
    };
  } finally {
    db.close();
  }
}

async function sendSharedFixture(web: WebReadRequests, sessionId: string) {
  const live = await web.request({ operation: "live", sessionId, experimentalEnabled: true });
  return web.managedControl({
    operation: "send",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "Independent synthetic turn",
  });
}

function seedReleasedSharedQueue(
  data: string,
  sessionId: string,
  {
    source = "ordinary",
    owner = deviceId,
  }: {
    source?: "ordinary" | "edited" | "edited-twice";
    owner?: string;
  } = {},
) {
  const previous = new DatabaseSync(":memory:");
  const database = new DatabaseSync(path.join(data, "codex-managed", "executions.sqlite"));
  try {
    previous.exec(
      readFileSync(new URL(`./fixtures/agy-v0405-queue/${source}.sql`, import.meta.url), "utf8"),
    );
    const state = JSON.parse(
      String(previous.prepare("SELECT record FROM claude_host_states").get()?.record),
    ) as ClaudeHostState;
    // Retarget only the sample's binding coordinates to this live test session.
    // Its receipt format, old request and attempt IDs, text, and time stay intact.
    const [item] = state.work;
    const origin = item?.originRequestId;
    if (!item || !origin) throw new Error("Expected the original archived draft");
    const rows = previous.prepare("SELECT * FROM managed_commands ORDER BY rowid").all();
    for (const row of rows) expect(row.device_id).toBe(item.deviceId);
    item.deviceId = owner;
    item.originDeviceId = owner;
    if (item.editedByDeviceId) item.editedByDeviceId = owner;
    const key = antigravityQueueEvidenceKey({ sessionId, workspaceId });
    database.exec("BEGIN IMMEDIATE");
    database.exec(
      "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
    );
    database.exec(activationWorkTable);
    database.prepare("INSERT INTO claude_host_states VALUES(?,?)").run(key, JSON.stringify(state));
    const activationRows = previous
      .prepare("SELECT item FROM provider_activation_work WHERE kind='queue'")
      .all();
    const activate = database.prepare("INSERT INTO provider_activation_work VALUES('queue',?,?)");
    for (const activation of activationRows) activate.run(key, String(activation.item));
    const insert = database.prepare(`INSERT INTO managed_commands
      (request_id,session_id,fingerprint,phase,result,evidence,device_id,claim_version)
      VALUES(?,?,?,?,?,?,?,?)`);
    for (const row of rows) {
      insert.run(
        row.request_id!,
        sessionId,
        row.fingerprint!,
        row.phase!,
        JSON.stringify({ ...JSON.parse(String(row.result)), sessionId }),
        JSON.stringify({ ...JSON.parse(String(row.evidence)), workspaceId }),
        owner,
        row.claim_version!,
      );
    }
    database.exec("COMMIT");
    return {
      item,
      key,
      origin,
      receiptIds: rows.map(({ request_id }) => String(request_id)),
      settledReceipts: state.settledRequests.filter((id) =>
        rows.some((row) => row.request_id === id),
      ),
      readClaims: (db: DatabaseSync) =>
        rows.map(({ request_id }) =>
          db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(request_id!),
        ),
    };
  } finally {
    previous.close();
    database.close();
  }
}

async function discardThroughSharedGateway(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  queuedSubmissionId: string,
) {
  const { gateway, live, forwarded } = await sharedDiscardGateway(f, sessionId);
  const body = {
    bootId: gateway.bootId,
    sessionId,
    requestId: randomUUID(),
    operation: "queue-delete",
    expectedRevision: live.revision,
    queuedSubmissionId,
  };
  const publicInputHash = managedActionInputHash(body.operation, body);
  const firstFrame = f.writes.length;
  try {
    const initial = await gateway.localRequest("/managed/action", body);
    expect(initial).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
    expect(forwarded).toHaveBeenCalledExactlyOnceWith({
      operation: "queue-delete",
      sessionId,
      requestId: body.requestId,
      deviceId,
      expectedRevision: body.expectedRevision,
      runtimeBootId: live.runtimeBootId,
      experimentalEnabled: true,
      publicInputHash,
      queuedSubmissionId,
    });
    const receipt = () => readControlReceipt(f.data, { requestId: body.requestId, deviceId });
    const durable = receipt();
    expect(durable).toMatchObject({
      found: true,
      status: "accepted",
      operation: "queue-delete",
      publicInputHash,
      ack: initial.body,
    });
    const readQueueRecord = () => {
      const db = openManagedLedger(f.data, true)!;
      try {
        const key = antigravityQueueEvidenceKey({ sessionId, workspaceId });
        return db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(key);
      } finally {
        db.close();
      }
    };
    const afterDiscard = readQueueRecord();
    expect(await gateway.localRequest("/managed/action", body)).toMatchObject({
      status: 200,
      body: initial.body,
    });
    expect(readQueueRecord()).toEqual(afterDiscard);
    expect(receipt()).toEqual(durable);
    expect(forwarded).toHaveBeenCalledTimes(1);
    expect(f.writes).toHaveLength(firstFrame);
  } finally {
    await gateway.dispose();
  }
}

async function sharedDiscardGateway(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  beforeDelete?: () => Promise<void>,
) {
  const live = await f.live(sessionId);
  const forwarded = vi.fn(async (request: Record<string, unknown>) => {
    if (beforeDelete) await beforeDelete();
    return f.web.managedControl(request);
  });
  const gateway = new WebAccessService({
    dataDir: f.data,
    staticDir: f.data,
    verifiedExperimental: true,
    verifiedAntigravityManaged: true,
    scopeRuntime: () => ({
      boot: live.runtimeBootId,
      capabilities: [REMOTE_CAPABILITIES.access.sendQueueVersion, ACP_SEND_QUEUE_CAPABILITY],
    }),
    workspaceRequest: async () => [{ id: workspaceId, name: "Synthetic", path: f.data }],
    receiptRequest: async (receipt) => readControlReceipt(f.data, receipt),
    sessionRequest: async ({ host: { request } }) => {
      if (request.operation === "live")
        return {
          ...(await f.live(sessionId)),
          workspaceId,
          executionMode: "acp-managed",
          sendEnabled: true,
        };
      if (request.operation === "capabilities") return f.web.managedQuery(request);
      if (request.operation === "provider-validate-control")
        return validateEmbeddedControl(request.call as HostControlValidationCall);
      if (request.operation === "queue-list") return f.web.managedQueueList(request);
      if (request.operation === "queue-delete") return forwarded(request);
      throw new Error(`Unexpected archive gateway action ${request.operation}`);
    },
  });
  vi.spyOn(gateway, "catalogSession").mockResolvedValue({
    id: sessionId,
    agent: "antigravity",
    workspace_id: workspaceId,
    workspaceRegistered: true,
  });
  return { gateway, live, forwarded };
}

async function queuedReportForWithdrawal(retainAuthority = false) {
  let authority: QueuedLeadReportAuthority | undefined;
  const f = retainAuthority
    ? fixture(false, false, undefined, false, 100, false, false, () => authority)
    : fixture();
  initializeProviderWork(f.data, f.store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" });
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const leads = new LeadRegistry(f.data, live.runtimeBootId);
  leads.create({
    sessionId,
    deviceId,
    createdAt: "2026-12-07T00:00:00.000Z",
    paused: false,
    reason: null,
    scope: defaultLeadScope([workspaceId]),
  });
  authority = queuedLeadReportAuthority({
    registry: () => leads,
    enabled: () => true,
    ready: () => false,
    wake: () => {},
  });
  const origin = randomUUID();
  const reportId = randomUUID();
  const text = "One queued report with independently verified members";
  const restore = () =>
    bindWorkerReportMessage(f.data, sessionId, { type: "request", id: origin }, [reportId], text);
  const lose = () => {
    expect(
      seedQueueLedger(
        f.data,
        "DELETE FROM worker_report_messages WHERE session_id=? AND proof_id=?",
        sessionId,
        origin,
      ).changes,
    ).toBe(1);
  };
  rememberWorkerReport(f.data, sessionId, { reportId, text });
  expect(restore()).toBe(true);
  const queueLive = await f.live(sessionId);
  const added = await f.web.managedControl(
    {
      operation: "queue-add",
      sessionId,
      deviceId,
      requestId: origin,
      runtimeBootId: queueLive.runtimeBootId,
      expectedRevision: queueLive.revision,
      experimentalEnabled: true,
      text,
    },
    false,
    { report: { beforeDispatch() {} } },
  );
  expect(added).toMatchObject({ accepted: true, queuedSubmission: { id: expect.any(String) } });
  const { id } = added.queuedSubmission as { id: string };
  const key = antigravityQueueEvidenceKey({ sessionId, workspaceId });
  const persisted = () => {
    const db = openManagedLedger(f.data, true)!;
    try {
      const record = db
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(key);
      return {
        queue: JSON.parse(String(record?.record)) as ClaudeHostState,
        originRow: db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(origin),
      };
    } finally {
      db.close();
    }
  };
  return { f, sessionId, origin, reportId, text, id, key, restore, lose, persisted, leads };
}

it.each([
  "unchanged",
  "pause",
  "pause then resume",
  "missing custody",
  "pause after handoff",
  "lost write acknowledgement",
] as const)("rechecks an AGY queued report at its actual ACP handoff (%s)", async (change) => {
  const { f, sessionId, text, id, origin, reportId, leads, lose, persisted } =
    await queuedReportForWithdrawal(true);
  const target = (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId)!;
  expect(target.next?.itemId).toBe(id);
  const scheduled = {
    sessionId,
    requestId: target.next!.requestId,
    itemId: id,
    deviceId: target.next!.deviceId,
    expectedRevision: target.revision,
    runtimeBootId: target.runtimeBootId,
  };
  const prepared = await f.web.serialSchedule({ ...scheduled, operation: "schedule-prepare" });
  expect(prepared).toMatchObject({ accepted: true });
  const calls = f.writes.length;
  const originalReceipt = persisted().originRow;
  expect(originalReceipt).toMatchObject({
    request_id: origin,
    phase: "resolved",
    device_id: deviceId,
  });
  const pause = () => {
    leads.update(sessionId, (lead) => {
      lead.paused = true;
      lead.reason = "user-paused";
    });
    expect(leads.get(sessionId)?.paused).toBe(true);
  };
  if (change === "pause after handoff")
    f.observeWrite((frame) => {
      if (frame.method === "session/prompt" && frame.params.sessionId === f.nativeId(sessionId))
        pause();
    });
  const lost = change === "lost write acknowledgement";
  const originalPush = f.writes.push;
  const acknowledgement = lost
    ? vi.spyOn(f.writes, "push").mockImplementation((...frames) => {
        const count = originalPush.apply(f.writes, frames);
        if (
          frames.some(
            ({ method, params }) =>
              method === "session/prompt" && params.sessionId === f.nativeId(sessionId),
          )
        )
          throw new Error("fixture writer acknowledgement lost");
        return count;
      })
    : undefined;
  const exec = DatabaseSync.prototype.exec;
  let dispatch: DatabaseSync | undefined,
    seen = false;
  const observation = vi
    .spyOn(DatabaseSync.prototype, "exec")
    .mockImplementation(function (this: DatabaseSync, sql) {
      if (
        sql === "BEGIN IMMEDIATE" &&
        !dispatch &&
        new Error().stack?.includes("dispatchManagedCommand")
      )
        dispatch = this;
      exec.call(this, sql);
      if (!seen && sql === "COMMIT" && this === dispatch) {
        seen = true;
        if (change === "pause" || change === "pause then resume") {
          pause();
          if (change === "pause then resume") {
            leads.update(sessionId, (lead) => {
              lead.paused = false;
              lead.reason = null;
            });
            expect(leads.get(sessionId)?.paused).toBe(false);
          }
        }
        if (change === "missing custody") lose();
      }
    });
  let result;
  try {
    result = await f.web.serialSchedule({
      ...scheduled,
      permitId: prepared.permitId,
      operation: "schedule-dispatch",
      restrictNativePolicy: false,
    });
  } finally {
    observation.mockRestore();
    acknowledgement?.mockRestore();
  }
  expect(seen).toBe(true);
  const healthy = change === "unchanged" || change === "pause after handoff";
  const writes = f.writes.slice(calls).filter((frame) => frame.method === "session/prompt");
  const entered = healthy || lost;
  expect.soft(writes).toHaveLength(entered ? 1 : 0);
  if (entered)
    expect(writes[0]?.params).toMatchObject({
      sessionId: f.nativeId(sessionId),
      prompt: [{ type: "text", text }],
    });
  if (change === "pause after handoff") expect(leads.get(sessionId)?.paused).toBe(true);
  expect(result).toMatchObject({ accepted: healthy });
  if (!healthy) {
    if (!entered) expect(f.writes.slice(calls)).toEqual([]);
    const retained = persisted();
    expect(retained.originRow).toMatchObject({
      request_id: origin,
      phase: "resolved",
      device_id: deviceId,
      fingerprint: originalReceipt?.fingerprint,
      result: originalReceipt?.result,
    });
    expect(retained.queue.work).toContainEqual(
      expect.objectContaining({
        id,
        originRequestId: origin,
        input: text,
        workerReportIds: [reportId],
      }),
    );
  }
  if (healthy) return;

  const retained = persisted().queue;
  const [item] = retained.work;
  const readAttempt = () =>
    managedLedger.withManagedLedgerReader(f.data, (database) =>
      database
        .prepare("SELECT * FROM managed_commands WHERE request_id=?")
        .get(scheduled.requestId),
    );
  const attempt = readAttempt();
  const retry = async () =>
    (await f.web.serialScheduleList()).find((entry) => entry.sessionId === sessionId)?.next;
  if (change === "missing custody" || lost) {
    expect(result).toMatchObject({ controlOutcome: "unknown", schedulePaused: true });
    expect(item).toMatchObject({ status: "unknown", requestId: scheduled.requestId });
    expect(await retry()).toBeFalsy();
    expect(await retry()).toBeFalsy();
    expect(f.writes.slice(calls).filter(({ method }) => method === "session/prompt")).toHaveLength(
      entered ? 1 : 0,
    );
    if (lost) expect(attempt).toMatchObject({ phase: "dispatched", result: null });
    return;
  }

  expect.soft(result).toMatchObject({
    controlOutcome: "not-dispatched",
    schedulePaused: false,
    ...(change === "pause" && { reason: "delegation-paused" }),
  });
  expect.soft(retained).toMatchObject({ paused: false, reason: null });
  expect(attempt).toMatchObject({
    ledger_row_state: "resolved",
    preservation_state: "not-applicable",
    settlement_state: "rejected",
  });
  expect(JSON.parse(String(attempt?.result))).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    requestId: scheduled.requestId,
  });
  expect(item).toMatchObject({ status: "pending", id, originRequestId: origin });
  expect(item?.requestId).not.toBe(scheduled.requestId);
  if (change === "pause") {
    for (let poll = 0; poll < 2; poll++) expect.soft(await retry()).toBeFalsy();
    expect(persisted().queue.work).toEqual(retained.work);
    leads.update(sessionId, (lead) => {
      lead.paused = false;
      lead.reason = null;
    });
  }
  const next = await retry();
  expect(next).toMatchObject({ itemId: id, requestId: item?.requestId, originRequestId: origin });
  const resume = {
    ...scheduled,
    requestId: next!.requestId,
    expectedRevision: (await f.live(sessionId)).revision,
  };
  const fresh = await f.web.serialSchedule({ ...resume, operation: "schedule-prepare" });
  expect(fresh).toMatchObject({ accepted: true });
  const sent = await f.web.serialSchedule({
    ...resume,
    permitId: fresh.permitId,
    operation: "schedule-dispatch",
    restrictNativePolicy: false,
  });
  expect(sent).toMatchObject({ accepted: true, requestId: next!.requestId });
  expect(f.writes.slice(calls).filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  expect(readAttempt()).toEqual(attempt);
});

it.each([
  "complete",
  "missing before the list",
  "missing after the list",
  "missing after preflight",
  "restored before withdrawal",
] as const)("protects AGY report withdrawal through the shared gateway: %s", async (timing) => {
  const { f, sessionId, origin, reportId, text, id, restore, lose, persisted } =
    await queuedReportForWithdrawal();
  const expectHeld = (data: unknown) => {
    expect(data).toMatchObject([
      { id, status: "unknown", actions: { delete: { available: false } } },
    ]);
    expect(data).not.toMatchObject([{ archived: true }]);
  };
  let lossAtProvider = timing === "missing after preflight";
  const {
    gateway,
    live: actionLive,
    forwarded,
  } = await sharedDiscardGateway(f, sessionId, async () => {
    if (!lossAtProvider) return;
    lossAtProvider = false;
    lose();
    expectHeld(
      (await f.web.managedQueueList({ operation: "queue-list", sessionId, deviceId })).data,
    );
  });
  onTestFinished(() => gateway.dispose());
  const before = persisted();
  expect(before.queue.work).toMatchObject([{ id, input: text, workerReportIds: [reportId] }]);
  const frameCount = f.writes.length;
  const queuePath = `/managed/queue?sessionId=${sessionId}`;
  const request = {
    bootId: gateway.bootId,
    sessionId,
    operation: "queue-delete",
    expectedRevision: actionLive.revision,
    queuedSubmissionId: id,
  };
  if (timing === "missing before the list" || timing === "restored before withdrawal") lose();
  const listed = await gateway.localRequest(queuePath);
  expect(listed.status).toBe(200);
  if (timing === "missing before the list" || timing === "restored before withdrawal")
    expectHeld((listed.body as { data: unknown }).data);
  else
    expect(listed.body).toMatchObject({
      data: [{ id, status: "pending", actions: { delete: { available: true } } }],
    });
  if (timing === "missing after the list") lose();
  if (timing === "restored before withdrawal") expect(restore()).toBe(true);

  const initial = { ...request, requestId: randomUUID() };
  const first = await gateway.localRequest("/managed/action", initial);
  if (timing === "missing after preflight") {
    expect(lossAtProvider).toBe(false);
    expect(forwarded).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: "queue-delete",
        deviceId,
        requestId: initial.requestId,
        publicInputHash: managedActionInputHash(request.operation, request),
      }),
    );
  }
  let accepted = initial;
  if (timing.startsWith("missing")) {
    expect.soft(first.status).toBe(409);
    const refused = readControlReceipt(f.data, { requestId: initial.requestId, deviceId });
    expect.soft(refused.status).not.toBe("accepted");
    expect.soft(persisted()).toEqual(before);
    expect(f.writes).toHaveLength(frameCount);
    expectHeld(((await gateway.localRequest(queuePath)).body as { data: unknown }).data);
    expect(restore()).toBe(true);
    expect(await gateway.localRequest(queuePath)).toMatchObject({
      status: 200,
      body: { data: [{ id, status: "pending", actions: { delete: { available: true } } }] },
    });
    expect((await gateway.localRequest("/managed/action", initial)).status).toBe(409);
    expect(persisted()).toEqual(before);
    expect(readControlReceipt(f.data, { requestId: initial.requestId, deviceId })).toEqual(refused);
    accepted = { ...request, requestId: randomUUID() };
  }
  const result =
    accepted === initial ? first : await gateway.localRequest("/managed/action", accepted);
  expect(result).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
  expect(readControlReceipt(f.data, { requestId: accepted.requestId, deviceId })).toMatchObject({
    found: true,
    status: "accepted",
    operation: "queue-delete",
    publicInputHash: managedActionInputHash(request.operation, request),
  });
  const after = persisted();
  expect(after.queue.work).toEqual([]);
  expect(after.queue.settledRequests).toContain(origin);
  const transfers = forwarded.mock.calls.length;
  expect(await gateway.localRequest("/managed/action", accepted)).toMatchObject(result);
  expect(forwarded).toHaveBeenCalledTimes(transfers);
  expect(persisted()).toEqual(after);
  expect(f.writes).toHaveLength(frameCount);
});

it.each(["missing at entry", "lost inside callback"] as const)(
  "rejects an unverified AGY report removal at the queue commit boundary: %s",
  async (timing) => {
    const { f, sessionId, origin, reportId, text, id, key, restore, lose, persisted } =
      await queuedReportForWithdrawal();
    const live = await f.live(sessionId);
    const queue = new SerialSessionQueue(
      f.data,
      live.runtimeBootId,
      () => ({ agent: "antigravity", workspaceId, nativeId: sessionId }),
      async () => live,
      async () => {
        throw new Error("Unexpected native dispatch");
      },
    );
    const scope = queue.scope(sessionId)!;
    expect(scope.key).toBe(key);
    const before = persisted();
    expect(before.queue.work).toMatchObject([{ id, input: text, workerReportIds: [reportId] }]);
    const frameCount = f.writes.length;
    const control = {
      operation: "queue-delete",
      sessionId,
      expectedRevision: live.revision,
      queuedSubmissionId: id,
    };
    const requestId = randomUUID();
    const receipt = () => readControlReceipt(f.data, { requestId, deviceId });
    let fault = timing === "lost inside callback";
    const mutate = vi.fn((state: ClaudeHostState, db: DatabaseSync) => {
      if (fault) {
        expect(
          db
            .prepare("DELETE FROM worker_report_messages WHERE session_id=? AND proof_id=?")
            .run(sessionId, origin).changes,
        ).toBe(1);
      }
      state.work = state.work.filter((item) => item.id !== id);
      state.settledRequests.push(origin);
      return {};
    });
    const write = () =>
      queue.stateStore.serialCommand(
        scope,
        {
          ...control,
          requestId,
          deviceId,
          runtimeBootId: live.runtimeBootId,
          experimentalEnabled: true,
          serialQueueTarget: key,
          publicInputHash: managedActionInputHash(control.operation, control),
        },
        workspaceId,
        mutate,
        false,
        {
          sessionId,
          executionMode: "antigravity-acp-managed",
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
        },
      );
    if (timing === "missing at entry") lose();
    expect(write).toThrow("control-outcome-unconfirmed");
    expect(persisted()).toEqual(before);
    expect(receipt()).toMatchObject({ found: false });
    if (timing === "missing at entry") expect(restore()).toBe(true);
    else
      expect(queue.listForDevice(sessionId, 100, deviceId).data).toMatchObject([
        { id, status: "pending", actions: { delete: { available: true } } },
      ]);
    fault = false;
    const accepted = write();
    expect(accepted).toMatchObject({ accepted: true, completed: true });
    expect(receipt()).toMatchObject({ found: true, status: "accepted" });
    const after = persisted();
    expect(after.queue.work).toEqual([]);
    expect(after.queue.settledRequests).toContain(origin);
    expect(write()).toEqual(accepted);
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(persisted()).toEqual(after);
    expect(f.writes).toHaveLength(frameCount);
  },
);

it.each(["ordinary", "edited"] as const)(
  "projects %s archive discard only for the owning device through the shared gateway",
  async (source) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { gateway, forwarded } = await sharedDiscardGateway(f, sessionId);
    onTestFinished(() => gateway.dispose());
    await gateway.initialize();
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as { port: number };
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await gateway.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      allowedWorkspaceIds: [workspaceId],
      experimentalEnabled: true,
    });
    const base = `http://127.0.0.1:${port}`;
    const access = await fetch(`${base}/api/web/v1/access`, {
      headers: { "X-AgentKib-Protocol": "2" },
    });
    const Cookie = access.headers.get("set-cookie")!.split(";")[0];
    const { csrfToken } = (await access.json()) as { csrfToken: string };
    const peerRequest = async (pathname: string, body?: unknown) => {
      const response = await fetch(`${base}/api/web/v1${pathname}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Cookie,
          Origin: base,
          "X-CSRF-Token": csrfToken,
          "X-AgentKib-Protocol": "2",
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const { code } = await gateway.request({ operation: "generate-code" });
    const paired = await peerRequest("/pair", { code: code!.value, name: "Queue fixture browser" });
    expect(paired).toMatchObject({ status: 200 });
    const peer = (paired.body as { device: { id: string } }).device.id;
    expect(peer).toEqual(expect.any(String));
    const owner = source === "ordinary" ? deviceId : peer;
    const { item } = seedReleasedSharedQueue(f.data, sessionId, { source, owner });
    initializeProviderWork(f.data, f.store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" });
    const queuePath = `/managed/queue?sessionId=${sessionId}`;
    const desktopIsOwner = owner === deviceId;
    const desktopQueue = await gateway.localRequest(`${queuePath}&deviceId=${peer}`);
    const peerQueue = await peerRequest(`${queuePath}&deviceId=${deviceId}`);
    for (const [reply, mayDiscard] of [
      [desktopQueue, desktopIsOwner],
      [peerQueue, !desktopIsOwner],
    ] as const) {
      expect(reply).toMatchObject({
        status: 200,
        body: {
          data: [
            {
              id: item.id,
              archived: true,
              actions: { delete: { available: mayDiscard } },
            },
          ],
        },
      });
      expect(JSON.stringify(reply.body)).not.toContain(peer);
      expect(JSON.stringify(reply.body)).not.toContain(deviceId);
    }
    const firstFrame = f.writes.length;
    const live = await f.live(sessionId);
    const command = {
      agent: "antigravity",
      bootId: gateway.bootId,
      sessionId,
      operation: "queue-delete",
      expectedRevision: live.revision,
      queuedSubmissionId: item.id,
    };
    const wrongDevice = { ...command, requestId: randomUUID() };
    expect(
      desktopIsOwner
        ? await peerRequest("/managed/action", wrongDevice)
        : await gateway.localRequest("/managed/action", wrongDevice),
    ).toMatchObject({ status: 409 });
    const rightDevice = { ...command, requestId: randomUUID() };
    const discarded = desktopIsOwner
      ? await gateway.localRequest("/managed/action", rightDevice)
      : await peerRequest("/managed/action", rightDevice);
    expect(forwarded).toHaveBeenCalledTimes(2);
    await expect(forwarded.mock.results.at(-1)!.value).resolves.toMatchObject({
      accepted: true,
    });
    expect(discarded).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
    expect(forwarded.mock.calls.map(([request]) => request.deviceId)).toEqual([
      desktopIsOwner ? peer : deviceId,
      owner,
    ]);
    expect(f.writes).toHaveLength(firstFrame);
  },
);

it.each([
  "direct",
  "cold direct",
  "delegated send",
  "scheduled",
  "discarded",
  "old native attempt",
  "foreign attempt",
  "derived native task",
  "contradictory receipt",
  "unbound discard",
  "edited direct",
  "edited scheduled",
  "edited discarded direct",
  "edited discarded scheduled",
  "edited twice scheduled",
  "edited twice discarded scheduled",
  "edited original receipt conflict",
  "edited original native task",
] as const)(
  "keeps the released AGY draft separate from the shared-slot write gate (%s)",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const active = f.binding(sessionId);
    if (active.status !== "active") throw new Error("Expected a shared binding");
    expect(active.binding.storageScope).toBe("shared-slot");
    const worker =
      scenario === "delegated send"
        ? await assignedWorker(f, sessionId, new AsyncLocalStorage())
        : undefined;
    const source = scenario.startsWith("edited twice")
      ? "edited-twice"
      : scenario.startsWith("edited")
        ? "edited"
        : "ordinary";
    const { item, key, readClaims, receiptIds, settledReceipts, origin } = seedReleasedSharedQueue(
      f.data,
      sessionId,
      { source },
    );
    initializeProviderWork(f.data, f.store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" });
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    const dirtyReceipt =
      scenario === "contradictory receipt" || scenario === "edited original receipt conflict";
    if (dirtyReceipt)
      seedQueueLedger(
        f.data,
        "UPDATE managed_commands SET result=json_set(result,'$.nativeMessageId','old native turn') WHERE request_id=?",
        scenario === "edited original receipt conflict" ? receiptIds[0]! : origin,
      );
    const unboundDiscard = scenario === "unbound discard";
    if (unboundDiscard)
      seedQueueLedger(
        f.data,
        `UPDATE claude_host_states
         SET record=json_set(record,'$.work[0].status','cancelled','$.work[0].outcomeUnconfirmed',json('true'))
         WHERE session_id=?`,
        key,
      );
    const rows = readClaims(db);
    const gate = () =>
      antigravityUpgradeBlocker(
        { dataDir: f.data, runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId },
        active.binding,
      );
    const cold = scenario === "cold direct";
    if (cold) expect(f.confirmExit()).toBe(true);
    const frames = f.writes.length;
    const launched = f.launches();
    const readState = () =>
      JSON.parse(
        String(
          db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(key)?.record,
        ),
      ) as ClaudeHostState;
    const changeQueue = async (
      operation: "queue-add" | "queue-delete" | "queue-resume",
      fields: Record<string, unknown> = {},
    ) => {
      const live = await f.live(sessionId);
      const payload = { sessionId, expectedRevision: live.revision, ...fields };
      return f.web.managedControl({
        ...payload,
        operation,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        publicInputHash: managedActionInputHash(operation, payload),
        experimentalEnabled: true,
      });
    };
    const otherAttempt = scenario === "old native attempt" || scenario === "foreign attempt";
    if (otherAttempt) {
      const target = scenario === "old native attempt" ? sessionId : "other-session";
      seedQueueLedger(
        f.data,
        `INSERT INTO managed_commands
          (request_id,session_id,fingerprint,phase,result,evidence,device_id,claim_version)
          VALUES(?,?,?,'dispatched',NULL,?,?,1)`,
        item.requestId,
        target,
        "a".repeat(64),
        JSON.stringify({
          operation: "send",
          workspaceId,
          runtimeBootId: "old-worker",
          executionMode: "antigravity-acp-managed",
        }),
        deviceId,
      );
    }
    const derived =
      scenario === "derived native task" || scenario === "edited original native task";
    if (derived) {
      db.exec(`CREATE TABLE orchestration_released_worker_tasks (
        session_id TEXT NOT NULL, request_id TEXT NOT NULL, turn_id TEXT,
        aliases TEXT NOT NULL, released_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, request_id)) WITHOUT ROWID`);
      db.prepare("INSERT INTO orchestration_released_worker_tasks VALUES(?,?,?,'[]',1)").run(
        sessionId,
        scenario === "edited original native task" ? receiptIds[0]! : origin,
        scenario === "edited original native task" ? receiptIds[0]! : item.requestId,
      );
    }
    if (otherAttempt || dirtyReceipt || derived || unboundDiscard) {
      expect(gate()).not.toBeNull();
      expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({ accepted: false });
      expect(f.writes.slice(frames)).toEqual([]);
    } else {
      if (scenario.includes("discarded")) await discardThroughSharedGateway(f, sessionId, item.id);
      // The archived item does not contribute any native execution to the upgrade gate.
      expect.soft(gate()).toBeNull();
      const direct = scenario.endsWith("direct") || cold;
      if (direct || worker) {
        const result = worker ? await worker.send() : await sendSharedFixture(f.web, sessionId);
        expect.soft(result.accepted).toBe(true);
        if (result.accepted) await f.finishTurn(sessionId);
      } else {
        if ((await f.web.managedQueueList({ operation: "queue-list", sessionId })).paused)
          expect(await changeQueue("queue-resume")).toMatchObject({ accepted: true });
        const added = await changeQueue("queue-add", { text: "New healthy" });
        expect(added.accepted).toBe(true);
        const target = (await f.web.serialScheduleList()).find(
          (entry) => entry.sessionId === sessionId,
        );
        expect(target?.next?.itemId).toBe((added.queuedSubmission as { id: string })?.id);
        if (!target?.next) throw new Error("Expected a healthy schedule candidate");
        const schedule = {
          sessionId,
          requestId: target.next.requestId,
          itemId: target.next.itemId,
          deviceId: target.next.deviceId,
          expectedRevision: target.revision,
          runtimeBootId: target.runtimeBootId,
        };
        const prepared = await f.web.serialSchedule({ ...schedule, operation: "schedule-prepare" });
        expect(prepared.accepted).toBe(true);
        const result = await f.web.serialSchedule({
          ...schedule,
          operation: "schedule-dispatch",
          permitId: prepared.permitId,
          restrictNativePolicy: false,
        });
        expect.soft(result.accepted).toBe(true);
        if (result.accepted) await f.finishTurn(sessionId);
      }
      const outbound = f.writes.slice(frames);
      expect(outbound.map(({ method }) => method)).toEqual(
        cold ? coldSendFrames : ["session/prompt"],
      );
      expect(outbound.at(-1)?.params.prompt).toEqual([
        {
          type: "text",
          text: worker
            ? "Synthetic trace task"
            : direct
              ? "Independent synthetic turn"
              : "New healthy",
        },
      ]);
    }
    expect(f.launches() - launched).toBe(cold ? 1 : 0);
    expect(readClaims(db)).toEqual(rows);
    expect(readState().settledRequests.filter((id) => receiptIds.includes(id))).toEqual(
      settledReceipts,
    );
    const retained = readState().work.find((work) => work.id === item.id);
    expect(retained).toMatchObject({
      id: item.id,
      requestId: item.requestId,
      originRequestId: item.originRequestId,
      input: item.input,
      createdAt: item.createdAt,
    });
    if (scenario.includes("discarded"))
      expect(retained).toEqual({ ...item, status: "cancelled", outcomeUnconfirmed: true });
    else if (!unboundDiscard) expect(retained).toEqual(item);
  },
);

const sharedSlotColdCases = (["history", "send", "worker send"] as const).flatMap((operation) =>
  (["closing", "attaching", "settled"] as const).map((repair) => ({ operation, repair })),
);

it.each([
  ...sharedSlotColdCases,
  { operation: "create", repair: "closing" },
  { operation: "other slot history", repair: "settled" },
  { operation: "warm history", repair: "closing" },
  { operation: "warm send", repair: "closing" },
  { operation: "warm worker send", repair: "closing" },
  { operation: "repair appears before reservation", repair: "settled" },
  { operation: "repair appears after spawn", repair: "settled" },
] as const)(
  "applies the physical slot repair fence only before reopening ($operation / $repair)",
  async ({ operation, repair }) => {
    const f = fixture();
    const leadSend = operation.endsWith("worker send");
    const aNative = randomUUID();
    f.reuseNextNativeId(aNative);
    if (leadSend) {
      const send = AntigravityManagedRunner.prototype.send;
      vi.spyOn(AntigravityManagedRunner.prototype, "send").mockImplementationOnce(function (
        ...args
      ) {
        f.appendTrajectory(aNative);
        return send.apply(this, args);
      });
    }
    const created = await f.create();
    const a = f.sessionForNative(aNative);
    expect(created.accepted).toBe(!leadSend);
    if (!leadSend) await f.finishTurn(a);
    let web = f.web;
    if (leadSend) {
      await web.closeAsync();
      expect(f.confirmExit()).toBe(true);
      web = f.restartHost();
      onTestFinished(() => web.closeAsync());
    }
    const create = () =>
      web.sessionProviderCreate("antigravity", {
        operation: "antigravity-create",
        workspaceId,
        deviceId,
        requestId: randomUUID(),
        prompt: "Synthetic neighbor",
        model: "synthetic",
        effort: "low",
      });
    const neighbor = await create();
    expect(neighbor.accepted).toBe(true);
    const b = String(neighbor.sessionId);
    await f.finishTurn(b);
    const worker = leadSend
      ? await assignedWorker(f, a, new AsyncLocalStorage(), undefined, undefined, web)
      : undefined;
    if (worker)
      worker.service.setWorkerRole("fixture-lead", a, {
        label: "Synthetic",
        description: "Fixture role",
      });
    f.appendTrajectory(f.nativeId(b));
    const warm = operation.startsWith("warm ");
    if (repair === "attaching")
      f.duringResume((id) => {
        if (id === f.nativeId(b)) {
          expect(sharedSlotRows(f).repairs).toMatchObject([{ session_id: b, state: "attaching" }]);
          expect(f.confirmExit()).toBe(true);
        }
      });
    const closing = f.holdNextClose();
    const pending = sendSharedFixture(web, b);
    const release = await closing;
    expect(sharedSlotRows(f).repairs).toMatchObject([{ session_id: b, state: "closing" }]);
    try {
      if (!warm) {
        if (repair === "closing") expect(f.confirmExit()).toBe(true);
        else release();
        expect(await pending).toMatchObject({ accepted: repair === "settled" });
        if (repair === "settled") {
          await f.finishTurn(b);
          expect(f.confirmExit()).toBe(true);
        }
      }
      if (operation === "other slot history") {
        const db = openManagedLedger(f.data)!;
        try {
          expect(
            db
              .prepare(
                "INSERT INTO managed_antigravity_repairs_v1 " +
                  "SELECT ?,?, ?, binding_host_id,binding_created_at,?,lease_epoch," +
                  "host_instance_id,attempted_at,'closing' FROM managed_antigravity_repairs_v1 WHERE session_id=?",
              )
              .run(randomUUID(), randomUUID(), randomUUID(), randomUUID(), b).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      const before = sharedSlotRows(f);
      expect(before.repairs).toContainEqual(
        expect.objectContaining({ session_id: b, state: repair }),
      );
      const start = f.writes.length;
      const launches = f.launches();
      const history = operation.endsWith("history");
      const afterSpawn = operation === "repair appears after spawn";
      const beforeReservation = operation === "repair appears before reservation";
      const exposePendingRepair = () => {
        const db = openManagedLedger(f.data)!;
        try {
          expect(
            db
              .prepare(
                "UPDATE managed_antigravity_repairs_v1 SET state='attaching' WHERE session_id=?",
              )
              .run(b).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      };
      if (beforeReservation) f.duringSpawn(exposePendingRepair);
      if (afterSpawn) {
        const initialize = AntigravityAcp.prototype.initialize;
        vi.spyOn(AntigravityAcp.prototype, "initialize").mockImplementationOnce(function (...args) {
          expect(f.launches() - launches).toBe(1);
          expect(f.writes.slice(start)).toEqual([]);
          exposePendingRepair();
          return initialize.apply(this, args);
        });
      }
      const blocked = !warm && (repair !== "settled" || beforeReservation || afterSpawn);
      if (history) {
        if (blocked && warm) {
          expect(f.writes.slice(start)).toEqual([]);
        } else {
          const result = f.readers.events({ sessionId: a, limit: 10 });
          if (blocked) {
            if (history && repair === "settled")
              await expect(result).resolves.toMatchObject({
                events: expect.arrayContaining([
                  expect.objectContaining({ kind: "agent-message" }),
                ]),
              });
            else await expect(result).rejects.toThrow("control-outcome-unconfirmed");
          } else
            await expect(result).resolves.toMatchObject({
              events: expect.arrayContaining([expect.objectContaining({ kind: "agent-message" })]),
            });
        }
      } else {
        const result = await (worker
          ? worker.send()
          : operation === "create"
            ? create()
            : sendSharedFixture(web, a));
        if (blocked)
          expect(result).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "control-outcome-unconfirmed",
          });
        else {
          expect(result).toMatchObject({ accepted: true });
          await f.finishTurn(a);
        }
      }
      expect(f.launches() - launches).toBe(history ? 0 : warm || (blocked && !afterSpawn) ? 0 : 1);
      const methods = f.writes.slice(start).map(({ method }) => method);
      if (blocked) expect(methods).toEqual([]);
      else if (history)
        expect(methods).toEqual(
          warm ? ["session/close", "session/load", "session/close", "session/resume"] : [],
        );
      else
        expect(methods).toEqual(
          warm && !leadSend
            ? ["session/prompt"]
            : [
                ...(!warm ? ["initialize"] : []),
                "session/resume",
                "session/set_config_option",
                "session/set_config_option",
                "session/prompt",
              ],
        );
      if (beforeReservation || afterSpawn)
        expect(sharedSlotRows(f).repairs).toMatchObject([{ session_id: b, state: "attaching" }]);
      else expect(sharedSlotRows(f).repairs).toEqual(before.repairs);
      if (warm || (blocked && !afterSpawn)) expect(sharedSlotRows(f).leases).toEqual(before.leases);
      if (afterSpawn) {
        expect(f.confirmExit()).toBe(true);
        expect(sharedSlotRows(f).leases).toMatchObject([{ state: "retired" }]);
      }
    } finally {
      if (warm) {
        release();
        if ((await pending).accepted) await f.finishTurn(b);
      }
    }
  },
);

const review1184Cases = [
  "healthy",
  "duplicate",
  "leaseEpoch",
  "hostInstanceId",
  "origin-gap",
  "foreign",
  "only-receipt",
  "only-origin",
  "other",
  "workspace-null",
  "workspace-omitted",
  "F13-good",
  "F13-wrong",
  "F13-boot",
  "F13-store",
  "lost",
] as const;
it.each(
  review1184Cases.flatMap((kind) =>
    ["resident", "reopen", "history"].map((route) => ({ kind, route })),
  ),
)("R1184 $kind $route", async ({ kind, route }) => {
  const f = fixture(),
    original = randomUUID();
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  if (kind === "lost")
    db.exec(`CREATE TRIGGER fail_create_result BEFORE UPDATE OF result ON managed_commands
    WHEN NEW.request_id='${original}' BEGIN SELECT RAISE(ABORT,'fixture lost create result'); END`);
  const c = await f.create(original);
  const initial = f.writes.filter((t) => t.method === "session/prompt");
  expect(initial).toHaveLength(1);
  const sessionId = f.sessionForNative(initial[0]!.params.sessionId);
  if (kind === "lost") expect(c).toMatchObject({ controlOutcome: "unknown" });
  else expect(c).toMatchObject({ accepted: true, sessionId });
  if (kind !== "lost" || route !== "history") await f.finishTurn(sessionId);
  const getRow = () =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(original)!;
  const row = getRow(),
    e = JSON.parse(String(row.evidence)),
    record = f.binding(sessionId);
  if (record.status !== "active") throw Error("expected active binding");
  const binding = record.binding;
  const host = { dataDir: f.data, runtimeBootId: e.runtimeBootId };
  if (kind === "lost") {
    expect(row).toMatchObject({ phase: "dispatched", result: null });
    expect(e.agyPromptTerminal).toBeUndefined();
    const count = f.writes.length;
    expect(await f.create(original)).toMatchObject({ controlOutcome: "unknown" });
    expect(f.writes).toHaveLength(count);
  }
  const id = randomUUID(),
    synth = "antigravity-create:" + id;
  const old = { executionMode: "antigravity-acp-managed", runtimeBootId: "prior", workspaceId };
  const ack = {
    requestId: id,
    runtimeBootId: "prior",
    accepted: true,
    completed: false,
    sessionId,
  };
  const zero = {
    ...ack,
    sessionId: undefined,
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
  };
  function insert(
    key: string,
    evidence: Record<string, unknown>,
    receipt?: Record<string, unknown>,
  ) {
    expect(claimManagedCommand(f.data, id, key, id, deviceId, evidence)).toBeNull();
    dispatchManagedCommand(f.data, id);
    if (receipt) finishManagedCommand(f.data, id, receipt);
  }
  const foreign = { ...old, operation: "send", nativeId: e.nativeId, agyLease: e.agyLease };
  switch (kind) {
    case "duplicate":
      insert(synth, { ...e, agyPromptTerminal: undefined });
      break;
    case "origin-gap":
      insert(synth, {
        ...e,
        agyCreateSessionId: "other",
        agyLease: { ...e.agyLease, leaseEpoch: undefined },
        agyPromptTerminal: undefined,
      });
      break;
    case "leaseEpoch":
    case "hostInstanceId":
      expect(e.agyLease[kind]).toBeTruthy();
      delete e.agyLease[kind];
      expect(
        db
          .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
          .run(JSON.stringify(e), original).changes,
      ).toBe(1);
      break;
    case "foreign":
      insert("another-session", foreign, ack);
      break;
    case "only-origin":
      insert("another-session", foreign);
      break;
    case "only-receipt":
      insert("another-session", { ...old, operation: "send" }, ack);
      break;
    case "other":
      insert(
        "another-session",
        { ...foreign, nativeId: "elsewhere" },
        { ...ack, sessionId: "another-session" },
      );
      break;
    case "workspace-null":
      insert(synth, { ...old, operation: "create", agyCreateSessionId: null });
      break;
    case "workspace-omitted":
      insert(synth, { ...old, operation: "create" });
      break;
    case "F13-good":
      insert(synth, { ...old, operation: "create" }, zero);
      break;
    case "F13-wrong":
      insert(synth, { ...old, operation: "create" }, { ...zero, requestId: "wrong" });
      break;
    case "F13-boot":
      insert(synth, { ...old, operation: "create" }, { ...zero, runtimeBootId: "mismatch" });
      break;
    case "F13-store":
      insert(synth, { ...old, operation: "create", cliDatabaseIdentity: "prior-source" }, zero);
      break;
  }
  if (route !== "resident") expect(f.confirmExit()).toBe(true);
  const frames = f.writes.length,
    launches = f.launches();
  const rows = () => db.prepare("SELECT * FROM managed_commands ORDER BY rowid").all();
  const before = rows();
  const block = antigravityUpgradeBlocker(host, binding);
  const diag = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: deviceId });
  const gate = antigravityResumeBlocker(
    host,
    binding,
    e.cliDatabaseIdentity,
    route === "history" ? "read" : "send",
  );
  expect(rows()).toEqual(before);
  expect(f.launches()).toBe(launches);
  expect(f.writes).toHaveLength(frames);
  const ok =
    route === "history"
      ? await f.readers.events({ sessionId, limit: 10 }).then(
          () => true,
          () => false,
        )
      : (await sendSharedFixture(f.web, sessionId)).accepted === true;
  const delta = f.writes.slice(frames).map((x) => x.method);
  expect(JSON.stringify(diag)).not.toContain(id);
  if (kind === "lost") expect(getRow()).toMatchObject({ phase: "dispatched", result: null });
  if (ok && route !== "history") await f.finishTurn(sessionId);
  if (["healthy", "other", "F13-good"].includes(kind)) {
    expect(ok).toBe(true);
    expect(delta).toEqual(
      route === "resident"
        ? ["session/prompt"]
        : route === "history"
          ? []
          : [
              "initialize",
              "session/resume",
              "session/set_config_option",
              "session/set_config_option",
              "session/prompt",
            ],
    );
  } else {
    expect.soft(delta).toEqual([]);
    expect.soft(ok).toBe(false);
    expect.soft(f.launches()).toBe(launches);
    expect.soft(block).not.toBeNull();
    expect.soft(gate).not.toBeNull();
    expect.soft(diag.blockers.length).toBeGreaterThan(0);
    if (["duplicate", "leaseEpoch", "hostInstanceId", "origin-gap"].includes(kind)) {
      const count = kind === "duplicate" || kind === "origin-gap" ? 2 : 1;
      expect(diag.blockers).toMatchObject(
        Array.from({ length: count }, () => ({ attribution: "unverified" })),
      );
      expect(JSON.stringify(diag)).not.toContain(original);
      const requestId = kind === "duplicate" || kind === "origin-gap" ? id : original;
      const summary = readAntigravityUpgradeBlockers(
        host,
        binding,
        { receiptDeviceId: deviceId },
        { requestId },
      );
      expect(summary.blockers).toMatchObject([{ attribution: "unverified" }]);
      expect(JSON.stringify(summary)).not.toContain(requestId);
    }
  }
});
it.each(["fresh", "prior-unclaimed", "prior-started", "prior-detached"])(
  "R1184 worker registration %s",
  async (kind) => {
    const f = fixture(),
      { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
    const lead = "fixture-lead";
    worker.service.setWorkerRole(lead, sessionId, { label: "Fixture", description: "Synthetic" });
    const lane = worker.service.status(lead).lanes[0]!;
    const old = randomUUID(),
      actual = randomUUID();
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    if (kind !== "fresh")
      expect(worker.service.registry.rememberWorkerTask(lead, lane.id, old)).toBe(true);
    if (kind === "prior-started" || kind === "prior-detached")
      expect(
        db
          .prepare("UPDATE orchestration_worker_tasks SET turn_id=? WHERE request_id=?")
          .run(actual, old).changes,
      ).toBe(1);
    if (kind === "prior-detached") {
      claimManagedCommand(f.data, actual, sessionId, actual, deviceId, {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        workspaceId,
        runtimeBootId: "prior",
      });
      dispatchManagedCommand(f.data, actual);
      await worker.service.removeWorker(lead, sessionId);
      expect(
        db
          .prepare("SELECT count(*) AS n FROM orchestration_worker_tasks WHERE request_id=?")
          .get(old)?.n,
      ).toBe(0);
    }
    const frames = f.writes.length;
    const reply =
      kind === "prior-detached" ? await sendSharedFixture(f.web, sessionId) : await worker.send();
    const methods = f.writes.slice(frames).map((x) => x.method);
    if (reply.accepted) await f.finishTurn(sessionId);
    if (kind === "fresh") expect(methods).toEqual(["session/prompt"]);
    else expect(methods).toEqual([]);
  },
);

it.each(["known", "removed", "alien", "no-command", "no-command-removed"] as const)(
  "R1184 queue %s",
  async (kind) => {
    const f = fixture(),
      { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
    worker.service.lanes.workerReads = {
      antigravity: (...args) => f.web.antigravitySessionProvider().workerReadSnapshot(...args),
    };
    const first = await worker.send();
    expect(first).toMatchObject({ accepted: true, operation: "send" });
    const queued = await worker.send();
    expect(queued).toMatchObject({ accepted: true, operation: "queue-add" });
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    const lane = worker.service.status("fixture-lead").lanes[0]!;
    const scope = { leadId: "fixture-lead", laneId: lane.id };
    const get = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id)!;
    const queue = JSON.parse(String(get(queued.requestId).result));
    const { requestId: actual, id: workId } = queue.queuedSubmission;
    expect(actual).not.toBe(queued.requestId);
    const workrow = db
      .prepare("SELECT session_id,record FROM claude_host_states WHERE record LIKE ?")
      .get("%" + workId + "%")!;
    const state = JSON.parse(String(workrow.record));
    const item = state.work.find((i: { id: string }) => i.id === workId);
    expect(item).toMatchObject({
      originRequestId: queued.requestId,
      requestId: actual,
      status: "pending",
    });
    const host = { dataDir: f.data, runtimeBootId: (await f.live(sessionId)).runtimeBootId };

    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw Error("binding");
    const b = binding.binding;
    const e = {
      operation: "send",
      runtimeBootId: "previous",
      workspaceId,
      executionMode: "antigravity-acp-managed",
    };
    item.status = "succeeded";
    seedQueueLedger(
      f.data,
      "UPDATE claude_host_states SET record=? WHERE session_id=?",
      JSON.stringify(state),
      workrow.session_id,
    );
    if (!kind.startsWith("no-command")) {
      const claimTarget = kind === "alien" ? "another-session" : sessionId;
      persistScheduledClaimFixture(f.data, actual, claimTarget, actual, item.deviceId, e);
      dispatchManagedCommand(f.data, actual);
      finishManagedCommand(f.data, actual, {
        requestId: actual,
        runtimeBootId: e.runtimeBootId,
        sessionId: claimTarget,
        accepted: true,
        completed: false,
      });
    }
    db.prepare("UPDATE orchestration_worker_tasks SET turn_id=? WHERE request_id=?").run(
      actual,
      queued.requestId,
    );
    expect(
      db
        .prepare("SELECT turn_id FROM orchestration_worker_tasks WHERE request_id=?")
        .get(queued.requestId)?.turn_id,
    ).toBe(actual);
    if (kind.endsWith("removed")) await worker.service.removeWorker(scope.leadId, sessionId);
    const before = f.writes.length;
    const report = readAntigravityUpgradeBlockers(host, b, {
      receiptDeviceId: item.deviceId,
      assignment: scope,
    });
    const all = readAntigravityUpgradeBlockers(host, b, { receiptDeviceId: item.deviceId });
    const gate = antigravityUpgradeBlocker(host, b);
    expect(f.writes).toHaveLength(before);
    expect(JSON.stringify(all)).not.toContain(queued.requestId);
    if (kind === "known" || kind === "removed") {
      expect(gate?.blockingRequestId).toEqual(actual);
      expect(all.blockers).toHaveLength(1);
      if (kind === "known") expect(report.blockers[0]?.source).toBe("queued-execution");
      else expect(report.status).toBe("unavailable");
    } else expect(gate).not.toBeNull();
  },
);

it.each(["unchanged", "appended", "replaced"])(
  "R1185 binding record to prompt %s",
  async (kind) => {
    const f = fixture(),
      req = randomUUID();
    const register = AntigravitySharedBindings.prototype.register;
    let original: string | null | undefined;
    let sampled: string | null | undefined;
    vi.spyOn(AntigravitySharedBindings.prototype, "register").mockImplementationOnce(
      async function (this: AntigravitySharedBindings, ...args) {
        const r = await register.apply(this, args);
        if (!r) throw Error("no binding");
        original = r.version.cliDatabaseIdentity;
        if (kind === "replaced") f.replaceTrajectory(r.binding.nativeId);
        if (kind === "appended") f.appendTrajectory(r.binding.nativeId);
        sampled = this.source(r.binding)?.proveSharedWorkspace(
          r.binding.nativeId,
          r.binding.verifiedCwd,
        ).cliDatabaseIdentity;
        return r;
      },
    );
    const created = await f.create(req);
    const ledger = openManagedLedger(f.data, true)!;
    onTestFinished(() => ledger.close());
    const row = ledger.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(req)!;
    const e = JSON.parse(String(row.evidence));
    const prompts = f.writes.filter((t) => t.method === "session/prompt");
    expect(original).toBeTruthy();
    expect(sampled).toBeTruthy();
    expect(original === sampled).toBe(kind !== "replaced");
    if (created.accepted) await f.finishTurn(created.sessionId);
    if (kind === "replaced") {
      expect.soft(created.accepted).toBe(false);
      expect.soft(prompts).toHaveLength(0);
      expect.soft(e.cliDatabaseIdentity === sampled).toBe(false);
    } else expect(prompts).toHaveLength(1);
  },
);

it.each(
  ["ok", "duplicate", "missing-epoch", "ordinary-conflict", "unresolved"].flatMap((kind) =>
    ["hot send", "cold send", "hot history", "cold history"].map((operation) => ({
      kind,
      operation,
    })),
  ),
)("Rslot neighbor $kind $operation", async ({ kind, operation }) => {
  const f = fixture(),
    { sessionId: a } = await f.create();
  await f.finishTurn(a);
  const rid = randomUUID(),
    { sessionId: b } = await f.create(rid);
  await f.finishTurn(b);
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const original = () =>
    db.prepare("SELECT evidence FROM managed_commands WHERE request_id=?").get(rid)!;
  const evidence = JSON.parse(String(original().evidence));
  const other = randomUUID();
  const origin = { ...evidence, agyPromptTerminal: undefined };
  if (kind === "duplicate") {
    claimManagedCommand(f.data, other, "antigravity-create:" + other, other, deviceId, origin);
    dispatchManagedCommand(f.data, other);
  } else if (kind === "missing-epoch") {
    delete evidence.agyLease.leaseEpoch;
    db.prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?").run(
      JSON.stringify(evidence),
      rid,
    );
  } else if (kind === "unresolved") {
    db.prepare(
      "UPDATE managed_commands SET phase='dispatched',result=NULL,evidence=? WHERE request_id=?",
    ).run(JSON.stringify(origin), rid);
  } else if (kind === "ordinary-conflict") {
    claimManagedCommand(f.data, other, "another-session", other, deviceId, {
      ...origin,
      operation: "send",
      agyCreateSessionId: undefined,
      runtimeBootId: "previous",
    });
    dispatchManagedCommand(f.data, other);
  }
  const left = f.binding(a);
  const binding = f.binding(b);
  if (binding.status !== "active") throw Error("expected active binding");
  if (left.status !== "active") throw Error("expected active left");
  expect(left.binding.slotId).toBe(binding.binding.slotId);
  const blocker = antigravityUpgradeBlocker(
    { dataDir: f.data, runtimeBootId: evidence.runtimeBootId },
    binding.binding,
  );
  expect(Boolean(blocker)).toBe(kind !== "ok");
  const hot = operation.startsWith("hot");
  if (!hot) expect(f.confirmExit()).toBe(true);
  const start = f.writes.length,
    launches = f.launches();
  const leases = () => db.prepare("SELECT * FROM managed_shared_slot_leases").all();
  const before = leases();
  const history = operation.endsWith("history");
  const response = history
    ? await f.readers.events({ sessionId: a, limit: 10 }).then(
        () => ({ accepted: true }),
        () => ({ accepted: false }),
      )
    : await sendSharedFixture(f.web, a);
  const methods = f.writes.slice(start).map((w) => w.method);
  if (response.accepted && !history) {
    expect(f.binding(a)).toMatchObject({
      status: "active",
      binding: { slotId: binding.binding.slotId },
    });
    await f.finishTurn(a);
  }
  if (hot || kind === "ok") {
    expect(response.accepted).toBe(true);
    expect(f.launches() - launches).toBe(hot || history ? 0 : 1);
    expect(methods).toHaveLength(hot ? (history ? 4 : 1) : history ? 0 : 5);
  } else {
    expect.soft(methods).toEqual([]);
    expect.soft(f.launches()).toBe(launches);
    expect(leases()).toEqual(before);
  }
});

const coldSendFrames = [
  "initialize",
  "session/resume",
  "session/set_config_option",
  "session/set_config_option",
  "session/prompt",
];

async function r2StartQueue(cold: "warm" | "beforeList" | "afterPermit" = "warm") {
  const f = fixture(),
    { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
  worker.service.lanes.workerReads = {
    antigravity: (...args) => f.web.antigravitySessionProvider().workerReadSnapshot(...args),
  };
  const p = f.writes.length;
  const preceding = await worker.send();
  expect(preceding).toMatchObject({ accepted: true, operation: "send" });
  expect(f.writes.slice(p).map((x) => x.method)).toEqual(["session/prompt"]);
  const q = await worker.send();
  expect(q).toMatchObject({ accepted: true, operation: "queue-add" });
  expect(f.writes.length).toBe(p + 1);
  await f.finishTurn(sessionId);
  const before = f.writes.length;
  if (cold === "beforeList") expect(f.confirmExit()).toBe(true);
  const schedule = (await f.web.serialScheduleList()).find(({ next }) => next);
  if (!schedule?.next) throw Error("no pending item");
  const fields = {
    sessionId,
    requestId: schedule.next.requestId,
    deviceId: schedule.next.deviceId,
    runtimeBootId: schedule.runtimeBootId,
    expectedRevision: schedule.revision,
    itemId: schedule.next.itemId,
  };
  expect(fields.requestId).not.toBe(q.requestId);
  const prepared = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
  expect(prepared).toMatchObject({ accepted: true });
  if (cold === "afterPermit") expect(f.confirmExit()).toBe(true);
  const dispatch = {
    ...fields,
    operation: "schedule-dispatch",
    permitId: prepared.permitId,
    restrictNativePolicy: false,
  };
  const launches = f.launches();
  const r = await f.web.serialSchedule(dispatch);
  return { f, sessionId, worker, attempt: { before, launches, fields, q, r, dispatch, preceding } };
}
it.each(["warm", "beforeList", "afterPermit"] as const)("R2 queued %s", async (kind) => {
  const { f, sessionId, attempt } = await r2StartQueue(kind);
  const { before, launches, fields, r, q, dispatch } = attempt;
  const host = { dataDir: f.data, runtimeBootId: fields.runtimeBootId };
  const active = f.binding(sessionId);
  if (active.status !== "active") throw Error("not active");
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const getItem = () =>
    JSON.parse(
      String(
        db
          .prepare("SELECT record FROM claude_host_states WHERE record LIKE ?")
          .get("%" + fields.itemId + "%")!.record,
      ),
    ).work.find((x: { id: string }) => x.id === fields.itemId);
  const item = getItem();
  expect(item.originRequestId).toBe(q.requestId);

  const phase = (id: string) =>
    db.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(id)?.phase ?? "-";
  const firstFrames = f.writes.slice(before).map((row) => row.method);
  const diag = readAntigravityUpgradeBlockers(host, active.binding, { receiptDeviceId: deviceId });
  expect(diag).toMatchObject({ status: "readable", blockers: [] });
  const receipt = (requestId: string) =>
    readControlReceipt(f.data, { requestId, deviceId: fields.deviceId });
  expect(f.launches()).toBe(launches);
  if (kind === "warm") {
    expect(r).toMatchObject({ accepted: true });
    expect(firstFrames).toEqual(["session/prompt"]);
    await f.finishTurn(sessionId);
  } else {
    expect(r).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: kind === "beforeList" ? "control-outcome-unconfirmed" : "stale-or-disabled-control",
    });
    expect(firstFrames).toEqual([]);
    expect(item?.status).toBe("pending");
    expect(item).not.toHaveProperty("dispatchedAt");
    expect(phase(item.requestId)).toBe("-");
    if (kind === "beforeList") {
      expect(item.requestId).not.toBe(fields.requestId);
      expect(phase(fields.requestId)).toBe("resolved");
      expect(receipt(fields.requestId)).toMatchObject({ status: "not-dispatched" });
    } else {
      expect(item.requestId).toBe(fields.requestId);
      expect(receipt(fields.requestId)).toMatchObject({ found: false });
    }
  }
  const beforeReplay = receipt(fields.requestId);
  const replay = f.writes.length;
  await f.web.serialSchedule(dispatch).catch(() => undefined);
  expect(f.writes).toHaveLength(replay);
  expect(f.launches()).toBe(launches);
  expect(receipt(fields.requestId)).toEqual(beforeReplay);
  expect(antigravityUpgradeBlocker(host, active.binding)).toBeNull();
  const pos = f.writes.length;
  const after = await sendSharedFixture(f.web, sessionId);
  expect(after.accepted).toBe(true);
  await f.finishTurn(sessionId);
  expect(f.launches() - launches).toBe(kind === "warm" ? 0 : 1);
  expect(f.writes.slice(pos).map((frame) => frame.method)).toEqual(
    kind === "warm" ? ["session/prompt"] : coldSendFrames,
  );
});
it.each([
  "same",
  "older",
  "turn",
  "normal",
  "cold send",
  "cold history",
  "released",
  "reopened",
] as const)("R2 zero receipt %s", async (kind) => {
  const { f, sessionId, attempt, worker } = await r2StartQueue("warm");
  const { before, fields, r, q, preceding } = attempt;
  const host = { dataDir: f.data, runtimeBootId: fields.runtimeBootId };
  const active = f.binding(sessionId);
  if (active.status !== "active") throw Error("not active");
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const getItem = () =>
    JSON.parse(
      String(
        db
          .prepare("SELECT record FROM claude_host_states WHERE record LIKE ?")
          .get("%" + fields.itemId + "%")!.record,
      ),
    ).work.find((x: { id: string }) => x.id === fields.itemId);
  const item = getItem();
  expect(item.originRequestId).toBe(q.requestId);

  expect(r.accepted).toBe(true);
  expect(item).toMatchObject({
    requestId: fields.requestId,
    originRequestId: q.requestId,
    status: "succeeded",
  });
  const cmd = () =>
    db
      .prepare("SELECT phase,evidence,result FROM managed_commands WHERE request_id=?")
      .get(fields.requestId)!;
  const task = () =>
    db
      .prepare("SELECT turn_id FROM orchestration_worker_tasks WHERE request_id=?")
      .get(q.requestId);
  const e = JSON.parse(String(cmd().evidence));
  const ack = JSON.parse(String(cmd().result));
  expect(ack).toMatchObject({ accepted: true, completed: false, requestId: fields.requestId });
  expect(e.agyPromptTerminal).toBeUndefined();
  if (kind === "turn" || kind === "released") {
    expect(
      db
        .prepare("UPDATE orchestration_worker_tasks SET turn_id=? WHERE request_id=?")
        .run(fields.requestId, q.requestId).changes,
    ).toBe(1);
    expect(task()?.turn_id).toBe(fields.requestId);
  }
  expect(f.writes.slice(before).map((x) => x.method)).toEqual(["session/prompt"]);
  if (kind !== "normal") {
    const boot = kind !== "older" ? e.runtimeBootId : "prior";
    const receipt = {
      ...ack,
      runtimeBootId: boot,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
    };
    const changes = db
      .prepare("UPDATE managed_commands SET evidence=?,result=? WHERE request_id=?")
      .run(
        JSON.stringify({ ...e, runtimeBootId: boot }),
        JSON.stringify(receipt),
        fields.requestId,
      ).changes;
    expect(changes).toBe(1);
  }
  await f.finishTurn(sessionId);
  expect(getItem()?.status).toBe("succeeded");
  if (kind === "released") {
    await worker.service.removeWorker("fixture-lead", sessionId);
    expect(
      db
        .prepare(
          "SELECT turn_id FROM orchestration_released_worker_tasks WHERE session_id=? AND request_id=?",
        )
        .get(sessionId, q.requestId),
    ).toMatchObject({ turn_id: fields.requestId });
  }
  let web = f.web;
  if (kind === "reopened") {
    await f.web.closeAsync();
    f.confirmExit();
    web = f.restartHost();
    onTestFinished(() => web.closeAsync());
    host.runtimeBootId = web.antigravitySessionProvider().host.runtimeBootId;
  } else if (kind.startsWith("cold")) expect(f.confirmExit()).toBe(true);
  const launches = f.launches();
  const offset = f.writes.length;
  const diag = readAntigravityUpgradeBlockers(host, active.binding, { receiptDeviceId: deviceId });
  const block = antigravityUpgradeBlocker(host, active.binding);
  if (kind !== "normal") {
    const damaged = { attribution: "unverified", acceptance: "possibly-dispatched" };
    if (kind === "reopened") {
      // A completed parent does not prove the reopened derived work.
      expect(block).toEqual({
        reason: "derived-work-unverified",
      });
      expect(diag.blockers).toMatchObject([damaged]);
    } else {
      expect(block).toMatchObject({ reason: "derived-work-unverified" });
      expect(diag.blockers).toMatchObject([damaged]);
    }
    expect(
      readAntigravityUpgradeBlockers(
        host,
        active.binding,
        { receiptDeviceId: deviceId },
        { requestId: fields.requestId },
      ).blockers,
    ).toMatchObject([damaged]);
    expect(JSON.stringify(diag)).not.toContain(fields.requestId);
  }
  if (kind === "cold history")
    await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
      "control-outcome-unconfirmed",
    );
  else {
    const sent = await sendSharedFixture(web, sessionId);
    expect(sent.accepted).toBe(kind === "normal");
    if (sent.accepted) await f.finishTurn(sessionId);
  }
  expect(f.launches()).toBe(launches);
  expect(f.writes.length - offset).toBe(kind === "normal" ? 1 : 0);
  expect(Boolean(block)).toBe(kind !== "normal");
  expect(diag.blockers.length > 0).toBe(kind !== "normal");
});

it.each(
  [
    "normal",
    "two-confirmed",
    "ledger-key",
    "mixed-keys",
    "origin-only",
    "denied-plus-success",
    "unrelated",
    "other-workspace",
    "other-binding",
    "send-unknown",
    "send-wrong",
    "send-without-terminal",
    "cleared",
    "create-unknown",
    "create-unknown-status",
    "create-other-mode",
    "send-unknown-status",
    "send-other-mode",
    "send-in-flight-other-store",
    "send-in-flight-same-store",
    "restart-lost",
    "restart-confirmed",
    "claim-current",
    "claim-device",
    "claim-fingerprint",
    "claim-released",
    "send-previous-host",
    "send-other-store",
    "send-same-store",
  ]
    .flatMap((kind) => ["hot", "cold", "history"].map((route) => ({ kind, route })))
    .concat({
      kind: "send-previous-host",
      route: "reopened",
    }),
)("R2 identity $kind $route", async ({ kind, route }) => {
  const f = fixture(),
    original = randomUUID(),
    id = randomUUID(),
    other = "fixture-neighbor";
  const c = await f.create(original);
  expect(c.accepted).toBe(true);
  const { sessionId } = c;
  await f.finishTurn(sessionId);
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const record = f.binding(sessionId);
  if (record.status !== "active") throw Error("binding");
  const b = record.binding;
  const get = (rid: string) =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(rid)!;
  const row = get(original),
    e = JSON.parse(String(row.evidence)),
    result = JSON.parse(String(row.result));
  expect(row.session_id).toBe("antigravity-create:" + original);
  expect(result).toMatchObject({ requestId: original, accepted: true, completed: true, sessionId });
  expect(e.agyPromptTerminal).toBeTruthy();
  const host = { dataDir: f.data, runtimeBootId: e.runtimeBootId };
  function extra(key: string, ev: Record<string, unknown>, r?: Record<string, unknown>) {
    expect(claimManagedCommand(f.data, id, key, id, deviceId, ev)).toBeNull();
    dispatchManagedCommand(f.data, id);
    if (r) finishManagedCommand(f.data, id, r);
  }
  const synth = "antigravity-create:" + id;
  const plain = {
    workspaceId,
    operation: "create",
    runtimeBootId: "prior",
    executionMode: e.executionMode,
  };
  const second = { ...result, requestId: id };
  const unrelated = {
    ...e,
    agyCreateSessionId: other,
    nativeId: randomUUID(),
    agyPromptTerminal: undefined,
  };
  if (kind === "two-confirmed") extra(synth, e, second);
  if (kind === "ledger-key" || kind === "mixed-keys") {
    expect(
      db
        .prepare("UPDATE managed_commands SET session_id=? WHERE request_id=?")
        .run(sessionId, original).changes,
    ).toBe(1);
    if (kind === "mixed-keys") extra(synth, e, second);
  }
  if (kind === "origin-only") extra(other, { ...plain, agyCreateSessionId: sessionId });
  if (kind === "denied-plus-success") {
    expect(e.agyFirstPromptWritten).not.toBe(false);
    expect(
      db
        .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
        .run(JSON.stringify({ ...e, agyFirstPromptWritten: false }), original).changes,
    ).toBe(1);
  }
  if (kind === "other-workspace") extra(synth, { ...plain, workspaceId: "other" });
  if (kind === "other-binding") extra(synth, { ...unrelated, agyCreateSessionId: undefined });
  if (kind === "unrelated") extra(synth, unrelated);
  if (kind === "send-wrong" || kind === "send-unknown" || kind === "send-without-terminal") {
    const sent = await sendSharedFixture(f.web, sessionId);
    expect(sent.accepted).toBe(true);
    await f.finishTurn(sessionId);
    const r = get(sent.requestId),
      receipt = JSON.parse(String(r.result));
    expect(JSON.parse(String(r.evidence)).agyPromptTerminal).toBeTruthy();
    const updated =
      kind === "send-wrong"
        ? { ...receipt, requestId: randomUUID() }
        : kind === "send-unknown"
          ? { ...receipt, accepted: false, completed: false, controlOutcome: "unknown" }
          : receipt;
    if (kind === "send-without-terminal")
      expect(
        db
          .prepare(
            "UPDATE managed_commands SET evidence=json_remove(evidence,'$.agyPromptTerminal') WHERE request_id=?",
          )
          .run(sent.requestId).changes,
      ).toBe(1);
    expect(
      db
        .prepare("UPDATE managed_commands SET result=? WHERE request_id=?")
        .run(JSON.stringify(updated), sent.requestId).changes,
    ).toBe(1);
  }
  if (kind === "create-unknown" || kind === "create-unknown-status" || kind === "create-other-mode")
    expect(
      db
        .prepare("UPDATE managed_commands SET result=json_set(result,?,?) WHERE request_id=?")
        .run(
          kind === "create-unknown"
            ? "$.outcome"
            : kind === "create-other-mode"
              ? "$.executionMode"
              : "$.status",
          kind === "create-other-mode" ? "devin-print" : "unknown",
          original,
        ).changes,
    ).toBe(1);
  if (kind.startsWith("restart-")) {
    const { runtimeBootId, revision, turnId } = await f.live(sessionId);
    if (kind === "restart-lost") {
      // Only this fixture's restart completion loses its commit.
      db.exec(`CREATE TRIGGER lose_restart BEFORE UPDATE OF result ON managed_commands
        WHEN NEW.request_id='${id}' BEGIN SELECT RAISE(ABORT,'synthetic lost final write'); END`);
    }
    const restart = restartFixtureWorker(
      f.web.sessionProviders,
      {
        sessionId,
        workspaceId,
        requestId: id,
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        turnId,
        experimentalEnabled: true,
      },
      vi.fn(),
    );
    if (kind === "restart-lost") {
      await expect(restart).rejects.toThrow("synthetic lost final write");
      db.exec("DROP TRIGGER lose_restart");
      expect(get(id)).toMatchObject({ phase: "dispatched", result: null });
    } else {
      expect(await restart).toMatchObject({ accepted: true });
      expect(get(id).phase).toBe("resolved");
    }
  }
  if (kind.startsWith("claim-")) {
    const claim = claimAntigravityCreate(
      host,
      { requestId: id, deviceId, workspaceId },
      "create-proof",
    );
    expect(claim.previous).toBeNull();
    onTestFinished(() => {
      claim.release();
    });
    if (kind === "claim-released") claim.release();
    if (kind === "claim-device" || kind === "claim-fingerprint") {
      const field = kind === "claim-device" ? "device_id" : "fingerprint";
      expect(
        db.prepare(`UPDATE managed_commands SET ${field}='different' WHERE request_id=?`).run(id)
          .changes,
      ).toBe(1);
    }
  }
  let terminalRequestId: string | undefined;
  const unfinishedSource = kind.startsWith("send-in-flight-");
  if (
    unfinishedSource ||
    [
      "send-previous-host",
      "send-other-store",
      "send-same-store",
      "send-unknown-status",
      "send-other-mode",
    ].includes(kind)
  ) {
    const witnessed = Promise.withResolvers<void>();
    const persistTerminal = promptTerminal.recordAntigravityPromptTerminal;
    const terminalSpy = vi
      .spyOn(promptTerminal, "recordAntigravityPromptTerminal")
      .mockImplementation((...args) => {
        const recorded = persistTerminal(...args);
        witnessed.resolve();
        return recorded;
      });
    const sent = await sendSharedFixture(f.web, sessionId);
    expect(sent.accepted).toBe(true);
    terminalRequestId = sent.requestId;
    if (unfinishedSource) {
      const evidence = JSON.parse(String(get(sent.requestId).evidence));
      expect(evidence.agyPromptTerminal).toBeUndefined();
      expect(evidence.cliDatabaseIdentity).toBe(e.cliDatabaseIdentity);
      const identity =
        kind === "send-in-flight-same-store" ? e.cliDatabaseIdentity : "different-fixture-database";
      expect(
        db
          .prepare(
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.cliDatabaseIdentity',?) WHERE request_id=?",
          )
          .run(identity, sent.requestId).changes,
      ).toBe(1);
    }
    await f.finishTurn(sessionId);
    await witnessed.promise;
    terminalSpy.mockRestore();
    const r = get(sent.requestId);
    const evidence = JSON.parse(String(r.evidence));
    const receipt = JSON.parse(String(r.result));
    const sameStoreInFlight = kind === "send-in-flight-same-store";
    // This matrix row used to assert the stale incomplete receipt after a completed turn.
    expect(receipt).toMatchObject({
      accepted: true,
      completed: sameStoreInFlight || !unfinishedSource,
    });
    if (unfinishedSource && !sameStoreInFlight) expect(evidence.agyPromptTerminal).toBeUndefined();
    else if (sameStoreInFlight) {
      expect(evidence.agyPromptTerminal).toMatchObject({ outcome: "completed" });
      expect(evidence.cliDatabaseIdentity).toBe(e.cliDatabaseIdentity);
    } else {
      expect(evidence.agyPromptTerminal).toMatchObject({ outcome: "completed" });
      expect(evidence.cliDatabaseIdentity).toBe(e.cliDatabaseIdentity);
    }
    if (kind === "send-unknown-status") receipt.status = "unknown";
    if (kind === "send-other-mode") receipt.executionMode = "devin-print";
    if (kind === "send-previous-host" && route !== "reopened")
      evidence.runtimeBootId = receipt.runtimeBootId = "previous";
    if (kind === "send-other-store") evidence.cliDatabaseIdentity = "different-fixture-database";
    if (!unfinishedSource && kind !== "send-same-store" && route !== "reopened") {
      expect(
        db
          .prepare("UPDATE managed_commands SET evidence=?, result=? WHERE request_id=?")
          .run(JSON.stringify(evidence), JSON.stringify(receipt), sent.requestId).changes,
      ).toBe(1);
    }
  }
  if (kind === "cleared")
    extra(
      synth,
      { ...plain, agyCreateSessionId: null },
      {
        requestId: id,
        runtimeBootId: "prior",
        sessionId: null,
        controlOutcome: "not-dispatched",
        accepted: false,
        completed: false,
      },
    );
  let web = f.web;
  if (route === "reopened") {
    await web.closeAsync();
    f.confirmExit();
    web = f.restartHost();
    onTestFinished(() => web.closeAsync());
    host.runtimeBootId = web.antigravitySessionProvider().host.runtimeBootId;
    expect(host.runtimeBootId).not.toBe(e.runtimeBootId);
  } else if (route !== "hot") expect(f.confirmExit()).toBe(true);
  const start = f.writes.length,
    n = f.launches();
  const diag = readAntigravityUpgradeBlockers(host, b, { receiptDeviceId: deviceId });
  const block = antigravityUpgradeBlocker(host, b);
  const gate = antigravityResumeBlocker(
    host,
    b,
    e.cliDatabaseIdentity,
    route === "history" ? "read" : "send",
  );
  const strict = antigravityResumeBlocker(host, b, e.cliDatabaseIdentity);
  const expectedReason =
    kind === "send-other-store" || kind === "send-in-flight-other-store"
      ? "native-store-unverified"
      : [
            "restart-lost",
            "claim-device",
            "claim-fingerprint",
            "claim-released",
            "send-unknown-status",
            "send-other-mode",
          ].includes(kind)
        ? kind === "send-previous-host"
          ? "first-write-unverified"
          : "old-outcome-unconfirmed"
        : kind === "send-wrong" || kind === "send-unknown"
          ? "old-outcome-unconfirmed"
          : "first-write-unverified";
  expect
    .soft(strict?.reason)
    .toBe(kind === "send-without-terminal" ? "old-outcome-unconfirmed" : expectedReason);
  expect(f.writes).toHaveLength(start);
  expect(f.launches()).toBe(n);
  const ok =
    route === "history"
      ? await f.readers.events({ sessionId, limit: 10 }).then(
          () => true,
          () => false,
        )
      : (await sendSharedFixture(web, sessionId)).accepted === true;
  if (ok && route !== "history" && route !== "reopened") await f.finishTurn(sessionId);
  if (route === "reopened")
    expect(JSON.parse(String(get(terminalRequestId!).result))).toMatchObject({
      accepted: true,
      completed: true,
      runtimeBootId: e.runtimeBootId,
    });
  const healthy =
    ["normal", "unrelated", "other-workspace", "other-binding", "cleared"].includes(kind) ||
    ["restart-confirmed", "claim-current", "send-same-store", "send-in-flight-same-store"].includes(
      kind,
    );
  if (
    [
      "restart-lost",
      "claim-device",
      "claim-fingerprint",
      "claim-released",
      "create-unknown",
      "create-unknown-status",
      "create-other-mode",
      "send-unknown-status",
      "send-other-mode",
      "send-in-flight-other-store",
      "send-previous-host",
      "send-other-store",
    ].includes(kind)
  ) {
    if (kind === "send-previous-host") {
      // The changed physical/runtime source fences the old send on every
      // route. The upgrade report need not invent a blocker for that row.
      expect(block).toBeNull();
      expect(gate?.reason).toBe("first-write-unverified");
      expect(diag).toMatchObject({ status: "readable", blockers: [] });
    } else {
      expect.soft(block?.reason).toBe(expectedReason);
      expect.soft(gate?.reason).toBe(expectedReason);
      expect.soft(diag).toMatchObject({ status: "readable", blockers: [expect.any(Object)] });
    }
    const report = readAntigravityUpgradeBlockers(
      host,
      b,
      { receiptDeviceId: deviceId },
      {
        requestId:
          terminalRequestId ??
          (kind.startsWith("create-unknown") || kind === "create-other-mode" ? original : id),
      },
    );
    expect.soft(report.blockers).toEqual(diag.blockers);
    if (terminalRequestId && kind !== "send-previous-host") {
      expect.soft(report.blockers[0]).toMatchObject({
        acceptance:
          kind === "send-unknown-status" || kind === "send-other-mode"
            ? "possibly-dispatched"
            : "accepted",
        missing: expect.arrayContaining(["descendant-write-rights"]),
      });
      if (unfinishedSource || kind === "send-unknown-status" || kind === "send-other-mode")
        expect.soft(report.blockers[0]?.missing).toContain("parent-terminal");
      else expect.soft(report.blockers[0]?.missing).not.toContain("parent-terminal");
    }
    if (kind === "restart-lost")
      expect.soft(report.blockers[0]?.acceptance).toBe("possibly-dispatched");
  }
  const resident = kind === "send-without-terminal";
  const residentAllowed = resident && route === "hot";
  if (resident) {
    expect(block).toBeNull();
    expect(gate).toMatchObject({
      reason: "old-outcome-unconfirmed",
      blockingRequestId: expect.any(String),
    });
    expect(diag.blockers).toEqual([]);
    expect(
      readAntigravityUpgradeBlockers(
        host,
        b,
        { receiptDeviceId: deviceId },
        { requestId: gate?.blockingRequestId },
      ),
    ).toMatchObject({
      status: "readable",
      blockers: [{ acceptance: "accepted", missing: expect.arrayContaining(["parent-terminal"]) }],
    });
  }
  const coldHistoryAllowed =
    healthy &&
    route === "history" &&
    !["restart-confirmed", "send-same-store", "send-in-flight-same-store"].includes(kind);
  expect.soft(ok).toBe(coldHistoryAllowed || residentAllowed || (healthy && route !== "history"));
  expect.soft(f.launches() - n).toBe(route === "cold" && (healthy || residentAllowed) ? 1 : 0);
  expect
    .soft(f.writes.slice(start).map((frame) => frame.method))
    .toEqual(
      coldHistoryAllowed || residentAllowed || (healthy && route !== "history")
        ? route === "hot"
          ? ["session/prompt"]
          : route === "cold"
            ? coldSendFrames
            : []
        : [],
    );
  if (!resident && kind !== "send-previous-host") {
    expect.soft(Boolean(block)).toBe(!healthy);
    expect.soft(Boolean(gate)).toBe(!healthy);
    expect(diag.blockers.length > 0).toBe(!healthy);
  }
});

it.each([
  { kind: "single-zero", blockers: 0 },
  { kind: "second-origin", blockers: 2 },
  { kind: "other-origin", blockers: 0 },
  { kind: "two-zeros", blockers: 2 },
  { kind: "other-workspace", blockers: 0 },
  { kind: "legacy-unknown", blockers: 1 },
  { kind: "control-unknown", blockers: 1 },
  { kind: "completed-conflict", blockers: 1 },
  { kind: "completion-observed", blockers: 1 },
  { kind: "completion-not-observed", blockers: 0 },
  { kind: "other result mode", blockers: 1 },
  { kind: "omitted result mode", blockers: 0 },
  { kind: "private null-compatible scope", blockers: 0 },
  { kind: "private wrong request", blockers: 1 },
  { kind: "private wrong session", blockers: 1 },
  { kind: "private refusal conflict", blockers: 1 },
  { kind: "private unknown outcome", blockers: 1 },
  { kind: "private completion observed", blockers: 1 },
] as const)("R2 strict $kind", async ({ kind, blockers }) => {
  const f = fixture(),
    nativeId = randomUUID(),
    original = randomUUID();
  f.reuseNextNativeId(nativeId);
  const refusal = vi
    .spyOn(AntigravityManagedRunner.prototype, "send")
    .mockRejectedValueOnce(new AcpUndispatchedError("operation-busy"));
  expect(await f.create(original)).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(refusal).toHaveBeenCalledOnce();
  refusal.mockRestore();
  const sessionId = f.store.sessions.id("antigravity", nativeId);
  const b = f.binding(sessionId);
  if (b.status !== "active") throw Error("missing");
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const row = db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(original)!;
  const e = JSON.parse(String(row.evidence)),
    ack = JSON.parse(String(row.result));
  expect(e.agyFirstPromptWritten).toBe(false);
  expect(e.cliDatabaseIdentity).toBeTruthy();
  const id = randomUUID();
  if (kind === "two-zeros") {
    expect(claimManagedCommand(f.data, id, "antigravity-create:" + id, id, deviceId, e)).toBeNull();
    dispatchManagedCommand(f.data, id);
    finishManagedCommand(f.data, id, { ...ack, requestId: id });
  } else if (
    kind === "legacy-unknown" ||
    kind === "control-unknown" ||
    kind === "completed-conflict" ||
    kind === "completion-observed" ||
    kind === "completion-not-observed" ||
    kind === "other result mode" ||
    kind === "omitted result mode"
  ) {
    const contradictingReceipt = {
      ...ack,
      ...(kind === "legacy-unknown" && { outcome: "unknown" }),
      ...(kind === "control-unknown" && { controlOutcome: "unknown" }),
      ...(kind === "completed-conflict" && { completed: true }),
      ...(kind === "completion-observed" && { completionObserved: true }),
      ...(kind === "completion-not-observed" && { completionObserved: false }),
      ...(kind === "other result mode" && { executionMode: "devin-print" }),
      ...(kind === "omitted result mode" && { executionMode: undefined }),
    };
    expect(
      db
        .prepare("UPDATE managed_commands SET result=? WHERE request_id=?")
        .run(JSON.stringify(contradictingReceipt), original).changes,
    ).toBe(1);
  } else if (kind.startsWith("private ")) {
    const evidence = {
      ...e,
      requestId: kind === "private wrong request" ? id : original,
      sessionId: kind === "private wrong session" ? randomUUID() : sessionId,
      ...(kind === "private refusal conflict" && { controlOutcome: "accepted" }),
      ...(kind === "private unknown outcome" && { outcome: "unknown" }),
      ...(kind === "private completion observed" && { completionObserved: true }),
    };
    expect(
      db
        .prepare("UPDATE managed_commands SET evidence=?,result=? WHERE request_id=?")
        .run(JSON.stringify(evidence), JSON.stringify({ ...ack, sessionId: null }), original)
        .changes,
    ).toBe(1);
  } else if (kind !== "single-zero") {
    const evidence = {
      workspaceId: kind === "other-workspace" ? "elsewhere" : workspaceId,
      executionMode: e.executionMode,
      runtimeBootId: e.runtimeBootId,
      operation: "create",
      agyCreateSessionId: kind === "second-origin" ? sessionId : "other-session",
    };
    expect(claimManagedCommand(f.data, id, "other-session", id, deviceId, evidence)).toBeNull();
    dispatchManagedCommand(f.data, id);
  }
  await f.web.closeAsync();
  f.confirmExit();
  const web = f.restartHost();
  onTestFinished(() => web.closeAsync());
  const worker = await assignedWorker(
    f,
    sessionId,
    new AsyncLocalStorage(),
    undefined,
    undefined,
    web,
  );
  worker.service.setWorkerRole("fixture-lead", sessionId, {
    label: "Fixture",
    description: "Synthetic",
  });
  const before = f.writes.length,
    host = {
      dataDir: f.data,
      runtimeBootId: web.antigravitySessionProvider().host.runtimeBootId,
    };
  expect(host.runtimeBootId).not.toBe(e.runtimeBootId);
  const processes = f.launches();
  const direct = antigravityUpgradeBlocker(host, b.binding);
  const strict = antigravityResumeBlocker(host, b.binding, e.cliDatabaseIdentity);
  const ordinaryRead = antigravityResumeBlocker(host, b.binding, e.cliDatabaseIdentity, "read");
  const ordinarySend = antigravityResumeBlocker(host, b.binding, e.cliDatabaseIdentity, "send");
  const diag = readAntigravityUpgradeBlockers(host, b.binding, { receiptDeviceId: deviceId });
  const scope = { receiptDeviceId: deviceId };
  const detail = readAntigravityUpgradeBlockers(host, b.binding, scope, { requestId: id });
  const originalDetail = readAntigravityUpgradeBlockers(host, b.binding, scope, {
    requestId: original,
  });
  const reason = blockers ? "first-write-unverified" : undefined;
  expect.soft(direct?.reason).toBe(reason);
  expect.soft(strict?.reason).toBe(reason);
  expect.soft(ordinaryRead?.reason).toBe("first-write-unverified");
  expect.soft(ordinarySend?.reason).toBe(reason);
  expect.soft(diag.status).toBe("readable");
  expect.soft(diag.blockers).toHaveLength(blockers);
  expect.soft(detail.blockers).toHaveLength(blockers === 2 ? 1 : 0);
  expect.soft(originalDetail.blockers).toHaveLength(blockers ? 1 : 0);
  if (blockers === 2) {
    expect.soft(JSON.stringify(detail)).not.toContain(id);
    expect.soft(JSON.stringify(originalDetail)).not.toContain(original);
  }
  expect(f.writes).toHaveLength(before);
  expect(f.launches()).toBe(processes);
  const response = await worker.send();
  if (response.accepted) await f.finishTurn(sessionId);
  expect.soft(response.accepted).toBe(blockers === 0);
  expect
    .soft(f.writes.slice(before).map((frame) => frame.method))
    .toEqual(blockers ? [] : coldSendFrames);
  expect.soft(f.launches() - processes).toBe(blockers ? 0 : 1);
});

async function originalWorkerTurn(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  queue: boolean,
) {
  await f.finishTurn(sessionId);
  const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
  worker.service.lanes.workerReads = {
    antigravity: (...args) => f.web.antigravitySessionProvider().workerReadSnapshot(...args),
  };
  const first = f.writes.length;
  const sent = await worker.send();
  expect(sent).toMatchObject({ accepted: true, operation: "send", requestId: expect.any(String) });
  expect(f.writes.slice(first).map(({ method }) => method)).toEqual(["session/prompt"]);
  if (!queue) return { worker, attemptId: sent.requestId as string };

  const queued = await worker.send();
  expect(queued).toMatchObject({ accepted: true, operation: "queue-add" });
  expect(f.writes).toHaveLength(first + 1);
  await f.finishTurn(sessionId);
  const start = f.writes.length;
  const schedule = (await f.web.serialScheduleList()).find(({ next }) => next);
  if (!schedule?.next) throw new Error("expected queued Worker send");
  const fields = {
    sessionId,
    requestId: schedule.next.requestId,
    deviceId: schedule.next.deviceId,
    runtimeBootId: schedule.runtimeBootId,
    expectedRevision: schedule.revision,
    itemId: schedule.next.itemId,
  };
  expect(fields.requestId).not.toBe(queued.requestId);
  const prepared = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
  expect(prepared).toMatchObject({ accepted: true });
  const dispatched = await f.web.serialSchedule({
    ...fields,
    operation: "schedule-dispatch",
    permitId: prepared.permitId,
    restrictNativePolicy: false,
  });
  expect(dispatched).toMatchObject({ accepted: true });
  expect(f.writes.slice(start)).toMatchObject([
    { method: "session/prompt", params: { sessionId: f.nativeId(sessionId) } },
  ]);
  return { worker, queued, dispatch: fields, attemptId: fields.requestId };
}

async function originalControlRequest(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  action: "stop" | "reject",
  wrongTarget = false,
) {
  const live = await f.live(sessionId);
  if (!live.turnId) throw new Error("expected an active original turn");
  return {
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    turnId: action === "stop" && wrongTarget ? randomUUID() : live.turnId,
    ...(action === "stop"
      ? { operation: "stop" }
      : { operation: "approve", approvalId: wrongTarget ? "888" : "900", decision: "decline" }),
  };
}

it.each(
  (
    [
      "create",
      "lost create receipt",
      "wrong target then control",
      "direct Worker send",
      "active queue head",
      "new turn after queue head",
      "wrong target then new turn",
      "controlled queue head then new turn",
    ] as const
  ).flatMap((scenario) => (["stop", "reject"] as const).map((action) => ({ scenario, action }))),
)("AGY original turn: $scenario ($action)", async ({ scenario, action }) => {
  const f = fixture();
  const createId = randomUUID();
  const ledger = openManagedLedger(f.data, true)!;
  onTestFinished(() => ledger.close());
  const command = (requestId: string) =>
    ledger
      .prepare(
        "SELECT session_id,device_id,phase,evidence,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
      )
      .get(requestId);

  const lost = scenario === "lost create receipt";
  if (lost)
    ledger.exec(`
      CREATE TRIGGER fail_original_result BEFORE UPDATE OF result ON managed_commands
      WHEN NEW.request_id='${createId}'
      BEGIN SELECT RAISE(ABORT, 'fixture failed to record create result'); END
    `);
  const created = await f.create(createId);
  const initialPrompt = f.writes.find(({ method }) => method === "session/prompt");
  if (!initialPrompt) throw new Error("expected an original create prompt");
  const sessionId = f.sessionForNative(initialPrompt.params.sessionId);
  if (lost) {
    expect(created).toMatchObject({ controlOutcome: "unknown" });
    expect(command(createId)).toMatchObject({ phase: "dispatched", result: null });
    ledger.exec("DROP TRIGGER fail_original_result");
  } else {
    expect(created).toMatchObject({ accepted: true, sessionId });
  }

  let scheduled: Awaited<ReturnType<typeof originalWorkerTurn>> | undefined;
  switch (scenario) {
    case "direct Worker send":
      await originalWorkerTurn(f, sessionId, false);
      break;
    case "active queue head":
    case "controlled queue head then new turn":
    case "new turn after queue head":
      scheduled = await originalWorkerTurn(f, sessionId, true);
      if (scenario === "new turn after queue head") {
        await f.finishTurn(sessionId);
        expect(await scheduled.worker.send()).toMatchObject({ accepted: true, operation: "send" });
      }
      break;
  }
  if (action === "reject")
    await f.awaitApproval(sessionId, 900n, "reject_once", "fixture-tool", true, {
      optionId: "decline",
    });

  const launches = f.launches();
  const start = f.writes.length;
  const initialReceipt = f.receipt(createId);
  const queueReceipt = scheduled?.queued && f.receipt(scheduled.queued.requestId);
  const dispatch = scheduled?.dispatch;
  const queueInFlight =
    dispatch &&
    (scenario === "active queue head" || scenario === "controlled queue head then new turn");
  const originalId = queueInFlight ? dispatch.requestId : lost ? createId : undefined;
  const original = originalId ? command(originalId) : undefined;
  const originalEvidence = original ? JSON.parse(String(original.evidence)) : undefined;
  const dispatchReceipt = () =>
    dispatch &&
    readControlReceipt(f.data, { requestId: dispatch.requestId, deviceId: dispatch.deviceId });
  const originalReceipt = dispatchReceipt();
  if (dispatch) {
    const dispatchCompletedBeforeControl = scenario === "new turn after queue head";
    expect(command(dispatch.requestId)).toMatchObject({
      session_id: sessionId,
      device_id: dispatch.deviceId,
      phase: "resolved",
    });
    expect(originalReceipt).toMatchObject({
      found: true,
      status: "accepted",
      requestId: dispatch.requestId,
      sessionId,
      operation: "send",
      runtimeBootId: dispatch.runtimeBootId,
      completionObserved: dispatchCompletedBeforeControl,
      ack: {
        accepted: true,
        completed: dispatchCompletedBeforeControl,
        requestId: dispatch.requestId,
        sessionId,
      },
    });
  }
  if (originalId) {
    expect(originalEvidence).toMatchObject(
      lost
        ? { agyCreateSessionId: sessionId, nativeId: f.nativeId(sessionId), operation: "create" }
        : { nativeId: f.nativeId(sessionId), operation: "send" },
    );
    expect(originalEvidence).not.toHaveProperty("agyPromptTerminal");
  }
  if (scenario.startsWith("wrong target")) {
    const request = await originalControlRequest(f, sessionId, action, true);
    const result = await f.web.managedControl(request, false);
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      requestId: request.requestId,
    });
    expect(f.receipt(request.requestId)).toMatchObject({
      found: true,
      status: "not-dispatched",
      requestId: request.requestId,
    });
    expect(await f.web.managedControl(request, false)).toEqual(result);
    expect(f.writes).toHaveLength(start);
  }

  if (scenario === "wrong target then new turn") {
    await f.finishTurn(sessionId);
  } else {
    const request = await originalControlRequest(f, sessionId, action);
    const prompt = f.writes.slice(0, start).findLast(({ method }) => method === "session/prompt");
    if (!prompt) throw new Error("expected a prompt for the original turn");
    expect(request.turnId).toBe(String(prompt.id));
    if (action === "stop") f.holdCancelReply();
    const terminal = Promise.withResolvers<void>();
    if (queueInFlight) {
      const record = promptTerminal.recordAntigravityPromptTerminal;
      vi.spyOn(promptTerminal, "recordAntigravityPromptTerminal").mockImplementation((...args) => {
        record(...args);
        if (args[1].requestId === originalId) terminal.resolve();
      });
    }
    const result = await f.web.managedControl(request, false);
    expect(result).toMatchObject({ accepted: true, sessionId, requestId: request.requestId });
    expect(f.writes.slice(start)).toMatchObject(
      action === "stop"
        ? [{ method: "session/cancel", params: { sessionId: f.nativeId(sessionId) } }]
        : [{ id: 900n, result: { outcome: { outcome: "selected", optionId: "decline" } } }],
    );
    expect(f.receipt(request.requestId)).toMatchObject({
      found: true,
      status: "accepted",
      requestId: request.requestId,
    });
    expect(await f.web.managedControl(request, false)).toEqual(result);
    expect(f.writes).toHaveLength(start + 1);
    expect(f.receipt(createId)).toEqual(initialReceipt);
    if (scheduled?.queued) expect(f.receipt(scheduled.queued.requestId)).toEqual(queueReceipt);
    if (dispatch) expect(dispatchReceipt()).toEqual(originalReceipt);
    if (originalId) expect(command(originalId)).toEqual(original);
    if (lost) expect(command(createId)).toMatchObject({ phase: "dispatched", result: null });

    await f.finishTurn(sessionId, action === "stop" ? "cancelled" : "end_turn");
    if (queueInFlight) {
      await terminal.promise;
      const settled = command(dispatch.requestId);
      expect(JSON.parse(String(settled?.evidence)).agyPromptTerminal).toEqual({
        rpcId: String(prompt.id),
        outcome: action === "stop" ? "cancelled" : "completed",
        at: expect.any(Number),
      });
      // The old matrix asserted the stale incomplete result despite a completed terminal.
      expect(JSON.parse(String(settled?.result))).toMatchObject({
        completed: action !== "stop",
        completionObserved: action !== "stop",
      });
      if (action === "stop") {
        expect(settled.ledger_row_state).toBe("resolved");
        expect(["unknown-unproven", "unknown-fenced"]).toContain(settled.preservation_state);
        expect(settled.settlement_state).toBe("withheld");
      }
      expect(dispatchReceipt()).toMatchObject({
        status: action === "stop" ? "unknown" : "accepted",
        completionObserved: action !== "stop",
      });
    }
    if (lost) expect(command(createId)).toEqual(original);
  }

  if (scenario.endsWith("then new turn")) {
    const next = f.writes.length;
    const nextSend = await sendSharedFixture(f.web, sessionId);
    if (scenario === "controlled queue head then new turn" && action === "stop") {
      // The cancelled parent is withheld, so a successor cannot auto-resume
      // from the old queue head without a fresh explicit intent.
      expect(nextSend).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(f.writes.slice(next)).toEqual([]);
    } else {
      expect(nextSend).toMatchObject({ accepted: true });
      expect(f.writes.slice(next)).toMatchObject([
        { method: "session/prompt", params: { sessionId: f.nativeId(sessionId) } },
      ]);
      await f.finishTurn(sessionId);
    }
  }
  expect(f.launches()).toBe(launches);
});

it.each(
  (["stop", "reject"] as const).flatMap((action) =>
    (["authority revoked", "turn ended", "connection replaced"] as const).map((scenario) => ({
      action,
      scenario,
    })),
  ),
)("AGY original turn: $action writes nothing when $scenario", async ({ action, scenario }) => {
  const f = fixture();
  const { sessionId } = await f.create();
  if (action === "reject")
    await f.awaitApproval(sessionId, 900n, "reject_once", "fixture-tool", true, {
      optionId: "decline",
    });
  const request = await originalControlRequest(f, sessionId, action);
  const authority = vi.fn(() => {
    throw new AcpUndispatchedError("permission-denied");
  });
  if (scenario !== "authority revoked") await f.finishTurn(sessionId);
  if (scenario === "connection replaced") {
    expect(f.confirmExit()).toBe(true);
    expect(await sendSharedFixture(f.web, sessionId)).toMatchObject({ accepted: true });
    if (action === "reject")
      await f.awaitApproval(sessionId, 900n, "reject_once", "new-tool", true, {
        optionId: "decline",
      });
  }
  const live = await f.live(sessionId);
  if (scenario === "connection replaced") expect(live.turnId).not.toBe(request.turnId);
  const launches = f.launches();
  const start = f.writes.length;
  const result = await f.web.managedControl(
    { ...request, expectedRevision: live.revision },
    false,
    scenario === "authority revoked" ? { delegated: true, beforeWorkerDispatch: authority } : {},
  );
  expect(result).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    requestId: request.requestId,
  });
  expect(f.writes).toHaveLength(start);
  expect(f.launches()).toBe(launches);
  if (scenario === "authority revoked") expect(authority).toHaveBeenCalledOnce();
  if (scenario !== "turn ended") await f.finishTurn(sessionId);
});

it("AGY original turn: a reject option requires unambiguous native semantics", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.awaitApproval(sessionId, 900n, "reject_once", "fixture-tool", true, {
    optionId: "decline",
    alternatives: [{ optionId: "other-decline", name: "Other decline", kind: "reject_once" }],
  });
  const request = await originalControlRequest(f, sessionId, "reject");
  const launches = f.launches();
  const start = f.writes.length;
  const result = await f.web.managedControl(request, false);
  expect(result).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    requestId: request.requestId,
  });
  expect(f.writes).toHaveLength(start);
  expect(f.launches()).toBe(launches);
  await f.finishTurn(sessionId);
});

it.each(["allow_once", "reject_once", "retired lease"] as const)(
  "AGY original turn: unresolved work grants only fixed rejection at the original write point (%s)",
  async (kind) => {
    const f = fixture();
    const createId = randomUUID();
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    db.exec(`CREATE TRIGGER drop_original_receipt BEFORE UPDATE OF result ON managed_commands
      WHEN NEW.request_id='${createId}' BEGIN SELECT RAISE(ABORT, 'fixture receipt unavailable'); END`);
    expect(await f.create(createId)).toMatchObject({ controlOutcome: "unknown" });
    const first = f.writes.find(({ method }) => method === "session/prompt")!;
    const sessionId = f.sessionForNative(first.params.sessionId);
    await f.awaitApproval(
      sessionId,
      900n,
      kind === "allow_once" ? kind : "reject_once",
      "fixture-tool",
      true,
      { optionId: "decline" },
    );
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("missing original binding");
    const request = await originalControlRequest(f, sessionId, "reject");
    expect(
      antigravityUpgradeBlocker(
        { dataDir: f.data, runtimeBootId: String(request.runtimeBootId) },
        binding.binding,
      ),
    ).toMatchObject({ reason: "first-write-unverified" });
    if (kind === "retired lease") f.retireSlotLease();
    const start = f.writes.length,
      launches = f.launches();
    if (kind === "reject_once") {
      await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toBeInstanceOf(
        ActiveTurnHistoryBusy,
      );
      expect(f.writes).toHaveLength(start);
    }
    const result = await f.web.managedControl(request, false);
    if (kind === "reject_once") {
      expect(result).toMatchObject({ accepted: true });
      expect(f.writes.slice(start)).toMatchObject([
        { id: 900n, result: { outcome: { outcome: "selected", optionId: "decline" } } },
      ]);
      await f.finishTurn(sessionId);
    } else {
      expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(f.writes).toHaveLength(start);
    }
    expect(
      db.prepare("SELECT phase,result FROM managed_commands WHERE request_id=?").get(createId),
    ).toMatchObject({ phase: "dispatched", result: null });
    expect(f.launches()).toBe(launches);
  },
);

it.each(
  [
    "delete",
    "delete-edit",
    "delete-edit-control",
    "edit-second",
    "edit-first",
    "item-ref",
    "delete-ok",
    "edit-ok",
    "intact",
    "intact-ok",
  ].flatMap((scenario) => ["send", "queue-add"].map((kind) => ({ scenario, kind }))),
)("R6live $kind $scenario", async ({ scenario, kind }) => {
  const target =
    scenario.endsWith("-ok") || scenario === "delete-edit-control" ? "no-change" : "head-dispatch";
  const f = fixture();
  const { sessionId } = await f.create();
  const active = f.binding(sessionId);
  if (active.status !== "active") throw new Error("Expected a fixture binding");
  const database = openManagedLedger(f.data, true)!;
  onTestFinished(() => database.close());
  const originalIds: string[] = [];
  const control = async (text: string) =>
    f.web.managedControl({
      ...(text === "First" || kind === "queue-add"
        ? { operation: "queue-add" }
        : { operation: "send", allowQueue: true }),
      text,
      sessionId,
      requestId: (originalIds.push(randomUUID()), originalIds.at(-1)!),
      deviceId,
      runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
      expectedRevision: (await f.live(sessionId)).revision,
      experimentalEnabled: true,
    });
  const first = await control("First");
  const second = await control("Second");
  const head = first.queuedSubmission as { id: string; requestId: string };
  const other = second.queuedSubmission as typeof head;
  expect(new Set([head.id, head.requestId, other.id, other.requestId]).size).toBe(4);
  await f.finishTurn(sessionId);
  const starts = f.launches();
  const before = f.writes.length;
  const live = await f.live(sessionId);
  const fields = { runtimeBootId: String(live.runtimeBootId) };
  const editHead = async () =>
    f.web.managedControl({
      operation: "queue-update",
      requestId: randomUUID(),
      queuedSubmissionId: head.id,
      text: "First v2",
      sessionId,
      deviceId,
      runtimeBootId: fields.runtimeBootId,
      expectedRevision: (await f.live(sessionId)).revision,
      experimentalEnabled: true,
    });
  let edit = null;
  let compare = null;
  const d1 = head.requestId;
  const [o1, o2] = originalIds;
  if (target !== "no-change") {
    const prop = scenario === "item-ref" ? "id" : "requestId";
    const dest = scenario === "item-ref" ? head.id : scenario === "edit-first" ? o1 : d1;
    expect(
      database
        .prepare("UPDATE managed_commands SET result=json_set(result,?,?) WHERE request_id=?")
        .run("$.queuedSubmission." + prop, dest, o2).changes,
    ).toBe(1);
  }
  const host = { dataDir: f.data, runtimeBootId: fields.runtimeBootId };
  const diag = () =>
    [undefined, o1, o2].map(
      (v) =>
        readAntigravityUpgradeBlockers(
          host,
          active.binding,
          { receiptDeviceId: deviceId },
          v ? { requestId: v } : undefined,
        ).blockers.length,
    );
  const list = async () =>
    !!(await f.web.serialScheduleList()).find((r) => r.sessionId === sessionId)?.next;
  const work = () =>
    JSON.parse(
      String(
        database
          .prepare(
            "SELECT record FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?",
          )
          .get(head.id).record,
      ),
    ).work;

  const take = () =>
    database.prepare("SELECT request_id,result FROM managed_commands WHERE request_id=?").get(o2);
  const held = take();
  const observedOriginal = () =>
    database.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(originalIds[0])
      ?.result;
  const firstResult = observedOriginal();
  expect(JSON.parse(String(firstResult)).queuedSubmission.requestId).toBe(head.requestId);

  const initial = await list();
  const diagBefore = process.env.NO_DIAG ? undefined : diag();

  if (scenario.startsWith("delete") || scenario.startsWith("edit")) {
    const deleting = scenario.startsWith("delete");
    const r = await f.web.managedControl({
      operation: deleting ? "queue-delete" : "queue-update",
      requestId: randomUUID(),
      queuedSubmissionId: scenario === "edit-first" ? head.id : other.id,
      ...(!deleting && { text: "Edited" }),
      sessionId,
      deviceId,
      runtimeBootId: fields.runtimeBootId,
      expectedRevision: (await f.live(sessionId)).revision,
      experimentalEnabled: true,
    });
    expect(r.accepted).toBe(target === "no-change");
  }
  if (scenario === "delete-edit-control") {
    const edited = await editHead();
    expect(edited.accepted).toBe(true);
  }
  const nowCandidate = await list();
  const originChanged = work().map((w) => [w.originRequestId === o1, w.originRequestId === o2]);

  const baseline = work();
  const requests: string[] = [];
  const prepared: string[] = [];
  const responses: Array<{
    ok: unknown;
    reason: unknown;
    paused: unknown;
    outcome: unknown;
  }> = [];
  let scans = 0;
  const seenIds = new Set([d1]);
  const scheduler = new ClaudeHostScheduler(async (value) => {
    if (value.operation === "schedule-list") {
      scans++;
      return { sessions: await f.web.serialScheduleList() };
    }
    if (value.operation === "schedule-dispatch") requests.push(value.requestId);
    if (value.operation === "schedule-prepare") prepared.push(value.requestId);
    const r = await f.web.serialSchedule(value);
    if (value.operation === "schedule-dispatch")
      responses.push({
        ok: r.accepted,
        reason: r.reason,
        paused: r.schedulePaused,
        outcome: r.controlOutcome,
      });
    return r;
  }, true);
  const unregister = scheduler.register({
    owns: () => true,
    authorize: async () => ({ restrictNativePolicy: false }),
    reserve: () => true,
    release: () => {},
    settled: async () => {},
  });
  const time = Date.now(),
    clock = vi.spyOn(Date, "now").mockReturnValue(time);
  const passes = [];
  try {
    for (const dt of [0, 7500, 15000]) {
      clock.mockReturnValue(time + dt);
      const check = process.env.NO_DIAG ? undefined : diag();
      await scheduler.tick();
      const cur = work();
      const seen = f.writes.slice(before);
      seenIds.add(cur[0].requestId);
      passes.push({
        dt,
        ids: seenIds.size,
        check,
        scans,
        prepares: prepared.length,
        calls: requests.length,
        changed: cur[0].requestId !== baseline[0].requestId,
        serial: cur[0].status,
        frames: seen.map((m) => m.method),
        prompt: seen
          .filter((m) => m.method === "session/prompt")
          .map((m) => m.params?.prompt?.[0]?.text),
        newStarts: f.launches() - starts,
      });
      if (seen.length) break;
      if (dt === 0 && scenario === "delete-edit") {
        const beforeUpdate = process.env.NO_DIAG ? undefined : diag();
        const edited = await editHead();
        edit = {
          accepted: edited.accepted,
          beforeUpdate,
          reason: edited.reason,
          kept: work()[0].requestId === cur[0].requestId,
          now: work()[0].input === "First v2",
          afterUpdate: process.env.NO_DIAG ? undefined : diag(),
        };
        compare = work()[0].input;
      }
    }
  } finally {
    unregister();
    clock.mockRestore();
  }
  const result = {
    target,
    passes,
    responses,
    originHeld: observedOriginal() === firstResult,
    unique: new Set(requests).size,
    post: diag(),
    sourceSame: JSON.stringify(take()) === JSON.stringify(held),
    initial: requests[0] === head.requestId,
  };

  const current = work()[0];
  const outcome = {
    scenario,
    kind,
    initial,
    diagBefore,
    edit,
    unique: result.unique,
    firstCalled: result.initial,
    retained: current.input === (compare ?? baseline[0].input),
    nowCandidate,
    originChanged,
    passes,
    responses,
    originHeld: result.originHeld,
    sourceSame: result.sourceSame,
    post: result.post,
    body: work()[0].input === "First",
    calls: requests.length,
  };
  if (f.writes.length !== before) await f.finishTurn(sessionId);
  if (target === "no-change")
    expect(passes[0].prompt).toEqual([scenario === "delete-edit-control" ? "First v2" : "First"]);
  else {
    expect.soft(outcome.retained).toBe(true);
    expect.soft(outcome.originHeld).toBe(true);
    expect.soft(outcome.sourceSame).toBe(true);
    expect.soft(outcome.post).toEqual([expect.any(Number), 1, 1]);
    expect.soft(outcome.post[0]).toBeGreaterThanOrEqual(2);
    expect.soft(outcome.calls).toBe(0);
    expect.soft(f.launches() - starts).toBe(0);
    expect.soft(nowCandidate).toBe(false);
    expect.soft(prepared.length).toBe(0);
    expect.soft(passes.at(-1).changed).toBe(false);
    expect.soft(passes.at(-1).frames).toEqual([]);
  }
});
it.each(
  ["send", "queue-add"].flatMap((operation) =>
    ["none", "preflight"].flatMap((refusal) =>
      [
        "same-id",
        "ok",
        "status",
        "empty",
        "wrong-attempt",
        "omit-link",
        "different-proof",
        "old-pair",
      ].map((kind) => ({ operation, refusal, kind })),
    ),
  ),
)("R6custody $operation $refusal $kind", async ({ operation, refusal, kind }) => {
  const f = fixture(false, false, undefined, false, undefined, true);
  const { sessionId } = await f.create();
  const active = f.binding(sessionId);
  if (active.status !== "active") throw new Error("Expected a fixture binding");
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const store = new AttachmentStore(path.join(f.data, "attachments"));
  async function* image() {
    yield Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=",
      "base64",
    );
  }
  const upload = await store.upload(
    image(),
    { deviceId, sessionId },
    "test.png",
    "image/png",
    () => {},
  );
  const requestId = randomUUID();
  const input = await store.inputForAgent(
    deviceId,
    sessionId,
    [upload.id],
    "With attachment",
    "acp",
    requestId,
  );
  const control = async (request: Record<string, unknown>) => {
    const live = await f.live(sessionId);
    return f.web.managedControl({
      sessionId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      requestId: randomUUID(),
      ...request,
    });
  };
  const queued = await control({
    operation,
    requestId,
    input,
    ...(operation === "send" && { allowQueue: true }),
  });
  expect(queued).toMatchObject({ accepted: true });
  const item = queued.queuedSubmission as { id: string; requestId: string };
  const receipt = () =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId)!;
  const original = receipt().result;
  await f.finishTurn(sessionId);
  const starts = f.launches();
  const sent = f.writes.length;
  const d0 = item.requestId;
  let proof = null;
  if (refusal !== "none") {
    const row = (await f.web.serialScheduleList()).find((x) => x.sessionId === sessionId)!;
    const fields = {
      sessionId,
      requestId: item.requestId,
      itemId: item.id,
      deviceId,
      runtimeBootId: row.runtimeBootId,
      expectedRevision: row.revision,
    };
    const per = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
    const reject =
      refusal === "preflight"
        ? vi
            .spyOn(f.web.antigravitySessionProvider(), "control")
            .mockImplementationOnce(knownUnwrittenBeforeRegistration)
        : vi
            .spyOn(AntigravityManagedRunner.prototype, "send")
            .mockRejectedValueOnce(new AcpUndispatchedError("operation-busy"));
    const r = await f.web.serialSchedule({
      ...fields,
      operation: "schedule-dispatch",
      permitId: per.permitId,
      restrictNativePolicy: false,
    });
    reject.mockRestore();
    expect(r).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(f.writes.slice(sent)).toEqual([]);
    const next = (await f.web.serialScheduleList()).find((x) => x.sessionId === sessionId);
    const oldRow = db.prepare("select result from managed_commands where request_id=?").get(d0);
    proof = oldRow ? JSON.parse(String(oldRow.result)).controlOutcome : null;
    expect(next?.next?.itemId).toEqual(item.id);
    expect(next?.next?.requestId).not.toEqual(d0);
    item.requestId = next!.next!.requestId;
  }

  const deletion = kind === "same-id" ? item.requestId : randomUUID();
  const readWork = () => {
    const records = db
      .prepare(
        "SELECT record FROM claude_host_states WHERE session_id LIKE 'serial-session-queue:%'",
      )
      .all();
    expect(records).toHaveLength(1);
    return JSON.parse(String(records[0].record)).work.find((x) => x.id === item.id);
  };
  const expected = readWork();
  expect(expected).toMatchObject({
    requestId: item.requestId,
    status: "pending",
    originRequestId: requestId,
  });
  expect(expected.input.length).toBeGreaterThan(0);
  const proofBefore = db
    .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
    .get(item.requestId);
  expect(proofBefore).toBeUndefined();
  const drop = await control({
    operation: "queue-delete",
    queuedSubmissionId: item.id,
    requestId: deletion,
  });
  const still = readWork();
  const marker = JSON.parse(String(receipt().evidence)).queuedSubmission;
  const twin = db.prepare("SELECT evidence FROM managed_commands WHERE request_id=?").get(deletion);
  const info = twin && JSON.parse(String(twin.evidence)).queuedWithdrawal;
  const linked =
    info?.originRequestId === requestId &&
    info?.initialRequestId === d0 &&
    info?.attemptRequestId === item.requestId &&
    info?.itemId === item.id;
  if (kind === "different-proof")
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.queuedWithdrawal.attemptRequestId',?) WHERE request_id=?",
        )
        .run(randomUUID(), deletion).changes,
    ).toBe(1);
  if (kind === "old-pair")
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET evidence=json_remove(evidence,'$.queuedWithdrawal') WHERE request_id=?",
        )
        .run(deletion).changes,
    ).toBe(1);
  const expression =
    kind === "status"
      ? `json_set(evidence,'$.queuedSubmission.status','completed')`
      : kind === "empty"
        ? `json_remove(evidence,'$.queuedSubmission')`
        : kind === "wrong-attempt"
          ? `json_set(evidence,'$.queuedSubmission.requestId','${randomUUID()}')`
          : kind === "omit-link" || kind === "old-pair"
            ? `json_remove(evidence,'$.queuedSubmission.withdrawalRequestId')`
            : null;
  if (expression)
    expect(
      seedQueueLedger(
        f.data,
        "UPDATE managed_commands SET evidence=" + expression + " WHERE request_id=?",
        requestId,
      ).changes,
    ).toBe(1);
  expect(f.writes.length).toBe(sent);
  const observed = JSON.parse(String(receipt().evidence)).queuedSubmission;
  if (kind === "status") expect(observed).toEqual({ ...marker, status: "completed" });
  const position = f.writes.length;
  const diag = () =>
    [undefined, { requestId }].map(
      (match) =>
        readAntigravityUpgradeBlockers(
          { dataDir: f.data, runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId },
          active.binding,
          { receiptDeviceId: deviceId },
          match,
        ).blockers.length,
    );
  const prior = process.env.NO_DIAG ? undefined : diag();
  const outcome = await sendSharedFixture(f.web, sessionId);

  const data = {
    operation,
    refusal,
    kind,
    proof,
    rotated: d0 !== item.requestId,
    starts: f.launches() - starts,
    residue: !still ? "removed" : still.requestId === item.requestId ? "kept" : "changed",
    claim: db.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(item.requestId)
      ?.phase,
    drop: drop.accepted,
    reason: drop.reason,
    kept: !!still,
    marker: marker?.status,
    linked,
    collision: info?.attemptRequestId === deletion,
    prior,
    post: diag(),
    accepted: outcome.accepted,
    why: outcome.reason,
    frames: f.writes.slice(position).map((m) => m.method),
    same: receipt().result === original,
  };
  if (f.writes.length > position) await f.finishTurn(sessionId);
  if (kind === "same-id") {
    expect.soft(drop.accepted).toBe(false);
    expect.soft(still).toEqual(expected);
    expect.soft(marker).toBeUndefined();
    expect.soft(data.claim).toBeUndefined();
    expect.soft(data.accepted).toBe(true);
    expect.soft(data.frames).toEqual(["session/prompt"]);
    const legitimate = await control({
      operation: "queue-delete",
      queuedSubmissionId: item.id,
      requestId: randomUUID(),
    });
    expect(legitimate).toMatchObject({ accepted: true });
    expect(readWork()).toBeUndefined();
    expect(f.writes.slice(position).map((frame) => frame.method)).toEqual(["session/prompt"]);
  } else {
    expect(drop.accepted).toBe(true);
    expect(linked).toBe(true);
    expect(data.same).toBe(true);
    expect(data.starts).toBe(0);
    const legal = kind === "ok" || (["omit-link", "old-pair"].includes(kind) && refusal === "none");
    expect.soft(data.accepted).toBe(legal);
    expect.soft(data.frames).toEqual(legal ? ["session/prompt"] : []);
  }
});

it.each([
  "clean",
  "claim-mode",
  "replacement",
  "wrong-boot",
  "other-id",
  "other-session",
  "unknown",
  "deny",
  "completion-value",
  "wrong-result",
  "wrong-immediate",
  "result-completion",
  "immediate-completion",
  "same physical source",
  "other physical source",
  "other lease holder",
] as const)("Decision callback %s", async (fault) => {
  const { f, db, queue, receipt, permit, methods, attempts } = await preparedSharedQueue();
  const provider = f.web.antigravitySessionProvider();
  const control = provider.control.bind(provider);
  const initial = structuredClone(queue().state.work[0]);
  const { sessionId, deviceId, runtimeBootId, expectedRevision } = permit;
  expect(
    await f.web.managedControl({
      sessionId,
      deviceId,
      runtimeBootId,
      expectedRevision,
      operation: "queue-add",
      requestId: randomUUID(),
      text: "Next",
      experimentalEnabled: true,
    }),
  ).toMatchObject({ accepted: true });
  const spy = vi.spyOn(provider, "control").mockImplementation(async (...args) => {
    const reply = await control(...args);
    if (args[0].requestId !== permit.requestId) return reply;
    expect(methods()).toEqual(["session/prompt"]);
    const row = db
      .prepare("SELECT evidence,result FROM managed_commands WHERE request_id=?")
      .get(permit.requestId)!;
    expect(JSON.parse(row.result).accepted).toBe(true);
    const edited: Record<string, unknown> = {
      "claim-mode": { executionMode: "devin-print" },
      "wrong-boot": { runtimeBootId: "earlier" },
      "other-id": { requestId: randomUUID() },
      "other-session": { sessionId: "other" },
      unknown: { controlOutcome: "unknown" },
      deny: { controlOutcome: "not-dispatched" },
      "completion-value": { completionObserved: "invalid" },
      "wrong-result": { sessionId: "other" },
      "result-completion": { completionObserved: "invalid" },
      "other physical source": { cliDatabaseIdentity: "different database" },
      "other lease holder": {
        agyLease: { ...JSON.parse(row.evidence).agyLease, bindingHostId: randomUUID() },
      },
    };
    if (fault === "same physical source") {
      const original = db
        .prepare(`SELECT json_extract(evidence,'$.cliDatabaseIdentity') AS source
        FROM managed_commands WHERE json_extract(evidence,'$.agyCreateSessionId')=?`)
        .get(sessionId);
      expect(typeof original?.source).toBe("string");
      edited[fault] = { cliDatabaseIdentity: original?.source };
    }
    if (fault === "wrong-immediate") return { ...reply, sessionId: "other" };
    if (fault === "immediate-completion") return { ...reply, completionObserved: "invalid" };
    if (edited[fault]) {
      const column =
        fault === "wrong-result" || fault === "result-completion" ? "result" : "evidence";
      const updated = { ...JSON.parse(row[column]), ...edited[fault] };
      expect(
        db
          .prepare("UPDATE managed_commands SET " + column + "=? WHERE request_id=?")
          .run(JSON.stringify(updated), permit.requestId).changes,
      ).toBe(1);
    } else if (fault === "replacement") {
      const { key, state } = queue();
      state.work[0].input = "Replacement";
      seedQueueLedger(
        f.data,
        "UPDATE claude_host_states SET record=? WHERE session_id=?",
        JSON.stringify(state),
        key,
      );
    }
    return reply;
  });
  const before = f.launches();
  const reply = await permit.submit();
  spy.mockRestore();
  const state = queue().state;
  const out = {
    accepted: reply.accepted,
    original: state.work[0].requestId === initial.requestId,
    status: state.work[0].status,
    body: state.work[0].input === (fault === "replacement" ? "Replacement" : initial.input),
    settled: state.settledRequests.includes(initial.originRequestId),
  };
  await f.finishTurn(permit.sessionId);
  const next = !!(await attempts())?.next;
  expect(methods()).toEqual(["session/prompt"]);
  expect(f.launches()).toBe(before);
  expect
    .soft([out.accepted, out.original, out.body, out.settled, next])
    .toEqual(
      fault === "clean" || fault === "same physical source"
        ? [true, true, false, true, true]
        : [false, true, true, false, false],
    );
});
it.each(
  ["local", "peer"].flatMap((scope) =>
    ["clean", "D", "I", "I-no-D", "D-no-I"].map((share) => ({ scope, share })),
  ),
)("Decision H $scope $share", async ({ scope, share }) => {
  const f = fixture();
  const { sessionId: a } = await f.create();
  const b = scope === "peer" ? (await f.create()).sessionId : a;
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const O1 = randomUUID(),
    O2 = randomUUID();
  const control = async (sessionId: string, requestId: string, text: string) =>
    f.web.managedControl({
      operation: "queue-add",
      sessionId,
      requestId,
      deviceId,
      text,
      runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
      expectedRevision: (await f.live(sessionId)).revision,
      experimentalEnabled: true,
    });
  const first = await control(a, O1, "First");
  const other = await control(b, O2, "Second");
  for (const r of [first, other]) expect(r.accepted).toBe(true);
  const head = first.queuedSubmission,
    tail = other.queuedSubmission;
  expect(new Set([head.id, head.requestId, tail.id, tail.requestId]).size).toBe(4);
  await f.finishTurn(a);
  if (a !== b) await f.finishTurn(b);
  const origin = () =>
    db.prepare("SELECT result,session_id FROM managed_commands WHERE request_id=?").get(O2)!;
  const readD = () =>
    db.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(head.requestId)
      ?.phase ?? "absent";
  expect(readD()).toBe("absent");
  const record = JSON.parse(origin().result);
  expect(record.sessionId).toBe(b);
  if (share.startsWith("I")) record.queuedSubmission.id = head.id;
  if (share.startsWith("D")) record.queuedSubmission.requestId = head.requestId;
  if (share.endsWith("-I")) delete record.queuedSubmission.id;
  if (share.endsWith("-D")) delete record.queuedSubmission.requestId;
  if (share !== "clean")
    expect(
      db
        .prepare("UPDATE managed_commands SET result=? WHERE request_id=?")
        .run(JSON.stringify(record), O2).changes,
    ).toBe(1);
  const saved = origin();
  expect(JSON.parse(saved.result)).toEqual(record);
  const mark = f.writes.length,
    launches = f.launches();
  const active = f.binding(a);
  const host = {
    dataDir: f.data,
    runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
  };
  if (active.status !== "active") throw new Error("expected binding");
  const diag = process.env.NO_DIAG
    ? null
    : [undefined, O1].map(
        (i) =>
          readAntigravityUpgradeBlockers(
            host,
            active.binding,
            { receiptDeviceId: deviceId },
            i ? { requestId: i } : undefined,
          ).blockers.length,
      );
  const rows = await f.web.serialScheduleList();
  const row = rows.find((i) => i.sessionId === a);
  const peer = rows.find((i) => i.sessionId === b)?.next;
  const fields = {
    sessionId: a,
    requestId: head.requestId,
    itemId: head.id,
    deviceId,
    runtimeBootId: host.runtimeBootId,
    expectedRevision: row?.revision ?? (await f.live(a)).revision,
  };
  let prepared = false,
    success = false,
    why = null;
  try {
    const permit = await f.web.serialSchedule({ operation: "schedule-prepare", ...fields });
    prepared = !!permit.permitId;
    if (prepared) {
      const send = await f.web.serialSchedule({
        operation: "schedule-dispatch",
        ...fields,
        permitId: permit.permitId,
        restrictNativePolicy: false,
      });
      success = send.accepted;
      why = send.reason;
    }
  } catch (e) {
    why = e.message;
  }
  const frames = f.writes.slice(mark).map((x) => x.method);
  const current = JSON.parse(
    db
      .prepare("SELECT record FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?")
      .get(head.id).record,
  ).work[0];
  const out = {
    diag,
    candidate: !!row?.next,
    peerNext: a !== b ? !!peer : null,
    prepared,
    success,
    why,
    frames,
    starts: f.launches() - launches,
    sameD: current.requestId === head.requestId,
    body: current.input === "First",
    status: current.status,
    claim: readD(),
  };
  expect(origin()).toEqual(saved);
  if (frames.includes("session/prompt")) await f.finishTurn(a);
  const ok = share === "clean";
  expect.soft(!!row?.next).toBe(ok);
  expect.soft(prepared).toBe(ok);
  expect.soft(success).toBe(ok);
  expect.soft(frames).toEqual(ok ? ["session/prompt"] : []);
  expect.soft(out.body).toBe(!ok);
  expect.soft(out.sameD).toBe(true);
  expect.soft(out.claim).toBe(ok ? "resolved" : "absent");
  expect.soft(out.starts).toBe(0);
  if (diag) expect.soft(diag[1]).toBe(ok ? 0 : 1);
});
it.each(
  ["create", "send"].flatMap((op) =>
    ["normal", "not-dispatched", "unknown", "wrong-result"].flatMap((kind) =>
      ["hot", "cold"].map((temp) => ({ op, kind, temp })),
    ),
  ),
)("Decision R $op $kind $temp", async ({ op, kind, temp }) => {
  const f = fixture(),
    create = randomUUID();
  const { sessionId } = await f.create(create);
  await f.finishTurn(sessionId);
  const active = f.binding(sessionId);
  if (active.status !== "active") throw new Error("missing fixture");
  const live = await f.live(sessionId),
    id = op === "create" ? create : randomUUID();
  if (op === "send") {
    const r = await f.web.antigravitySessionProvider().control({
      operation: "send",
      sessionId,
      requestId: id,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Sent",
    });
    expect(r.accepted).toBe(true);
    await f.finishTurn(sessionId);
  }
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const row = () =>
    db.prepare("SELECT phase,result,evidence FROM managed_commands WHERE request_id=?").get(id)!;
  const original = row();
  expect(original.phase).toBe("resolved");
  const result = JSON.parse(original.result);
  expect(result).toMatchObject({ accepted: true, sessionId, requestId: id });
  expect(JSON.parse(original.evidence).agyPromptTerminal.rpcId).toBeTruthy();
  if (kind === "wrong-result")
    db.prepare(
      "UPDATE managed_commands SET result=json_set(result,'$.sessionId',?) WHERE request_id=?",
    ).run(randomUUID(), id);
  else if (kind !== "normal")
    db.prepare(
      "UPDATE managed_commands SET evidence=json_set(evidence,'$.controlOutcome',?) WHERE request_id=?",
    ).run(kind, id);
  const observation = row();
  if (kind === "not-dispatched" || kind === "unknown") {
    expect(observation.result).toBe(original.result);
    expect(JSON.parse(observation.evidence).controlOutcome).toBe(kind);
  }
  if (temp === "cold") expect(f.confirmExit()).toBe(true);
  const host = { dataDir: f.data, runtimeBootId: live.runtimeBootId };
  const pos = f.writes.length,
    launches = f.launches();
  const diag = process.env.NO_DIAG
    ? null
    : [undefined, id].map(
        (k) =>
          readAntigravityUpgradeBlockers(
            host,
            active.binding,
            { receiptDeviceId: deviceId },
            k ? { requestId: k } : undefined,
          ).blockers.length,
      );
  const next = await sendSharedFixture(f.web, sessionId);
  const frames = f.writes.slice(pos).map((x) => x.method);
  expect(row()).toEqual(observation);
  if (next.accepted) await f.finishTurn(sessionId);
  expect.soft(next.accepted).toBe(kind === "normal");
  expect.soft(frames.length).toBe(kind === "normal" ? (temp === "hot" ? 1 : 5) : 0);
  expect.soft(f.launches() - launches).toBe(kind === "normal" && temp === "cold" ? 1 : 0);
  if (diag) expect.soft(diag).toEqual(kind === "normal" ? [0, 0] : [1, 1]);
});
it.each(
  ["send", "queue-add"].flatMap((operation) =>
    ["same", "missing marker", "0", "5"].map((target) => ({ operation, target })),
  ),
)("Decision T $operation $target", async ({ operation, target }) => {
  const f = fixture(false, false, undefined, false, undefined, true);
  const { sessionId } = await f.create();
  const active = f.binding(sessionId);
  if (active.status !== "active") throw new Error("Expected a fixture binding");
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const store = new AttachmentStore(path.join(f.data, "attachments"));
  async function* image() {
    yield Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=",
      "base64",
    );
  }
  const upload = await store.upload(
    image(),
    { deviceId, sessionId },
    "test.png",
    "image/png",
    () => {},
  );
  const requestId = randomUUID();
  const input = await store.inputForAgent(
    deviceId,
    sessionId,
    [upload.id],
    "With attachment",
    "acp",
    requestId,
  );
  const control = async (request: Record<string, unknown>) => {
    const live = await f.live(sessionId);
    return f.web.managedControl({
      sessionId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      requestId: randomUUID(),
      ...request,
    });
  };
  const queued = await control({
    operation,
    requestId,
    input,
    ...(operation === "send" && { allowQueue: true }),
  });
  expect(queued).toMatchObject({ accepted: true });
  const item = queued.queuedSubmission as { id: string; requestId: string };
  const receipt = () =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId)!;
  const original = receipt().result;
  await f.finishTurn(sessionId);
  const starts = f.launches();
  const sent = f.writes.length;
  const row = (await f.web.serialScheduleList()).find((row) => row.sessionId === sessionId)!;
  const fields = {
    sessionId,
    requestId: item.requestId,
    itemId: item.id,
    deviceId,
    runtimeBootId: row.runtimeBootId,
    expectedRevision: row.revision,
  };
  expect(row.next).toMatchObject({ requestId: item.requestId });
  const permit = await f.web.serialSchedule({ ...fields, operation: "schedule-prepare" });
  const dispatch = await f.web.serialSchedule({
    ...fields,
    operation: "schedule-dispatch",
    permitId: permit.permitId,
    restrictNativePolicy: false,
  });
  expect(dispatch).toMatchObject({ accepted: true });
  await f.finishTurn(sessionId);

  expect(f.writes.slice(sent).map((x) => x.method)).toEqual(["session/prompt"]);
  const marker = () => JSON.parse(receipt().evidence).queuedSubmission;
  const facts = JSON.parse(
    db.prepare("SELECT evidence FROM managed_commands WHERE request_id=?").get(item.requestId)
      .evidence,
  );
  const actual = facts.agyPromptTerminal.rpcId;
  expect(marker()).toMatchObject({
    id: item.id,
    requestId: item.requestId,
    status: "completed",
    turnId: actual,
  });
  const queueItem = () =>
    JSON.parse(
      String(
        db
          .prepare(
            "SELECT record FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?",
          )
          .get(item.id)!.record,
      ),
    ).work[0];
  const retained = queueItem();
  expect(retained).toMatchObject({
    id: item.id,
    requestId: item.requestId,
    status: "succeeded",
    requiresAttachments: true,
  });
  if (target === "missing marker") {
    expect(
      seedQueueLedger(
        f.data,
        "UPDATE managed_commands SET evidence=json_remove(evidence,'$.queuedSubmission') WHERE request_id=?",
        requestId,
      ).changes,
    ).toBe(1);
  } else if (target !== "same") {
    expect(actual).not.toBe(target);
    expect(
      seedQueueLedger(
        f.data,
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.queuedSubmission.turnId',?) WHERE request_id=?",
        target,
        requestId,
      ).changes,
    ).toBe(1);
  }
  const host = {
    dataDir: f.data,
    runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
  };
  const position = f.writes.length,
    retainedReceipt = receipt(),
    sentReceipt = db
      .prepare("SELECT * FROM managed_commands WHERE request_id=?")
      .get(item.requestId);
  const checks = process.env.NO_DIAG
    ? null
    : [undefined, requestId].map(
        (i) =>
          readAntigravityUpgradeBlockers(
            host,
            active.binding,
            { receiptDeviceId: deviceId },
            i ? { requestId: i } : undefined,
          ).blockers.length,
      );
  const outcome = await sendSharedFixture(f.web, sessionId);
  const frames = f.writes.slice(position).map((x) => x.method);
  expect(receipt().result).toBe(original);
  expect(f.launches()).toBe(starts);
  if (outcome.accepted) await f.finishTurn(sessionId);
  expect.soft(outcome.accepted).toBe(target === "same");
  expect.soft(frames).toEqual(target === "same" ? ["session/prompt"] : []);
  expect.soft(receipt()).toEqual(retainedReceipt);
  expect
    .soft(db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(item.requestId))
    .toEqual(sentReceipt);
  expect.soft(queueItem()).toEqual(retained);
  if (checks) expect.soft(checks).toEqual(target === "same" ? [0, 0] : [1, 1]);
});

it.each(["requestId", "sessionId", "matching"] as const)(
  "requires same-attempt evidence at the shared slot zero-write boundary (%s)",
  async (declaration) => {
    const f = fixture();
    const create = randomUUID();
    const { sessionId } = await f.create(create);
    await f.finishTurn(sessionId);
    const record = f.binding(sessionId);
    if (record.status !== "active") throw new Error("Expected a fixture binding");
    const { binding } = record;
    const host = {
      dataDir: f.data,
      runtimeBootId: f.web.antigravitySessionProvider().host.runtimeBootId,
    };
    const requestId = randomUUID();
    const evidence = {
      operation: "send",
      requestId,
      sessionId,
      deviceId,
      fingerprint: "synthetic previous dispatch",
      workspaceId,
      executionMode: "antigravity-acp-managed",
      runtimeBootId: host.runtimeBootId,
      sessionId: declaration === "sessionId" ? randomUUID() : sessionId,
      requestId: declaration === "requestId" ? randomUUID() : requestId,
    };
    expect(
      claimManagedCommand(f.data, requestId, sessionId, "fixture", deviceId, evidence),
    ).toBeNull();
    finishManagedCommand(f.data, requestId, {
      requestId,
      sessionId,
      runtimeBootId: host.runtimeBootId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
    });
    const before = f.writes.length;
    const launches = f.launches();
    const diagnostic = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: deviceId });
    expect(f.writes).toHaveLength(before);
    expect(f.launches()).toBe(launches);
    const allowed = declaration === "matching";
    expect.soft(diagnostic.blockers).toHaveLength(allowed ? 0 : 1);
    const outcome = await sendSharedFixture(f.web, sessionId);
    if (outcome.accepted) await f.finishTurn(sessionId);
    expect.soft(outcome.accepted).toBe(allowed);
    expect(f.writes.slice(before).map(({ method }) => method)).toEqual(
      allowed ? ["session/prompt"] : [],
    );
  },
);

const admissionSourceCells = (
  ["resident", "parent-terminal", "business-completed"] as const
).flatMap((phase) =>
  (["current", "previous"] as const).flatMap((generation) =>
    (["bound", "other"] as const).flatMap((source) =>
      (["resident-send", "cold-send", "cold-history"] as const).map((action) => ({
        action,
        generation,
        phase,
        source,
      })),
    ),
  ),
);

const sameSourceAdmissionEffects = {
  resident: {
    current: { entries: 0, targeted: 1, effects: ["resident-send"] },
    previous: { entries: 1, targeted: 1, effects: [] },
  },
  "parent-terminal": {
    current: { entries: 0, targeted: 0, effects: ["resident-send", "cold-send"] },
    previous: { entries: 1, targeted: 1, effects: [] },
  },
  "business-completed": {
    current: { entries: 0, targeted: 0, effects: ["resident-send", "cold-send"] },
    // A completed old generation remains readable history, but cannot grant
    // the replacement runtime a new send permit.
    previous: { entries: 0, targeted: 0, effects: [] },
  },
} satisfies Record<
  (typeof admissionSourceCells)[number]["phase"],
  Record<
    (typeof admissionSourceCells)[number]["generation"],
    {
      entries: number;
      targeted: number;
      effects: (typeof admissionSourceCells)[number]["action"][];
    }
  >
>;

it.each(admissionSourceCells)(
  "admission closure for $action with $source source, $generation generation and $phase",
  async ({ action, generation, phase, source }) => {
    const f = fixture();
    const origin = randomUUID();
    const { sessionId } = await f.create(origin);
    await f.finishTurn(sessionId);
    const active = f.binding(sessionId);
    if (active.status !== "active") throw new Error("expected a fixture binding");
    const { binding } = active;
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    const command = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id)!;
    const create = command(origin);
    const original = JSON.parse(String(create.evidence));
    const { agyLease, nativeId, cliDatabaseIdentity, runtimeBootId } = original;
    expect(agyLease).toBeTruthy();
    expect(cliDatabaseIdentity).toBeTruthy();
    const host = { dataDir: f.data, runtimeBootId };
    const requestId = randomUUID();
    const recordedBoot = generation === "current" ? runtimeBootId : randomUUID();
    const evidence = {
      operation: "send",
      requestId,
      sessionId,
      deviceId,
      fingerprint: "synthetic previous dispatch",
      workspaceId,
      executionMode: "antigravity-acp-managed",
      runtimeBootId: recordedBoot,
      agyLease,
      nativeId,
      cliDatabaseIdentity: source === "bound" ? cliDatabaseIdentity : "another-physical-source",
      ...(phase === "resident"
        ? {}
        : {
            agyPromptTerminal: { rpcId: "81", outcome: "completed", at: binding.createdAt + 1 },
          }),
    };
    const submittedIntentSnapshot = {
      version: 1,
      operation: "send",
      intentId: requestId,
      requestId,
      attemptId: requestId,
      fingerprint: "synthetic previous dispatch",
      sessionId,
      workspaceId,
      deviceId,
      runtimeBootId: recordedBoot,
      targetIdentity: {
        sessionId,
        workspaceId,
        deviceId,
        runtimeBootId: recordedBoot,
        nativeId,
        physicalLibraryIdentity: cliDatabaseIdentity,
        leaseGeneration: {
          bindingHostId: agyLease.bindingHostId,
          slotId: agyLease.slotId,
          leaseEpoch: agyLease.leaseEpoch,
        },
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: binding.createdAt,
    };
    expect(
      claimManagedCommand(
        f.data,
        requestId,
        sessionId,
        "synthetic previous dispatch",
        deviceId,
        evidence,
        submittedIntentSnapshot,
      ),
    ).toBeNull();
    dispatchManagedCommand(f.data, requestId);
    finishManagedCommand(f.data, requestId, {
      requestId,
      sessionId,
      runtimeBootId: recordedBoot,
      accepted: true,
      completed: phase === "business-completed",
      ...(phase === "business-completed" && { completionObserved: true }),
      controlOutcome: "accepted",
    });
    if (action !== "resident-send") expect(f.confirmExit()).toBe(true);

    const frames = f.writes.length;
    const starts = f.launches();
    const originalRows = [command(origin), command(requestId)];
    const scope = { receiptDeviceId: deviceId };
    const proposed = sameSourceAdmissionEffects[phase][generation];
    const allowed = source === "bound" && proposed.effects.includes(action);
    const entryCount = source === "other" ? 1 : proposed.entries;
    const targetCount = source === "other" ? 1 : proposed.targeted;
    const targeted = () => readAntigravityUpgradeBlockers(host, binding, scope, { requestId });
    const report = () => readAntigravityUpgradeBlockers(host, binding, scope);
    const gate = () => antigravityUpgradeBlocker(host, binding);
    const [firstReport, firstTarget, firstGate] = [report(), targeted(), gate()];
    // Targeted diagnoses are projections of completed evidence, even when read first.
    expect([targeted(), gate(), report()]).toEqual([firstTarget, firstGate, firstReport]);
    expect(firstReport.status).toBe("readable");
    expect(firstTarget.status).toBe("readable");
    expect(firstReport.blockers).toHaveLength(entryCount);
    expect(firstTarget.blockers).toHaveLength(targetCount);
    expect(Boolean(firstGate)).toBe(entryCount !== 0);
    expect(f.writes).toHaveLength(frames);
    expect(f.launches()).toBe(starts);
    expect([command(origin), command(requestId)]).toEqual(originalRows);
    // A successful prior create cannot be reused as a zero-first-write strict receipt.
    expect(antigravityResumeBlocker(host, binding, cliDatabaseIdentity)).not.toBeNull();

    if (action === "cold-history") {
      const read = f.readers.events({ sessionId, limit: 10 });
      if (allowed)
        await expect(read).resolves.toMatchObject({
          events: expect.arrayContaining([expect.objectContaining({ kind: "agent-message" })]),
        });
      else await expect(read).rejects.toThrow("control-outcome-unconfirmed");
    } else {
      const outcome = await sendSharedFixture(f.web, sessionId);
      expect(outcome.accepted).toBe(allowed);
      if (outcome.accepted) await f.finishTurn(sessionId);
    }
    const expectedMethods = !allowed
      ? []
      : action === "resident-send"
        ? ["session/prompt"]
        : action === "cold-send"
          ? coldSendFrames
          : [];
    expect(f.writes.slice(frames).map(({ method }) => method)).toEqual(expectedMethods);
    expect(f.launches() - starts).toBe(action === "cold-send" && allowed ? 1 : 0);
    expect([command(origin), command(requestId)]).toEqual(originalRows);
    expect(f.binding(sessionId)).toEqual(active);
  },
);

it.each(["aligned", "other-source"] as const)(
  "admission closure preserves an already written prompt before a late terminal (%s)",
  async (source) => {
    const f = fixture();
    const original = randomUUID();
    const { sessionId } = await f.create(original);
    await f.finishTurn(sessionId);
    const active = f.binding(sessionId);
    if (active.status !== "active") throw new Error("expected fixture binding");
    const { binding } = active;
    const provider = f.web.antigravitySessionProvider();
    const host = { dataDir: f.data, runtimeBootId: provider.host.runtimeBootId };
    const db = openManagedLedger(f.data, true)!;
    onTestFinished(() => db.close());
    const command = (key: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(key)!;
    const originalRow = command(original);
    const firstFrame = f.writes.length;
    const prior = await sendSharedFixture(f.web, sessionId);
    expect(prior.accepted).toBe(true);
    const supported = ["session/prompt"];
    expect(f.writes.slice(firstFrame).map(({ method }) => method)).toEqual(supported);
    const activeRow = command(prior.requestId);
    const createRecord = JSON.parse(String(originalRow.evidence));
    const existingEvidence = JSON.parse(String(activeRow.evidence));
    expect(existingEvidence.agyPromptTerminal).toBeUndefined();
    const observe = () =>
      readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: deviceId });
    const check = () => provider.recheckAssignedWorker(sessionId, workspaceId, () => true, {});
    const baseline = f.launches();
    expect(await check()).toMatchObject({ status: "verified", attachment: "resident" });
    expect(observe().blockers).toHaveLength(0);
    const counter = randomUUID();
    const otherEvidence = {
      operation: "send",
      workspaceId,
      executionMode: "antigravity-acp-managed",
      runtimeBootId: host.runtimeBootId,
      agyLease: existingEvidence.agyLease,
      nativeId: binding.nativeId,
      cliDatabaseIdentity:
        source === "other-source" ? "another-physical-source" : createRecord.cliDatabaseIdentity,
      agyPromptTerminal: { rpcId: "121", at: binding.createdAt + 1, outcome: "completed" },
    };
    const otherSnapshot = {
      version: 1,
      operation: "send",
      intentId: counter,
      requestId: counter,
      attemptId: counter,
      sessionId,
      workspaceId,
      deviceId,
      runtimeBootId: host.runtimeBootId,
      targetIdentity: {
        sessionId,
        workspaceId,
        deviceId,
        runtimeBootId: host.runtimeBootId,
        nativeId: binding.nativeId,
        physicalLibraryIdentity: existingEvidence.cliDatabaseIdentity,
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: binding.createdAt,
    };
    expect(
      claimManagedCommand(
        f.data,
        counter,
        sessionId,
        "additional receipt",
        deviceId,
        otherEvidence,
        otherSnapshot,
      ),
    ).toBeNull();
    dispatchManagedCommand(f.data, counter);
    finishManagedCommand(f.data, counter, {
      requestId: counter,
      sessionId,
      runtimeBootId: host.runtimeBootId,
      accepted: true,
      completed: true,
      completionObserved: true,
      controlOutcome: "accepted",
    });
    const otherRow = command(counter);
    const observeBeforeTerminal = observe();
    expect(observeBeforeTerminal.blockers).toHaveLength(1);
    expect((await check()).status).toBe("blocked");
    expect(observe()).toEqual(observeBeforeTerminal);
    expect(f.writes.slice(firstFrame).map(({ method }) => method)).toEqual(supported);
    expect(command(prior.requestId)).toEqual(activeRow);

    await f.finishTurn(sessionId);
    const terminalRow = command(prior.requestId);
    // The previous expectation preserved the old bug by requiring the result to stay incomplete.
    expect(JSON.parse(String(terminalRow.result))).toMatchObject({
      completed: true,
      completionObserved: true,
    });
    expect(JSON.parse(String(terminalRow.evidence)).agyPromptTerminal).toMatchObject({
      rpcId: String(f.writes[firstFrame]!.id),
      outcome: "completed",
    });
    expect(observe()).toEqual(observeBeforeTerminal);
    expect((await check()).status).toBe("blocked");
    expect(f.writes.slice(firstFrame).map(({ method }) => method)).toEqual(supported);
    expect([command(original), command(counter), command(prior.requestId)]).toEqual([
      originalRow,
      otherRow,
      terminalRow,
    ]);

    const next = await sendSharedFixture(f.web, sessionId);
    if (next.accepted) await f.finishTurn(sessionId);
    expect(next.accepted).toBe(false);
    expect(f.writes.slice(firstFrame).map(({ method }) => method)).toEqual(supported);
    expect([command(original), command(counter), command(prior.requestId)]).toEqual([
      originalRow,
      otherRow,
      terminalRow,
    ]);
    expect(f.launches()).toBe(baseline);
    expect(f.binding(sessionId)).toEqual(active);
  },
);

const queueOriginSuccessors = [
  { first: "queue", source: "healthy" },
  { first: "queue", source: "wrong device" },
  { first: "queue", source: "wrong client ID" },
  { first: "queue", source: "wrong receipt ID" },
  { first: "queue", source: "wrong receipt generation" },
  { first: "reject and replace", source: "healthy" },
  { first: "reject and replace", source: "missing predecessor" },
  { first: "reject twice", source: "healthy" },
  { first: "reject twice", source: "missing middle" },
  { first: "reject twice", source: "reclaim missing middle" },
  { first: "reject twice", source: "first owner collision" },
  { first: "reject twice", source: "middle owner collision" },
  { first: "reject twice", source: "last owner collision" },
  { first: "reject twice", source: "withdrawn middle owner collision" },
  { first: "reject four times", source: "second middle owner collision" },
  { first: "reject four times", source: "third middle owner collision" },
  { first: "reject and replace", source: "unrecognized v1" },
  { first: "reject and replace", source: "unrecognized v6" },
  { first: "reject and replace", source: "unrecognized v7" },
  { first: "reject and replace", source: "unlinked v8" },
  { first: "reject and replace", source: "historical v4" },
  { first: "reject and replace", source: "old v4 wrong input" },
  { first: "reject and replace", source: "old v4 wrong revision" },
  { first: "reject and replace", source: "old v4 fork missing role" },
  { first: "reject and replace", source: "rolled back successor" },
  { first: "reject twice", source: "historical fork" },
  { first: "reject twice", source: "historical fork without role" },
  { first: "reject twice", source: "historical fork foreign role" },
  { first: "reject twice", source: "historical fork referenced by another item" },
  { first: "reject and replace", source: "historical v4 with earlier peer edit" },
  { first: "reject and replace", source: "historical v4 with earlier local edit" },
  {
    first: "reject and replace",
    source: "historical v4 with earlier peer edit and foreign refusal",
  },
  { first: "reject and replace", source: "current v8 with earlier peer edit" },
  { first: "reject twice", source: "user v7" },
  { first: "edit", source: "healthy" },
  { first: "edit", source: "missing edit" },
  { first: "edit", source: "wrong edit device" },
  { first: "edit", source: "wrong edit scope" },
] as const;

it.each(
  (["send", "queue-add"] as const).flatMap((operation) =>
    queueOriginSuccessors.map((entry) => ({ ...entry, operation })),
  ),
)("queue lineage successor $operation / $first / $source", async ({ operation, first, source }) => {
  const f = fixture();
  const { sessionId } = await f.create();
  const active = f.binding(sessionId);
  if (active.status !== "active") throw new Error("Missing active binding");
  const provider = f.web.antigravitySessionProvider();
  const runtimeBootId = provider.host.runtimeBootId;
  const host = { dataDir: f.data, runtimeBootId };
  const db = openManagedLedger(f.data, true)!;
  onTestFinished(() => db.close());
  const newId = randomUUID();
  const origin = source === "user v7" ? `${newId.slice(0, 14)}7${newId.slice(15)}` : newId;
  const edit = randomUUID();
  const base = { sessionId, deviceId, runtimeBootId };
  const command = (id: string) =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
  const controlRequest = async (
    op: string,
    requestId: string,
    extras: Record<string, unknown>,
  ) => ({
    ...base,
    operation: op,
    requestId,
    ...extras,
    experimentalEnabled: true,
    expectedRevision: (await f.live(sessionId)).revision,
  });
  const control = async (op: string, requestId: string, extras: Record<string, unknown>) =>
    f.web.managedControl(await controlRequest(op, requestId, extras));
  const originalRequest = await controlRequest(operation, origin, {
    text: "Original",
    ...(operation === "send" && { allowQueue: true }),
  });
  const enrolled = await f.web.managedControl(originalRequest);
  expect(enrolled.accepted).toBe(true);
  const entry = enrolled.queuedSubmission as { id: string; requestId: string };
  const read = () =>
    JSON.parse(
      String(
        db
          .prepare(
            "SELECT record FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?",
          )
          .get(entry.id)!.record,
      ),
    );
  const releasedRandomAttempt =
    source === "historical v4" ||
    source.startsWith("old v4 wrong") ||
    source === "old v4 fork missing role";
  const offer = async () =>
    (await f.web.serialScheduleList()).find((row) => row.sessionId === sessionId);
  const fields = async () => ({
    ...base,
    itemId: entry.id,
    requestId: read().work[0].requestId,
    expectedRevision: (await f.live(sessionId)).revision,
  });
  const prepareAndSend = async () => {
    const payload = await fields();
    const permit = await f.web.serialSchedule({ ...payload, operation: "schedule-prepare" });
    expect(permit.permitId).toEqual(expect.any(String));
    return f.web.serialSchedule({
      ...payload,
      operation: "schedule-dispatch",
      permitId: permit.permitId,
      restrictNativePolicy: false,
    });
  };
  await f.finishTurn(sessionId);
  const frames = f.writes.length;
  const starts = f.launches();
  expect((await offer())?.next?.requestId).toBe(entry.requestId);
  if (releasedRandomAttempt) {
    const initialAttempt = randomUUID();
    const queueKey = db
      .prepare(
        "SELECT session_id FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?",
      )
      .get(entry.id)!.session_id;
    const { allowQueue: _allowQueue, ...direct } = originalRequest;
    const encoded =
      operation === "queue-add"
        ? claudeCommandFingerprintInput({ ...originalRequest, serialQueueTarget: queueKey })
        : stableJson(direct);
    seedQueueLedger(
      f.data,
      "UPDATE managed_commands SET evidence=json_remove(evidence,'$.queueProofV1','$.queueTailV1'),result=json_set(result,'$.queuedSubmission.requestId',?),fingerprint=? WHERE request_id=?",
      initialAttempt,
      scheduledRequestFingerprint(encoded),
      origin,
    );
    seedQueueLedger(
      f.data,
      "UPDATE claude_host_states SET record=json_set(record,'$.work[0].requestId',?) WHERE session_id=?",
      initialAttempt,
      queueKey,
    );
    entry.requestId = initialAttempt;
  }
  const starting = read();
  const rejectedIds: string[] = [];
  const editedBeforeReplacement = source.includes("with earlier");
  if (editedBeforeReplacement) {
    const originalDevice = source.includes("peer edit") ? randomUUID() : deviceId;
    expect(
      await control("queue-update", randomUUID(), {
        queuedSubmissionId: entry.id,
        text: "Interim",
        deviceId: originalDevice,
      }),
    ).toMatchObject({ accepted: true });
    expect(
      await control("queue-update", edit, {
        queuedSubmissionId: entry.id,
        text: "Edited",
      }),
    ).toMatchObject({ accepted: true });
  }
  if (first === "edit") {
    const updated = await control("queue-update", edit, {
      queuedSubmissionId: entry.id,
      text: "Edited",
    });
    expect(updated.accepted).toBe(true);
    expect(read().work[0]).toMatchObject({
      id: entry.id,
      requestId: entry.requestId,
      originRequestId: edit,
      input: "Edited",
      status: "pending",
    });
    expect(read().settledRequests).toContain(origin);
  } else if (first !== "queue") {
    const runs = first === "reject four times" ? 4 : first === "reject twice" ? 2 : 1;
    for (let index = 0; index < runs; index++) {
      const retired = String(read().work[0].requestId);
      rejectedIds.push(retired);
      if (releasedRandomAttempt) {
        // Both the refusal and replacement number were written by the
        // released host, before the first new-format attempt could be sealed.
        const { expectedRevision } = await fields();
        const request = {
          ...base,
          operation: "send",
          requestId: retired,
          expectedRevision,
          experimentalEnabled: true,
          text: "Original",
        };
        db.prepare(`INSERT INTO managed_commands
          (request_id,session_id,phase,device_id,claim_version,fingerprint,evidence,result)
          VALUES (?,?,'resolved',?,1,?,?,?)`).run(
          retired,
          sessionId,
          deviceId,
          scheduledRequestFingerprint(stableJson(request)),
          JSON.stringify({
            operation: "send",
            workspaceId,
            executionMode: "antigravity-acp-managed",
            runtimeBootId,
            expectedRevision,
          }),
          JSON.stringify({
            ...base,
            requestId: retired,
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            reason: "session-busy",
          }),
        );
        continue;
      }
      const refusal = vi
        .spyOn(provider, "control")
        .mockImplementationOnce(knownUnwrittenBeforeRegistration);
      try {
        expect((await prepareAndSend()).controlOutcome).toBe("not-dispatched");
      } finally {
        refusal.mockRestore();
      }
      expect(read().work[0]).toMatchObject({
        id: entry.id,
        originRequestId: editedBeforeReplacement ? edit : origin,
        input: editedBeforeReplacement ? "Edited" : "Original",
        status: "pending",
      });
      expect(rejectedIds).not.toContain(read().work[0].requestId);
      expect(JSON.parse(String(command(retired)?.result)).controlOutcome).toBe("not-dispatched");
      expect(f.writes).toHaveLength(frames);
    }
  } else expect(read()).toEqual(starting);
  expect(f.writes).toHaveLength(frames);
  const competitor = randomUUID();
  const competingIndex = {
    "first owner collision": 0,
    "middle owner collision": 1,
    "last owner collision": rejectedIds.length,
    "withdrawn middle owner collision": 1,
    "second middle owner collision": 2,
    "third middle owner collision": 3,
  } as const;
  const hasCompetitor = Object.hasOwn(competingIndex, source);
  const replaceVersion = {
    "unrecognized v1": "1",
    "unrecognized v6": "6",
    "unrecognized v7": "7",
    "unlinked v8": "8",
    "historical v4": "4",
    "old v4 wrong input": "4",
    "old v4 wrong revision": "4",
    "old v4 fork missing role": "4",
    "rolled back successor": "4",
    "historical fork": "4",
    "historical fork without role": "4",
    "historical fork foreign role": "4",
    "historical fork referenced by another item": "4",
    "historical v4 with earlier peer edit": "4",
    "historical v4 with earlier local edit": "4",
    "historical v4 with earlier peer edit and foreign refusal": "4",
  } as const;
  if (hasCompetitor) {
    const peer = (await control("queue-add", competitor, { text: "Independent input" }))
      .queuedSubmission!;
    if (source === "withdrawn middle owner collision")
      expect(
        await control("queue-delete", randomUUID(), { queuedSubmissionId: peer.id }),
      ).toMatchObject({ accepted: true });
    const index = competingIndex[source as keyof typeof competingIndex];
    const shared = rejectedIds[index] ?? read().work[0].requestId;
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET result=json_set(result,'$.queuedSubmission.requestId',?) WHERE request_id=?",
        )
        .run(shared, competitor).changes,
    ).toBe(1);
  } else if (Object.hasOwn(replaceVersion, source)) {
    const version = replaceVersion[source as keyof typeof replaceVersion];
    const candidate = randomUUID();
    const attempt = `${candidate.slice(0, 14)}${version}${candidate.slice(15)}`;
    expect(
      seedQueueLedger(
        f.data,
        "UPDATE claude_host_states SET record=json_set(record,'$.work[0].requestId',?) WHERE json_extract(record,'$.work[0].id')=?",
        attempt,
        entry.id,
      ).changes,
    ).toBe(1);
  }
  if (source === "historical fork referenced by another item") {
    expect(await control("queue-add", competitor, { text: "Independent input" })).toMatchObject({
      accepted: true,
    });
    const derived = rejectedIds[1]!;
    expect(db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(derived).changes).toBe(
      1,
    );
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET result=json_set(result,'$.queuedSubmission.requestId',?) WHERE request_id=?",
        )
        .run(derived, competitor).changes,
    ).toBe(1);
  }
  const next = read();
  const current = next.work[0];
  const corruptions = {
    "historical fork without role": [
      "UPDATE managed_commands SET evidence=json_remove(evidence,'$.operation') WHERE request_id=?",
      rejectedIds[1]!,
    ],
    "historical fork foreign role": [
      "UPDATE managed_commands SET evidence=json_set(evidence,'$.operation','queue-add') WHERE request_id=?",
      rejectedIds[1]!,
    ],
    "historical v4 with earlier peer edit and foreign refusal": [
      "UPDATE managed_commands SET device_id='another-device' WHERE request_id=?",
      entry.requestId,
    ],
    "missing predecessor": ["DELETE FROM managed_commands WHERE request_id=?", entry.requestId],
    "missing middle": ["DELETE FROM managed_commands WHERE request_id=?", rejectedIds[1]!],
    "reclaim missing middle": ["DELETE FROM managed_commands WHERE request_id=?", rejectedIds[1]!],
    "missing edit": ["DELETE FROM managed_commands WHERE request_id=?", edit],
    "wrong device": [
      "UPDATE managed_commands SET device_id='another-device' WHERE request_id=?",
      origin,
    ],
    "wrong client ID": [
      "UPDATE managed_commands SET result=json_set(result,'$.queuedSubmission.clientUserMessageId','another-client') WHERE request_id=?",
      origin,
    ],
    "wrong receipt ID": [
      "UPDATE managed_commands SET result=json_set(result,'$.requestId','another-ID') WHERE request_id=?",
      origin,
    ],
    "wrong receipt generation": [
      "UPDATE managed_commands SET result=json_set(result,'$.runtimeBootId','another-generation') WHERE request_id=?",
      origin,
    ],
    "wrong edit device": [
      "UPDATE managed_commands SET device_id='another-device' WHERE request_id=?",
      edit,
    ],
    "wrong edit scope": [
      "UPDATE managed_commands SET result=json_set(result,'$.sessionId','another-session') WHERE request_id=?",
      edit,
    ],
  } as const;
  if (Object.hasOwn(corruptions, source)) {
    const [sql, key] = corruptions[source as keyof typeof corruptions];
    expect(db.prepare(sql).run(key).changes).toBe(1);
  }
  if (source === "reclaim missing middle") {
    // Only the predecessor and the current item survive. Deriving the missing
    // interior number still prevents treating it as an independent submission.
    const middle = rejectedIds[1]!;
    const reply = await control("queue-add", middle, { text: "Foreign input" }).catch(() => null);
    expect(reply?.accepted).not.toBe(true);
    expect(command(middle)).toBeUndefined();
    expect(read()).toEqual(next);
  }
  if (source.startsWith("old v4 wrong") || source === "old v4 fork missing role") {
    const predecessor = rejectedIds[0]!;
    const row = command(predecessor);
    const expectedRevision = JSON.parse(String(row?.evidence)).expectedRevision as number;
    const request = {
      ...base,
      operation: "send",
      requestId: predecessor,
      expectedRevision,
      experimentalEnabled: true,
      text: "Original",
    };
    expect(row?.fingerprint).toBe(scheduledRequestFingerprint(stableJson(request)));
    if (source === "old v4 wrong input")
      expect(
        db
          .prepare("UPDATE managed_commands SET fingerprint=? WHERE request_id=?")
          .run(
            scheduledRequestFingerprint(stableJson({ ...request, text: "Different input" })),
            predecessor,
          ).changes,
      ).toBe(1);
    else if (source === "old v4 wrong revision")
      expect(
        db
          .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',?)
        WHERE request_id=?`)
          .run(BigInt(expectedRevision) + 1n, predecessor).changes,
      ).toBe(1);
    else {
      const { replacementDispatchId } =
        await import("../../../packages/backend/src/sessions/scheduled-send-proof");
      const occupied = replacementDispatchId(entry.id, predecessor);
      expect(
        db
          .prepare(`INSERT INTO managed_commands
        (request_id,session_id,phase,device_id,claim_version,fingerprint,evidence,result)
        SELECT ?,session_id,phase,device_id,claim_version,?,
          json_remove(evidence,'$.operation'),json_set(result,'$.requestId',?)
        FROM managed_commands WHERE request_id=?`)
          .run(
            occupied,
            scheduledRequestFingerprint(stableJson({ ...request, requestId: occupied })),
            occupied,
            predecessor,
          ).changes,
      ).toBe(1);
      rejectedIds.push(occupied);
    }
  }
  const previouslyObservedIds = [origin, edit, competitor, ...rejectedIds];
  const receipts = previouslyObservedIds.map(command);
  const healthy =
    source === "healthy" ||
    source === "historical v4" ||
    source === "user v7" ||
    source === "current v8 with earlier peer edit";
  if (!process.env.NO_DIAG) {
    const diagnosis = (requestId?: string) =>
      readAntigravityUpgradeBlockers(
        host,
        active.binding,
        { receiptDeviceId: deviceId },
        requestId ? { requestId } : undefined,
      );
    const before = diagnosis();
    const blockerCount = healthy
      ? 0
      : source.endsWith("foreign refusal")
        ? 4
        : editedBeforeReplacement
          ? 3
          : hasCompetitor ||
              source === "wrong edit device" ||
              source === "wrong edit scope" ||
              source === "historical fork foreign role" ||
              source === "historical fork referenced by another item"
            ? 2
            : 1;
    expect.soft(before.blockers).toHaveLength(blockerCount);
    // A poisoned admission can be hidden from this device, but its refusal still applies.
    if (source !== "wrong device" && source !== "wrong edit device" && source !== "missing edit")
      expect.soft(diagnosis(origin).blockers).toHaveLength(healthy ? 0 : 1);
    if (hasCompetitor) expect.soft(diagnosis(competitor).blockers).toHaveLength(1);
    if (source === "historical fork foreign role")
      expect.soft(diagnosis(rejectedIds[1]).blockers).toHaveLength(1);
    expect.soft(diagnosis()).toEqual(before);
    expect(f.writes).toHaveLength(frames);
  }
  if (healthy) {
    expect((await offer())?.next?.requestId).toBe(current.requestId);
    expect((await prepareAndSend()).accepted).toBe(true);
    await f.finishTurn(sessionId);
    expect(
      f.writes.slice(frames).find(({ method }) => method === "session/prompt")?.params?.prompt,
    ).toMatchObject([
      { text: editedBeforeReplacement || first === "edit" ? "Edited" : "Original" },
    ]);
    expect(read().work[0]).toMatchObject({
      id: entry.id,
      requestId: current.requestId,
      status: "succeeded",
      input: "",
    });
    expect(read().settledRequests).toContain(current.originRequestId);
  } else {
    const advertised = (await offer())?.next;
    expect.soft(advertised).toBeNull();
    const submitted = f.web.serialSchedule({ ...(await fields()), operation: "schedule-prepare" });
    const prepared = await submitted.catch(() => undefined);
    expect.soft(prepared?.permitId).toBeUndefined();
    // A faulty implementation is driven through its actual successor so the frame oracle fails too.
    if (prepared?.permitId) {
      const outcome = await f.web.serialSchedule({
        ...(await fields()),
        operation: "schedule-dispatch",
        permitId: prepared.permitId,
        restrictNativePolicy: false,
      });
      if (outcome.accepted) await f.finishTurn(sessionId);
    }
    expect.soft(read()).toEqual(next);
    expect.soft(command(current.requestId)).toBeUndefined();
  }
  if (healthy && source !== "historical v4") {
    expectOnlyQueueTailAdvanced(receipts[0], command(origin), current.requestId);
    expect(previouslyObservedIds.slice(1).map(command)).toEqual(receipts.slice(1));
  } else expect(previouslyObservedIds.map(command)).toEqual(receipts);
  expect(f.writes.slice(frames).map(({ method }) => method)).toEqual(
    healthy ? ["session/prompt"] : [],
  );
  expect(f.launches()).toBe(starts);
});

it.each([
  "normal",
  "pause-post",
  "pause-pre",
  "pause-late",
  "refuse-late",
  "refuse-on-time",
] as const)("keeps a shared Worker repair isolated through %s", async (shape) => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const peer = (await f.create()).sessionId;
  const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
  const lead = "fixture-lead";
  const inner = worker.control.getMockImplementation()!;
  const initialLease = f.readSlotLease();
  const launches = f.launches();
  f.appendTrajectory(f.nativeId(sessionId));
  f.publish.mockClear();
  const start = f.writes.length;
  let paused = false;
  worker.control.mockImplementationOnce((request, intent, interaction, guard) =>
    inner(request, intent, interaction, () => {
      const frames = f.writes.slice(start);
      if (frames.find((x) => x.method === "session/resume")) {
        const state = sharedSlotRows(f).repairs[0]?.state;
        if (
          !paused &&
          ((shape === "pause-post" && state === "settled") ||
            (shape === "pause-pre" && frames.length === 4 && state === "attaching"))
        ) {
          paused = true;
          worker.service.pause(lead);
        }
      }
      guard?.();
    }),
  );
  const reply = ["pause-late", "refuse-late", "refuse-on-time"].includes(shape)
    ? f.holdResume()
    : undefined;
  const call = worker.send();
  const ack = reply ? await reply : null;
  if (shape === "refuse-on-time") ack!(-32002n);
  const r =
    shape === "pause-late" || shape === "refuse-late"
      ? await f.expireHeldAcpRequest(call)
      : await call;
  if (shape === "pause-late") {
    worker.service.pause(lead);
    paused = true;
  }
  if (ack && shape !== "refuse-on-time") ack(-32002n);
  await f.finishTurn(peer);
  const first = f.writes.slice(start).map((x) => x.method);
  const pub = f.publish.mock.calls.filter(([id]) => id === sessionId).map((a) => a[1]);
  const rows = sharedSlotRows(f).repairs.map((x) => x.state);
  if (first.includes("session/prompt")) await f.finishTurn(sessionId);
  if (paused) worker.service.resume(lead, deviceId);
  const restored = worker.service.userDelegationPaused(lead) === false;
  const tryWorker = async () => {
    const n = f.writes.length;
    const result = await worker.send();
    const frames = f.writes.slice(n).map((x) => x.method);
    if (result.accepted) await f.finishTurn(sessionId);
    return { accepted: result.accepted, frames };
  };
  const r1 = await tryWorker();
  const r2 = await tryWorker();
  expect(await sendSharedFixture(f.web, peer)).toMatchObject({ accepted: true });
  await f.finishTurn(peer);
  expect(f.launches()).toBe(launches);
  expect(f.readSlotLease()).toEqual(initialLease);
  expect(r.accepted).toBe(shape === "normal");
  if (shape !== "normal") {
    expect(first).not.toContain("session/prompt");
    const [request, , , beforeWorkerDispatch] = worker.control.mock.calls[0]!;
    const mark = f.writes.length;
    expect(
      await f.web.managedControl(request, false, { delegated: true, beforeWorkerDispatch }),
    ).toMatchObject({ accepted: false });
    expect(f.writes).toHaveLength(mark);
  }
  if (shape.match(/^pause-/)) {
    expect(paused).toBe(true);
    expect(pub).not.toContain("snapshot");
  }
  expect(restored).toBe(true);
  if (shape === "pause-pre" || shape === "pause-late") {
    expect(rows).toEqual(["attaching"]);
    for (const retry of [r1, r2]) expect(retry).toEqual({ accepted: false, frames: [] });
  } else {
    expect(rows).toEqual(["settled"]);
    for (const retry of [r1, r2]) {
      expect(retry.accepted).toBe(true);
      expect(retry.frames.filter((method) => method === "session/prompt")).toHaveLength(1);
    }
    if (shape === "pause-post") {
      expect(r1.frames).toEqual(["session/prompt"]);
      expect(r2.frames).toEqual(["session/prompt"]);
    }
  }
});

it.each(
  (["right", "omitted", "wrong", "unknown-id", "contradiction-then-right"] as const).flatMap(
    (variant) => [true, false].map((late) => ({ variant, late })),
  ),
)("correlates shared repair refusal target $variant late=$late", async ({ variant, late }) => {
  const f = fixture();
  const { sessionId } = await f.create();
  const peer = (await f.create()).sessionId;
  const target = f.nativeId(sessionId),
    other = f.nativeId(peer);
  expect(other).not.toBe(target);
  await f.finishTurn(sessionId);
  f.appendTrajectory(target);
  const start = f.writes.length;
  const held = f.holdResume();
  const sending = sendSharedFixture(f.web, sessionId);
  const ack = await held;
  const sendError = () => {
    const reported =
      variant === "right"
        ? target
        : variant === "omitted"
          ? undefined
          : variant === "unknown-id"
            ? randomUUID()
            : other;
    ack(-32002n, 0n, reported);
    if (variant === "contradiction-then-right") ack(-32002n, 0n, target);
  };
  if (!late) sendError();
  const sent = late ? await f.expireHeldAcpRequest(sending) : await sending;
  expect(sent.accepted).toBe(false);
  if (late) {
    expect(sharedSlotRows(f).repairs[0].state).toBe("attaching");
    sendError();
  }
  await f.finishTurn(peer);
  const rows = sharedSlotRows(f).repairs;
  expect(rows).toHaveLength(1);
  expect(rows[0].native_id).toBe(target);
  expect(f.writes.slice(start).map((x) => x.method)).toEqual(["session/close", "session/resume"]);
  const mark = f.writes.length;
  const next = await sendSharedFixture(f.web, sessionId);
  const frames = f.writes.slice(mark).map((x) => x.method);
  if (next.accepted) await f.finishTurn(sessionId);
  const ok = variant === "right" || variant === "omitted";
  expect(rows[0].state).toBe(ok ? "settled" : "attaching");
  expect(next.accepted).toBe(ok);
  if (ok) expect(frames.filter((method) => method === "session/prompt")).toHaveLength(1);
  else expect(frames).toEqual([]);
});

it.each([
  "healthy",
  "F9-other-key",
  "F9-valid-key",
  "F9-unrelated",
  "F9-mixed",
  "F9-two",
  "F10-first-conflict",
  "F9-no-reply",
] as const)("separates management settlement from next-send admission with %s", async (shape) => {
  const f = fixture();
  const { sessionId } = await f.create();
  const c = (await f.create()).sessionId;
  await f.finishTurn(sessionId);
  const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
  f.appendTrajectory(f.nativeId(sessionId));
  const held = f.holdResume();
  const one = worker.send();
  const ack = await held;
  const r = await f.expireHeldAcpRequest(one);
  expect(r.accepted).toBe(false);
  const before = sharedSlotRows(f).repairs;
  expect(before).toHaveLength(1);
  expect(before[0].state).toBe("attaching");
  const db = openManagedLedger(f.data)!;
  onTestFinished(() => db.close());
  const find = () =>
    db
      .prepare(
        "SELECT phase,result,evidence FROM managed_commands WHERE json_extract(evidence,'$.agyCreateSessionId')=?",
      )
      .all(sessionId);
  const entry = find()[0]!;
  const rc = JSON.parse(entry.result as string);
  const ev = JSON.parse(entry.evidence as string);
  expect(rc.accepted).toBe(true);
  expect(ev.agyCreateSessionId).toBe(sessionId);
  if (shape.startsWith("F10")) {
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyFirstPromptWritten',json('false')) WHERE json_extract(evidence,'$.agyCreateSessionId')=?",
        )
        .run(sessionId).changes,
    ).toBe(1);
  }
  if (shape.startsWith("F9")) {
    const other = randomUUID();
    const scope =
      shape === "F9-valid-key" ? "antigravity-create:" + other : "other-" + randomUUID();
    const evidence = {
      operation: "create",
      executionMode: ev.executionMode,
      runtimeBootId: "prior",
      workspaceId: ev.workspaceId,
      agyCreateSessionId: shape === "F9-unrelated" ? "other-session" : sessionId,
    };
    const full = shape === "F9-mixed" || shape === "F9-two";
    if (shape === "F9-mixed")
      expect(
        db
          .prepare("UPDATE managed_commands SET session_id=? WHERE request_id=?")
          .run(sessionId, rc.requestId).changes,
      ).toBe(1);
    expect(
      claimManagedCommand(
        f.data,
        other,
        full ? "antigravity-create:" + other : scope,
        other,
        deviceId,
        full ? ev : evidence,
      ),
    ).toBeNull();
    dispatchManagedCommand(f.data, other);
    if (full) finishManagedCommand(f.data, other, { ...rc, requestId: other });
    expect(find()).toHaveLength(shape === "F9-unrelated" ? 1 : 2);
  }
  expect(ev.agyPromptTerminal).toBeTruthy();
  expect(rc.completed).toBe(true);
  const original = find();
  const mark = f.writes.length;
  if (shape !== "F9-no-reply") ack(-32002n);
  await f.finishTurn(c);
  const after = sharedSlotRows(f).repairs;
  const settle = f.writes.slice(mark).map((x) => x.method);
  expect(find()).toEqual(original);
  const second = f.writes.length;
  const next = await worker.send();
  expect(worker.control.mock.calls.length >= 1).toBe(true);
  if (worker.control.mock.calls.length === 2)
    expect(worker.control.mock.calls[1][0].requestId).not.toBe(
      worker.control.mock.calls[0][0].requestId,
    );
  const frames = f.writes.slice(second).map((x) => x.method);
  if (frames.includes("session/prompt")) await f.finishTurn(sessionId);
  expect(settle).toEqual([]);
  expect(after[0].state).toBe(shape === "F9-no-reply" ? "attaching" : "settled");
  const allowed = shape === "healthy" || shape === "F9-unrelated";
  expect(next.accepted).toBe(allowed);
  if (allowed) expect(frames.filter((method) => method === "session/prompt")).toHaveLength(1);
  else expect(frames).toEqual([]);
});

it("publishes a repaired attachment idle before finishing replacement and before a fenced prompt", async () => {
  const { AntigravityAttachmentLifecycle } =
    await import("../../../packages/backend/src/agents/antigravity/attachment-lifecycle");
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.appendTrajectory(f.nativeId(sessionId));
  f.publish.mockClear();
  const start = f.writes.length;
  const finish = AntigravityAttachmentLifecycle.prototype.finishReplacement;
  const frames = () => f.writes.slice(start).map(({ method }) => method);
  const snapshots = () =>
    f.publish.mock.calls.filter(([id, type]) => id === sessionId && type === "snapshot");
  const atFinish: { frames: string[]; snapshots: number; state: unknown; registered: boolean }[] =
    [];
  vi.spyOn(AntigravityAttachmentLifecycle.prototype, "finishReplacement").mockImplementation(
    function (this: InstanceType<typeof AntigravityAttachmentLifecycle>, id, flight) {
      if (id === sessionId) {
        atFinish.push({
          frames: frames(),
          snapshots: snapshots().length,
          state: sharedSlotRows(f).repairs[0]?.state,
          registered: this.get(id)?.runner.snapshot().status === "idle",
        });
      }
      finish.call(this, id, flight);
      if (id === sessionId) f.replaceTrajectory(f.nativeId(sessionId));
    },
  );

  const outcome = await sendSharedFixture(f.web, sessionId);
  const expectedFrames = [
    "session/close",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
  ];
  expect(atFinish).toEqual([
    { frames: expectedFrames, snapshots: 1, state: "settled", registered: true },
  ]);
  expect(outcome).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
  expect(frames()).toEqual(expectedFrames);
});

it("rolls back repair settlement when an unpermitted lead write fails in its trigger", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const worker = await assignedWorker(f, sessionId, new AsyncLocalStorage());
  f.appendTrajectory(f.nativeId(sessionId));
  f.duringResume(() => {
    const db = openManagedLedger(f.data)!;
    try {
      db.exec(`CREATE TRIGGER reject_unpermitted_lead_update
        AFTER UPDATE OF state ON managed_antigravity_repairs_v1
        WHEN NEW.state='settled' BEGIN
          UPDATE orchestration_leads SET record=json_set(record,'$.paused',json('true'))
          WHERE session_id='fixture-lead';
        END`);
    } finally {
      db.close();
    }
  });
  f.publish.mockClear();
  const start = f.writes.length;
  expect(await worker.send()).toMatchObject({ accepted: false });
  expect(worker.service.userDelegationPaused("fixture-lead")).toBe(false);
  expect(sharedSlotRows(f).repairs).toMatchObject([{ state: "attaching" }]);
  expect(
    f.publish.mock.calls.filter(([id, type]) => id === sessionId && type === "snapshot"),
  ).toEqual([]);
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual([
    "session/close",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
  ]);
  const beforeClose = f.writes.length;
  await f.web.closeAsync();
  expect(
    f.writes.slice(beforeClose).filter(({ params }) => params.sessionId === f.nativeId(sessionId)),
  ).toEqual([]);
});

it("REVIEW r3 rejects a production terminal when the submitted snapshot is missing", async () => {
  const f = fixture();
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  const live = await f.live(created.sessionId);
  const requestId = randomUUID();
  const sent = await f.web.managedControl({
    operation: "send",
    sessionId: created.sessionId,
    requestId,
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "r3 missing snapshot production probe",
  });
  expect(sent).toMatchObject({ accepted: true, completed: false });
  const db = openManagedLedger(f.data, true)!;
  db.exec("DROP TRIGGER IF EXISTS managed_commands_submitted_intent_snapshot_immutable");
  db.prepare("UPDATE managed_commands SET submitted_intent_snapshot=NULL WHERE request_id=?").run(
    requestId,
  );
  db.close();
  await f.finishTurn(created.sessionId);
  const read = openManagedLedger(f.data, false)!;
  const row = read
    .prepare(
      "SELECT result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
    )
    .get(requestId) as Record<string, unknown>;
  read.close();
  console.log("REVIEW1293_PROD_MISSING_SNAPSHOT", row);
  expect(JSON.parse(String(row.result))).toMatchObject({
    completed: false,
    controlOutcome: "unknown",
  });
});

it("records the AGY joint worker identity from the production assignment probe", async () => {
  const f = fixture();
  const created = await f.create();
  expect(created.accepted).toBe(true);
  await f.finishTurn(created.sessionId);
  const writesBeforeRole = f.writes.length;
  const role = projectAgentRoleAdapters({
    session: (id) =>
      id === created.sessionId
        ? { workspaceId, agent: "antigravity", title: null }
        : id === "m2-lead"
          ? { workspaceId, agent: "codex", title: null }
          : null,
    antigravityEnabled: true,
    web: async (read) => read(f.web),
  });
  const facts = await role(created.sessionId, "worker", undefined, "assign");
  expect(facts.reason).toBeUndefined();
  expect(facts.identityFacts).toMatchObject({
    sessionId: created.sessionId,
    nativeId: f.nativeId(created.sessionId),
    workspaceId,
    registeredWorkspace: realpathSync(f.store.workspacePath(workspaceId)),
    nativeCwd: realpathSync(f.store.workspacePath(workspaceId)),
    cliDatabaseIdentity: expect.any(String),
    runtimeBootId: expect.any(String),
    launchRevision: expect.any(Number),
    bindingCreatedAt: expect.any(Number),
    writerOwnership: "agentkib-managed",
    controlState: "idle",
  });
  expect(facts.liveProbeVerified).toBe(true);
  expect(facts.bindAssignment?.(deviceId, "lane-generation-1")).toMatchObject({
    deviceId,
    laneId: "lane-generation-1",
    assignmentGeneration: "lane-generation-1",
  });
  expect(
    f.writes.slice(writesBeforeRole).filter((frame) => frame.method === "session/prompt"),
  ).toHaveLength(0);
});

it.each(["physical library", "runtime boot", "unknown state"] as const)(
  "refuses a production AGY assignment when %s evidence is missing",
  async (missing) => {
    const f = fixture();
    const created = await f.create();
    expect(created.accepted).toBe(true);
    await f.finishTurn(created.sessionId);
    const provider = f.web.antigravitySessionProvider() as AntigravitySessionProvider;
    const role = projectAgentRoleAdapters({
      session: (id) =>
        id === created.sessionId
          ? { workspaceId, agent: "antigravity", title: null }
          : { workspaceId, agent: "codex", title: null },
      antigravityEnabled: true,
      web: async (read) => read(f.web),
    });
    const dispatchVersion = AntigravityDispatchStore.prototype.version;
    const version = vi.spyOn(AntigravityDispatchStore.prototype, "version");
    if (missing === "physical library")
      version.mockImplementation(function (this: AntigravityDispatchStore, ...args) {
        return { ...dispatchVersion.apply(this, args), cliDatabaseIdentity: null };
      });
    if (missing === "runtime boot") (provider.host as { runtimeBootId: string }).runtimeBootId = "";
    if (missing === "unknown state") {
      const requestId = randomUUID();
      claimManagedCommand(f.data, requestId, created.sessionId, requestId, deviceId, {
        operation: "send",
        sessionId: created.sessionId,
        deviceId,
        runtimeBootId: provider.host.runtimeBootId,
      });
      dispatchManagedCommand(f.data, requestId);
    }
    try {
      const facts = await role(created.sessionId, "worker", undefined, "assign");
      expect(facts.reason).toBeDefined();
      expect(facts.failureFields).toEqual(expect.arrayContaining([expect.any(String)]));
      expect(facts.identityFacts).toBeUndefined();
    } finally {
      version.mockRestore();
    }
  },
);

it.each(["nativeId", "workspaceRoot", "writerGuard"] as const)(
  "rejects a production AGY assignment when %s is mutated without a business frame",
  async (mutation) => {
    const f = fixture();
    const created = await f.create();
    expect(created.accepted).toBe(true);
    await f.finishTurn(created.sessionId);
    if (mutation === "writerGuard") {
      vi.spyOn(f.readers.antigravityWriter, "sharedRefusal").mockResolvedValue(
        "session-open-elsewhere",
      );
    } else {
      const db = openManagedLedger(f.data, true)!;
      try {
        if (mutation === "nativeId")
          db.prepare("UPDATE managed_bindings SET native_id=? WHERE session_id=?").run(
            "wrong-native-id",
            created.sessionId,
          );
        else
          db.prepare("UPDATE managed_bindings SET workspace_root=? WHERE session_id=?").run(
            path.join(path.dirname(f.store.workspacePath(workspaceId)), "outside-workspace"),
            created.sessionId,
          );
      } finally {
        db.close();
      }
    }
    const before = f.writes.length;
    const role = projectAgentRoleAdapters({
      session: (id) =>
        id === created.sessionId
          ? { workspaceId, agent: "antigravity", title: null }
          : { workspaceId, agent: "codex", title: null },
      antigravityEnabled: true,
      web: async (read) => read(f.web),
    });
    const facts = await role(created.sessionId, "worker", undefined, "assign");
    expect(facts.reason).toBeDefined();
    expect(facts.failureFields).toEqual(expect.arrayContaining([expect.any(String)]));
    expect(facts.identityFacts).toBeUndefined();
    expect(f.writes.slice(before).filter((frame) => frame.method === "session/prompt")).toEqual([]);
  },
);

it("rechecks production writer and turn state immediately before assignment commit", async () => {
  const f = fixture();
  const created = await f.create();
  expect(created.accepted).toBe(true);
  await f.finishTurn(created.sessionId);
  const promptBaselineAfterCreate = f.writes.filter(
    (frame) => frame.method === "session/prompt",
  ).length;
  let reads = 0;
  vi.spyOn(f.readers.antigravityWriter, "sharedRefusal").mockImplementation(async () => {
    reads++;
    return null;
  });
  const role = projectAgentRoleAdapters({
    session: (id) =>
      id === created.sessionId
        ? { workspaceId, agent: "antigravity", title: null }
        : { workspaceId, agent: "codex", title: null },
    antigravityEnabled: true,
    web: async (read) => read(f.web),
  });
  const initial = await role(created.sessionId, "worker", undefined, "assign");
  expect(initial.reason).toBeUndefined();
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue("session-open-elsewhere");
  await expect(initial.verifyAssignment?.()).rejects.toThrow();
  expect(reads).toBeGreaterThan(1);
  expect(f.writes.filter((frame) => frame.method === "session/prompt")).toHaveLength(
    promptBaselineAfterCreate,
  );
});

it("holds the original AGY quota terminal before idle, preserves FIFO and sends no more frames", async () => {
  const f = fixture();
  const createRequestId = randomUUID();
  const target = await f.create(createRequestId);
  const neighbor = await f.create();
  expect([target, neighbor]).toMatchObject([{ accepted: true }, { accepted: true }]);
  const live = await f.live(target.sessionId);
  const queued = (await f.web.managedControl({
    operation: "queue-add",
    sessionId: target.sessionId,
    text: "Original pending",
    deviceId,
    requestId: randomUUID(),
    expectedRevision: live.revision,
    runtimeBootId: live.runtimeBootId,
    experimentalEnabled: true,
  })) as { queuedSubmission: { id: string; requestId: string } };
  expect(queued).toMatchObject({ accepted: true, queuedSubmission: { id: expect.any(String) } });
  const idle = await f.failPrompt(target.sessionId, "RESOURCE_EXHAUSTED: quota exceeded");
  expect(idle).toMatchObject({ sendEnabled: false, usageLimitPending: true });
  await vi.waitFor(async () =>
    expect(await f.live(target.sessionId)).toMatchObject({
      sendEnabled: false,
      usageLimit: { agent: "antigravity", kind: "quota", continueAt: null, resetsAt: null },
    }),
  );
  const after = await f.live(target.sessionId);
  const [listed] = await f.web.serialScheduleList();
  expect(listed).toMatchObject({
    sessionId: target.sessionId,
    pending: true,
    paused: false,
    next: null,
  });
  await expect(
    f.web.serialSchedule({
      operation: "schedule-prepare",
      sessionId: target.sessionId,
      deviceId,
      requestId: queued.queuedSubmission.requestId,
      itemId: queued.queuedSubmission.id,
      expectedRevision: listed!.revision,
      runtimeBootId: listed!.runtimeBootId,
    }),
  ).rejects.toThrow("session-busy");
  const before = f.writes.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: target.sessionId,
      text: "Personal attempt",
      deviceId,
      requestId: randomUUID(),
      expectedRevision: after.revision,
      runtimeBootId: after.runtimeBootId,
      experimentalEnabled: true,
      allowQueue: true,
    }),
  ).resolves.toMatchObject({ accepted: true, queuedSubmission: { id: expect.any(String) } });
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: target.sessionId,
      text: "Direct attempt",
      deviceId,
      requestId: randomUUID(),
      expectedRevision: after.revision,
      runtimeBootId: after.runtimeBootId,
      experimentalEnabled: true,
    }),
  ).resolves.toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
  await expect(
    f.web.managedControl({
      operation: "queue-resume",
      sessionId: target.sessionId,
      deviceId,
      requestId: randomUUID(),
      expectedRevision: after.revision,
      runtimeBootId: after.runtimeBootId,
      experimentalEnabled: true,
    }),
  ).resolves.toMatchObject({ resumeOutcome: "held", reason: "antigravity-usage-limited" });
  expect(
    await f.web.managedQueueList({ operation: "queue-list", sessionId: target.sessionId }),
  ).toMatchObject({ data: [{ text: "Original pending" }, { text: "Personal attempt" }] });
  expect(f.writes).toHaveLength(before);
  expect(f.receipt(createRequestId)).toMatchObject({
    status: "unknown",
    completionObserved: false,
  });
  expect(await f.live(neighbor.sessionId)).toMatchObject({ status: "running" });
  await f.finishTurn(neighbor.sessionId);
  expect(await f.live(neighbor.sessionId)).toMatchObject({ status: "idle", sendEnabled: true });
  await f.web.closeAsync();
  const restarted = f.restartProcess();
  try {
    const framesBeforeRestartRead = f.writes.length;
    const cold = await restarted.web.request({ operation: "live", sessionId: target.sessionId });
    expect(cold).toMatchObject({
      sendEnabled: false,
      usageLimit: { agent: "antigravity", kind: "quota" },
    });
    expect(await restarted.web.serialScheduleList()).toEqual([
      expect.objectContaining({ sessionId: target.sessionId, pending: true, next: null }),
    ]);
    await expect(
      restarted.web.managedControl({
        operation: "send",
        sessionId: target.sessionId,
        deviceId,
        requestId: randomUUID(),
        text: "Cold personal attempt",
        runtimeBootId: cold.runtimeBootId,
        expectedRevision: cold.revision,
        experimentalEnabled: true,
      }),
    ).resolves.toMatchObject({
      accepted: false,
      reason: "antigravity-usage-limited",
      controlOutcome: "not-dispatched",
    });
    expect(f.writes).toHaveLength(framesBeforeRestartRead);
  } finally {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  }
}, 20_000);

it.each([
  ["quota exceeded; unauthenticated", -32603n, "antigravity-login-required"],
  ["RESOURCE_EXHAUSTED", -32603n, "antigravity-run-failed"],
  ["Not out of credits", -32603n, "antigravity-run-failed"],
  ["quota exceeded", 429n, "antigravity-run-failed"],
])("does not persist an AGY quota hold from %s (%s)", async (message, code, reason) => {
  const f = fixture();
  const created = await f.create();
  expect(created.accepted).toBe(true);
  await f.failPrompt(created.sessionId, message, code);
  const live = await f.live(created.sessionId);
  expect(live.reason).toBe(reason);
  expect(live.usageLimit).toBeUndefined();
});

it.each(["direct", "queued"])(
  "holds quota from an AGY %s send through its own terminal receipt",
  async (path) => {
    const f = fixture();
    const created = await f.create();
    expect(created.accepted).toBe(true);
    await f.finishTurn(created.sessionId);
    const live = await f.live(created.sessionId);
    const action = {
      sessionId: created.sessionId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      deviceId,
      experimentalEnabled: true,
    };
    let attempt = randomUUID();
    let parked: Record<string, unknown> | undefined;
    if (path === "direct") {
      await expect(
        f.web.managedControl({
          ...action,
          operation: "queue-add",
          requestId: randomUUID(),
          text: "Preserved after old permit",
        }),
      ).resolves.toMatchObject({ accepted: true });
      const [entry] = await f.web.serialScheduleList();
      const candidate = entry!.next!;
      const prepared = {
        sessionId: created.sessionId,
        deviceId,
        requestId: candidate.requestId,
        itemId: candidate.itemId,
        runtimeBootId: entry!.runtimeBootId,
        expectedRevision: entry!.revision,
      };
      const permit = await f.web.serialSchedule({ ...prepared, operation: "schedule-prepare" });
      expect(permit.accepted).toBe(true);
      parked = {
        ...prepared,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
        restrictNativePolicy: false,
      };
      await expect(
        f.web.managedControl({
          ...action,
          operation: "send",
          requestId: attempt,
          text: "A direct attempt",
        }),
      ).resolves.toMatchObject({ accepted: true });
    } else {
      await expect(
        f.web.managedControl({
          ...action,
          operation: "queue-add",
          requestId: attempt,
          text: "A queued attempt",
        }),
      ).resolves.toMatchObject({ accepted: true });
      const [entry] = await f.web.serialScheduleList();
      expect(entry?.next).toBeTruthy();
      attempt = entry!.next!.requestId;
      const { experimentalEnabled: _, ...context } = action;
      const scheduled = { ...context, requestId: attempt, itemId: entry!.next!.itemId };
      const permit = await f.web.serialSchedule({ ...scheduled, operation: "schedule-prepare" });
      expect(permit.accepted).toBe(true);
      await expect(
        f.web.serialSchedule({
          ...scheduled,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
          restrictNativePolicy: false,
        }),
      ).resolves.toMatchObject({ accepted: true });
    }
    await f.failPrompt(created.sessionId, "out of credits");
    await vi.waitFor(async () =>
      expect(await f.live(created.sessionId)).toMatchObject({
        sendEnabled: false,
        usageLimit: { agent: "antigravity", kind: "credits" },
      }),
    );
    expect(f.receipt(attempt)).toMatchObject({ status: "unknown", completionObserved: false });
    if (parked) {
      const frames = f.writes.length;
      await expect(f.web.serialSchedule(parked)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(await f.web.serialScheduleList()).toMatchObject([{ pending: true, next: null }]);
      expect(f.writes).toHaveLength(frames);
    }
    await f.web.closeAsync();
    const restarted = f.restartProcess();
    try {
      const frames = f.writes.length;
      const liveAfterRestart = await restarted.web.request({
        operation: "live",
        sessionId: created.sessionId,
      });
      expect(liveAfterRestart.runtimeBootId).not.toBe(action.runtimeBootId);
      expect(liveAfterRestart).toMatchObject({
        sendEnabled: false,
        usageLimit: { agent: "antigravity", kind: "credits" },
        usageLimitPending: false,
      });
      expect(f.writes).toHaveLength(frames);
    } finally {
      await restarted.web.closeAsync();
      restarted.readers.close();
      restarted.commands.close();
    }
  },
  20_000,
);

it.each(["early", "after acceptance"])(
  "holds the dispatched AGY queue attachment when the quota terminal arrives %s",
  async (timing) => {
    const f = fixture(false, false, undefined, false, undefined, true);
    const { sessionId } = await f.create();
    const store = new AttachmentStore(path.join(f.data, "attachments"));
    async function* image() {
      yield Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=",
        "base64",
      );
    }
    const upload = await store.upload(
      image(),
      { deviceId, sessionId },
      "test.png",
      "image/png",
      () => {},
    );
    const origin = randomUUID();
    const input = await store.inputForAgent(
      deviceId,
      sessionId,
      [upload.id],
      "Attached",
      "acp",
      origin,
    );
    const live = await f.live(sessionId);
    await expect(
      f.web.managedControl({
        operation: "queue-add",
        sessionId,
        deviceId,
        input,
        requestId: origin,
        expectedRevision: live.revision,
        runtimeBootId: live.runtimeBootId,
        experimentalEnabled: true,
      }),
    ).resolves.toMatchObject({ accepted: true });
    await f.finishTurn(sessionId);
    const [entry] = await f.web.serialScheduleList();
    const candidate = entry!.next!;
    expect(candidate).toBeTruthy();
    const schedule = {
      sessionId,
      deviceId,
      requestId: candidate.requestId,
      itemId: candidate.itemId,
      expectedRevision: entry!.revision,
      runtimeBootId: entry!.runtimeBootId,
    };
    const permit = await f.web.serialSchedule({ operation: "schedule-prepare", ...schedule });
    expect(permit.accepted).toBe(true);
    const early = timing === "early" ? f.failPrompt(sessionId, "quota exceeded") : undefined;
    await expect(
      f.web.serialSchedule({
        ...schedule,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
        restrictNativePolicy: false,
      }),
    ).resolves.toMatchObject({ accepted: true });
    await (early ?? f.failPrompt(sessionId, "quota exceeded"));
    await vi.waitFor(async () =>
      expect(await f.live(sessionId)).toMatchObject({
        usageLimit: { agent: "antigravity", kind: "quota" },
      }),
    );
    const db = openManagedLedger(f.data)!;
    try {
      const row = db
        .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
        .get(origin);
      expect(JSON.parse(String(row?.evidence)).queuedSubmission).toMatchObject({
        id: candidate.itemId,
        requestId: candidate.requestId,
        status: "dispatched",
      });
      expect(f.receipt(candidate.requestId)).toMatchObject({
        status: "unknown",
        completionObserved: false,
      });
    } finally {
      db.close();
    }
  },
);

it("keeps the original AGY prompt fenced on cold read when the quota transaction could not commit", async () => {
  const f = fixture();
  const original = randomUUID();
  const { sessionId } = await f.create(original);
  const db = openManagedLedger(f.data)!;
  db.exec("BEGIN IMMEDIATE");
  try {
    expect(await f.failPrompt(sessionId, "quota exceeded")).toMatchObject({
      sendEnabled: false,
      usageLimitPending: true,
    });
    await vi.waitFor(async () =>
      expect(await f.live(sessionId)).toMatchObject({
        sendEnabled: false,
        usageLimitPending: true,
      }),
    );
    // The writer refused the terminal transaction. Neither half is durable.
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_usage_limits'").get(),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT json_type(evidence,'$.agyPromptTerminal') AS terminal FROM managed_commands WHERE request_id=?",
        )
        .get(original)?.terminal,
    ).toBeNull();
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
  await f.web.closeAsync();
  const restarted = f.restartProcess();
  try {
    const frames = f.writes.length;
    const live = await restarted.web.request({ operation: "live", sessionId });
    expect(live).toMatchObject({ sendEnabled: false, usageLimitPending: true, usageLimit: null });
    expect(f.writes).toHaveLength(frames);
  } finally {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  }
}, 20_000);

it("keeps the quota terminal pending after the physical library changes", async () => {
  const f = fixture();
  const original = randomUUID();
  const { sessionId } = await f.create(original);
  const bound = f.binding(sessionId);
  if (bound.status !== "active") throw new Error("Expected a bound session");
  f.replaceTrajectory(bound.binding.nativeId);
  await f.failPrompt(sessionId, "quota exceeded");
  await vi.waitFor(async () =>
    expect(await f.live(sessionId)).toMatchObject({
      sendEnabled: false,
      usageLimitPending: true,
      usageLimit: null,
    }),
  );
  const db = openManagedLedger(f.data)!;
  try {
    const row = db
      .prepare(`SELECT preservation_state,settlement_state FROM managed_commands
      WHERE request_id=?`)
      .get(original);
    expect(row).toMatchObject({
      preservation_state: "unknown-unproven",
      settlement_state: "withheld",
    });
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_usage_limits'").get(),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});

it("projects the AGY quota to the original Worker assignment only", async () => {
  const f = fixture();
  const fleet = await admissionFleet(f, [1]);
  const {
    lead,
    workers: [sessionId],
  } = fleet.groups[0]!;
  const dispatch = await fleet.orchestration.call(lead, "worker_send", {
    worker: "worker-1",
    text: "Worker task that hits quota",
  });
  const receipt = JSON.parse(dispatch.text);
  expect(receipt).toMatchObject({ accepted: true });
  await f.failPrompt(sessionId, "quota exceeded");
  await vi.waitFor(async () =>
    expect(await fleet.provider.workerLive(sessionId)).toMatchObject({
      sendEnabled: false,
      usageLimit: { agent: "antigravity", kind: "quota" },
    }),
  );
  await fleet.orchestration.release(lead);
  expect(await fleet.provider.workerLive(sessionId)).toMatchObject({
    sendEnabled: false,
    usageLimit: null,
    usageLimitPending: true,
  });
  expect(await f.live(sessionId)).toMatchObject({
    sendEnabled: false,
    usageLimit: { agent: "antigravity", kind: "quota" },
  });
});

function observeQuotaTerminal(
  requestId: string,
  afterCommit?: (event: D4ReceiptObservation) => unknown | Promise<unknown>,
) {
  const terminal = Promise.withResolvers<D4ReceiptObservation>();
  const restore = installD4ReceiptObserver((event) => {
    if (event.source !== "prompt-terminal" || event.requestId !== requestId) return;
    // Production emits this observation after closing its settlement transaction.
    // A microtask changes authority before the runner can continue its awaited delivery.
    void Promise.resolve()
      .then(async () => {
        await afterCommit?.(event);
        terminal.resolve(event);
      })
      .catch(terminal.reject);
  });
  onTestFinished(restore);
  return terminal.promise;
}

function observeQuotaWorker(
  f: ReturnType<typeof fixture>,
  service: OrchestrationService,
  beforeWorkerDelivery?: (requestId: string) => void,
) {
  const provider = f.web.antigravitySessionProvider();
  service.lanes.workerReads = {
    antigravity: (...args) => provider.workerReadSnapshot(...args),
  };
  service.lanes.observe = (sessionId) => provider.workerLive(sessionId);
  const observer = workerObserver(() => service);
  const turnEnded = vi.fn<typeof observer.turnEnded>((...args) => {
    beforeWorkerDelivery?.(args[1]);
    observer.turnEnded(...args);
  });
  f.web.observeLanes({ ...observer, turnEnded });
  onTestFinished(() => f.web.observeLanes(undefined));
  return (requestId: string) =>
    turnEnded.mock.calls.filter((call) => call[1] === requestId).map((call) => call[2]);
}

function persistedQuota(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  origin?: string,
): { kind: unknown; owner: unknown } {
  const db = new DatabaseSync(f.ledgerFile, { readOnly: true });
  try {
    const hasLimits = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_usage_limits'")
      .get();
    const limit =
      hasLimits &&
      db
        .prepare(
          "SELECT json_extract(record,'$.kind') AS kind FROM managed_usage_limits WHERE session_id=?",
        )
        .get(sessionId);
    const owner =
      origin && db.prepare("SELECT status FROM worker_dispatches WHERE request_id=?").get(origin);
    return { kind: limit?.kind ?? null, owner: owner ? owner.status : null };
  } finally {
    db.close();
  }
}

function hasQuotaTurnKey(
  service: OrchestrationService,
  sessionId: string,
  requestId: string,
): boolean {
  const owner =
    service.registry.observeWorkerAssignment(sessionId) ?? service.registry.leadOfLane(sessionId);
  const key = workerQuotaTurnKey(requestId);
  return !!owner && service.registry.reportedKeys(owner.lead, owner.lane, [key]).has(key);
}

async function readQuotaWorker(service: OrchestrationService, leadId: string, worker: string) {
  const read = JSON.parse((await service.call(leadId, "worker_read", { worker })).text);
  const list = JSON.parse((await service.call(leadId, "worker_list", {})).text);
  return [read, list.workers.find((entry: { worker: string }) => entry.worker === worker)];
}

it.each(
  [false, true].flatMap((queue) =>
    (["delete", "release", "replace", "revoke"] as const).map((change) => ({ queue, change })),
  ),
)(
  "keeps an AGY Worker quota pending if its dispatch authority changes (queued=$queue, $change)",
  async ({ queue, change }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const { worker, queued, attemptId } = await originalWorkerTurn(f, sessionId, queue);
    const service = worker.service;
    const owner = service.registry.observeWorkerAssignment(sessionId)!;
    expect(owner).toBeTruthy();
    const origin = queued?.requestId ?? attemptId;
    expect(persistedQuota(f, sessionId, origin).owner).toEqual(expect.any(String));
    const ended = observeQuotaWorker(f, service);
    if (change === "delete") await service.sessionGone(owner.lead.sessionId);
    else if (change === "revoke") service.invalidateDevice(deviceId);
    else await service.release(owner.lead.sessionId);
    if (change === "replace") {
      await service.assignWorkers({
        sessionId: owner.lead.sessionId,
        deviceId,
        workspaceId,
        workers: [sessionId],
      });
      expect(service.registry.observeWorkerAssignment(sessionId)?.lane.id).not.toBe(owner.lane.id);
    } else expect(service.registry.observeWorkerAssignment(sessionId)).toBeNull();
    expect(persistedQuota(f, sessionId, origin).owner).toEqual(
      change === "delete" ? null : expect.any(String),
    );
    const terminal = observeQuotaTerminal(attemptId);
    const frames = f.writes.length;
    await f.failPrompt(sessionId, "quota exceeded");
    const outcome = await terminal;
    await service.catchUp();
    expect.soft(persistedQuota(f, sessionId).kind).toBeNull();
    expect.soft(outcome.outcome).toBe("failed");
    expect.soft(ended(attemptId)).toEqual([]);
    expect(f.receipt(attemptId)).toMatchObject({ status: "unknown", completionObserved: false });
    expect(f.writes).toHaveLength(frames);
  },
);

it.each(["create", "worker", "append"] as const)(
  "checks the native workspace at the AGY quota terminal without requiring an unchanged file (%s)",
  async (scenario) => {
    const f = fixture();
    const original = randomUUID();
    const { sessionId } = await f.create(original);
    const nativeId = f.nativeId(sessionId);
    const assigned =
      scenario === "worker" ? await originalWorkerTurn(f, sessionId, false) : undefined;
    const ended = assigned && observeQuotaWorker(f, assigned.worker.service);
    const attemptId = assigned?.attemptId ?? original;
    const file = f.trajectoryFile(nativeId);
    const inode = statSync(file).ino;
    if (scenario === "append") f.appendTrajectory(nativeId);
    else f.moveSummary(nativeId);
    expect(statSync(file).ino).toBe(inode);
    const terminal = observeQuotaTerminal(attemptId);
    await f.failPrompt(sessionId, "quota exceeded");
    const evidence = await terminal;
    if (assigned) {
      const service = assigned.worker.service;
      await service.catchUp();
      await service.catchUp();
      expect.soft(ended!(attemptId)).toEqual([]);
      expect.soft(hasQuotaTurnKey(service, sessionId, attemptId)).toBe(false);
      const owner = service.registry.observeWorkerAssignment(sessionId)!;
      expect.soft(owner.lane.lastReport?.preview ?? "").not.toMatch(/usage limit/i);
    }
    expect.soft(persistedQuota(f, sessionId).kind).toBe(scenario === "append" ? "quota" : null);
    expect(evidence.outcome).toBe(scenario === "append" ? "usage-limit" : "failed");
  },
);

it.each(["same Lead", "other Lead", "queued"] as const)(
  "keeps the old AGY quota out of production Worker read and list after reassignment (%s)",
  async (scenario) => {
    const f = fixture();
    let service: OrchestrationService;
    let sessionId: string;
    let attemptId: string;
    let nextLead: string;
    if (scenario === "queued") {
      ({ sessionId } = await f.create());
      const queued = await originalWorkerTurn(f, sessionId, true);
      service = queued.worker.service;
      attemptId = queued.attemptId;
      nextLead = service.registry.observeWorkerAssignment(sessionId)!.lead.sessionId;
    } else {
      const fleet = await admissionFleet(f, [1, 1]);
      service = fleet.orchestration;
      const { lead, workers } = fleet.groups[0]!;
      sessionId = workers[0]!;
      nextLead = scenario === "same Lead" ? lead : fleet.groups[1]!.lead;
      const send = JSON.parse(
        (
          await service.call(lead, "worker_send", {
            worker: "worker-1",
            text: "Task from the original assignment",
          })
        ).text,
      );
      expect(send).toMatchObject({ accepted: true, requestId: expect.any(String) });
      attemptId = send.requestId;
    }
    const original = service.registry.observeWorkerAssignment(sessionId)!;
    const ended = observeQuotaWorker(f, service);
    const terminal = observeQuotaTerminal(attemptId);
    await f.failPrompt(sessionId, "quota exceeded");
    expect(await terminal).toMatchObject({ status: "recorded", outcome: "usage-limit" });
    // A real positive reads both tools and the immediate observation before any catch-up.
    expect(ended(attemptId)).toEqual(["usage-limit"]);
    expect(hasQuotaTurnKey(service, sessionId, attemptId)).toBe(true);
    for (const view of await readQuotaWorker(service, original.lead.sessionId, original.lane.name))
      expect(view).toMatchObject({ usageLimit: { kind: "quota" } });

    await service.release(original.lead.sessionId);
    await service.assignWorkers({
      sessionId: nextLead,
      deviceId,
      workspaceId,
      workers: [sessionId],
    });
    const current = service.registry.observeWorkerAssignment(sessionId)!;
    expect(current.lead.sessionId).toBe(nextLead);
    expect(current.lane.id).not.toBe(original.lane.id);
    for (const view of await readQuotaWorker(service, nextLead, current.lane.name)) {
      expect(view).toBeDefined();
      expect.soft(view).not.toHaveProperty("usageLimit");
      expect.soft(view.reason).not.toBe("antigravity-usage-limited");
    }
    await service.catchUp();
    await service.catchUp();
    expect(hasQuotaTurnKey(service, sessionId, attemptId)).toBe(false);
    expect(await f.live(sessionId)).toMatchObject({ usageLimit: { kind: "quota" } });
  },
);

it.each([
  "stable",
  "revoke",
  "reauthorize same device",
  "replace device",
  "move native workspace",
  "remove lane",
] as const)(
  "revalidates the original AGY Worker quota at post-commit report delivery (%s)",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const { worker, attemptId } = await originalWorkerTurn(f, sessionId, false);
    const service = worker.service;
    const original = service.registry.observeWorkerAssignment(sessionId)!;
    const ended = observeQuotaWorker(f, service);
    const terminal = observeQuotaTerminal(attemptId, async () => {
      expect(persistedQuota(f, sessionId).kind).toBe("quota");
      expect(f.receipt(attemptId)).toMatchObject({ status: "unknown", completionObserved: false });
      expect(ended(attemptId)).toEqual([]);
      expect(hasQuotaTurnKey(service, sessionId, attemptId)).toBe(false);
      if (scenario === "remove lane") {
        service.removeWorker(original.lead.sessionId, sessionId);
        return;
      }
      if (scenario === "move native workspace") {
        f.moveSummary(f.nativeId(sessionId));
        return;
      }
      if (scenario !== "stable") {
        service.invalidateDevice(deviceId);
        if (scenario === "replace device" || scenario === "reauthorize same device") {
          const resumedDevice = scenario === "replace device" ? "replacement-device" : deviceId;
          const resumed = service.resume(original.lead.sessionId, resumedDevice, [workspaceId]);
          expect(resumed.deviceId).toBe(resumedDevice);
          expect(resumed.lanes[0]?.id).toBe(original.lane.id);
        }
      }
    });
    await f.failPrompt(sessionId, "quota exceeded");
    expect(await terminal).toMatchObject({ status: "recorded", outcome: "usage-limit" });
    expect.soft(ended(attemptId)).toEqual(scenario === "stable" ? ["usage-limit"] : []);
    expect.soft(hasQuotaTurnKey(service, sessionId, attemptId)).toBe(scenario === "stable");
    await service.catchUp();
    await service.catchUp();
    const owner = service.registry.leadOfLane(sessionId);
    if (scenario === "stable") expect(owner?.lane.lastReport?.preview).toMatch(/usage limit/i);
    else expect(owner?.lane.lastReport?.preview ?? "").not.toMatch(/usage limit/i);
  },
);

it("rechecks AGY quota authority inside the real report consumer after runner delivery", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const { worker, attemptId } = await originalWorkerTurn(f, sessionId, false);
  const service = worker.service;
  const original = service.registry.observeWorkerAssignment(sessionId)!;
  const ended = observeQuotaWorker(f, service, (id) => {
    if (id !== attemptId) return;
    service.invalidateDevice(deviceId);
    const resumed = service.resume(original.lead.sessionId, "replacement-device", [workspaceId]);
    expect(resumed.lanes[0]?.id).toBe(original.lane.id);
  });
  const terminal = observeQuotaTerminal(attemptId);
  await f.failPrompt(sessionId, "quota exceeded");
  expect(await terminal).toMatchObject({ status: "recorded", outcome: "usage-limit" });
  expect(ended(attemptId)).toEqual(["usage-limit"]);
  expect(service.registry.observeWorkerAssignment(sessionId)?.lead.deviceId).toBe(
    "replacement-device",
  );
  expect(hasQuotaTurnKey(service, sessionId, attemptId)).toBe(false);
  await service.catchUp();
  await service.catchUp();
  expect(service.registry.leadOfLane(sessionId)?.lane.lastReport?.preview ?? "").not.toMatch(
    /usage limit/i,
  );
});

it.each(["empty", "busy on terminal"])(
  "returns the AGY quota early refusal after a cold start (%s)",
  async (mode) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const lock = mode === "busy on terminal" ? openManagedLedger(f.data)! : undefined;
    lock?.exec("BEGIN IMMEDIATE");
    try {
      const terminal = Promise.withResolvers<void>();
      const stop = installD4ReceiptObserver((event) => {
        if (event.source === "prompt-terminal") terminal.resolve();
      });
      try {
        await f.failPrompt(sessionId, "quota exceeded");
        await terminal.promise;
      } finally {
        stop();
      }
    } finally {
      lock?.exec("ROLLBACK");
      lock?.close();
    }
    await f.web.closeAsync();
    const restarted = f.restartProcess();
    try {
      const live = await restarted.web.request({ operation: "live", sessionId });
      const frames = f.writes.length;
      await expect(
        restarted.web.managedControl({
          operation: "send",
          sessionId,
          deviceId,
          requestId: randomUUID(),
          text: "No new native frame",
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
        }),
      ).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: mode === "empty" ? "antigravity-usage-limited" : "control-outcome-unconfirmed",
      });
      expect(f.writes).toHaveLength(frames);
    } finally {
      await restarted.web.closeAsync();
      restarted.readers.close();
      restarted.commands.close();
    }
  },
);

it.each(["stable", "late unreadable evidence"])(
  "rechecks AGY quota inside ACP after a real queue permit (%s)",
  async (mode) => {
    const { f, permit } = await preparedSharedQueue();
    const { sessionId } = permit;
    const native = f.nativeId(sessionId);
    const prompt = AntigravityAcp.prototype.prompt;
    const verify = quotaWrite.assertAntigravityQuotaAllowsSend;
    let insidePrompt = false;
    const seen: string[] = [];
    const scopeCheck = vi
      .spyOn(quotaWrite, "assertAntigravityQuotaAllowsSend")
      .mockImplementation((...args) => {
        if (insidePrompt && args[1] === sessionId)
          seen.push(args[4]?.isTransaction ? "locked-quota" : "quota");
        verify(...args);
      });
    const promptSpy = vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementation(function (
      this: AntigravityAcp,
      ...args
    ) {
      if (args[0] !== native) return prompt.apply(this, args);
      seen.push("prompt");
      if (mode === "late unreadable evidence") {
        // Simulate a protection row becoming unreadable after preflight. This
        // injects counterevidence only. No valid hold, receipt or role is manufactured.
        const db = openManagedLedger(f.data)!;
        try {
          db.exec(`CREATE TABLE IF NOT EXISTS managed_usage_limits(
              session_id TEXT PRIMARY KEY, record TEXT NOT NULL, saved_at INTEGER NOT NULL
            )`);
          db.prepare("INSERT INTO managed_usage_limits VALUES(?,?,?)").run(
            sessionId,
            "unreadable",
            Date.now(),
          );
        } finally {
          db.close();
        }
      }
      insidePrompt = true;
      return prompt.apply(this, args).finally(() => {
        insidePrompt = false;
      });
    });
    const initial = f.writes.length;
    try {
      const reply = await permit.submit();
      expect
        .soft(seen)
        .toEqual(mode === "stable" ? ["prompt", "quota", "locked-quota"] : ["prompt", "quota"]);
      if (mode === "stable") {
        expect(reply).toMatchObject({ accepted: true });
        expect(f.writes.slice(initial).map(({ method }) => method)).toEqual(["session/prompt"]);
        await f.finishTurn(sessionId);
      } else {
        expect.soft(reply).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "control-outcome-unconfirmed",
        });
        expect(f.writes.slice(initial)).toEqual([]);
      }
    } finally {
      promptSpy.mockRestore();
      scopeCheck.mockRestore();
    }
  },
);

it("drops the sampled AGY quota before a catch-up report commits if authorization changes", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const { worker, attemptId } = await originalWorkerTurn(f, sessionId, false);
  const service = worker.service;
  const original = service.registry.observeWorkerAssignment(sessionId)!;
  observeQuotaWorker(f, service);
  const terminal = observeQuotaTerminal(attemptId);
  await f.failPrompt(sessionId, "quota exceeded");
  expect(await terminal).toMatchObject({ status: "recorded", outcome: "usage-limit" });
  expect(hasQuotaTurnKey(service, sessionId, attemptId)).toBe(true);

  const update = service.registry.updateReports.bind(service.registry);
  let changed = false;
  const write = vi.spyOn(service.registry, "updateReports").mockImplementation((id, apply) => {
    if (id === original.lead.sessionId && !changed) {
      changed = true;
      service.invalidateDevice(deviceId);
      const resumed = service.resume(id, "replacement-device", [workspaceId]);
      expect(resumed.lanes[0]?.id).toBe(original.lane.id);
    }
    return update(id, apply);
  });
  try {
    await service.catchUp();
    expect(changed).toBe(true);
    expect(service.registry.leadOfLane(sessionId)?.lane.lastReport?.preview ?? "").not.toMatch(
      /usage limit/i,
    );
  } finally {
    write.mockRestore();
  }
});

const quotaEntries = ["create", "direct", "queued"] as const;
type QuotaEntry = (typeof quotaEntries)[number];

async function startQuotaAttempt(
  f: ReturnType<typeof fixture>,
  entry: QuotaEntry,
  {
    priorQueueReceipt = false,
    edit,
  }: { priorQueueReceipt?: boolean; edit?: "self" | "peer-first" } = {},
) {
  let requestId = randomUUID();
  const created = await f.create(requestId);
  expect(created.accepted).toBe(true);
  const { sessionId } = created;
  if (entry === "create") return { sessionId, requestId };

  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const action = {
    sessionId,
    deviceId,
    requestId: randomUUID(),
    expectedRevision: live.revision,
    runtimeBootId: live.runtimeBootId,
    text: "Original quota prompt",
    experimentalEnabled: true,
  };
  if (entry === "direct") {
    await expect(f.web.managedControl({ ...action, operation: "send" })).resolves.toMatchObject({
      accepted: true,
    });
    return { sessionId, requestId: action.requestId };
  }
  const admission = { ...action, operation: "queue-add" };
  const added = await f.web.managedControl(admission);
  expect(added).toMatchObject({ accepted: true, queuedSubmission: { id: expect.any(String) } });
  const queued = added.queuedSubmission as { id: string };
  if (priorQueueReceipt) {
    const db = new DatabaseSync(f.ledgerFile, { readOnly: true });
    let queueKey: string;
    try {
      queueKey = String(
        db
          .prepare(
            "SELECT session_id FROM claude_host_states WHERE json_extract(record,'$.work[0].id')=?",
          )
          .get(queued.id)?.session_id,
      );
    } finally {
      db.close();
    }
    const oldAttempt = randomUUID();
    seedQueueLedger(
      f.data,
      "UPDATE managed_commands SET evidence=json_remove(evidence,'$.queueProofV1','$.queueTailV1'),result=json_set(result,'$.queuedSubmission.requestId',?),fingerprint=? WHERE request_id=?",
      oldAttempt,
      scheduledRequestFingerprint(
        claudeCommandFingerprintInput({ ...admission, serialQueueTarget: queueKey }),
      ),
      action.requestId,
    );
    seedQueueLedger(
      f.data,
      "UPDATE claude_host_states SET record=json_set(record,'$.work[0].requestId',?) WHERE session_id=?",
      oldAttempt,
      queueKey,
    );
  }
  for (const editor of edit === "peer-first" ? [randomUUID(), deviceId] : edit ? [deviceId] : []) {
    const current = await f.live(sessionId);
    await expect(
      f.web.managedControl({
        operation: "queue-update",
        sessionId,
        deviceId: editor,
        queuedSubmissionId: queued.id,
        requestId: randomUUID(),
        expectedRevision: current.revision,
        runtimeBootId: current.runtimeBootId,
        experimentalEnabled: true,
        text: `Edition from ${editor}`,
      }),
    ).resolves.toMatchObject({ accepted: true });
  }
  const [queue] = await f.web.serialScheduleList();
  expect(queue?.next).toBeTruthy();
  requestId = queue!.next!.requestId;
  expect(requestId).not.toBe(action.requestId);
  const scheduled = {
    sessionId,
    deviceId,
    requestId,
    itemId: queue!.next!.itemId,
    expectedRevision: queue!.revision,
    runtimeBootId: queue!.runtimeBootId,
  };
  const permit = await f.web.serialSchedule({ operation: "schedule-prepare", ...scheduled });
  expect(permit.accepted).toBe(true);
  await expect(
    f.web.serialSchedule({
      operation: "schedule-dispatch",
      ...scheduled,
      permitId: permit.permitId,
      restrictNativePolicy: false,
    }),
  ).resolves.toMatchObject({ accepted: true });
  return { sessionId, requestId };
}

type QuotaFault = {
  column: "result" | "evidence" | "submitted_intent_snapshot";
  field: string;
  replacement?: string | number | boolean;
};

function setQuotaFault(
  f: ReturnType<typeof fixture>,
  requestId: string,
  { column, field, replacement }: QuotaFault,
) {
  const db = new DatabaseSync(f.ledgerFile);
  try {
    // Only the selected witness changes in this test ledger.
    if (column === "submitted_intent_snapshot")
      db.exec("DROP TRIGGER managed_commands_submitted_intent_snapshot_immutable");
    const changed =
      replacement === undefined
        ? db
            .prepare(
              `UPDATE managed_commands SET ${column}=json_remove(${column},?) WHERE request_id=?`,
            )
            .run(`$.${field}`, requestId)
        : db
            .prepare(
              `UPDATE managed_commands SET ${column}=json_set(${column},?,json(?)) WHERE request_id=?`,
            )
            .run(`$.${field}`, JSON.stringify(replacement), requestId);
    expect(changed.changes).toBe(1);
  } finally {
    db.close();
  }
}

const quotaColdFaults = [
  ["intact", undefined],
  ["original lease superseded", undefined],
  ["auth root moved to another slot", undefined],
  ["missing receipt field", { column: "result", field: "fingerprint" }],
  ["wrong request", { column: "result", field: "requestId", replacement: "other-request" }],
  ["wrong session", { column: "result", field: "sessionId", replacement: "other-session" }],
  ["wrong device", { column: "result", field: "deviceId", replacement: "other-device" }],
  ["wrong operation", { column: "result", field: "operation", replacement: "stop" }],
  [
    "wrong fingerprint",
    { column: "result", field: "fingerprint", replacement: "other-fingerprint" },
  ],
  [
    "wrong alias fingerprint",
    { column: "result", field: "requestFingerprint", replacement: "other-fingerprint" },
  ],
  ["wrong native session", { column: "result", field: "nativeId", replacement: "other-native" }],
  ["wrong workspace", { column: "result", field: "workspaceId", replacement: "other-workspace" }],
  [
    "wrong physical library",
    { column: "result", field: "cliDatabaseIdentity", replacement: "other-library" },
  ],
  [
    "refused receipt outcome",
    { column: "result", field: "controlOutcome", replacement: "not-dispatched" },
  ],
  [
    "accepted receipt outcome",
    { column: "result", field: "controlOutcome", replacement: "accepted" },
  ],
  [
    "cancelled receipt outcome",
    { column: "result", field: "controlOutcome", replacement: "cancelled" },
  ],
  ["missing completion flag", { column: "result", field: "completionObserved" }],
  ["contradictory completion flag", { column: "result", field: "completed", replacement: true }],
  [
    "wrong receipt execution mode",
    { column: "result", field: "executionMode", replacement: "other-mode" },
  ],
  ["wrong receipt boot", { column: "result", field: "runtimeBootId", replacement: "other-boot" }],
  ["missing receipt boot", { column: "result", field: "runtimeBootId" }],
  ["wrong command boot", { column: "evidence", field: "runtimeBootId", replacement: "other-boot" }],
  ["missing command boot", { column: "evidence", field: "runtimeBootId" }],
  [
    "wrong terminal RPC",
    { column: "evidence", field: "agyPromptTerminal.rpcId", replacement: "99999" },
  ],
  ["missing terminal", { column: "evidence", field: "agyPromptTerminal" }],
  [
    "wrong binding creation",
    { column: "evidence", field: "agyLease.bindingCreatedAt", replacement: 1 },
  ],
  ["missing binding creation", { column: "evidence", field: "agyLease.bindingCreatedAt" }],
  [
    "wrong lease host",
    { column: "evidence", field: "agyLease.hostInstanceId", replacement: "other-lease-host" },
  ],
  [
    "impossible lease epoch",
    { column: "evidence", field: "agyLease.leaseEpoch", replacement: 9000 },
  ],
] satisfies [string, QuotaFault | undefined][];

it.each([
  ...quotaEntries.flatMap((entry) =>
    quotaColdFaults.map(([label, fault]) => ({ entry, label, fault })),
  ),
  ...([
    {
      entry: "create",
      label: "wrong creation bridge",
      fault: { column: "evidence", field: "agyCreateSessionId", replacement: "other-session" },
    },
    {
      entry: "create",
      label: "creation proof denies the first write",
      fault: { column: "evidence", field: "agyFirstPromptWritten", replacement: false },
    },
    {
      entry: "direct",
      label: "contradictory submission target",
      fault: {
        column: "submitted_intent_snapshot",
        field: "targetIdentity.deviceId",
        replacement: "other-device",
      },
    },
    {
      entry: "queued",
      label: "wrong queue dispatch proof",
      fault: { column: "evidence", field: "queueProofV1.digest", replacement: "0".repeat(64) },
    },
    {
      entry: "queued",
      label: "missing queue dispatch proof",
      fault: { column: "evidence", field: "queueProofV1" },
    },
  ] satisfies { entry: QuotaEntry; label: string; fault: QuotaFault }[]),
])(
  "recovers the AGY paused queue only with consistent historical quota evidence ($entry, $label)",
  (testCase) => checkColdQuotaRecovery(testCase),
);

async function checkColdQuotaRecovery(
  { entry, label, fault }: { entry: QuotaEntry; label: string; fault?: QuotaFault },
  assurance?: AssuranceCold,
) {
  const f = fixture();
  const { sessionId, requestId } = await startQuotaAttempt(f, entry, {
    edit: assurance === "edited" ? "self" : assurance === "peer-edited" ? "peer-first" : undefined,
  });
  const hot = await f.live(sessionId);
  const added = await f.web.managedControl({
    operation: "queue-add",
    sessionId,
    deviceId,
    requestId: randomUUID(),
    text: "Keep this queued draft",
    experimentalEnabled: true,
    expectedRevision: hot.revision,
    runtimeBootId: hot.runtimeBootId,
  });
  expect(added).toMatchObject({ accepted: true, queuedSubmission: { id: expect.any(String) } });
  const itemId = (added.queuedSubmission as { id: string }).id;
  const pauseScope = await f.live(sessionId);
  await expect(
    f.web.managedControl({
      operation: "queue-pause",
      sessionId,
      deviceId,
      requestId: randomUUID(),
      experimentalEnabled: true,
      expectedRevision: pauseScope.revision,
      runtimeBootId: pauseScope.runtimeBootId,
    }),
  ).resolves.toMatchObject({ accepted: true });
  const terminal = observeQuotaTerminal(requestId);
  await f.failPrompt(sessionId, "quota exceeded");
  expect(await terminal).toMatchObject({ outcome: "usage-limit", status: "recorded" });
  expect(await f.live(sessionId)).toMatchObject({
    usageLimit: { kind: "quota" },
    sendEnabled: false,
  });
  await f.web.closeAsync();

  if (label === "original lease superseded" || label === "auth root moved to another slot") {
    const old = f.readSlotLease();
    if (!old) throw new Error("Expected the original shared-slot lease");
    if (old.state === "active") expect(retireSharedSlotLease(f.data, old)).toBe(true);
    const next = beginSharedSlotLease(f.data, {
      authBase: old.authBase,
      slotId: label === "auth root moved to another slot" ? "subsequent-slot" : old.slotId,
      bindingHostId:
        label === "auth root moved to another slot" ? "new-binding-host" : old.bindingHostId,
      hostInstanceId: "successor-host",
    });
    expect(next).toMatchObject({
      status: "reserved",
      lease: { leaseEpoch: old.leaseEpoch + 1 },
    });
  }
  if (fault) setQuotaFault(f, requestId, fault);
  if (assurance) setQuotaAssuranceCold(f, requestId, assurance);

  const readback = () => {
    const db = new DatabaseSync(f.ledgerFile, { readOnly: true });
    try {
      return {
        queue: db
          .prepare(`SELECT
            json_extract(record,'$.paused') AS paused,
            json_extract(record,'$.reason') AS reason,
            json_extract(item.value,'$.status') AS status,
            json_extract(item.value,'$.input') AS input,
            json_extract(item.value,'$.id') AS itemId
            FROM claude_host_states, json_each(record,'$.work') AS item WHERE json_extract(item.value,'$.id')=?`)
          .get(itemId),
        original: db
          .prepare(
            "SELECT phase,ledger_row_state,preservation_state,evidence,result,submitted_intent_snapshot,settlement_state,fingerprint FROM managed_commands WHERE request_id=?",
          )
          .get(requestId),
        quota: db
          .prepare("SELECT record,saved_at FROM managed_usage_limits WHERE session_id=?")
          .get(sessionId),
      };
    } finally {
      db.close();
    }
  };

  const atRest = readback();
  const frames = f.writes.length;
  const restarted = f.restartProcess();
  try {
    const [listed] = await restarted.web.serialScheduleList();
    expect(listed).toMatchObject({ sessionId, paused: true, pending: true, next: null });
    const before = readback();
    expect(before.queue).toEqual({
      paused: 1,
      reason: "user-paused",
      status: "pending",
      input: "Keep this queued draft",
      itemId,
    });
    expect(before.original).toEqual(atRest.original);
    expect(before.original?.settlement_state).toBe("withheld");
    expect(before.quota).toBeDefined();
    expect(before.quota).toEqual(atRest.quota);

    const live = await restarted.web.request({ operation: "live", sessionId });
    expect(live.runtimeBootId).not.toBe(hot.runtimeBootId);
    const recovered = await restarted.web.managedControl({
      operation: "queue-resume",
      sessionId,
      deviceId,
      requestId: randomUUID(),
      experimentalEnabled: true,
      expectedRevision: live.revision,
      runtimeBootId: live.runtimeBootId,
    });
    const after = readback();
    const intact =
      !fault && (!assurance || ["intact", "fenced", "edited", "peer-edited"].includes(assurance));
    expect.soft(live).toMatchObject(
      intact
        ? { sendEnabled: false, usageLimit: { kind: "quota" } }
        : {
            sendEnabled: false,
            usageLimit: null,
            usageLimitPending: true,
            reason: "control-outcome-unconfirmed",
          },
    );
    expect.soft(recovered).toMatchObject(
      intact
        ? { accepted: true, resumeOutcome: "held", reason: "antigravity-usage-limited" }
        : {
            accepted: false,
            resumeOutcome: "blocked",
            reason: "control-outcome-unconfirmed",
            recovery: "reconcile",
          },
    );
    expect.soft(after.queue).toEqual({
      ...before.queue,
      paused: intact ? 0 : 1,
      reason: intact ? null : "user-paused",
    });
    expect(after.original).toEqual(before.original);
    expect(after.quota).toEqual(before.quota);
    const latest = await restarted.web.request({ operation: "live", sessionId });
    await expect(
      restarted.web.managedControl({
        operation: "send",
        sessionId,
        deviceId,
        requestId: randomUUID(),
        text: "No write while the original needs review",
        experimentalEnabled: true,
        expectedRevision: latest.revision,
        runtimeBootId: latest.runtimeBootId,
      }),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: intact ? "antigravity-usage-limited" : "control-outcome-unconfirmed",
    });
    expect(await restarted.web.serialScheduleList()).toMatchObject([
      { sessionId, paused: !intact, pending: true, next: null },
    ]);
    expect(readback()).toEqual(after);
    expect(f.writes).toHaveLength(frames);
  } finally {
    await restarted.web.closeAsync();
    restarted.readers.close();
    restarted.commands.close();
  }
}

it.each(
  quotaEntries.flatMap((entry) =>
    (["intact", "fingerprint", "nativeId", "deviceId", "operation", "controlOutcome"] as const).map(
      (field) => ({
        entry,
        field,
      }),
    ),
  ),
)(
  "checks the original AGY receipt before recording the quota terminal ($entry, $field)",
  async ({ entry, field }) => {
    const f = fixture();
    const { requestId, sessionId } = await startQuotaAttempt(f, entry);
    const db = new DatabaseSync(f.ledgerFile, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT result FROM managed_commands WHERE request_id=?")
        .get(requestId);
      const ack = JSON.parse(String(row?.result));
      expect(ack).toMatchObject({ accepted: true, requestId, sessionId });
      if (entry === "queued") expect(ack.fingerprint).toBeUndefined();
    } finally {
      db.close();
    }
    if (field !== "intact")
      setQuotaFault(f, requestId, {
        column: "result",
        field,
        replacement: field === "controlOutcome" ? "not-dispatched" : "contradictory-receipt-field",
      });
    const originalReceipt = field === "controlOutcome" ? f.receipt(requestId) : undefined;
    const terminal = observeQuotaTerminal(requestId);
    const frames = f.writes.length;
    await f.failPrompt(sessionId, "quota exceeded");
    expect(await terminal).toMatchObject({
      status: field === "controlOutcome" ? "unverified" : "recorded",
      outcome: field === "intact" ? "usage-limit" : "failed",
    });
    const ledger = new DatabaseSync(f.ledgerFile, { readOnly: true });
    try {
      const table = ledger
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_usage_limits'")
        .get();
      const quota =
        table &&
        ledger.prepare("SELECT record FROM managed_usage_limits WHERE session_id=?").get(sessionId);
      if (field === "intact") expect(quota).toBeDefined();
      else expect(quota).toBeUndefined();
    } finally {
      ledger.close();
    }
    const live = await f.live(sessionId);
    expect(live).toMatchObject({
      sendEnabled: false,
      usageLimit: field === "intact" ? { kind: "quota" } : null,
      usageLimitPending: field !== "intact",
    });
    if (originalReceipt) {
      expect(f.receipt(requestId)).toEqual(originalReceipt);
      await expect(
        f.web.managedControl({
          operation: "send",
          sessionId,
          deviceId,
          requestId: randomUUID(),
          expectedRevision: live.revision,
          runtimeBootId: live.runtimeBootId,
          experimentalEnabled: true,
          text: "No send while the acceptance conflicts",
        }),
      ).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
    } else {
      expect(f.receipt(requestId)).toMatchObject({ status: "unknown", completionObserved: false });
    }
    expect(f.writes).toHaveLength(frames);
  },
);

it("keeps a dispatched AGY quota attempt pending when the older queue proof needs the redacted draft", async () => {
  const f = fixture();
  const { requestId, sessionId } = await startQuotaAttempt(f, "queued", {
    priorQueueReceipt: true,
  });
  const terminal = observeQuotaTerminal(requestId);
  const frames = f.writes.length;
  await f.failPrompt(sessionId, "quota exceeded");
  expect(await terminal).toMatchObject({ status: "recorded", outcome: "failed" });
  expect(await f.live(sessionId)).toMatchObject({
    sendEnabled: false,
    usageLimit: null,
    usageLimitPending: true,
  });
  expect(f.receipt(requestId)).toMatchObject({ status: "unknown", completionObserved: false });
  expect(f.writes).toHaveLength(frames);
});

const assuranceColdFaults = {
  "wrong preservation": "preservation_state='not-applicable'",
  "wrong ledger phase": "ledger_row_state='prepared'",
  "wrong command phase": "phase='prepared'",
  "wrong accepted type": "result=json_set(result,'$.accepted','wrong')",
  "wrong attachment type":
    "evidence=json_set(evidence,'$.agyPromptTerminal.quota.attachmentGeneration',json('true'))",
  "old unwritten outcome": "result=json_set(result,'$.outcome','not-dispatched')",
  "unwritten status": "result=json_set(result,'$.status','not-dispatched')",
  "missing queue flag": "evidence=json_remove(evidence,'$.serialQueueBound')",
  "missing dispatch proof": "evidence=json_remove(evidence,'$.queueProofV1')",
  "missing both dispatch markers":
    "evidence=json_remove(evidence,'$.serialQueueBound','$.queueProofV1')",
  fenced:
    "preservation_state='unknown-fenced',result=json_set(result,'$.accepted',json('false'),'$.outcome','unknown','$.workerUnknownPreserved',json('true'))",
} as const;
type AssuranceCold =
  | keyof typeof assuranceColdFaults
  | "intact"
  | "edited"
  | "peer-edited"
  | "missing root tail";

function setQuotaAssuranceCold(
  f: ReturnType<typeof fixture>,
  requestId: string,
  fault: AssuranceCold,
) {
  if (fault === "intact" || fault === "edited" || fault === "peer-edited") return;
  const db = new DatabaseSync(f.ledgerFile);
  try {
    const dispatchLinks = () =>
      db
        .prepare(`SELECT count(*) AS hits FROM managed_commands
      WHERE request_id<>?1 AND json_extract(evidence,'$.queueTailV1.requestId')=?1
      AND json_extract(result,'$.queuedSubmission.requestId')=?1`)
        .get(requestId)?.hits;
    if (fault === "missing root tail") {
      expect(dispatchLinks()).toBe(1);
      expect(
        db
          .prepare(`UPDATE managed_commands
        SET evidence=json_remove(evidence,'$.queueTailV1')
        WHERE json_extract(evidence,'$.queueTailV1.requestId')=?`)
          .run(requestId).changes,
      ).toBe(1);
      return;
    }
    if (fault === "missing both dispatch markers") expect(dispatchLinks()).toBe(1);
    expect(
      db
        .prepare(`UPDATE managed_commands SET ${assuranceColdFaults[fault]} WHERE request_id=?`)
        .run(requestId).changes,
    ).toBe(1);
    if (fault === "missing both dispatch markers") expect(dispatchLinks()).toBe(1);
  } finally {
    db.close();
  }
}

it.each([
  ...quotaEntries.flatMap((entry) =>
    (
      [
        "intact",
        "fenced",
        "unwritten status",
        "wrong preservation",
        "wrong ledger phase",
        "wrong command phase",
        "wrong accepted type",
        "wrong attachment type",
        "old unwritten outcome",
      ] as const
    ).map((label) => ({ entry, label })),
  ),
  ...(
    [
      "missing queue flag",
      "missing dispatch proof",
      "missing both dispatch markers",
      "missing root tail",
      "edited",
      "peer-edited",
    ] as const
  ).map((label) => ({ entry: "queued" as const, label })),
])("R4 assurance cold $entry $label", (testCase) =>
  checkColdQuotaRecovery(testCase, testCase.label),
);

it.each(
  quotaEntries.flatMap((entry) =>
    (
      [
        "intact",
        "unwritten status",
        "completion conflict",
        "old unwritten outcome",
        "rejected settlement",
      ] as const
    ).map((fault) => ({ entry, fault })),
  ),
)("R4 assurance online $entry $fault", async ({ entry, fault }) => {
  const f = fixture();
  const { sessionId, requestId } = await startQuotaAttempt(f, entry);
  const read = () => {
    const db = new DatabaseSync(f.ledgerFile, { readOnly: true });
    try {
      return {
        command: db
          .prepare(`SELECT evidence,result,submitted_intent_snapshot,phase,ledger_row_state,
          preservation_state,settlement_state FROM managed_commands WHERE request_id=?`)
          .get(requestId),
        quota:
          db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_usage_limits'").get() &&
          db
            .prepare("SELECT record,saved_at FROM managed_usage_limits WHERE session_id=?")
            .get(sessionId),
      };
    } finally {
      db.close();
    }
  };
  const faultUpdate = {
    "unwritten status": "result=json_set(result,'$.status','not-dispatched')",
    "completion conflict": `result=json_set(result,'$.completionObserved',json('${entry === "create" ? "false" : "true"}'))`,
    "old unwritten outcome": "result=json_set(result,'$.outcome','not-dispatched')",
    "rejected settlement": "settlement_state='rejected'",
  };
  if (fault !== "intact") {
    const db = new DatabaseSync(f.ledgerFile);
    try {
      expect(
        db
          .prepare(`UPDATE managed_commands SET ${faultUpdate[fault]} WHERE request_id=?`)
          .run(requestId).changes,
      ).toBe(1);
    } finally {
      db.close();
    }
  }
  const before = read();
  expect(before.quota).toBeUndefined();
  const terminal = observeQuotaTerminal(requestId);
  const frames = f.writes.length;
  await f.failPrompt(sessionId, "quota exceeded");
  const after = read();
  const writable = fault === "intact" || fault === "unwritten status";
  expect.soft(await terminal).toMatchObject({
    status: writable ? "recorded" : "unverified",
    outcome: fault === "intact" ? "usage-limit" : "failed",
  });
  if (fault === "intact") {
    expect(after.quota).toBeDefined();
    expect(after.command).toMatchObject({
      phase: "resolved",
      ledger_row_state: "resolved",
      preservation_state: "unknown-unproven",
      settlement_state: "withheld",
    });
  } else {
    expect.soft(after.quota).toBeUndefined();
    if (!writable) expect.soft(after.command).toEqual(before.command);
  }
  expect(await f.live(sessionId)).toMatchObject({
    sendEnabled: false,
    usageLimit: fault === "intact" ? { kind: "quota" } : null,
    usageLimitPending: fault !== "intact",
  });
  expect(f.writes).toHaveLength(frames);
});

it.each(["no terminal", "committed quota", "unverified source"] as const)(
  "rechecks AGY quota at the actual resume transaction (%s)",
  async (mode) => {
    const f = fixture();
    const { sessionId, requestId } = await startQuotaAttempt(f, "direct");
    const control = async (operation: "queue-add" | "queue-pause" | "queue-resume") => {
      const live = await f.live(sessionId);
      return f.web.managedControl({
        operation,
        sessionId,
        deviceId,
        requestId: randomUUID(),
        experimentalEnabled: true,
        expectedRevision: live.revision,
        runtimeBootId: live.runtimeBootId,
        ...(operation === "queue-add" ? { text: "Retain this draft" } : {}),
      });
    };
    const added = await control("queue-add");
    expect(added).toMatchObject({ accepted: true, queuedSubmission: { id: expect.any(String) } });
    expect(await control("queue-pause")).toMatchObject({ accepted: true });
    const item = (added.queuedSubmission as { id: string }).id;
    const paused = () => {
      const db = new DatabaseSync(f.ledgerFile, { readOnly: true });
      try {
        return db
          .prepare(`SELECT json_extract(record,'$.paused') AS paused,
          json_extract(record,'$.reason') AS reason, json_extract(work.value,'$.status') AS status,
          json_extract(work.value,'$.input') AS input FROM claude_host_states,
          json_each(record,'$.work') AS work WHERE json_extract(work.value,'$.id')=?`)
          .get(item);
      } finally {
        db.close();
      }
    };
    expect(paused()).toEqual({
      paused: 1,
      reason: "user-paused",
      status: "pending",
      input: "Retain this draft",
    });
    const live = await f.live(sessionId);
    const provider = f.web.antigravitySessionProvider();
    const providerLive = provider.live.bind(provider);
    const captured = Promise.withResolvers<Record<string, unknown>>();
    const release = Promise.withResolvers<void>();
    const spy = vi.spyOn(provider, "live").mockImplementationOnce(async (id) => {
      const sampled = await providerLive(id);
      captured.resolve(sampled);
      await release.promise;
      return sampled;
    });
    const resumed = f.web.managedControl({
      operation: "queue-resume",
      sessionId,
      deviceId,
      requestId: randomUUID(),
      experimentalEnabled: true,
      expectedRevision: live.revision,
      runtimeBootId: live.runtimeBootId,
    });
    const frames = f.writes.length;
    try {
      const stale = await captured.promise;
      expect(stale.usageLimit).toBeUndefined();
      expect(stale.usageLimitPending).toBeUndefined();
      if (mode !== "no terminal") {
        if (mode === "unverified source") f.replaceTrajectory(f.nativeId(sessionId));
        const terminal = observeQuotaTerminal(requestId);
        await f.failPrompt(sessionId, "quota exceeded");
        expect(await terminal).toMatchObject({
          outcome: mode === "committed quota" ? "usage-limit" : "failed",
          status: "recorded",
        });
        expect(paused()).toMatchObject({ paused: 1, reason: "user-paused" });
      }
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    const result = await resumed;
    const blocked = mode === "unverified source";
    expect
      .soft(result)
      .toMatchObject(
        blocked
          ? { accepted: false, resumeOutcome: "blocked", reason: "control-outcome-unconfirmed" }
          : { accepted: true, resumeOutcome: mode === "committed quota" ? "held" : "applied" },
      );
    expect(paused()).toEqual({
      paused: blocked ? 1 : 0,
      reason: blocked ? "user-paused" : null,
      status: "pending",
      input: "Retain this draft",
    });
    expect(f.writes).toHaveLength(frames);
  },
);

it.each([...acpWorkerLifetimeCases, ...agyNativeDeadlineCases])(
  "checks the Antigravity Worker source at $boundary ($age ms)",
  async (testCase) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { service } = await assignedWorker(
      f,
      sessionId,
      new AsyncLocalStorage(),
      undefined,
      undefined,
      f.web,
      "claude-code",
    );
    const before = f.writes.length;
    await expectAcpWorkerLifetime(testCase, {
      dataDir: f.data,
      workspace: f.workspace,
      workspaceId,
      workerSessionId: sessionId,
      deviceId,
      service,
      web: f.web,
      requiresNativeCompletion: true,
      delivered: (text) =>
        f.writes
          .slice(before)
          .filter(
            (frame) =>
              frame.method === "session/prompt" && JSON.stringify(frame.params).includes(text),
          ).length,
    });
  },
  20_000,
);

it.each(acpWorkerStopCases)(
  "guards an Antigravity delegated stop at native handoff ($boundary)",
  async (testCase) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { service, send } = await assignedWorker(
      f,
      sessionId,
      new AsyncLocalStorage(),
      undefined,
      undefined,
      f.web,
      "claude-code",
    );
    expect(await send()).toMatchObject({ accepted: true });
    await expectAcpWorkerStop(testCase, {
      dataDir: f.data,
      workspace: f.workspace,
      workspaceId,
      workerSessionId: sessionId,
      nativeId: f.nativeId(sessionId),
      deviceId,
      service,
      observeCancel: (observe) =>
        f.observeWrite((frame) => {
          if (frame.method === "session/cancel") observe(frame.params as { sessionId: string });
        }),
      live: () => f.live(sessionId),
    });
  },
  20_000,
);

it.each([
  { boundary: "dispatch lock", age: 35_001, accepted: false, commits: 0 },
  { boundary: "dispatch commit", age: 35_000, accepted: true, commits: 1 },
  { boundary: "dispatch commit", age: 35_001, accepted: false, commits: 1 },
  { boundary: "pause and resume after mark", age: 35_000, accepted: false, commits: 1 },
  { boundary: "physical reply", age: 35_001, accepted: true, commits: 1 },
  { boundary: "physical resample", age: 35_001, accepted: false, commits: 1 },
  { boundary: "lost write acknowledgement", age: 35_000, accepted: false, commits: 1 },
] as const)(
  "guards an Antigravity delegated approval across $boundary ($age ms)",
  async ({ boundary, age, accepted, commits }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(
      f,
      sessionId,
      new AsyncLocalStorage(),
      undefined,
      undefined,
      f.web,
      "claude-code",
    );
    await worker.service.update({
      sessionId: "fixture-lead",
      deviceId,
      scope: { approvals: ["command"] },
    });
    expect(await worker.send()).toMatchObject({ accepted: true });
    const approval = 900n;
    const toolCall = {
      toolCallId: "approval-command",
      kind: "execute",
      title: "Print a fixture label",
      rawInput: { command: "printf fixture" },
    };
    await f.observeUpdate(
      sessionId,
      () => {
        f.update(sessionId, { sessionUpdate: "tool_call", status: "pending", ...toolCall });
        f.requestPermission(f.nativeId(sessionId), approval, toolCall, "allow_once", {
          optionId: "accept-one",
          alternatives: [{ optionId: "decline-one", name: "Decline once", kind: "reject_once" }],
        });
      },
      "waiting-approval",
    );
    expect(await f.live(sessionId)).toMatchObject({
      approvals: [
        { requestId: String(approval), availableDecisions: ["accept-one", "decline-one"] },
      ],
    });
    const cleanups: Array<() => Promise<void>> = [];
    onTestFinished(async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
    });
    const terminal = await connectAcpFixtureLead(cleanups, {
      dataDir: f.data,
      workspace: f.workspace,
      workspaceId,
      service: worker.service,
    });
    const started = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(started);
    const lostAcknowledgement = boundary === "lost write acknowledgement";
    const restoredPause = boundary === "pause and resume after mark";
    const offset = f.writes.length;
    const approvalReplies = () =>
      f.writes.slice(offset).filter(({ id, method }) => id === approval && method === undefined);
    const originalExec = DatabaseSync.prototype.exec;
    let dispatch: DatabaseSync | undefined;
    let committed = 0;
    const db = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql) {
        if (
          sql === "BEGIN IMMEDIATE" &&
          !dispatch &&
          new Error().stack?.includes("dispatchManagedCommand")
        )
          dispatch = this;
        originalExec.call(this, sql);
        if (this !== dispatch) return;
        if (sql === "BEGIN IMMEDIATE" && boundary === "dispatch lock")
          clock.mockReturnValue(started + age);
        if (sql === "COMMIT") {
          committed++;
          if (boundary === "dispatch commit") clock.mockReturnValue(started + age);
          if (restoredPause) {
            expect(worker.service.pause("fixture-lead").paused).toBe(true);
            expect(worker.service.resume("fixture-lead", deviceId).paused).toBe(false);
          }
        }
      });
    const sample = AntigravityLocalStore.prototype.trajectoryVersion;
    const nativeId = f.nativeId(sessionId);
    let observations = 0;
    const resample = vi
      .spyOn(AntigravityLocalStore.prototype, "trajectoryVersion")
      .mockImplementation(function (this: AntigravityLocalStore, ...args) {
        const version = sample.apply(this, args);
        const stack = new Error().stack;
        if (
          boundary === "physical resample" &&
          committed === 1 &&
          args[0] === nativeId &&
          stack?.includes("assertEffectSources")
        ) {
          observations++;
          clock.mockReturnValue(started + age);
        }
        return version;
      });
    const originalPush = f.writes.push;
    const physical = vi.spyOn(f.writes, "push").mockImplementation(function (...frames) {
      const matches = frames.some(({ id, method }) => id === approval && method === undefined);
      if (matches && boundary === "physical reply") clock.mockReturnValue(started + age);
      const count = originalPush.apply(f.writes, frames);
      if (matches && lostAcknowledgement) throw new Error("fixture writer acknowledgement lost");
      return count;
    });
    try {
      expect(
        (
          await terminal.post("/v1/commands", {
            afterCommandId: null,
            waitMs: 0,
            leadTools: true,
          })
        ).status,
      ).toBe(200);
      const response = await terminal.post("/v1/lead-call", {
        name: "worker_approve",
        input: { worker: "worker-1", approval: String(approval), decision: "accept" },
      });
      expect(response.status).toBe(200);
      const result = JSON.parse(response.body.text) as Record<string, unknown> & {
        requestId: string;
      };
      const outcome = lostAcknowledgement ? "unknown" : accepted ? "accepted" : "not-dispatched";
      const refused = !accepted && !lostAcknowledgement;
      const reason = restoredPause ? "delegation-paused" : "lead-unavailable";
      expect.soft(result).toMatchObject({
        accepted,
        controlOutcome: outcome,
        ...(refused && { reason }),
      });
      expect.soft(committed).toBe(commits);
      if (boundary === "physical resample") {
        expect(observations).toBe(1);
        expect(approvalReplies()).toHaveLength(0);
      }
      expect
        .soft(approvalReplies())
        .toMatchObject(
          accepted || lostAcknowledgement
            ? [{ result: { outcome: { outcome: "selected", optionId: "accept-one" } } }]
            : [],
        );
      expect.soft(f.receipt(result.requestId)).toMatchObject({
        requestId: result.requestId,
        sessionId,
        operation: "approve",
        status: outcome,
        ...(refused && { ack: { reason } }),
      });
      expect.soft((await terminal.manage("bridge-status")).connected).toBe(age === 35_000);
      if (refused) {
        expect((await f.live(sessionId)).approvals).toMatchObject([
          { requestId: String(approval) },
        ]);
        expect(approvalReplies()).toHaveLength(0);
      }
    } finally {
      resample.mockRestore();
      physical.mockRestore();
      db.mockRestore();
      clock.mockRestore();
    }
  },
  20_000,
);

function restartFixtureWorker(
  providers: SessionProviderRegistry,
  request: WorkerRestartRequest,
  verify: () => void,
) {
  const source = () => {};
  const grant = issueDelegatedAcpRestart(request, "antigravity", source);
  return providers.restartWorker("antigravity", request, verify, source, grant);
}
