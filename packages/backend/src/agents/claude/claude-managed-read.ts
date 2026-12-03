import type { ClaudeSendPhase } from "@agentkib/runtime-protocol";
import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ClaudeContinuationOptions,
  StagedTerminalAdoption,
  TerminalHandoverBridge,
} from "./claude-continuation-options";
import {
  CLAUDE_HISTORY_MISSING,
  ClaudeMissingHistory,
  hasClaudeMissingHistoryWork,
} from "./claude-missing-history";
import { ClaudeStartupDiscovery } from "./claude-startup-discovery";
import {
  claudeStartupWriterUnconfirmed,
  recordClaudeStartupCleanup,
  startupFailureCodes,
  supportedStartupCleanupKind,
} from "./claude-startup-ownership";
import type { WorkerRestartLease } from "../../orchestration-worker-restart-recovery";
import { preserveWorkerOutcome } from "../../orchestration-tool-results";
import {
  hasClaudeLeaseReceipts,
  hasClaudeOwnershipRecoveryReceipts,
  reconcileClaudeWorkerRestart,
  recoverClaudeLeaseReceipts,
  verifyCommittedClaudeRelease,
  verifyPreviousManagedWriterExited,
} from "./claude-lease-recovery";
import {
  captureClaudeSettings,
  prepareClaudeSettingsRevision,
  projectClaudeLiveOwnership,
  projectClaudeManagedLiveSource,
  projectClaudeMissingHistory,
  projectClaudeModelOptions,
  projectClaudePermissionView,
  projectClaudeQueue,
  projectClaudeSettingsMenu,
  projectManagedClaudeSettings,
  readClaudeHostSettingsInput,
  readClaudeSettingsInput,
  rememberClaudeConfirmedOptions,
  shouldStageClaudeNativeSelection,
  verifyClaudeCatalogSelection,
} from "./claude-host-state-projection";
import { claudeProjectSkills, claudeResourceInput } from "./claude-resource-input";
import {
  CLAUDE_OWNER_DEVICES,
  ClaudeHostControlPreflightError,
  assertClaudeCommandAllowed,
  goalStepInput,
  assertClaudeHostControlInput,
  readClaudeRemovalRequest,
  assertClaudeScheduleDispatchPermit,
  assertClaudeScheduleInput,
  claudeWorkerQueueRefusal,
  claudeNativeDispatch,
  isClaudeWorkerControl,
} from "./claude-host-control-input";
import {
  measureClaudeSendStage,
  traceClaudeRetirement,
  traceClaudeSend,
} from "./claude-send-trace";
import {
  claudePendingReceiptSessions,
  hasUnconfirmedClaudeSnapshot,
} from "./claude-pending-receipt-sessions";
import {
  canObserveClaudeWriterCleanup,
  recordClaudeWriterCleanup,
  recoverClaudeWriterCleanup,
} from "./claude-writer-cleanup";
import {
  CLAUDE_LOCKED_READS,
  CLAUDE_RECONCILIATION_TRIGGERS,
  CLAUDE_WRITE_BEFORE_RECONCILIATION,
  ClaudeAutomaticReconciliation,
} from "./claude-automatic-reconciliation";
import {
  claudeCatalogIdentity,
  claudeCatalogForkSourceId,
  claudeCatalogRecordTitle,
  type ClaudeCatalogSelection,
} from "./claude-catalog";
import {
  claudeAdoptedRecord,
  validateClaudeRecordLocation,
  type ClaudeAdoptionTarget,
  claudeManagedSessionIdPattern as sessionIdPattern,
  claudeRecordScope,
  listClaudeRecords,
  readClaudeRecord,
  verifyClaudeRecordDirectory,
  writeClaudeRecord,
  type ClaudeRecord,
} from "./claude-managed-record";
import {
  claudeAcceptedReceipt,
  claudeHasPendingOwnership,
  claudeOwnershipPending,
  recordClaudeControlPreflightRefusal,
  claudeCommandRecorded,
} from "./claude-receipt-scope";
import {
  claudeHasColdRecovery,
  completedClaudeRunnerTurn,
  claudeRecoveredFailure,
  claudeReconcileBlockReason,
  claudeReconcileUnavailableReason,
  hasOtherPendingClaudeReceipts,
  hasPendingClaudeSteeringRecovery,
  readClaudeReconcileRequest,
  reconcileColdClaudeSession,
  retireClaudeManagedReceiptsForHandback,
  runClaudeReconcile,
  supportsClaudeReconcile,
  unresolvedClaudeRunnerTurn,
  type ClaudeRecoveryObservation,
} from "./claude-reconcile";
import {
  claudeOwnedWriterUnconfirmed,
  ClaudeReconciliationState,
  projectClaudeRecoveryFeatures,
  restrictClaudeLiveControls,
  type ClaudeConversationPublisher,
  publishClaudeLive,
} from "./claude-reconciliation-state";
import { ensureNoWindowsClaudeRecoveryOwner } from "./claude-windows-recovery-owner";
import {
  applyUnboundWorkerPermission,
  currentClaudeHandoverSource,
  proveClaudeHandoverSettings,
  prepareClaudeTerminalSend,
  stageUnboundClaudeWorkerSend,
  readClaudeHandoverPermission,
  readClaudeHandoverSettings,
  type LiveHandover,
} from "./claude-terminal-handover-settings";
import { readClaudeTerminalMainModel } from "./claude-terminal-turn-evidence";
import {
  adoptExitedClaudeTerminal,
  ClaudeTerminalAdoptionState,
  claudeTakeoverPending,
  automaticClaudeHandoverRefusal,
  installReturnedClaudeTerminal,
} from "./claude-terminal-auto-adoption";
import { ClaudeHandoverModelObservation } from "./claude-handover-model-observation";
import {
  assertStagedSettingsRevision,
  commitClaudeSettings,
  isExplainedClaudeSettingsError,
  projectNativeHandoverModel,
  projectStagedClaudeSettings,
} from "./claude-handover-model-state";
import { claudeResumeCommand } from "./claude-resume-command";
import { canRecoverClaudeFork, verifiedClaudeForkCutoff } from "./claude-steering-receipts";
import { projectClaudeSteeringRecovery } from "./claude-steering";
import {
  ClaudeTranscriptProofs,
  claudeFreshFingerprint,
  sameClaudeTranscript,
  verifyClaudeResumeBeforeStart,
  type ClaudeResumeProof,
} from "./claude-transcript-proof";
import { conversationReadKey, ReadStateLedger } from "../../read-state-ledger";
import type { ReadStateTarget } from "../../conversation-read-state";
import {
  ClaudeOwnershipCache,
  ClaudeSessionOwnerProbe,
  type ClaudeOwnerObservationShare,
  type ClaudeOwnershipRead,
} from "./claude-session-owner";
import { assertNewClaudeForeground } from "./claude-terminal-handback";
import type { ClaudeTerminalResumeClaim } from "./claude-bridge-refusal";
import type { StoreReturnedTerminalReports } from "./claude-bridge-reports";
import { validHistoryControl } from "../../history-control-schema";
import { Commands } from "../../commands";
import {
  idleClaudeBindingRefusal,
  readClaudeNativeTarget,
  unownedClaudeLive,
  type ClaudeIdleSendObservation,
} from "./claude-idle-send";
import type { ClaudeControlMetadataShare, SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import { canonicalize, pathIdentity } from "../../paths";
import { within } from "../../files";
import { acquirePortableFileLease } from "../../managed-session-lock";
import {
  LEAD_ALLOWED_TOOLS,
  mergeMcpConfigs,
  type LaneEndedTurn,
  type WorkerObserver,
  type WorkerRestartRequest,
  type WorkerRestartResult,
} from "../../orchestration-service";
import { userHome } from "../../mcp-config-read";
import {
  assertClaudeControlRevision,
  claudeNativeControlFingerprint,
  ClaudeSendAdmissions,
  snapshotBeforeClaudeSend,
  validClaudeControlFields,
} from "./claude-send-admission";
import { ClaudeSendClaims } from "./claude-send-claims";
import {
  CLAUDE_SEND_HISTORY_LIMIT,
  ClaudeSendHistory,
  compactingClaudeSend,
} from "./claude-send-history";
import {
  CLAUDE_BACKGROUND_TASKS_MINIMUM,
  ClaudeInstallationObserver,
  supportsClaudeVersion,
} from "./claude-version";
import {
  REMOTE_ERROR_CODES,
  CLAUDE_CREATION_PERMISSION_MODES,
  claudeInputCommandRefusal,
  claudeModelOption,
  isClaudeCommandRefusal,
  type ClaudeCommandEntry,
} from "@agentkib/runtime-protocol";
import {
  claudeDesktopClaims,
  claudeDesktopSessionRecords,
  removeClaudeSessionFiles,
} from "./claude-session-files";
import { ClaudeTurnMetaStore } from "./claude-turn-meta";
import { restoreClaudeQuitQueue } from "../../sessions/quit-work-trace";
import { stableJson } from "../../sessions/control-admission";
import {
  manualClaudeQuitIdentity,
  matchesClaudeQuitIdentity,
  quitEvidence,
  readClaudeQuitTranscriptMark,
  uuidPattern,
  type QuitEvidence,
  type QuitIdentity,
} from "./claude-quit-evidence";
import {
  automaticClaudeQuitSettings,
  canResumeClaudeQuit,
  collectClaudeQuitTurns,
  inspectClaudeQuitCandidate,
  interruptClaudeForQuit,
  type ClaudeQuitObservation,
} from "./claude-quit-interruption";
import {
  matchesClaudeQuitTranscriptVersion,
  verifyClaudeQuitTranscript,
} from "./claude-quit-transcript";
import {
  quitWorkBlocked,
  quitWorkReason,
  type NoteQuitWorkReason,
} from "../../sessions/quit-work-result";
import { readClaudeWorkerEndedTurns } from "./claude-worker-turns";
import {
  assertClaudeConfigWritable,
  isClaudeConfigDirSet,
  resolveClaudeConfig,
} from "./claude-config";
import {
  assertClaudeHostRevision,
  ClaudeHostStateStore,
  claudeSessionTitle,
  validClaudeDeviceId,
  claudeCommandFingerprintInput,
  canSteerClaudeQueueItem,
  scheduleRequiresReconcile,
  type ClaudeHostState,
  type ClaudeHostWork,
  type ClaudeLocalTitleScope,
  type ClaudeSettings,
} from "./claude-host-state";
import { usageLimitArmable, usageLimitAutoContinue, usageLimitView } from "../../usage-limit";
import {
  armClaudeScheduleUsageLimit,
  canResumeClaudeScheduleQueue,
  claudeScheduleBlocksWork,
  claudeScheduleListEntry,
  claudeScheduleQuotaReaders,
  claudeScheduleReady,
  claudeScheduleView,
  claudeWorkerQueueAdmission,
  continueScheduledClaudeLimit,
  expireClaudeSchedulePermits,
  fenceClaudeSchedulePermit,
  resumeClaudeScheduleQueue,
  resumeClaudeScheduleControl,
  type ClaudeSchedulePermit,
} from "./claude-schedule-recovery";
import { createClaudeUsageLimitAccountReader } from "./claude-usage-limit-account";
import { createClaudeGoalReportEndpoint } from "./claude-goal-report";
import { projectContextUsage } from "../../context-usage";
import { projectClaudeManagedActivities, publicBackgroundTasks } from "./claude-managed-activities";
import { bindClaudeSavedTranscriptReads } from "./claude-context-usage";
import { type SubagentObservation, type SubagentParent } from "../../session-subagents";
import {
  ClaudeManagedRunnerProcess,
  ClaudeUndispatchedError,
  type ClaudeObservedPermissionMode,
  type ClaudeRunnerOptionsSnapshot,
  type ClaudeRunnerSnapshot,
  validateClaudeContent,
} from "./claude-managed-runner";
import {
  finishManagedCommand,
  readUnknownManagedCommands,
  readPendingManagedCommands,
  openManagedLedger,
} from "../../managed-ledger";
import type { ManagedAttributionChange } from "../../scope-versions";
import { admitControlReceipt, bindControlReceipt } from "../../sessions/control-receipts";
import { projectSessionExecution } from "../../sessions/execution";
import {
  assertClaudeBridgeUnclaimed,
  claudeReleaseHasPendingInput,
  claudeReleaseOwnerAvailable,
  coldClaudeStatus,
  interruptedSelfTurn,
  settledClaudeSnapshot,
  type ClaudeCatalogFacts,
  claudeManagedLiveSnapshot,
  claudeLiveOwner,
  sameClaudeLiveOwner,
} from "./claude-execution";
import {
  isClaudeTurnInput,
  markClaudeManagedInput,
  reconcileClaudeManagedInputReceipt,
} from "./claude-managed-input-receipts";
import { LeadReportNotDispatched } from "../../message-lead-reports";
import type { ClaudeTerminalExitSource, ClaudeTerminalHandoverSource } from "./claude-bridge";

export { ClaudeHostControlPreflightError } from "./claude-host-control-input";
export { supportsClaudeVersion } from "./claude-version";

const TERMINAL_CONTINUE_TEXT =
  "Continue the unfinished turn from this same session. If you were waiting for an answer or approval, ask for it again without assuming any decision.";
const isObject = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const catalogResumeSession = (record: ClaudeRecord | null) =>
  record && !record.released && !record.fresh ? record.nativeId : undefined;
const supportsClaudeManagedRunner = () =>
  process.platform === "darwin" || process.platform === "linux";
type ClaudeConversationAliaser = (
  sessionId: string,
  previousId: string,
  itemId: string,
  live: Record<string, unknown>,
) => void;
/** What tells two sets of lead tools apart; undefined for none. */
const toolKey = (tools: Record<string, unknown> | null | undefined): string | undefined =>
  tools ? JSON.stringify(tools) : undefined;

export type { ClaudeContinuationOptions } from "./claude-continuation-options";

export type ClaudeManagedSessionOperation = (value: Record<string, unknown>) => Promise<unknown>;
type ClaudeManagedOperation = (value: Record<string, unknown>, sessionId?: string) => unknown;
type ClaudeManagedOperationScope = {
  value: Record<string, unknown>;
  id: string;
};

/** Manages Claude session ownership, CLI runners, and read-side state. */
export class ClaudeManagedReadOwner {
  #sendAdmissions = new ClaudeSendAdmissions();
  /** The installation managed sessions run; `value` is its version line when it qualifies. */
  #installation = new ClaudeInstallationObserver();
  #startupDiscovery = new ClaudeStartupDiscovery();
  #runners = new Map<string, ClaudeManagedRunnerProcess>();
  // A worker's acknowledged selection can lag the durable selection while a turn runs.
  #runnerSelections = new WeakMap<ClaudeManagedRunnerProcess, ClaudeSettings>();
  /** The lead tools each runner's workers start with, as JSON; absent for none. */
  #leadToolKeys = new Map<string, string>();
  #hostState: ClaudeHostStateStore;
  #turnMeta: ClaudeTurnMetaStore;
  #transcriptProofs = new ClaudeTranscriptProofs((nativeId, workspace) =>
    this.sessions.verifiedClaudeControlTarget(nativeId, workspace),
  );
  #handoverModel = new ClaudeHandoverModelObservation(
    (id) => (this.#shuttingDown ? null : this.#load(id)),
    (...proof) => this.#hostState.confirmNativeHandoverModel(...proof),
    (id) => this.#publishConversationEvent?.(id, "invalidate", { domains: ["settings"] }),
  );
  #workerObserver?: WorkerObserver;
  // Bumped when a turn end is stored, so cached history projections are read again with it.
  #turnMetaRevisions = new Map<string, number>();
  #scheduleEpoch = 0;
  #sessionScheduleEpochs = new Map<string, number>();
  #deviceScheduleEpochs = new Map<string, number>();
  #permits = new Map<string, ClaudeSchedulePermit>();
  #goalEndpoints = new Map<string, { close(): Promise<void> }>();
  #goalRunners = new Set<string>();
  #ownerLocks = new Map<string, () => void>();
  #sessionQueues = new Map<string, Promise<void>>();
  // Last mode each session's worker reported in this process. Memory only: it survives a
  // retired worker so the UI keeps showing it (marked as earlier), and a backend restart or a
  // release forgets it rather than presenting a stale mode as current.
  #lastPermission = new Map<string, ClaudeObservedPermissionMode>();
  #publishConversationEvent?: ClaudeConversationPublisher;
  readonly #reconciliation = new ClaudeReconciliationState();
  #aliasConversationItem?: ClaudeConversationAliaser;
  #catalogChanged?: () => void;
  #attributionChanged?: (change: ManagedAttributionChange) => void;
  #forgetIndexed?: (ids: string[]) => void;
  // Claude Desktop's session records, read for the delete capability at most every 10 s.
  #desktopClaims?: { at: number; claims: Set<string> | null };
  #ownership: ClaudeSessionOwnerProbe;
  #ownershipCache = new ClaudeOwnershipCache(() => this.#catalogChanged?.());
  #externalTurns = new Map<string, { status: "running"; startedAt: string }>();
  #externalTurnsAt = 0;
  #externalTurnsRead?: Promise<void>;
  // Catalog reads reuse a known ownership fence without opening the ledger.
  #catalogUnconfirmed = new Set<string>();
  #missingHistory = new ClaudeMissingHistory((id) => {
    if (this.#shuttingDown) return;
    this.#catalogChanged?.();
    this.#publishConversationEvent?.(id, "invalidate", { domains: ["ownership"] });
  });
  #idleSince = new Map<string, number>();
  #observed = new Set<string>();
  #starting = new Set<string>();
  #terminalAdoption = new ClaudeTerminalAdoptionState();
  #quitInterruptions = new Map<string, string>();
  #activeHostClaims = new Map<string, string>();
  #continuationNotices = new Map<string, string>();
  #continuationNoticeIds = new Map<string, string>();
  #sendHistory = new ClaudeSendHistory();
  #sendClaims: ClaudeSendClaims;
  #sendGrants = new WeakMap<Record<string, unknown>, string>();
  // The device whose message each session's runner last took: a limit it meets is held for it.
  #senders = new Map<string, string>();
  #maintenanceTimer: ReturnType<typeof setInterval>;
  #automaticReconciliation = new ClaudeAutomaticReconciliation();
  #maintenance?: Promise<void>;
  #shuttingDown = false;
  #idleTimeoutMs: number;

  constructor(
    readonly store: BackendStore,
    readonly sessions: SessionReaders,
    readonly commands: Commands,
    readonly dataDir: string,
    readonly environment: NodeJS.ProcessEnv,
    readonly bootId = randomUUID(),
    publishers?: {
      publish: ClaudeConversationPublisher;
      alias: ClaudeConversationAliaser;
      catalogChanged?: () => void;
      attributionChanged?: (change: ManagedAttributionChange) => void;
      /** Drops deleted sessions from the conversation index (and what it feeds). */
      forgetIndexed?: (ids: string[]) => void;
    },
    readonly continuation: ClaudeContinuationOptions = {},
  ) {
    this.#sendClaims = new ClaudeSendClaims(dataDir, CLAUDE_SEND_HISTORY_LIMIT);
    this.#hostState = new ClaudeHostStateStore(dataDir, bootId, {
      turnMayHitLimit: (id) => {
        const status = this.#runners.get(id)?.status;
        return status !== undefined && status !== "idle";
      },
      quitContinuationPending: continuation.quitContinuationPending,
      userDelegationPaused: continuation.userDelegationPaused,
      scheduleChanged: (id) => publishers?.publish(id, "invalidate", { domains: ["queue"] }),
    });
    this.#turnMeta = new ClaudeTurnMetaStore(dataDir);
    this.#publishConversationEvent = publishers?.publish;
    this.#aliasConversationItem = publishers?.alias;
    this.#catalogChanged = publishers?.catalogChanged;
    this.#attributionChanged = publishers?.attributionChanged;
    this.#forgetIndexed = publishers?.forgetIndexed;
    this.#ownership = new ClaudeSessionOwnerProbe(commands, environment);
    const configuredIdle =
      continuation.idleTimeoutMs ??
      (environment.AGENTKIB_CLAUDE_IDLE_TIMEOUT_MS === undefined
        ? 600_000
        : Number(environment.AGENTKIB_CLAUDE_IDLE_TIMEOUT_MS));
    const interval = continuation.maintenanceIntervalMs ?? 3000;
    if (
      !Number.isSafeInteger(configuredIdle) ||
      configuredIdle < 1 ||
      !Number.isSafeInteger(interval) ||
      interval < 1
    )
      throw new Error("invalid-Claude-continuation-timeout");
    this.#idleTimeoutMs = configuredIdle;
    this.#automaticReconciliation.start(
      async (id, finalize) => {
        if (this.#sessionQueues.has(id)) return false;
        if (this.#runners.get(id)?.hasWorker && !this.automaticReconciliationNeeded(id))
          return true;
        return this.#serializeSession(id, async () => {
          await this.#requestLocked("live", () => undefined, id, finalize);
          return !this.automaticReconciliationNeeded(id);
        });
      },
      () =>
        claudePendingReceiptSessions(
          dataDir,
          (id) =>
            !this.#automaticReconciliation.has(id) &&
            (this.#load(id) !== null ||
              this.continuation.terminalHandover?.source(id) !== undefined),
          bootId,
          this.continuation.terminalHandover?.inflightInputSessions?.(),
        ),
    );
    this.#maintenanceTimer = setInterval(() => {
      if (this.#maintenance || this.#shuttingDown) return;
      this.#maintenance = this.#maintain().finally(() => {
        this.#maintenance = undefined;
      });
    }, interval);
    this.#maintenanceTimer.unref();
  }

  close(): void {
    void this.shutdown().catch(() => undefined);
  }

  observeWorkers(observer: WorkerObserver): void {
    this.#workerObserver = observer;
  }

  externalTurn(sessionId: string) {
    return this.#externalTurns.get(sessionId);
  }

  /** One registry sample for both the directory and all open detail views. */
  refreshExternalTurns(): Promise<void> {
    if (this.#externalTurnsRead) return this.#externalTurnsRead;
    if (this.#shuttingDown || Date.now() - this.#externalTurnsAt < 1_500) return Promise.resolve();
    const read = this.#ownership
      .activeRegistryTurns()
      .catch(() => [])
      .then((turns) => {
        if (this.#shuttingDown) return;
        this.#externalTurnsAt = Date.now();
        const next = new Map<string, { status: "running"; startedAt: string }>();
        const counts = new Map<string, number>();
        for (const turn of turns) counts.set(turn.nativeId, (counts.get(turn.nativeId) ?? 0) + 1);
        const records = turns.length ? this.#listRecords() : [];
        const indexed =
          turns.length > 0 &&
          !!this.store.sessions.sql.one(
            "SELECT value FROM schema_meta WHERE key='conversation_salt'",
          );
        for (const turn of turns) {
          if (counts.get(turn.nativeId) !== 1) continue;
          try {
            const cwd = canonicalize(turn.cwd);
            const projected = { status: "running", startedAt: turn.startedAt } as const;
            if (indexed) {
              const id = this.store.sessions.id("claude-code", turn.nativeId);
              const row = this.store.sessions.get(id);
              if (
                row?.agent === "claude-code" &&
                !row.sidechain &&
                within(cwd, canonicalize(this.store.workspacePath(row.workspace_id)))
              )
                next.set(id, projected);
            }
            for (const row of records)
              if (
                row.nativeId === turn.nativeId &&
                pathIdentity(row.workspace) === pathIdentity(cwd) &&
                !this.#runners.get(row.id)?.hasWorker
              )
                next.set(row.id, projected);
          } catch {
            // A disappearing directory cannot establish ownership of a visible chat.
          }
        }
        const changed =
          next.size !== this.#externalTurns.size ||
          [...next].some(([id, turn]) => this.#externalTurns.get(id)?.startedAt !== turn.startedAt);
        this.#externalTurns = next;
        if (changed) this.#catalogChanged?.();
      })
      .finally(() => {
        this.#externalTurnsRead = undefined;
      });
    this.#externalTurnsRead = read;
    return read;
  }

  invalidateSchedulePermits(sessionId?: string, deviceId?: string): void {
    if (sessionId)
      this.#sessionScheduleEpochs.set(
        sessionId,
        (this.#sessionScheduleEpochs.get(sessionId) ?? 0) + 1,
      );
    else if (deviceId)
      this.#deviceScheduleEpochs.set(deviceId, (this.#deviceScheduleEpochs.get(deviceId) ?? 0) + 1);
    else this.#scheduleEpoch++;
    for (const [key, permit] of this.#permits)
      if (
        (!sessionId || permit.sessionId === sessionId) &&
        (!deviceId || permit.item.deviceId === deviceId)
      ) {
        this.#permits.delete(key);
        this.#hostState.releaseClaim(permit.sessionId, permit.item.id);
      }
  }

  #scheduleGeneration(sessionId: string | undefined, deviceId: string): string {
    const deviceEpoch = this.#deviceScheduleEpochs.get(deviceId) ?? 0;
    return sessionId === undefined
      ? `${this.#scheduleEpoch}:${deviceEpoch}`
      : `${this.#scheduleEpoch}:${this.#sessionScheduleEpochs.get(sessionId) ?? 0}:${deviceEpoch}`;
  }

  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#handoverModel.close();
    clearInterval(this.#maintenanceTimer);
    await Promise.all([this.#maintenance, this.#automaticReconciliation.stop()]);
    // Pending guards must finish before their metadata lease is released.
    await Promise.allSettled([...this.#sessionQueues.values()]);
    this.invalidateSchedulePermits();
    await Promise.allSettled([...this.#goalEndpoints.values()].map((endpoint) => endpoint.close()));
    this.#goalEndpoints.clear();
    const runners = [...this.#runners.entries()];
    const results = await Promise.allSettled([
      this.#startupDiscovery.shutdown(),
      ...runners.map(async ([id, runner]) => {
        await runner.shutdown();
        if (this.#runners.get(id) !== runner) return;
        this.#runners.delete(id);
        this.#ownerLocks.get(id)?.();
        this.#ownerLocks.delete(id);
      }),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    for (const [id, release] of this.#ownerLocks) {
      try {
        release();
      } catch (error) {
        failures.push(error);
      }
      this.#ownerLocks.delete(id);
    }
    if (failures.length)
      throw new AggregateError(failures, "Claude managed runner shutdown failed");
  }

  #operation(run: ClaudeManagedOperation): ClaudeManagedSessionOperation {
    return (value) => this.#requestOperation(value, run);
  }

  #sessionOperation(
    run: (scope: ClaudeManagedOperationScope) => unknown,
  ): ClaudeManagedSessionOperation {
    return this.#operation((value, id) => {
      if (!id) throw new Error("missing-session");
      return run({ value, id });
    });
  }

  readonly #sessionControl = this.#sessionOperation(({ value, id }) => this.#control(value, id));
  readonly #hostOperation = this.#sessionOperation(({ value, id }) => this.#hostControl(value, id));
  readonly #scheduleOperation = this.#sessionOperation(({ value, id }) =>
    this.#schedule(value, id),
  );
  readonly #subagentOperation = this.#sessionOperation(({ value, id }) =>
    this.subagents(id, value),
  );

  /** The typed and legacy routes run the same native operation under the same session locks. */
  readonly sessionOperations: ReadonlyMap<string, ClaudeManagedSessionOperation> = new Map([
    ["options", this.#operation((value) => this.options(value.workspaceId))],
    [
      "workspace-resources",
      this.#operation((value) => this.#workspaceResources(value.workspaceId as string)),
    ],
    ["create", this.#operation((value) => this.#create(value))],
    ["release", this.#sessionOperation(({ value, id }) => this.#release(value, id))],
    ["send", this.#sessionControl],
    ["steer", this.#sessionControl],
    ["stop", this.#sessionControl],
    ["approve", this.#sessionControl],
    ["answer", this.#sessionControl],
    [
      "live",
      this.#sessionOperation(({ id, value }) => this.live(id, value.experimentalEnabled === true)),
    ],
    [
      "capabilities",
      this.#sessionOperation(({ id, value }) =>
        this.capabilities(id, value.experimentalEnabled === true),
      ),
    ],
    [
      "inspect",
      this.#sessionOperation(({ id, value }) =>
        this.inspect(id, value.experimentalEnabled === true),
      ),
    ],
    ["resume-command", this.#sessionOperation(({ id }) => this.resumeCommand(id))],
    ["context", this.#sessionOperation(({ id }) => this.context(id))],
    [
      "events",
      this.#sessionOperation(({ id, value }) =>
        this.events(id, value.cursor, value.limit, value.retainCursor !== false),
      ),
    ],
    ["subagents", this.#subagentOperation],
    ["subagent-events", this.#subagentOperation],
    [
      "settings-state",
      this.#sessionOperation(({ id, value }) =>
        this.settingsState(id, value.refreshModelCatalog === true ? "refresh" : undefined),
      ),
    ],
    [
      "settings-prepare",
      this.#sessionOperation(({ value, id }) => this.#prepareSettings(value, id)),
    ],
    [
      "goal",
      this.#sessionOperation(async ({ id }) => {
        await this.#live(id, false);
        return {
          available: true,
          goal: this.#observedHostState(id).goal,
          revision: (await this.#live(id, false)).revision,
          executionMode: "claude-managed",
        };
      }),
    ],
    ["resources", this.#sessionOperation(({ id }) => this.#resources(id))],
    [
      "queue-list",
      this.#sessionOperation(async ({ id }) => {
        await this.#live(id, false);
        return projectClaudeQueue(this.#observedHostState(id), this.#load(id)?.released !== false);
      }),
    ],
    ["schedule-list", this.#operation((_value, id) => this.#scheduleList(id))],
    [
      "schedule-invalidate",
      this.#operation((value, id) => {
        this.invalidateSchedulePermits(id, value.deviceId as string | undefined);
        return { ok: true };
      }),
    ],
    ["schedule-prepare", this.#scheduleOperation],
    ["schedule-dispatch", this.#scheduleOperation],
    ["schedule-recover", this.#scheduleOperation],
    ["schedule-pause", this.#scheduleOperation],
    ["schedule-resume", this.#scheduleOperation],
    ["schedule-continue", this.#sessionOperation(({ id }) => this.#continueAfterLimit(id))],
    ["settings", this.#hostOperation],
    ["queue-add", this.#hostOperation],
    ["queue-update", this.#hostOperation],
    ["queue-delete", this.#hostOperation],
    ["queue-steer", this.#hostOperation],
    ["queue-reorder", this.#hostOperation],
    ["queue-resume", this.#hostOperation],
    ["queue-pause", this.#hostOperation],
    ["usage-limit-cancel", this.#hostOperation],
    ["usage-limit-continue", this.#hostOperation],
    ["rename", this.#hostOperation],
    ["goal-set", this.#hostOperation],
    ["goal-pause", this.#hostOperation],
    ["goal-resume", this.#hostOperation],
    ["goal-clear", this.#hostOperation],
    ["fork", this.#hostOperation],
    [
      "usage",
      this.#sessionOperation(async ({ id }) => {
        const live = await this.#live(id, false);
        const usage =
          !this.#runners.get(id)?.hasWorker &&
          (!isObject(live.usage) || live.usage.available !== true)
            ? this.#savedTranscript.observation(id, { searchEarlier: true }).usage
            : live.usage;
        return {
          ...projectContextUsage(
            usage ?? { available: false, state: "unavailable" },
            Number(live.revision),
          ),
          executionMode: "claude-managed",
        };
      }),
    ],
    ["reconcile", this.#sessionOperation(({ value, id }) => this.#reconcile(value, id))],
    ["delete", this.#sessionOperation(({ value, id }) => this.#delete(value, id))],
    ["archive", this.#sessionOperation(({ value, id }) => this.#delete(value, id))],
    [
      "session-image",
      this.#operation((value, id) => {
        if (
          !id ||
          typeof value.imageId !== "string" ||
          !value.imageId ||
          value.imageId.length > 512
        )
          throw new Error(REMOTE_ERROR_CODES.sessionImageInvalid);
        return this.image(id, value.imageId);
      }),
    ],
  ]);

  async request(value: unknown, sendPhase?: ClaudeSendPhase): Promise<unknown> {
    if (!isObject(value) || typeof value.operation !== "string")
      throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
    if (sendPhase && value.operation === "send" && typeof value.sessionId === "string") {
      const id = value.sessionId;
      return this.#requestOperation(value, (params) => this.#control(params, id), sendPhase);
    }
    const operation = this.sessionOperations.get(value.operation);
    if (operation) return operation(value);
    return this.#requestOperation(value, () => {
      throw new Error(`unsupported-Claude-managed-operation:${value.operation}`);
    });
  }

  async #requestOperation(
    value: Record<string, unknown>,
    operation: ClaudeManagedOperation,
    sendPhase?: ClaudeSendPhase,
  ): Promise<unknown> {
    if (!isObject(value) || typeof value.operation !== "string")
      throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
    const { operation: name } = value;
    const id = typeof value.sessionId === "string" ? value.sessionId : undefined;
    if (name === "schedule-pause" || name === "schedule-invalidate")
      this.invalidateSchedulePermits(
        id,
        typeof value.deviceId === "string" ? value.deviceId : undefined,
      );
    if (this.#shuttingDown) {
      const reason = "session-unavailable";
      const refusal = id && this.#recordPreflightRefusal(id, value, reason);
      if (refusal) return refusal;
      throw new Error(reason);
    }
    // Media reads do not acquire execution ownership or wait for controls.
    if (name === "session-image") return operation(value, id);
    if (id && this.continuation.isSessionObserved?.(id)) this.#observed.add(id);
    const run = async () =>
      ["send", "steer", "stop", "approve", "answer"].includes(name)
        ? operation(value, id)
        : this.#requestLocked(name, () => operation(value, id), id).catch((error: unknown) => {
            if (error instanceof ClaudeHostControlPreflightError) throw error;
            const reason = error instanceof Error ? error.message : "";
            const refusal = id && this.#recordPreflightRefusal(id, value, reason);
            if (refusal) return refusal;
            throw error;
          });
    if (!id) return run();
    if (name === "send") {
      const grant = this.#scheduleGeneration(undefined, String(value.deviceId));
      this.#sendGrants.set(value, typeof sendPhase === "object" ? sendPhase.grant : grant);
      const replay =
        typeof sendPhase !== "object" &&
        (await this.#sendClaims.preflight(id, this.bootId, value, this.#sendHistory, {
          checkReceipt: sendPhase === "wait",
          pending: this.#sessionQueues.get(id),
          reconciling: this.#reconciliation.checking(id),
          observe: () => this.#runners.get(id)?.snapshot(),
        }));
      if (replay || sendPhase === "wait") return replay || { ready: true, grant };
      if (this.#shuttingDown) {
        const refusal = this.#recordPreflightRefusal(id, value, "session-unavailable");
        if (refusal) return refusal;
        throw new Error("session-unavailable");
      }
    }
    if (name === "reconcile")
      return this.#reconciliation.run(id, stableJson(value), () => this.#serializeSession(id, run));
    if (this.#reconciliation.checking(id)) {
      if (name === "live" || name === "capabilities") return operation(value, id);
      if (name === "fork") throw new Error("session-busy");
    }
    return this.#serializeSession(id, run);
  }

  async #requestLocked(operation: string, run: () => unknown, id?: string, finalize?: boolean) {
    if (id === undefined) return await run();
    const write = CLAUDE_WRITE_BEFORE_RECONCILIATION.has(operation);
    const recover =
      (write ||
        (CLAUDE_RECONCILIATION_TRIGGERS.has(operation) &&
          (finalize !== undefined || this.#automaticReconciliation.canProbeOnRead(id)))) &&
      this.automaticReconciliationNeeded(id);
    const needsLock =
      (recover || (CLAUDE_LOCKED_READS.has(operation) && this.#load(id))) &&
      !this.#ownerLocks.has(id) &&
      !this.#runners.has(id);
    if (needsLock && recover && !this.#load(id)) this.#privateDirectory(true);
    const release = needsLock ? this.#tryLock(id, true) : null;
    if (needsLock && !release) throw new Error("session-managed-by-another-runtime");
    if (release) this.#ownerLocks.set(id, release);
    try {
      if (recover) {
        this.#automaticReconciliation.begin(id);
        const cleanup = claudeOwnedWriterUnconfirmed(this.#load(id));
        if (!cleanup)
          await this.#recoverOwnershipReceipts(id, write || finalize === true).catch(() => false);
        if (cleanup || this.#hasColdRecovery(id))
          await this.#reconciliation
            .automatic(
              id,
              () => this.#live(id, true),
              () => this.#recoverHandoverCompletion(id, undefined, !write && !finalize, write),
              this.#publishConversationEvent,
            )
            .catch(() => false);
        if (!this.automaticReconciliationNeeded(id)) this.#automaticReconciliation.forget(id);
      }
      return await run();
    } finally {
      if (release && this.#ownerLocks.get(id) === release && !this.#runners.has(id)) {
        this.#ownerLocks.delete(id);
        release();
      }
    }
  }

  async #serializeSession<T>(id: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#sessionQueues.get(id) ?? Promise.resolve();
    const current = previous.then(run);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.#sessionQueues.set(id, tail);
    try {
      return await current;
    } finally {
      if (this.#sessionQueues.get(id) === tail) this.#sessionQueues.delete(id);
    }
  }

  #savedTranscript = bindClaudeSavedTranscriptReads(
    (id) => this.sessions.verifiedClaudeReadSource(id),
    (...args) => this.continuation.retainedTerminalUsage?.(...args),
  );

  #recordPreflightRefusal = (id: string, value: Record<string, unknown>, reason: string) =>
    recordClaudeControlPreflightRefusal(this.dataDir, this.bootId, id, value, reason);

  async #control(
    value: Record<string, any>,
    id: string,
    quit?: QuitEvidence,
  ): Promise<Record<string, unknown>> {
    return traceClaudeSend(value.operation, async () => {
      const owned = this.#ownerLocks.has(id);
      try {
        return await this.#controlImpl(value, id, quit);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        const refusal = measureClaudeSendStage("receiptMs", () =>
          this.#recordPreflightRefusal(id, value, reason),
        );
        if (refusal) return refusal;
        throw error;
      } finally {
        if (!owned && !this.#runners.get(id)?.hasWorker) {
          this.#ownerLocks.get(id)?.();
          this.#ownerLocks.delete(id);
        }
      }
    });
  }

  async #controlImpl(
    value: Record<string, any>,
    id: string,
    quit?: QuitEvidence,
  ): Promise<Record<string, unknown>> {
    const operation = value.operation as string;
    const scheduled = this.#permits.get(value.schedulePermitId);
    const requestId = value.requestId;
    if (!supportsClaudeManagedRunner()) throw new Error("platform-unsupported");
    if (
      !validClaudeDeviceId(value.deviceId) ||
      typeof requestId !== "string" ||
      !uuidPattern.test(requestId) ||
      !validClaudeControlFields(value) ||
      !Number.isSafeInteger(value.expectedRevision) ||
      Number(value.expectedRevision) < 0 ||
      value.experimentalEnabled !== true ||
      (operation !== "send" && value.runtimeBootId !== this.bootId)
    )
      throw new Error("invalid-managed-control");
    if (
      value.publicInputHash !== undefined &&
      (typeof value.publicInputHash !== "string" || !/^[a-f0-9]{64}$/.test(value.publicInputHash))
    )
      throw new Error("invalid-public-input-hash");
    if (!validHistoryControl({ ...value, operation })) throw new Error("invalid-history-reference");
    const receipt = admitControlReceipt(
      this.dataDir,
      requestId,
      claudeNativeControlFingerprint(value),
    );
    if (receipt.previous) return receipt.previous;
    if (value.runtimeBootId !== this.bootId)
      throw new ClaudeUndispatchedError(
        typeof value.sendAdmission === "string" ? "stale-runtime-boot" : "runtime-restarted",
      );
    if (
      operation === "steer" &&
      !supportsClaudeVersion((await this.#installationVersion()) ?? "", "2.1.286")
    )
      throw new Error("unsupported-Claude-version");
    if (operation === "send" || operation === "steer")
      assertClaudeCommandAllowed(
        value.input ?? (typeof value.text === "string" ? value.text : undefined),
        value.deviceId,
        this.#commandCatalog(id),
      );

    let record = this.#load(id);
    const currentGrant = this.#scheduleGeneration(undefined, value.deviceId);
    const grantAtAdmission = this.#sendGrants.get(value) ?? currentGrant;
    if (currentGrant !== grantAtAdmission)
      throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.authorizationChanged);
    const personalSend = operation === "send" && !value.schedulePermitId && !quit;
    const person = personalSend && !isClaudeWorkerControl(value);
    const semanticSend = person && record && !record.released && value.sendAdmission === undefined;
    let terminalAdoption: StagedTerminalAdoption | undefined;
    const ownershipRead = operation === "send" && { supplement: true };
    if (operation === "send" && (!record || record.released)) {
      if (value.sendAdmission !== undefined)
        throw new ClaudeUndispatchedError("stale-Claude-revision");
      const prepared = await this.#sessionForSend(
        id,
        value.expectedRevision,
        !value.schedulePermitId && !quit ? this.continuation.terminalHandover : undefined,
        isClaudeWorkerControl(value),
        ownershipRead,
      );
      record = prepared.record;
      terminalAdoption = prepared.terminalAdoption;
    }
    if (!record) throw new Error("session-unavailable");
    if (record.released) throw new Error("session-released");
    this.#validate(record);
    if (this.#missingHistory.confirmed(record))
      throw new ClaudeUndispatchedError(CLAUDE_HISTORY_MISSING);
    let existingRunner = this.#runners.get(id);
    if (operation !== "send" && !existingRunner) throw new Error("session-runner-unavailable");
    if (claudeHasPendingOwnership(this.dataDir, id)) throw new Error("control-outcome-unconfirmed");
    this.#ownershipCache.forget(id);
    let live = await this.#live(id, true, 0, ownershipRead);
    if (live.status === "outcome-unknown") throw new Error("control-outcome-unconfirmed");
    if (
      operation !== "stop" &&
      ["claude-owner-busy", "claude-background-session-running"].includes(
        String(live.ownershipReason),
      )
    ) {
      if (existingRunner?.hasWorker)
        await traceClaudeRetirement("external-owner", () =>
          this.#stopForExternalOwner(id, existingRunner!),
        );
      throw new Error(String(live.ownershipReason));
    }

    if (operation === "send" && live.activity === "compacting")
      return compactingClaudeSend(id, requestId, this.bootId);
    if (semanticSend) this.#sendHistory.assertReady(id, value, live, this.#sendClaims);
    else assertClaudeControlRevision(value, live, scheduled);
    if (!terminalAdoption && !existingRunner?.hasWorker && this.automaticReconciliationNeeded(id)) {
      await this.#requestLocked(operation, () => undefined, id);
      record = this.#load(id);
      if (!record || record.released) throw new Error("session-unavailable");
      existingRunner = this.#runners.get(id);
      live = await this.#live(id, true);
      if (live.status === "outcome-unknown") throw new Error("control-outcome-unconfirmed");
    }
    if (
      operation === "send" &&
      live.status === "idle" &&
      this.#goalRunners.has(id) &&
      !this.#goalEndpoints.has(id)
    ) {
      await this.#retireGoalRunner(id, "goal-tools-changed");
      existingRunner = undefined;
      record.snapshot = this.#load(id)!.snapshot;
      live = await this.#live(id, true);
    }
    const leadTools = operation === "send" ? await this.#leadTools(id) : undefined;
    if (
      operation === "send" &&
      live.status === "idle" &&
      existingRunner &&
      this.#leadToolKeys.get(id) !== toolKey(leadTools)
    ) {
      // It became a lead, or stopped being one, since its worker started.
      await this.#retireGoalRunner(id, "lead-tools-changed");
      existingRunner = undefined;
      record.snapshot = this.#load(id)!.snapshot;
      live = await this.#live(id, true);
    }

    const notePersonSent = () => {
      try {
        this.continuation.userSent?.(id);
      } catch {
        /* Bookkeeping of others never blocks the person's message. */
      }
      // The person answered what the notice asked for; the worker it was about is still there.
      if (this.#continuationNotices.get(id)?.startsWith("lead-")) {
        this.#continuationNotices.delete(id);
        this.#continuationNoticeIds.delete(id);
      }
      // The person's message takes over from a continue armed after a usage limit.
      this.#hostState.personSent(id);
      const host = this.#hostState.read(id);
      if (host.goal?.status === "active")
        this.#hostState.update(id, (state) => {
          state.goal!.status = "paused";
          state.goal!.reason = "user-message";
        });
      this.invalidateSchedulePermits(id);
    };
    if (personalSend && !terminalAdoption) notePersonSent();
    let content: unknown;
    let executable: string | null | undefined;
    let sendProof: ClaudeResumeProof | undefined;
    let newlyAcquiredOwnerLock = false;
    if (operation === "send" || operation === "steer") {
      if (
        operation === "send" &&
        (live.sendEnabled !== true || (scheduled && live.status !== "idle"))
      )
        throw new Error(
          typeof live.ownershipReason === "string" ? live.ownershipReason : "session-busy",
        );

      if (value.resourceRefs !== undefined && !Array.isArray(value.resourceRefs))
        throw new Error("invalid-resource-references");
      content = this.#resourceInput(
        record,
        value.input ?? (typeof value.text === "string" ? value.text : undefined),
        value.resourceRefs,
      );
      if (content === undefined) throw new Error("missing-input");
      validateClaudeContent(content);
      executable = await this.#installationExecutable();
      if (operation === "send" && (await this.#retireForSelectedSettings(id))) {
        existingRunner = undefined;
        record.snapshot = this.#load(id)!.snapshot;
      }
      if (!existingRunner?.hasWorker) {
        // Preparing an idle session may already retain this runtime's lease.
        // A second file-lock acquisition would reject our own first send.
        if (!this.#ownerLocks.has(id)) {
          const release = this.#tryLock(id);
          if (!release) throw new Error("session-managed-by-another-runtime");
          this.#ownerLocks.set(id, release);
          newlyAcquiredOwnerLock = true;
        }
        try {
          await this.#ensureNoExternalOwner(record.nativeId);
          sendProof = this.#refreshIdleHistory(
            record,
            !terminalAdoption,
            !!semanticSend && this.#sendHistory.hadExternalOwner(id, value.expectedRevision),
          );
        } catch (error) {
          if (newlyAcquiredOwnerLock) {
            const release = this.#ownerLocks.get(id);
            this.#ownerLocks.delete(id);
            release?.();
          }
          throw error;
        }
      }
    }
    const inputFingerprint =
      content === undefined ? null : createHash("sha256").update(stableJson(content)).digest("hex");
    const evidence = {
      operation,
      ...(scheduled?.item.kind === "report" ? { workKind: "report" } : {}),
      workspaceId: record.workspaceId,
      runtimeBootId: this.bootId,
      expectedRevision: value.expectedRevision,
      turnId: value.turnId ?? null,
      inputFingerprint,
      ...(content !== undefined ? this.#inputReceiptMark(record, sendProof) : {}),
      executionMode: "claude-managed",
      ...(value.historyInputHash ? { historyInputHash: value.historyInputHash } : {}),
      ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
    };
    const prepareAdoption = terminalAdoption
      ? (await this.#prepareTerminalSend(record, terminalAdoption, isClaudeWorkerControl(value)))()
      : undefined;
    const claimed = measureClaudeSendStage("receiptMs", () =>
      receipt.claim(id, value.deviceId, evidence),
    );
    if (claimed) {
      if (newlyAcquiredOwnerLock) {
        const release = this.#ownerLocks.get(id);
        this.#ownerLocks.delete(id);
        release?.();
      }
      return claimed;
    }
    if (operation === "send") {
      this.#sendAdmissions.claimed(id, requestId);
      this.#sendClaims.claimed(id, requestId, value.deviceId, person);
    }
    if (prepareAdoption) {
      prepareAdoption();
      this.#catalogChanged?.();
      notePersonSent();
    }

    const previousSnapshot = structuredClone(record.snapshot);
    record.snapshot = snapshotBeforeClaudeSend(live);
    measureClaudeSendStage("receiptMs", () => this.#save(record));
    let dispatched = false;
    let nativeAccepted = false;
    const dispatchInput = claudeNativeDispatch(this.dataDir, id, value, () => {
      measureClaudeSendStage("receiptMs", receipt.dispatch);
      dispatched = true;
    });
    let runner = existingRunner;
    if (!runner) {
      runner = this.#newRunner(record, { leadTools }, quit?.launch);
      if (quit) this.#runnerSelections.set(runner, this.#hostState.read(id).settings);
    }

    try {
      switch (operation) {
        case "send": {
          this.#sendHistory.starting(id, requestId, person ? value.deviceId : undefined);
          const dispatch = runner.send(
            executable!,
            content,
            requestId,
            runner.snapshot().revision,
            () => {
              if (quit) this.#assertQuitDispatch(id, runner, quit);
              if (runner.snapshot().activity === "compacting") throw new ClaudeUndispatchedError();
              // A new worker has just reported its catalog at initialize. A command it marks
              // built-in may have been unknown when this message was accepted.
              const refusal = claudeInputCommandRefusal(content, {
                owner: CLAUDE_OWNER_DEVICES.has(value.deviceId),
                commands: runner.optionsSnapshot.commands,
              });
              if (refusal) throw new ClaudeUndispatchedError(refusal);
              if (value.schedulePermitId) {
                const permit = this.#permits.get(value.schedulePermitId);
                if (
                  !permit ||
                  permit.sessionId !== id ||
                  permit.item.requestId !== requestId ||
                  permit.item.deviceId !== value.deviceId ||
                  permit.expiresAt < Date.now()
                )
                  throw new ClaudeUndispatchedError();
                this.#hostState.dispatched(id, permit.item.id);
                this.#permits.delete(value.schedulePermitId);
              }
              if (semanticSend)
                this.#sendHistory.beforeWrite(
                  id,
                  value,
                  runner.snapshot(),
                  this.#load(id),
                  this.#hostState.read(id),
                  () => {
                    if (this.#scheduleGeneration(undefined, value.deviceId) !== grantAtAdmission)
                      throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.authorizationChanged);
                    this.#validate(record);
                    if (this.#sendClaims.pending(id, value))
                      throw new ClaudeUndispatchedError("send-admission-unsettled");
                  },
                );
              dispatchInput();
              this.#senders.set(id, value.deviceId);
            },
            quit
              ? async () => {
                  try {
                    await this.#ensureNoExternalOwner(quit.nativeId, runner.processId);
                  } catch {
                    throw new ClaudeUndispatchedError("quit-continuation-stale");
                  }
                }
              : undefined,
          );
          try {
            await dispatch;
          } finally {
            this.#starting.delete(id);
          }
          record.fresh = false;
          break;
        }
        case "steer":
          if (typeof value.turnId !== "string") throw new Error("missing-turn");
          await runner.steer(
            content,
            requestId,
            value.turnId,
            runner.snapshot().revision,
            dispatchInput,
          );
          break;
        case "stop":
          if (typeof value.turnId !== "string") throw new Error("missing-turn");
          if (!(await runner.stop(value.turnId, runner.snapshot().revision, dispatchInput))) {
            if (!dispatched) throw new ClaudeUndispatchedError("stale-Claude-revision");
            break;
          }
          nativeAccepted = true;
          new ReadStateLedger(this.dataDir).record(
            conversationReadKey("claude-code", record.home, record.nativeId),
            {
              id: `turn:${value.turnId}`,
              turnId: value.turnId,
              itemId: null,
              outcome: "cancelled",
              completedAt: new Date().toISOString(),
            },
          );
          this.#hostState.complete(id, value.turnId, {
            success: false,
            usage: null,
            cancelled: true,
          });
          this.invalidateSchedulePermits(id);
          break;
        case "approve":
          if (typeof value.turnId !== "string") throw new Error("missing-turn");
          await runner.approve(
            value.approvalId,
            value.turnId,
            value.decision,
            runner.snapshot().revision,
            dispatchInput,
          );
          break;
        case "answer":
          if (typeof value.turnId !== "string") throw new Error("missing-turn");
          await runner.answer(
            value.questionId,
            value.turnId,
            value.answers,
            runner.snapshot().revision,
            value.answerNotes,
            dispatchInput,
          );
          break;
        default:
          throw new Error("unsupported-Claude-control");
      }
      nativeAccepted = true;
      const snapshot = runner.snapshot();
      const current = this.#load(id)!;
      current.snapshot = snapshot as unknown as Record<string, unknown>;
      if (operation === "send") current.fresh = false;
      measureClaudeSendStage("receiptMs", () => this.#save(current));
      // Send state has a separate stream. A second ownership check must not delay its receipt.
      const nextLive =
        operation === "send" ? undefined : await this.#live(id, true).catch(() => undefined);
      const result = claudeAcceptedReceipt(
        id,
        requestId,
        this.bootId,
        value.publicInputHash,
        nextLive,
        content,
      );
      measureClaudeSendStage("receiptMs", () => receipt.finish(result));
      if (operation === "send") {
        if (!current.released) this.#hostState.recoverReleasedPause(id);
        if (snapshot.status !== "idle")
          publishClaudeLive(this.#publishConversationEvent, id, () =>
            this.#streamLive(id, snapshot, current),
          );
      }
      return result;
    } catch (error) {
      if (quit && !dispatched && error instanceof ClaudeUndispatchedError) {
        // An idle CLI opened solely to verify this continuation must release its native lease.
        await this.#retireGoalRunner(id).catch(() => undefined);
      }
      const current = this.#load(id);
      if (current) {
        current.snapshot =
          quit && !dispatched && !runner.hasWorker
            ? previousSnapshot
            : (runner.snapshot() as unknown as Record<string, unknown>);
        measureClaudeSendStage("receiptMs", () => this.#save(current));
      } else {
        record.snapshot = previousSnapshot;
      }
      const unknown =
        nativeAccepted ||
        dispatched ||
        (operation === "send" &&
          !(error instanceof ClaudeUndispatchedError) &&
          current?.snapshot.status === "outcome-unknown");
      const reason = error instanceof Error ? error.message : String(error);
      const result = {
        accepted: false,
        completed: false,
        requestId,
        sessionId: id,
        runtimeBootId: this.bootId,
        controlOutcome: unknown ? "unknown" : "not-dispatched",
        error:
          operation === "stop" && !dispatched && reason === "stale Claude turn"
            ? "stale-Claude-revision"
            : reason,
        ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
      };
      if (!unknown) measureClaudeSendStage("receiptMs", () => receipt.finish(result));
      publishClaudeLive(this.#publishConversationEvent, id, () =>
        this.#streamLive(id, runner.snapshot(), current),
      );
      return result;
    }
  }
  /** Only a durable, identity-bound receipt may settle an interrupted startup. Old reasons
   * and an absent runner cannot prove that a detached MCP child has stopped. */
  #recoverStartupCleanup(record: ClaudeRecord, ownerLeaseHeld = false): ClaudeRecord {
    if (!supportsClaudeManagedRunner() || this.#runners.has(record.id)) return record;
    const held = ownerLeaseHeld || this.#ownerLocks.has(record.id);
    const release = held ? null : this.#tryLock(record.id);
    if (!release && !held) return record;
    try {
      const current = this.#load(record.id);
      if (!current) throw new Error("session-unavailable");
      this.#validate(current);
      // Acquiring a lease does not make a snapshot read before that lease current.
      // Another runtime may have completed and released it in that interval.
      if (
        current.nativeId !== record.nativeId ||
        current.createdAt !== record.createdAt ||
        current.workspace !== record.workspace ||
        current.home !== record.home ||
        current.released !== record.released ||
        current.snapshot.revision !== record.snapshot.revision ||
        current.snapshot.status !== record.snapshot.status ||
        current.snapshot.turnId !== record.snapshot.turnId
      )
        return current;
      record = current;
      const database = openManagedLedger(this.dataDir);
      if (!database) return record;
      try {
        const rows = database
          .prepare(
            "SELECT request_id,phase,evidence,result FROM managed_commands WHERE session_id=? AND json_extract(evidence,'$.startupCleanup.cleanupConfirmed')=1",
          )
          .all(record.id) as Array<{
          request_id: string;
          phase: string;
          evidence: string;
          result: string | null;
        }>;
        for (const row of rows) {
          const evidence: unknown = JSON.parse(row.evidence);
          const result: unknown = row.result ? JSON.parse(row.result) : null;
          if (!isObject(evidence)) continue;
          const proof = evidence.startupCleanup;
          if (
            !isObject(proof) ||
            (proof.version !== 1 && proof.version !== 2) ||
            proof.cleanupConfirmed !== true ||
            proof.userDispatched !== false ||
            proof.nativeId !== record.nativeId ||
            proof.recordCreatedAt !== record.createdAt ||
            proof.workspace !== record.workspace ||
            proof.home !== record.home ||
            evidence.workspaceId !== record.workspaceId ||
            evidence.operation !== "send" ||
            evidence.executionMode !== "claude-managed" ||
            !startupFailureCodes.has(proof.code) ||
            !Number.isSafeInteger(proof.failedRevision) ||
            proof.failedRevision >= Number.MAX_SAFE_INTEGER ||
            !isObject(proof.checkpoint) ||
            !Number.isSafeInteger(proof.checkpoint.revision) ||
            proof.checkpoint.revision < 0 ||
            proof.checkpoint.revision >= proof.failedRevision ||
            (proof.checkpoint.turnId !== "" &&
              (typeof proof.checkpoint.turnId !== "string" ||
                !uuidPattern.test(proof.checkpoint.turnId))) ||
            !(
              (row.phase === "prepared" && row.result === null) ||
              (row.phase === "resolved" &&
                isObject(result) &&
                result.accepted === false &&
                result.controlOutcome === "not-dispatched")
            )
          )
            continue;
          const failed =
            record.snapshot.status === "outcome-unknown" &&
            record.snapshot.revision === proof.failedRevision &&
            record.snapshot.turnId === row.request_id;
          const restored =
            record.snapshot.status === "idle" &&
            record.snapshot.revision === proof.failedRevision + 1 &&
            record.snapshot.turnId === proof.checkpoint.turnId;
          if (!failed && !restored) continue;
          const other = database
            .prepare(
              "SELECT EXISTS(SELECT 1 FROM managed_commands WHERE session_id=? AND request_id<>? AND phase<>'resolved') AS found",
            )
            .get(record.id, row.request_id) as { found: number };
          if (other.found) return record;
          if (proof.version !== 2 || !supportedStartupCleanupKind(proof.cleanupKind)) {
            if (restored) {
              // Older group-only cleanup may already have saved idle and settled its command.
              // Quarantine only that exact restoration, never a later owner's progressed state.
              record.snapshot = {
                ...record.snapshot,
                status: "outcome-unknown",
                revision: Math.min(proof.failedRevision + 2, Number.MAX_SAFE_INTEGER),
                sendEnabled: false,
                stopEnabled: false,
                approvals: [],
                questions: [],
                streamText: "",
                terminalResult: null,
                reason: "Claude process cleanup unconfirmed",
              };
              this.#save(record);
              this.#catalogChanged?.();
              return record;
            }
            continue;
          }
          if (record.released) return record;
          const reason = failed
            ? record.snapshot.reason
            : isObject(result) && typeof result.error === "string"
              ? result.error
              : record.snapshot.reason;
          const rejected = {
            accepted: false,
            completed: false,
            requestId: row.request_id,
            sessionId: record.id,
            runtimeBootId: evidence.runtimeBootId,
            controlOutcome: "not-dispatched",
            error: reason,
            ...(typeof evidence.publicInputHash === "string"
              ? { publicInputHash: evidence.publicInputHash }
              : {}),
          };
          // Save the outcome first. If the metadata write is interrupted, the same receipt
          // still restores the matching failed revision on the next read.
          if (row.phase === "prepared")
            finishManagedCommand(this.dataDir, row.request_id, rejected);
          if (failed) {
            record.snapshot = {
              ...record.snapshot,
              status: "idle",
              revision: proof.failedRevision + 1,
              turnId: proof.checkpoint.turnId,
              sendEnabled: true,
              stopEnabled: false,
              approvals: [],
              questions: [],
              streamText: "",
              terminalResult: null,
              reason,
            };
            this.#save(record);
            this.#catalogChanged?.();
          }
          return record;
        }
      } finally {
        database.close();
      }
    } finally {
      release?.();
    }
    return record;
  }

  #newRunner(
    record: ClaudeRecord,
    {
      leadTools,
      ...options
    }: { mcpConfig?: Record<string, unknown>; leadTools?: Record<string, unknown> | null } = {},
    settings = this.#hostState.read(record.id).settings,
  ): ClaudeManagedRunnerProcess {
    const id = record.id;
    const mcpConfig = mergeMcpConfigs(options.mcpConfig, leadTools);
    const accountKey = this.#usageLimitAccount();
    let activeTurn: { id: string; startedAt: string } | undefined;
    let lastWaiting: string | undefined;
    const runner = new ClaudeManagedRunnerProcess(
      record.workspace,
      record.nativeId,
      record.fresh,
      Number(record.snapshot.revision ?? 0),
      this.environment,
      (snapshot: ClaudeRunnerSnapshot, deferPublish) => {
        const current = this.#load(id);
        if (!current || current.released) throw new Error("Claude session unavailable");
        if (snapshot.status === "idle" && !snapshot.activity && !snapshot.backgroundTasks.length)
          this.#idleSince.set(id, this.#idleSince.get(id) ?? Date.now());
        else this.#idleSince.delete(id);
        const turnId = snapshot.turnId;
        const quitting = this.#quitInterruptions.get(id) === turnId;
        let completed = false;
        if (completedClaudeRunnerTurn(snapshot) && !current.completedRequests.includes(turnId)) {
          try {
            current.fingerprint = this.#targetFingerprint(current.nativeId, current.workspace);
            const { title, localTitle } = this.#hostState.read(id);
            if (!quitting && !localTitle && title && title !== current.nativeTitle) {
              // Keep completion publication synchronous; native title updates await the same
              // ownership proof as explicit renames, after the current control releases its queue.
              void this.#serializeSession(id, async () => {
                const pending = this.#load(id);
                if (!pending || pending.released) return;
                const host = this.#hostState.peek(id);
                if (host?.localTitle || host?.title !== title) return;
                await this.#persistNativeTitle(pending, title);
                this.#save(pending);
              }).catch(() => {
                /* The host title remains available for a later retry. */
              });
            }
          } catch {
            // Completion is still recorded; a missing transcript cannot prove a subsequent write is safe.
          }
          current.completedRequests.push(turnId, ...(snapshot.terminalResult?.steeringIds ?? []));
          completed = true;
        }
        current.snapshot = snapshot as unknown as Record<string, unknown>;
        recordClaudeWriterCleanup(current, runner);
        const unresolvedTurn = unresolvedClaudeRunnerTurn(snapshot);
        if (unresolvedTurn)
          this.#hostState.complete(id, unresolvedTurn, {
            success: false,
            usage: null,
            unknown: true,
          });
        this.#save(current);
        if (completed) this.#recoverCompletions(current);
        if (turnId && ["running", "waiting-approval", "waiting-input"].includes(snapshot.status)) {
          if (activeTurn?.id !== turnId)
            activeTurn = { id: turnId, startedAt: new Date().toISOString() };
          const waiting =
            snapshot.status === "waiting-approval" ? "awaiting-approval" : snapshot.status;
          const key = `${turnId}:${waiting}`;
          if (waiting !== "running" && key !== lastWaiting) {
            lastWaiting = key;
            try {
              if (this.#workerObserver?.isWorker(id))
                this.#workerObserver.waiting(id, turnId, waiting);
            } catch {
              // Reporting must not affect the runner or its approval.
            }
          }
        }
        if (
          completed &&
          snapshot.lastOutcome === "cancelled" &&
          !snapshot.terminalResult &&
          !quitting
        )
          this.#reportWorkerTurn(id, turnId, "cancelled", null);
        if (deferPublish) return;
        const streamLive = this.#streamLive(id, snapshot, current);
        this.#publishConversationEvent?.(id, "state", streamLive, streamLive);
      },
      supportsClaudeVersion(this.#version?.value ?? "", "2.1.285"),
      (type, payload, live) => {
        if (type === "item-alias")
          this.#aliasConversationItem?.(
            id,
            String(payload.previousId),
            String(payload.itemId),
            this.#streamLive(id, live),
          );
        else {
          if (type === "item-upsert" && this.#turnMeta.recordTerminalItem(record.nativeId, payload))
            this.#turnMetaRevisions.set(id, (this.#turnMetaRevisions.get(id) ?? 0) + 1);
          const streamLive = this.#streamLive(id, live);
          this.#publishConversationEvent?.(id, type, payload, streamLive);
        }
      },
      {
        ...settings,
        ...(record.fresh && record.forkSourceNativeId
          ? { forkSourceNativeId: record.forkSourceNativeId, forkCutoff: record.forkCutoff }
          : {}),
        ...options,
        ...(mcpConfig ? { mcpConfig } : {}),
        ...(leadTools ? { allowedTools: [...LEAD_ALLOWED_TOOLS] } : {}),
        onUndispatchedStartup: (proof) =>
          recordClaudeStartupCleanup(
            record,
            proof,
            this.dataDir,
            this.bootId,
            (id) => this.#load(id),
            (current) => this.#validate(current),
          ),
        onTaskStarted: (requestId, turnId) =>
          this.#hostState.observeTaskStart(id, requestId, (sessionId, origin) =>
            this.#workerObserver?.taskStarted?.(sessionId, origin, turnId),
          ),
        beforeStart: () => this.#beforeRunnerStart(id),
        blockScope: this.sessions.claudeBlockScope?.(record.nativeId, record.workspace),
        ...(record.terminalHandover ? { terminalHandover: true } : {}),
        ...(this.#hostState.peek(id)?.nativeHandoverModel && { requireExplicitEffortModel: true }),
        ...(this.#version?.value ? { cliVersion: this.#version.value } : {}),
        backgroundTasks:
          this.continuation.backgroundTasks?.() === true &&
          supportsClaudeVersion(this.#version?.value ?? "", CLAUDE_BACKGROUND_TASKS_MINIMUM),
        onSelfTurnLimit: () => {
          this.#continuationNotices.set(id, "background-limit");
          this.#continuationNoticeIds.set(id, randomUUID());
        },
        onSelfTurn: () => {
          let allowed = true;
          try {
            allowed = this.continuation.selfTurn?.(id) !== false;
          } catch {
            /* Bookkeeping of others never stops the session's own work. */
          }
          if (!allowed) {
            const reason = this.continuation.userDelegationPaused?.(id);
            this.#continuationNotices.set(id, reason ? "lead-user-paused" : "lead-turn-limit");
            this.#continuationNoticeIds.set(id, randomUUID());
          }
          return allowed;
        },
        onResult: (result, observation) => {
          const cancelled =
            !result.success &&
            (runner.state.lastOutcome === "cancelled" ||
              ["cancelled", "aborted", "interrupted"].includes(result.terminalReason ?? ""));
          new ReadStateLedger(this.dataDir).record(
            conversationReadKey("claude-code", record.home, record.nativeId),
            {
              id: `turn:${result.turnId}`,
              turnId: result.turnId,
              itemId:
                runner.state.streamItemId && !runner.state.streamItemId.startsWith("live:")
                  ? runner.state.streamItemId
                  : null,
              outcome: result.success ? "completed" : cancelled ? "cancelled" : "failed",
              completedAt: new Date().toISOString(),
            },
            false,
            activeTurn?.id === result.turnId ? activeTurn.startedAt : null,
          );
          this.#reportWorkerTurn(
            id,
            result.turnId,
            result.success ? "completed" : cancelled ? "cancelled" : "failed",
            observation.durationMs,
            observation.itemId,
            observation.replyText,
          );
          this.#catalogChanged?.();
          this.#hostState.complete(id, result.turnId, {
            success: result.success,
            ...(cancelled ? { cancelled: true } : {}),
            usage: result.usage,
            usageLimit: result.success ? null : runner.state.usageLimit,
            accountKey,
            deviceId: this.#senders.get(id) ?? null,
            autoContinue: usageLimitAutoContinue(this.dataDir),
          });
          void this.#goalEndpoints
            .get(id)
            ?.close()
            .catch(() => this.#hostState.pause(id, "goal-report-close-failed"));
          this.#goalEndpoints.delete(id);
        },
      },
    );
    this.#runnerSelections.set(runner, settings);
    this.#runners.set(id, runner);
    if (this.continuation.isSessionObserved?.(id)) this.#observed.add(id);
    if (options.mcpConfig) this.#goalRunners.add(id);
    const key = toolKey(leadTools);
    if (key === undefined) this.#leadToolKeys.delete(id);
    else this.#leadToolKeys.set(id, key);
    return runner;
  }

  #reportWorkerTurn(
    id: string,
    turnId: string,
    outcome: string,
    durationMs: number | null,
    historyItemId?: string,
    replyText?: string,
  ): void {
    try {
      if (this.#workerObserver?.isWorker(id))
        this.#workerObserver.turnEnded(id, turnId, outcome, durationMs, historyItemId, replyText);
    } catch {
      // Reporting must not affect a finished turn.
    }
  }

  /** A lead's delegation tools; none when the lookup fails, so the session still runs. */
  async #leadTools(id: string): Promise<Record<string, unknown> | null> {
    try {
      return (await this.continuation.leadTools?.(id)) ?? null;
    } catch {
      return null;
    }
  }

  async #retireGoalRunner(
    id: string,
    reason?: "goal-tools-changed" | "lead-tools-changed",
  ): Promise<void> {
    const runner = this.#runners.get(id);
    if (runner?.hasWorker && reason) await traceClaudeRetirement(reason, () => runner.shutdown());
    else if (runner) await runner.shutdown();
    this.#runners.delete(id);
    this.#goalRunners.delete(id);
    this.#leadToolKeys.delete(id);
  }

  #canStageRunningSettings(id: string, live: Record<string, unknown>): boolean {
    const runner = this.#runners.get(id);
    // The first frame of a native self-turn arrives after Claude can start using its settings.
    // Staging keeps the current process; restoring native defaults verifies durable jobs separately.
    return (
      ["running", "waiting-approval", "waiting-input"].includes(String(live.status)) &&
      live.activity !== "compacting" &&
      !live.ownershipReason &&
      runner?.hasWorker === true &&
      !runner.state.backgroundTasksEnabled &&
      !runner.state.hasScheduledWork() &&
      runner.optionsSnapshot.settingsAcknowledged
    );
  }

  #runnerSelectionPending(runner: ClaudeManagedRunnerProcess, settings: ClaudeSettings): boolean {
    return stableJson(this.#runnerSelections.get(runner)) !== stableJson(settings);
  }

  /** A new selection needs a fresh worker; restoring native defaults also fences self-turns. */
  async #retireForSelectedSettings(id: string, revalidate?: () => void): Promise<boolean> {
    const runner = this.#runners.get(id);
    if (!runner) return false;
    const selection = !revalidate && this.#hostState.read(id).settings;
    if (selection && !this.#runnerSelectionPending(runner, selection)) return false;
    if (
      runner.hasWorker &&
      (this.#goalEndpoints.has(id) ||
        !(await traceClaudeRetirement("settings-changed", () =>
          Promise.resolve(runner.retireIfInactive(!!revalidate, revalidate)),
        )))
    )
      throw new Error("session-busy");
    await this.#retireGoalRunner(id);
    return true;
  }

  #observedHostState(id: string) {
    return this.#hostState.read(id, process.platform === "win32");
  }

  async #prepareRunner(
    record: ClaudeRecord,
    options: { mcpConfig?: Record<string, unknown> } = {},
    settings?: ClaudeSettings,
  ): Promise<ClaudeManagedRunnerProcess> {
    if (
      !options.mcpConfig &&
      this.#goalRunners.has(record.id) &&
      !this.#goalEndpoints.has(record.id)
    ) {
      await this.#retireGoalRunner(record.id);
      record = this.#load(record.id)!;
    }
    if (!this.#ownerLocks.has(record.id)) {
      const release = this.#tryLock(record.id);
      if (!release) throw new Error("session-managed-by-another-runtime");
      this.#ownerLocks.set(record.id, release);
    }
    const leadTools = await this.#leadTools(record.id);
    let runner = this.#runners.get(record.id);
    if (runner && !runner.hasWorker && this.#leadToolKeys.get(record.id) !== toolKey(leadTools)) {
      await this.#retireGoalRunner(record.id);
      record = this.#load(record.id)!;
      runner = undefined;
    }
    if (!runner?.hasWorker) {
      await this.#ensureNoExternalOwner(record.nativeId);
      this.#refreshIdleHistory(record);
      if ((await this.#installationVersion()) === null)
        throw new Error(this.#installationMissing());
      runner = this.#newRunner(record, { ...options, leadTools }, settings);
    }
    try {
      const executable = await this.#installationExecutable();
      await runner.prepare(executable);
    } finally {
      this.#starting.delete(record.id);
    }
    return runner;
  }

  async #persistNativeTitle(record: ClaudeRecord, title: string): Promise<void> {
    if (this.#shuttingDown) throw new Error("session-unavailable");
    await this.#ensureNoExternalOwner(
      record.nativeId,
      this.#runners.get(record.id)?.processId ?? null,
    );
    if (this.#shuttingDown) throw new Error("session-unavailable");
    const proof = this.#transcriptProofs.read(record.nativeId, record.workspace);
    if (record.fingerprint !== proof.fingerprint)
      throw new Error("claude-session-fingerprint-changed");
    if (record.nativeTitle === title) return;
    const { transcript } = proof;
    const fd = openSync(
      transcript,
      constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const before = fstatSync(fd, { bigint: true });
      if (before.nlink !== 1n || !sameClaudeTranscript(proof.metadata, before))
        throw new Error("invalid-Claude-transcript");
      const end = Buffer.allocUnsafe(1);
      if (before.size && readSync(fd, end, 0, 1, Number(before.size) - 1) !== 1)
        throw new Error("invalid-Claude-transcript");
      const row = Buffer.from(
        `${before.size && end[0] !== 10 ? "\n" : ""}${JSON.stringify({ type: "custom-title", customTitle: title, sessionId: record.nativeId })}\n`,
      );
      if (writeSync(fd, row) !== row.length) throw new Error("Claude-title-write-incomplete");
      fsyncSync(fd);
      const written = Buffer.allocUnsafe(row.length);
      const after = fstatSync(fd, { bigint: true });
      const verified = lstatSync(transcript, { bigint: true });
      if (
        after.size !== before.size + BigInt(row.length) ||
        after.nlink !== 1n ||
        verified.nlink !== 1n ||
        !sameClaudeTranscript(after, verified) ||
        readSync(fd, written, 0, row.length, Number(before.size)) !== row.length ||
        !written.equals(row) ||
        !sameClaudeTranscript(after, fstatSync(fd, { bigint: true }))
      )
        throw new Error("Claude-title-write-unconfirmed");
      // We verified the original snapshot and read back exactly this append.
      // Advance the same content digest without rescanning any earlier bytes.
      const hash = proof.hash.copy().update(row);
      record.fingerprint = hash.copy().digest("hex");
      this.#transcriptProofs.remember({
        ...proof,
        metadata: after,
        hash,
        fingerprint: record.fingerprint,
      });
    } finally {
      closeSync(fd);
    }
    record.nativeTitle = title;
    this.#save(record);
  }

  async #hostControl(value: Record<string, any>, id: string): Promise<Record<string, unknown>> {
    const owned = this.#ownerLocks.has(id);
    const progress: { externalClaimStarted: boolean; quietRunner?: ClaudeManagedRunnerProcess } = {
      externalClaimStarted: false,
    };
    try {
      return await this.#hostControlImpl(value, id, progress);
    } catch (error) {
      if (
        progress.externalClaimStarted ||
        value.runtimeBootId !== this.bootId ||
        !sessionIdPattern.test(id) ||
        !validClaudeDeviceId(value.deviceId) ||
        typeof value.requestId !== "string" ||
        !uuidPattern.test(value.requestId)
      )
        throw error;
      try {
        // An existing claim or committed receipt is stronger evidence than local exception timing.
        if (claudeCommandRecorded(this.dataDir, value.requestId)) throw error;
        const record = this.#load(id);
        if (
          record?.released ||
          !this.#ownerLocks.has(id) ||
          (!record && value.operation !== "settings")
        )
          throw error;
        if (record) this.#validate(record);
        const workspaceId =
          record?.workspaceId ?? this.sessions.verifiedClaudeReadSource(id).workspaceId;
        const reason = error instanceof Error ? error.message : "";
        const result = this.#hostState.command(id, value, workspaceId, () => ({
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          // A refused command, or a model or effort Claude Code does not offer, is explained to
          // the user; other preflight details stay inside.
          error:
            isClaudeCommandRefusal(reason) || isExplainedClaudeSettingsError(reason)
              ? reason
              : "control-preflight-rejected",
          ...((value.operation === "queue-add" || value.operation === "settings") &&
            reason === REMOTE_ERROR_CODES.staleClaudeRevision && { reason }),
          ...(error instanceof ClaudeUndispatchedError &&
            reason === REMOTE_ERROR_CODES.authorizationChanged && { reason }),
        }));
        if (result.controlOutcome !== "not-dispatched") throw error;
        throw new ClaudeHostControlPreflightError(
          error instanceof Error ? error.message : "control-preflight-rejected",
          result,
        );
      } catch (recordingError) {
        if (recordingError instanceof ClaudeHostControlPreflightError) throw recordingError;
        throw error;
      }
    } finally {
      if (this.#activeHostClaims.get(id) === value.requestId) this.#activeHostClaims.delete(id);
      // A retired runner suppressed its own frame while the settings transaction was pending.
      if (progress.quietRunner?.hasWorker === false)
        await this.#publishCurrentState(id).catch(() => undefined);
      // Settings need only a commit lease; a preexisting scheduled-work lease stays owned.
      if (
        (!this.#load(id) || (value.operation === "settings" && !owned)) &&
        !this.#runners.get(id)?.hasWorker
      ) {
        this.#ownerLocks.get(id)?.();
        this.#ownerLocks.delete(id);
      }
    }
  }

  async #hostControlImpl(
    value: Record<string, any>,
    id: string,
    progress: { externalClaimStarted: boolean; quietRunner?: ClaudeManagedRunnerProcess },
  ): Promise<Record<string, unknown>> {
    const operation = value.operation as string;
    assertClaudeHostControlInput(value, this.bootId);
    const receipt = admitControlReceipt(
      this.dataDir,
      value.requestId,
      claudeCommandFingerprintInput(value),
    );
    if (receipt.previous) return receipt.previous;
    const authorizationGeneration = this.#scheduleGeneration(undefined, value.deviceId);
    if (operation === "rename" && !this.managedWorkspace(id)) {
      const live = await this.#live(id, true);
      if (this.managedWorkspace(id)) throw new Error("stale-Claude-revision");
      const { workspaceId } = this.#nativeTarget(id, true);
      return this.renameLocalTitle(value, {
        sessionId: id,
        workspaceId,
        revision: Number(live.revision),
        executionMode: "claude-managed",
      }).receipt;
    }
    if (!supportsClaudeVersion((await this.#installationVersion()) ?? "", "2.1.286"))
      throw new Error("unsupported-Claude-version");
    let record = this.#load(id);
    if (operation === "settings" && !this.#runners.get(id)?.hasWorker)
      return this.#stageInactiveSettings(value, id);
    if (operation === "fork" && !record) {
      const target = this.#resolveNative(id);
      record = {
        version: 1,
        id,
        ...target,
        registeredWorkspace: canonicalize(this.store.workspacePath(target.workspaceId)),
        home: this.#home(),
        title: this.#nativeMetadata(target.nativeId, target.workspace)?.title ?? "Claude Code",
        createdAt: new Date().toISOString(),
        adopted: false,
        released: false,
        fresh: false,
        snapshot: { status: "idle", revision: 0 },
        completedRequests: [],
      };
    }
    if (!record || (record.released && operation !== "fork"))
      throw new Error("session-unavailable");
    this.#validate(record);
    if (!this.#ownerLocks.has(id)) {
      if (operation === "fork") this.#privateDirectory(true);
      const release = this.#tryLock(id);
      if (!release) throw new Error("session-managed-by-another-runtime");
      this.#ownerLocks.set(id, release);
    }
    const scopedAppend = operation === "queue-add" && value.expectedQueueAppendScope !== undefined;
    const live = await this.#live(id, true, 0, scopedAppend);
    if (scopedAppend && this.#isSessionBridged(record, true)) {
      this.#ownershipCache.invalidateQueue(id);
      throw new Error(REMOTE_ERROR_CODES.staleClaudeRevision);
    }
    const recoveryFork =
      operation === "fork" &&
      live.status === "outcome-unknown" &&
      !this.#starting.has(id) &&
      live.activity !== "compacting" &&
      claudeReconcileBlockReason(record) === "claude-owner-check-unavailable";
    if (!recoveryFork && claudeHasPendingOwnership(this.dataDir, id))
      throw new Error("control-outcome-unconfirmed");
    assertClaudeHostRevision(value, record.workspaceId, live);
    if (
      ["goal-set", "goal-resume", "queue-resume", "usage-limit-continue"].includes(operation) &&
      live.ownershipReason
    )
      throw new Error(String(live.ownershipReason));
    const state = this.#hostState.read(id);
    const idle = live.status === "idle" && live.activity !== "compacting";
    const settingsRunner = this.#runners.get(id);
    const pendingSelection =
      operation === "settings" &&
      !!settingsRunner &&
      this.#runnerSelectionPending(settingsRunner, state.settings);
    const resumeNativeDefaults = value.resetDefaults === true && Boolean(state.nativeHandoverModel);
    const checkRestoreAuthorization = () => {
      if (this.#scheduleGeneration(undefined, value.deviceId) !== authorizationGeneration)
        throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.authorizationChanged);
      this.#validate(record);
    };
    const stageNativeSelection = shouldStageClaudeNativeSelection(
      value,
      state,
      settingsRunner,
      pendingSelection,
      this.#goalEndpoints.has(id),
    );
    const stageSettings =
      operation === "settings" &&
      settingsRunner &&
      (idle
        ? resumeNativeDefaults || stageNativeSelection || pendingSelection
        : !resumeNativeDefaults && this.#canStageRunningSettings(id, live));
    if ((operation === "settings" || operation === "rename") && live.ownershipReason)
      throw new Error(String(live.ownershipReason));
    if (
      ["settings", "rename", "fork", "goal-set", "goal-resume", "queue-resume"].includes(
        operation,
      ) &&
      !idle &&
      !stageSettings &&
      !recoveryFork
    )
      throw new Error("session-busy");
    let nextSettings: ClaudeSettings | undefined;
    let renamedTitle: string | undefined;
    let localRename = false;
    let externallyDispatched = false;
    const claimExternalEffect = (steer?: { item: ClaudeHostWork; turnId: string }) => {
      const externalReceipt = bindControlReceipt(
        this.dataDir,
        value.requestId,
        claudeCommandFingerprintInput(value),
      );
      const evidence = {
        operation,
        ...(steer ? { turnId: steer.turnId, ...this.#inputReceiptMark(record) } : {}),
        workspaceId: record.workspaceId,
        executionMode: "claude-managed",
        runtimeBootId: this.bootId,
        ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
      };
      if (steer) {
        this.#hostState.dispatchQueueSteer(
          id,
          steer.item,
          value.requestId,
          externalReceipt.fingerprint,
          evidence,
        );
        progress.externalClaimStarted = true;
      } else {
        progress.externalClaimStarted = true;
        const prior = externalReceipt.claim(id, value.deviceId, evidence);
        if (prior) throw new Error("control-outcome-unconfirmed");
        externalReceipt.dispatch();
      }
      this.#activeHostClaims.set(id, value.requestId);
      externallyDispatched = true;
    };
    if (operation === "queue-steer") {
      const runner = this.#runners.get(id);
      const turnId = live.turnId;
      if (
        !runner?.hasWorker ||
        live.status !== "running" ||
        live.activity === "compacting" ||
        live.ownershipReason ||
        typeof turnId !== "string"
      )
        throw new Error("session-requires-running-turn");
      const item = state.work.find((work) => work.id === value.queuedSubmissionId);
      if (!item || !canSteerClaudeQueueItem(item) || item.deviceId !== value.deviceId)
        throw new Error("queue-item-unavailable");
      if (value.input !== undefined || value.text !== undefined || value.resourceRefs !== undefined)
        throw new Error("invalid-queue-steer-input");
      assertClaudeCommandAllowed(item.input, item.deviceId, this.#commandCatalog(id));
      await runner.steer(item.input, value.requestId, turnId, runner.snapshot().revision, () =>
        claimExternalEffect({ item, turnId }),
      );
    }
    if (operation === "settings") {
      nextSettings = readClaudeHostSettingsInput(value, state);
      if (
        value.permissionMode !== undefined ||
        value.model !== undefined ||
        value.resetDefaults === true
      )
        this.#startupDiscovery.invalidateAutoPermission(record.workspace);
      let runner = stageSettings ? settingsRunner : await this.#prepareRunner(record);
      const catalog = runner.optionsSnapshot;
      nextSettings = verifyClaudeCatalogSelection(nextSettings, catalog);
      const model = nextSettings.model ?? catalog.settings.model;
      const requested = value.model === undefined ? value : { ...value, model: nextSettings.model };
      if (
        nextSettings.permissionMode === "auto" &&
        (value.permissionMode === "auto" || value.model !== undefined) &&
        !(await this.#autoPermissionAvailable(record.workspace, model, true))
      )
        throw new Error("unsupported-permission-mode");
      if (resumeNativeDefaults)
        await this.#retireForSelectedSettings(id, () => {
          checkRestoreAuthorization();
          assertStagedSettingsRevision(state, this.#hostState.peek(id), true);
          progress.quietRunner = runner;
        });
      else if (!stageSettings && (value.resetDefaults === true || value.effort === null)) {
        claimExternalEffect();
        // Native effortLevel:null selects CLI defaults rather than inherited host settings.
        // Relaunch without only the cleared override so live and restarted behavior agree.
        await runner.shutdown();
        this.#runners.delete(id);
        runner = await this.#prepareRunner(this.#load(id)!, {}, nextSettings);
      } else if (!stageSettings) {
        await runner.configure(
          readClaudeSettingsInput(requested),
          runner.snapshot().revision,
          claimExternalEffect,
        );
        this.#runnerSelections.set(runner, nextSettings);
      }
    }
    if (operation === "rename") {
      renamedTitle = claudeSessionTitle(value.name);
      if (!record.fresh) {
        const proof = this.#transcriptProofs.readForRename(record.nativeId, record.workspace);
        localRename = proof === null;
        if (proof) {
          if (record.fingerprint !== proof.fingerprint)
            throw new Error("claude-session-fingerprint-changed");
          claimExternalEffect();
          await this.#persistNativeTitle(record, renamedTitle!);
        }
      }
    }
    let fork: ClaudeRecord | undefined;
    if (operation === "fork") {
      if (record.fresh) throw new Error("fork-history-unavailable");
      // A fork only reads its source. External ownership forbids resuming the source,
      // but not continuing a verified completed turn under a new native session ID.
      const idle =
        !recoveryFork &&
        (
          await this.#ownership.check(
            record.nativeId,
            this.#runners.get(record.id)?.processId ?? null,
            this.#ownershipCache.freshObservation(),
          )
        ).kind === "idle";
      const target = this.#resolveNative(id);
      if (target.nativeId !== record.nativeId || target.workspace !== record.workspace)
        throw new Error("unverified-session-identity");
      const fingerprint = this.#targetFingerprint(record.nativeId, record.workspace);
      if (target.fingerprint !== fingerprint) throw new Error("claude-session-fingerprint-changed");
      const forkCutoff = await this.#verifiedForkCutoff(record, idle);
      if (this.#targetFingerprint(record.nativeId, record.workspace) !== fingerprint)
        throw new Error("claude-session-fingerprint-changed");
      const existingFork = this.#load(value.requestId);
      if (
        existingFork &&
        (existingFork.forkSourceNativeId !== record.nativeId ||
          existingFork.forkCutoff !== forkCutoff)
      )
        throw new Error("fork-request-conflict");
      claimExternalEffect();
      fork = existingFork ?? {
        ...record,
        id: value.requestId,
        nativeId: value.requestId,
        createdAt: new Date().toISOString(),
        adopted: false,
        released: false,
        title:
          this.#nativeMetadata(record.nativeId, record.workspace)?.title ??
          state.localTitle ??
          state.title ??
          record.title,
        nativeTitle: undefined,
        terminalReturn: undefined,
        fresh: true,
        fingerprint: null,
        forkSourceNativeId: record.nativeId,
        forkCutoff,
        snapshot: {
          status: "idle",
          revision: 0,
          turnId: null,
          sendEnabled: true,
          stopEnabled: false,
          approvals: [],
          questions: [],
          streamText: "",
        },
        completedRequests: [],
      };
      this.#save(fork, !existingFork);
      this.#hostState.update(fork.id, (target) => {
        target.settings = { ...state.settings };
      });
    }
    // Read before the host-state transaction below, which must not open another one.
    const commands = ["queue-add", "queue-update", "goal-set"].includes(operation)
      ? this.#commandCatalog(id)
      : [];
    if (resumeNativeDefaults) checkRestoreAuthorization();
    const result = this.#hostState.command(
      id,
      value,
      record.workspaceId,
      (host, database) => {
        switch (operation) {
          case "settings":
            if (stageSettings) assertStagedSettingsRevision(state, host, resumeNativeDefaults);
            commitClaudeSettings(host, nextSettings!, live.turnId, value.resetDefaults);
            return {
              settings: host.settings,
              ...(stageSettings && { appliesTo: "next-turn" }),
              ...(stageSettings &&
                value.resetDefaults !== true && {
                  revision: settingsRunner.snapshot().revision + host.revision + 1,
                }),
            };
          case "rename": {
            if (localRename) host.localTitle = renamedTitle!;
            else {
              host.title = renamedTitle!;
              delete host.localTitle;
            }
            return { name: renamedTitle };
          }
          case "fork":
            return {
              sessionId: fork!.id,
              sourceSessionId: fork!.nativeId,
              forkSourceSessionId: record.nativeId,
            };
          case "queue-add": {
            const refusal = claudeWorkerQueueRefusal(value, host, database, id);
            if (refusal) return refusal;
            if (
              host.work.filter((work) =>
                ["pending", "claimed", "dispatched", "unknown"].includes(work.status),
              ).length >= 100
            )
              throw new Error("queue-limit");
            const input = this.#resourceInput(
              record,
              value.input ?? value.text,
              value.resourceRefs,
            );
            validateClaudeContent(input);
            assertClaudeCommandAllowed(input, value.deviceId, commands);
            const item: ClaudeHostWork = {
              id: randomUUID(),
              requestId: randomUUID(),
              originRequestId: value.requestId,
              deviceId: value.deviceId,
              originDeviceId: value.deviceId,
              kind: "queue",
              status: "pending",
              input,
              requiresAttachments: Array.isArray(value.input),
              createdAt: new Date().toISOString(),
              report: null,
              usage: null,
            };
            if (
              Buffer.byteLength(JSON.stringify(host.work)) +
                Buffer.byteLength(JSON.stringify(item)) >
              64 * 1024 * 1024
            )
              throw new Error("queue-storage-limit");
            host.work.push(item);
            return {
              completed: false,
              queuedSubmission: {
                id: item.id,
                requestId: item.requestId,
                clientUserMessageId: item.originRequestId,
                status: item.status,
              },
            };
          }
          case "queue-update":
          case "queue-delete": {
            const item = host.work.find(
              (work) => work.id === value.queuedSubmissionId && work.kind === "queue",
            );
            if (!item || item.status !== "pending") throw new Error("queue-item-unavailable");
            if (item.originRequestId) host.settledRequests.push(item.originRequestId);
            if (operation === "queue-delete") {
              item.status = "cancelled";
              item.input = "";
              return {};
            }
            if (item.requiresAttachments || Array.isArray(item.input))
              throw new Error("queue-attachment-item-not-editable");
            if (typeof (value.input ?? value.text) !== "string")
              throw new Error("queue-update-requires-text");
            const input = this.#resourceInput(
              record,
              value.input ?? value.text,
              value.resourceRefs,
            );
            validateClaudeContent(input);
            // The item is still sent as the device that queued it, so the edit must suit both.
            assertClaudeCommandAllowed(input, value.deviceId, commands);
            assertClaudeCommandAllowed(input, item.deviceId, commands);
            item.input = input;
            item.originRequestId = value.requestId;
            if (Buffer.byteLength(JSON.stringify(host.work)) > 64 * 1024 * 1024)
              throw new Error("queue-storage-limit");
            return {
              completed: false,
              queuedSubmission: {
                id: item.id,
                requestId: item.requestId,
                clientUserMessageId: item.originRequestId,
                status: item.status,
              },
            };
          }
          case "queue-steer":
            return { completed: false };
          case "queue-reorder": {
            const queue = host.work.filter(
              (work) => work.kind === "queue" && work.status === "pending",
            );
            const ids = value.queuedSubmissionIds;
            if (
              !Array.isArray(ids) ||
              ids.length !== queue.length ||
              new Set(ids).size !== ids.length ||
              queue.some((work) => !ids.includes(work.id))
            )
              throw new Error("stale-queue-order");
            const order = new Map(ids.map((itemId: string, index: number) => [itemId, index]));
            const ordered = [...queue].sort(
              (a, b) => Number(order.get(a.id)) - Number(order.get(b.id)),
            );
            let index = 0;
            host.work = host.work.map((work) =>
              work.kind === "queue" && work.status === "pending" ? ordered[index++]! : work,
            );
            return {};
          }
          case "queue-pause":
            host.paused = true;
            host.reason = "user-paused";
            return {};
          case "usage-limit-cancel":
            // The person turned the automatic continue off; the session waits for them.
            if (!host.usageLimit || host.usageLimit.continueAt === null)
              throw new Error("usage-limit-continue-unavailable");
            host.usageLimit = { ...host.usageLimit, continueAt: null, manual: "cancelled" };
            return {};
          case "usage-limit-continue":
            return armClaudeScheduleUsageLimit(host, this.bootId);
          case "queue-resume":
          case "goal-resume":
            return resumeClaudeScheduleControl(host, operation);
          case "goal-set": {
            if (
              !isObject(value.goal) ||
              typeof value.goal.objective !== "string" ||
              !value.goal.objective.trim() ||
              Buffer.byteLength(value.goal.objective) > 16384
            )
              throw new Error("invalid-goal-objective");
            const intent = value.goal.intent ?? "start";
            if (intent !== "start" && intent !== "update") throw new Error("invalid-goal-intent");
            if (intent === "start" && host.goal) throw new Error("goal-already-exists");
            if (intent === "update" && !host.goal) throw new Error("goal-unavailable");
            // Each step starts with the objective and is sent as the goal's device.
            const step = goalStepInput(value.goal.objective, "pending");
            assertClaudeCommandAllowed(step, value.deviceId, commands);
            if (intent === "update")
              assertClaudeCommandAllowed(step, host.goal!.deviceId, commands);
            const budget =
              intent === "update" && value.goal.tokenBudget === undefined
                ? host.goal!.tokenBudget
                : (value.goal.tokenBudget ?? null);
            if (budget !== null && (!Number.isSafeInteger(budget) || budget <= 0))
              throw new Error("invalid-goal-budget");
            for (const work of host.work)
              if (work.kind === "goal" && work.status === "pending") work.status = "cancelled";
            host.goal = {
              id: host.goal?.id ?? randomUUID(),
              generation: randomUUID(),
              objective: value.goal.objective,
              deviceId: intent === "update" ? host.goal!.deviceId : value.deviceId,
              tokenBudget: budget,
              tokensUsed: intent === "update" ? (host.goal?.tokensUsed ?? 0) : 0,
              elapsedMs: intent === "update" ? (host.goal?.elapsedMs ?? 0) : 0,
              usageIncomplete: intent === "update" ? (host.goal?.usageIncomplete ?? false) : false,
              missingUsageStepIds:
                intent === "update" ? [...(host.goal?.missingUsageStepIds ?? [])] : [],
              noProgressCount: intent === "update" ? (host.goal?.noProgressCount ?? 0) : 0,
              status: intent === "update" && host.goal?.status !== "active" ? "paused" : "active",
              reason: null,
              lastReport: intent === "update" ? (host.goal?.lastReport ?? null) : null,
            };
            if (host.goal.tokenBudget !== null && host.goal.usageIncomplete) {
              host.goal.status = "paused";
              host.goal.reason = "usage-unavailable";
            }
            if (intent === "start") resumeClaudeScheduleQueue(host, false);
            return { goal: host.goal };
          }
          case "goal-pause":
            if (!host.goal) throw new Error("goal-unavailable");
            host.goal.status = "paused";
            host.goal.reason = "user-paused";
            return { goal: host.goal };
          case "goal-clear":
            if (!host.goal) throw new Error("goal-unavailable");
            host.goal = null;
            for (const work of host.work)
              if (work.kind === "goal" && work.status === "pending") work.status = "cancelled";
            return { goal: null };
          default:
            throw new Error("unsupported-Claude-managed-operation");
        }
      },
      externallyDispatched,
    );
    if (operation === "settings")
      this.#sendHistory.settings(
        id,
        live,
        record,
        this.#hostState.read(id),
        state.revision,
        isClaudeWorkerControl(value) ? undefined : value.deviceId,
        this.#runners.get(id)?.snapshot(),
      );
    this.invalidateSchedulePermits(id);
    if (["goal-pause", "goal-clear"].includes(operation)) {
      await this.#goalEndpoints.get(id)?.close();
      this.#goalEndpoints.delete(id);
    }
    const currentLive =
      stageNativeSelection &&
      settingsRunner &&
      settingsRunner.snapshot().revision + state.revision === live.revision
        ? projectStagedClaudeSettings(live, state, nextSettings!, Number(live.revision) + 1, false)
        : await this.#live(id, true);
    progress.quietRunner = undefined;
    this.#publishConversationEvent?.(id, "state", currentLive, currentLive);
    if (operation === "rename") this.#catalogChanged?.();
    return result;
  }

  async #publishCurrentState(id: string): Promise<void> {
    const live = await this.#live(id, true);
    this.#publishConversationEvent?.(id, "state", live, live);
  }

  async #scheduleList(id?: string): Promise<Record<string, unknown>> {
    expireClaudeSchedulePermits(this.#permits, this.#hostState);
    const requested = id ? this.#load(id) : null;
    const candidates = id ? (requested ? [id] : []) : this.#hostState.scheduleCandidateIds();
    const sessions: Array<Record<string, unknown>> = [];
    const quota = claudeScheduleQuotaReaders(
      this.dataDir,
      this.#usageLimitAccount,
      this.continuation,
    );
    let skipped = false;
    for (const candidate of candidates) {
      try {
        const record = requested ?? this.#load(candidate);
        if (!record || record.released) continue;
        this.#validate(record);
        if (!this.#ownerLocks.has(record.id)) {
          const release = this.#tryLock(record.id);
          if (!release) {
            skipped = true;
            continue;
          }
          this.#ownerLocks.set(record.id, release);
        }
        let before = await this.#live(record.id, true);
        if (
          before.sendEnabled === true &&
          this.#hostState.needsSchedulePauseObservation(record.id)
        ) {
          before = await this.#live(record.id, true, 0, true);
          if (
            before.sendEnabled === true &&
            this.#ownerLocks.has(record.id) &&
            this.#load(record.id)?.released === false &&
            !this.#isSessionBridged(record, true)
          )
            this.#hostState.recoverObservedPause(record.id);
        }
        const next =
          claudeScheduleReady(before) && !this.continuation.quitContinuationPending?.(record.id)
            ? this.#hostState.next(record.id)
            : null;
        // Without a dispatch candidate the host does not consume its revision.
        const live = next ? await this.#live(record.id, true) : before;
        const host = this.#hostState.read(record.id);
        sessions.push(claudeScheduleListEntry(record, live, host, next, quota));
      } catch {
        skipped = true;
      }
    }
    return { sessions, ...(skipped && { skipped }) };
  }

  async #continueAfterLimit(id: string): Promise<Record<string, unknown>> {
    const record = this.#load(id);
    if (!record || record.released) throw new Error("session-unavailable");
    this.#validate(record);
    const outcome = continueScheduledClaudeLimit(this.#hostState, id, this.#usageLimitAccount());
    if (outcome === "continued" || outcome === "off") this.#catalogChanged?.();
    return { accepted: outcome === "continued", outcome };
  }

  readonly #usageLimitAccount = createClaudeUsageLimitAccountReader(
    () => this.environment,
    () => this.store.sessions.identitySalt(),
  );

  async #schedule(value: Record<string, any>, id: string): Promise<Record<string, unknown>> {
    assertClaudeScheduleInput(value, this.bootId);
    const record = this.#load(id);
    if (!record || record.released) throw new Error("session-unavailable");
    this.#validate(record);
    if (!this.#ownerLocks.has(id)) {
      const release = this.#tryLock(id);
      if (!release) throw new Error("session-managed-by-another-runtime");
      this.#ownerLocks.set(id, release);
    }
    if (value.operation === "schedule-recover") {
      // This operation shares the dispatch's per-session lane. A host deadline did not cancel it.
      if (!fenceClaudeSchedulePermit(this.#permits, id, this.bootId, value))
        return { status: "unavailable" };
      const status = this.#hostState.recoverScheduleDispatch(id, {
        itemId: value.itemId,
        requestId: value.requestId,
        deviceId: value.deviceId,
      });
      return { status };
    }
    if (value.operation === "schedule-pause") {
      this.invalidateSchedulePermits(id);
      const current = this.#hostState
        .read(id)
        .work.find((work) => work.status === "dispatched" && work.deviceId === value.deviceId);
      const running = this.#runners.get(id);
      if (
        current &&
        running &&
        running.snapshot().turnId === current.requestId &&
        running.snapshot().stopEnabled
      ) {
        try {
          await running.stop(current.requestId, running.snapshot().revision);
          this.#hostState.complete(id, current.requestId, {
            success: false,
            usage: null,
            cancelled: true,
          });
        } catch {
          this.#hostState.complete(id, current.requestId, {
            success: false,
            usage: null,
            unknown: true,
          });
        }
      }
      this.#hostState.pause(
        id,
        typeof value.reason === "string" ? value.reason.slice(0, 256) : "authorization-ended",
      );
      return {
        accepted: true,
        completed: true,
        sessionId: id,
        requestId: value.requestId,
        runtimeBootId: this.bootId,
      };
    }
    if (value.operation === "schedule-resume")
      return this.#hostControl(
        { ...value, operation: "queue-resume", experimentalEnabled: true },
        id,
      );
    if (!supportsClaudeVersion((await this.#installationVersion()) ?? "", "2.1.286"))
      throw new Error("unsupported-Claude-version");
    const dispatch = value.operation === "schedule-dispatch";
    const permit = dispatch ? this.#permits.get(value.permitId) : undefined;
    const live = await this.#live(id, true);
    if (
      !Number.isSafeInteger(value.expectedRevision) ||
      (!dispatch && value.expectedRevision !== live.revision)
    )
      throw new Error("stale-Claude-revision");
    if (dispatch) {
      assertClaudeScheduleDispatchPermit(permit, id, value);
      try {
        return await this.#control(
          {
            operation: "send",
            sessionId: id,
            requestId: value.requestId,
            deviceId: value.deviceId,
            runtimeBootId: this.bootId,
            expectedRevision: value.expectedRevision,
            experimentalEnabled: true,
            input: permit.item.input,
            schedulePermitId: value.permitId,
          },
          id,
        );
      } finally {
        this.#permits.delete(value.permitId);
        this.#hostState.releaseClaim(id, permit.item.id);
      }
    }
    if (live.status !== "idle" || live.activity === "compacting") throw new Error("session-busy");
    if (live.ownershipReason) throw new Error(String(live.ownershipReason));
    const prepareEpoch = this.#scheduleGeneration(id, value.deviceId);
    const item = this.#hostState.claim(id, value.itemId, value.deviceId);
    if (item.requestId !== value.requestId) {
      this.#hostState.releaseClaim(id, item.id);
      throw new Error("stale-schedule-item");
    }
    try {
      let options: { mcpConfig?: Record<string, unknown> } = {};
      await this.#retireForSelectedSettings(id);
      if (item.kind === "goal") {
        const goal = this.#hostState.read(id).goal!;
        const old = this.#runners.get(id);
        if (old) {
          await old.shutdown();
          this.#runners.delete(id);
          this.#goalRunners.delete(id);
        }
        await this.#goalEndpoints.get(id)?.close();
        const endpoint = await createClaudeGoalReportEndpoint(
          {
            goalId: goal.id,
            goalGeneration: goal.generation,
            stepId: item.id,
            bootId: this.bootId,
          },
          (report) => this.#hostState.report(id, item.id, report),
        );
        this.#goalEndpoints.set(id, endpoint);
        options = { mcpConfig: endpoint.mcpConfig };
        item.input = goalStepInput(goal.objective, item.id);
      }
      await this.#prepareRunner(this.#load(id)!, options);
      const latest = await this.#live(id, true);
      if (
        prepareEpoch !== this.#scheduleGeneration(id, value.deviceId) ||
        claudeScheduleBlocksWork(this.#hostState.read(id), item.kind)
      )
        throw new Error("schedule-paused");
      const permitId = randomUUID();
      const expiresAt = Date.now() + 15_000;
      this.#permits.set(permitId, {
        sessionId: id,
        item,
        expiresAt,
        revision: Number(latest.revision),
        turnId: latest.turnId,
      });
      return {
        accepted: true,
        permitId,
        itemId: item.id,
        requestId: item.requestId,
        deviceId: item.deviceId,
        sessionId: id,
        runtimeBootId: this.bootId,
        expectedRevision: latest.revision,
        expiresAt,
      };
    } catch (error) {
      this.#hostState.releaseClaim(id, item.id);
      await this.#goalEndpoints.get(id)?.close();
      this.#goalEndpoints.delete(id);
      throw error;
    }
  }

  /**
   * The slash-command catalog the CLI reported: the worker's, else the last one a worker
   * confirmed, else empty. Reading never starts a worker.
   */
  #commandCatalog(id: string): ClaudeCommandEntry[] {
    const options = this.#runners.get(id)?.optionsSnapshot;
    if (options?.settingsAcknowledged) return options.commands;
    const confirmed = this.#hostState.peek(id)?.lastConfirmedOptions?.options.commands;
    if (confirmed) return confirmed;
    const version = this.#version?.value;
    if (!version) return [];
    try {
      const record = this.#load(id);
      if (record) this.#validate(record);
      const source = record ? null : this.sessions.verifiedClaudeReadSource(id);
      if (source?.directoryMissing) return [];
      const workspace = record?.workspace ?? source!.workspace;
      return this.#cachedNewSessionCatalog(workspace, version)?.commands ?? [];
    } catch {
      // An optional cached catalog never supplies identity or grants execution permission.
      return [];
    }
  }

  #resourceInput(record: ClaudeRecord, content: unknown, references: unknown): unknown {
    return claudeResourceInput(record.workspace, content, references, () =>
      this.#commandCatalog(record.id),
    );
  }

  async #resources(id: string): Promise<Record<string, unknown>> {
    const context = await this.context(id);
    const live = await this.#live(id, false);
    if (!this.#runners.get(id)?.hasWorker) {
      if (!this.#inactiveDraftAvailable(id, live))
        throw new Error(typeof live.reason === "string" ? live.reason : "session-busy");
    }
    return {
      available: true,
      revision: live.revision,
      executionMode: "claude-managed",
      skills: claudeProjectSkills(String(context.cwd), this.#commandCatalog(id)),
      plugins: [],
      apps: [],
      // The host enumerates files through ArtifactService, which owns remote path
      // grants, sensitive-path filtering, identity checks and revision-bound IDs.
      contextReferences: [],
    };
  }

  async #workspaceResources(workspaceId: string) {
    const version = supportsClaudeManagedRunner() ? await this.#installationVersion() : null;
    if (!version || !supportsClaudeVersion(version, "2.1.286")) return { skills: [] };
    const workspace = canonicalize(this.store.workspacePath(workspaceId));
    const catalog = await this.#readNewSessionCatalog(workspace, version);
    if (
      pathIdentity(canonicalize(this.store.workspacePath(workspaceId))) !== pathIdentity(workspace)
    )
      throw new Error("session-workspace-mismatch");
    return { skills: claudeProjectSkills(workspace, catalog?.commands) };
  }

  async #create(value: Record<string, any>): Promise<Record<string, unknown>> {
    const allowed = new Set([
      "operation",
      "workspaceId",
      "requestId",
      "deviceId",
      "name",
      "model",
      "effort",
      "permissionMode",
      "verifyStartupModel",
    ]);
    const requestId = value.requestId;
    const workspaceId = value.workspaceId;
    if (!supportsClaudeManagedRunner()) throw new Error("platform-unsupported");
    if (
      !validClaudeDeviceId(value.deviceId) ||
      typeof requestId !== "string" ||
      !uuidPattern.test(requestId) ||
      typeof workspaceId !== "string" ||
      workspaceId.length === 0 ||
      (value.verifyStartupModel !== undefined && value.verifyStartupModel !== true) ||
      Object.keys(value).some((key) => !allowed.has(key)) ||
      (value.name !== undefined &&
        (typeof value.name !== "string" || Buffer.byteLength(value.name) > 512))
    )
      throw new Error("invalid-managed-create");
    const installation = await this.#installationVersion();
    if (installation === null) throw new Error(this.#installationMissing());
    // Before the request is claimed or dispatched: nothing may be left half-recorded.
    this.#home();
    const selectedSettings = readClaudeSettingsInput(value);
    if (selectedSettings.permissionMode === "auto") throw new Error("unsupported-permission-mode");
    if (Object.keys(selectedSettings).length && !supportsClaudeVersion(installation, "2.1.286"))
      throw new Error("unsupported-Claude-version");
    const workspace = canonicalize(this.store.workspacePath(workspaceId));
    const logical = { ...value };
    delete logical.runtimeBootId;
    const receipt = admitControlReceipt(this.dataDir, requestId, stableJson(logical));
    if (receipt.previous) return receipt.previous;

    if (value.verifyStartupModel && (selectedSettings.model || selectedSettings.effort)) {
      const catalog = await this.#readNewSessionCatalog(workspace, installation, true).catch(
        () => undefined,
      );
      const rejected = (reason: string) => ({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        requestId,
        reason,
      });
      if (this.#shuttingDown || !catalog?.settingsAcknowledged || !catalog.models.length)
        return rejected("claude-startup-models-unavailable");
      try {
        if (
          pathIdentity(canonicalize(this.store.workspacePath(workspaceId))) !==
          pathIdentity(workspace)
        )
          return rejected("claude-startup-models-unavailable");
      } catch {
        return rejected("claude-startup-models-unavailable");
      }
      const chosen = selectedSettings.model ?? catalog.settings.model;
      const model = chosen ? claudeModelOption(catalog.models, chosen) : undefined;
      if (selectedSettings.model) {
        if (!model) return rejected("unsupported-model");
        selectedSettings.model = model.value;
      }
      if (
        selectedSettings.effort &&
        !model?.supportedEffortLevels?.includes(selectedSettings.effort)
      )
        return rejected("unsupported-effort");
    }

    const id = randomUUID();
    const nativeId = randomUUID();
    this.#privateDirectory(true);
    const release = this.#tryLock(id);
    if (!release) throw new Error("session-managed-by-another-runtime");
    let retainLock = false;
    try {
      const evidence = {
        operation: "create",
        workspaceId,
        runtimeBootId: this.bootId,
        executionMode: "claude-managed",
      };
      const claimed = receipt.claim(id, value.deviceId, evidence);
      if (claimed) {
        this.#ownerLocks.set(id, release);
        retainLock = true;
        return claimed;
      }
      receipt.dispatch();
      const now = new Date().toISOString();
      const name =
        typeof value.name === "string" && value.name.trim().length > 0 ? value.name : "Claude Code";
      const record: ClaudeRecord = {
        version: 1,
        id,
        workspaceId,
        workspace,
        registeredWorkspace: workspace,
        home: this.#home(),
        nativeId,
        title: Buffer.byteLength(name) <= 512 ? name : "Claude Code",
        createdAt: now,
        adopted: false,
        released: false,
        fresh: true,
        fingerprint: null,
        snapshot: {
          status: "idle",
          revision: 0,
          turnId: null,
          sendEnabled: true,
          stopEnabled: false,
          approvals: [],
          questions: [],
          streamText: "",
        },
        completedRequests: [],
      };
      this.#save(record, true);
      const explicitlyNamed = typeof value.name === "string" && value.name.trim().length > 0;
      if (Object.keys(selectedSettings).length || explicitlyNamed)
        this.#hostState.update(id, (host) => {
          host.settings = selectedSettings;
          // A user-chosen create name has the same precedence as a later explicit rename.
          if (explicitlyNamed) host.title = record.title;
        });
      const cliVersion = await this.#installationVersion();
      const host = this.#hostState.read(id);
      const permission = this.#permissionView(id, cliVersion, host);
      const live = {
        ...record.snapshot,
        revision: Number(record.snapshot.revision ?? 0) + host.revision,
        sessionId: id,
        ...projectClaudeManagedLiveSource(record, this.bootId, undefined),
        cliVersion,
        permissionMode: "cli-configured",
        ...(permission ? { permission } : {}),
      };
      const result = {
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        requestId,
        sessionId: id,
        sourceSessionId: nativeId,
        runtimeBootId: this.bootId,
        live,
      };
      receipt.finish(result);
      this.#ownerLocks.set(id, release);
      retainLock = true;
      return result;
    } finally {
      if (!retainLock) release();
    }
  }

  async terminalHandoverAvailability(
    id: string,
    live: Record<string, unknown>,
    source?: ClaudeTerminalHandoverSource,
    remote?: ClaudeTerminalExitSource,
  ): Promise<{ available: boolean; reason?: string; remoteAvailable?: true } | undefined> {
    if (
      source?.reason === "control-outcome-unconfirmed" &&
      !source.leaseActive &&
      !this.#automaticReconciliation.has(id) &&
      this.automaticReconciliationNeeded(id)
    ) {
      this.#automaticReconciliation.remember(id);
      void this.request({ operation: "live", sessionId: id }).catch(() => undefined);
    }
    if (!source || this.managedWorkspace(id)) return;
    const reason =
      source.reason ??
      (typeof live.ownershipReason === "string" ? live.ownershipReason : null) ??
      (typeof live.reason === "string" ? live.reason : null);
    if (reason) {
      if (remote && supportsClaudeManagedRunner()) {
        try {
          await this.#terminalHandoverSettings(source, { liveModel: source.model });
          if (
            (await this.#installationVersion()) &&
            (await this.#ownership.foregroundProcess(
              remote.target.nativeId,
              this.#ownershipCache.observation(3000),
            ))
          )
            return { available: false, reason, remoteAvailable: true };
        } catch {
          // The remote entry requires positive foreground and settings evidence.
        }
      }
      return { available: false, reason };
    }
    try {
      const { nativeId } = source.target;
      readClaudeHandoverPermission(this.#terminalHandoverTranscript(source), nativeId);
      return { available: true };
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : "claude-terminal-handover-unavailable",
      };
    }
  }

  #terminalHandoverTranscript({ target, bindingId }: ClaudeTerminalHandoverSource) {
    this.validateNativeBridgeTarget(target, false, bindingId);
    const historyWorkspace = this.sessions.claudeControlWorkspace(
      target.nativeId,
      target.registeredWorkspace,
    );
    // A migrated worktree sometimes still has its history under the opening cwd.
    // Resume there would silently change the session's working directory.
    if (historyWorkspace !== target.workspace)
      throw new Error("claude-terminal-handover-workspace-unavailable");
    return this.sessions.verifiedClaudeControlTarget(target.nativeId, target.workspace);
  }

  async terminalHandoverModel(source: ClaudeTerminalHandoverSource) {
    const transcript = this.#terminalHandoverTranscript(source);
    return readClaudeTerminalMainModel(transcript, source.target.nativeId);
  }

  #terminalHandoverSettings(
    source: ClaudeTerminalHandoverSource,
    active?: LiveHandover,
    worker = false,
  ) {
    const transcript = this.#terminalHandoverTranscript(source);
    return readClaudeHandoverSettings(transcript, source.target.nativeId, active, worker);
  }

  #terminalHandoverSettingsProof(
    source: ClaudeTerminalHandoverSource,
    active?: LiveHandover,
    worker = false,
  ) {
    const { nativeId, workspace } = source.target;
    return proveClaudeHandoverSettings(
      () => this.#transcriptProofs.resume(nativeId, workspace),
      () => this.#terminalHandoverSettings(source, active, worker),
    );
  }

  /** Verify and adopt a stopped terminal without starting a Claude process. */
  adoptExitedTerminal(
    id: string,
    bridge: TerminalHandoverBridge,
    reportOwner: (id: string) => string | undefined,
    canAdopt: () => boolean,
    refused?: (reason: string, source?: ClaudeTerminalHandoverSource) => void,
  ): Promise<boolean> {
    const live = { operation: "live", sessionId: id };
    return adoptExitedClaudeTerminal({
      sessionId: id,
      runtimeBootId: this.bootId,
      projection: this.#terminalAdoption,
      canAdopt: () => !this.#shuttingDown && canAdopt(),
      record: () => this.#load(id),
      source: () => bridge.terminalHandoverSource(id),
      returnRefusal: (record) => automaticClaudeHandoverRefusal(this.dataDir, record),
      // Without a plugin, a terminal exit leaves no event to invalidate a cached owner.
      live: () => this.#requestOperation(live, () => this.#live(id, true, 0, true)),
      adopt: (value, bindingId) =>
        this.adoptTerminal(value, bridge, reportOwner, { canAdopt, bindingId }),
      refused,
    });
  }

  adoptTerminal(
    value: Record<string, unknown>,
    bridge: TerminalHandoverBridge,
    reportOwner: (id: string) => string | undefined,
    automatic?: { canAdopt: () => boolean; bindingId: string },
  ) {
    return this.#sessionOperation(async ({ value, id }) => {
      const { requestId, deviceId, runtimeBootId, expectedRevision, turnId, publicInputHash } =
        value;
      const remote = value.operation === "handover-terminal";
      if (
        typeof requestId !== "string" ||
        !uuidPattern.test(requestId) ||
        !validClaudeDeviceId(deviceId) ||
        (remote
          ? value.confirmed !== true ||
            (turnId !== undefined && (typeof turnId !== "string" || !uuidPattern.test(turnId)))
          : !CLAUDE_OWNER_DEVICES.has(deviceId)) ||
        value.experimentalEnabled !== true ||
        typeof runtimeBootId !== "string" ||
        !Number.isSafeInteger(expectedRevision) ||
        Number(expectedRevision) < 0 ||
        (publicInputHash !== undefined &&
          (typeof publicInputHash !== "string" || !/^[0-9a-f]{64}$/.test(publicInputHash))) ||
        Object.keys(value).some(
          (key) =>
            ![
              "operation",
              "sessionId",
              "requestId",
              "deviceId",
              "runtimeBootId",
              "expectedRevision",
              "experimentalEnabled",
              "publicInputHash",
              ...(remote ? ["confirmed", "turnId"] : []),
            ].includes(key),
        )
      )
        throw new Error("invalid-claude-terminal-handover");
      const receipt = admitControlReceipt(
        this.dataDir,
        requestId,
        claudeCommandFingerprintInput(value),
      );
      if (receipt.previous) return receipt.previous;
      if (runtimeBootId !== this.bootId) throw new Error("stale-runtime-boot");
      this.#privateDirectory(true);
      const owned = this.#ownerLocks.has(id);
      const release = owned ? null : this.#tryLock(id);
      if (!owned && !release) throw new Error("session-managed-by-another-runtime");
      if (release) this.#ownerLocks.set(id, release);
      const result = (
        controlOutcome: "accepted" | "not-dispatched" | "unknown",
        reason?: string,
      ) => ({
        accepted: controlOutcome === "accepted",
        completed: controlOutcome === "accepted",
        controlOutcome,
        sessionId: id,
        requestId,
        runtimeBootId,
        ...(reason ? { reason } : {}),
      });
      let externalEffect = false;
      try {
        const source = bridge.terminalHandoverSource(id);
        if (!source) throw new Error("claude-terminal-handover-unavailable");
        if (automatic && (source.bindingId !== automatic.bindingId || !automatic.canAdopt()))
          return result("not-dispatched", "report-authorization-changed");
        const modelAtAdmission = source.model;
        if (source.reason && !remote) throw new Error(source.reason);
        if (this.managedWorkspace(id)) throw new Error("session-already-managed");
        if (!supportsClaudeManagedRunner() || !(await this.#installationVersion()))
          throw new Error("claude-terminal-handover-unavailable");
        const evidence = {
          operation: value.operation,
          workspaceId: source.target.workspaceId,
          runtimeBootId,
          expectedRevision,
          turnId: turnId ?? null,
          inputFingerprint: null,
          executionMode: remote ? "claude-follower" : "claude-managed",
          ...(publicInputHash ? { publicInputHash } : {}),
        };
        let continueId: string | undefined;
        let autoModelAtAdmission: string | undefined;
        let localRevision = Number(expectedRevision);
        if (remote) {
          const terminal = bridge.remoteTerminalExitSource(id);
          if (
            !terminal ||
            terminal.bindingId !== source.bindingId ||
            terminal.revision !== expectedRevision ||
            terminal.turnId !== (turnId ?? null)
          )
            throw new Error("stale-Claude-revision");
          const settings = await this.#terminalHandoverSettings(source, {
            liveModel: source.model,
          });
          if (settings.permissionMode === "auto") autoModelAtAdmission = settings.model;
          const autoReady =
            autoModelAtAdmission === undefined ||
            (await this.#autoPermissionAvailable(
              source.target.workspace,
              autoModelAtAdmission,
              true,
            ));
          const process = await this.#ownership.foregroundProcess(terminal.target.nativeId);
          if (!process) throw new Error("claude-terminal-foreground-unconfirmed");
          const current = bridge.remoteTerminalExitSource(id);
          if (
            !current ||
            current.bindingId !== terminal.bindingId ||
            current.leaseId !== terminal.leaseId ||
            current.revision !== terminal.revision
          )
            throw new Error("stale-Claude-revision");
          this.#sendHistory.terminal(id, current, this.#hostState.read(id), this.bootId);
          const commandId = randomUUID();
          continueId = randomUUID();
          const replay = receipt.claim(id, deviceId, {
            ...evidence,
            bindingId: terminal.bindingId,
            nativeId: terminal.target.nativeId,
            commandId,
            continuationRequestId: continueId,
          });
          if (replay) return replay;
          if (!autoReady) {
            const refused = result(
              "not-dispatched",
              "claude-terminal-handover-permission-unconfirmed",
            );
            receipt.finish(refused);
            return refused;
          }
          const exit = await bridge.requestTerminalExit(
            current,
            requestId,
            deviceId,
            commandId,
            () => {
              receipt.dispatch();
              this.#automaticReconciliation.remember(id);
              externalEffect = true;
            },
          );
          if (!externalEffect || exit.controlOutcome === "not-dispatched") {
            const refused = result("not-dispatched", "claude-terminal-exit-refused");
            receipt.finish(refused);
            return refused;
          }
          const deadline = Date.now() + 8000;
          while (!(await this.#ownership.foregroundProcessExited(process))) {
            if (Date.now() >= deadline)
              return result("unknown", "claude-terminal-exit-unconfirmed");
            await sleep(150);
          }
          await this.#ensureNoExternalOwner(source.target.nativeId);
          bridge.confirmRemoteTerminalExit(terminal);
          const released = this.#load(id);
          localRevision =
            Number(released?.snapshot.revision ?? 0) + this.#hostState.read(id).revision;
        } else {
          this.#ownershipCache.forget(id);
          const previous = await this.#live(id, true);
          if (previous.revision !== expectedRevision) throw new Error("stale-Claude-revision");
          if (previous.sendEnabled !== true)
            throw new Error(String(previous.reason ?? "session-busy"));
        }
        const readSource = () => bridge.terminalHandoverSource(id, remote ? requestId : undefined);
        const handoverSource = currentClaudeHandoverSource(source, readSource());
        let settingsProof;
        try {
          settingsProof = await this.#terminalHandoverSettingsProof(
            handoverSource,
            remote ? { liveModel: handoverSource.model ?? modelAtAdmission } : undefined,
          );
        } catch (error) {
          if (autoModelAtAdmission === undefined) throw error;
        }
        if (
          !settingsProof ||
          (remote &&
            (autoModelAtAdmission !== undefined ||
              settingsProof.settings.permissionMode === "auto") &&
            (settingsProof.settings.permissionMode !== "auto" ||
              settingsProof.settings.model !== autoModelAtAdmission))
        ) {
          const refused = result(
            "not-dispatched",
            "claude-terminal-handover-permission-unconfirmed",
          );
          receipt.finish(refused);
          return refused;
        }
        // Check the native owner again under the managed lock after reading the settings.
        await this.#ensureNoExternalOwner(source.target.nativeId);
        const current = currentClaudeHandoverSource(handoverSource, readSource());
        const { nativeId, workspace } = current.target;
        const proof = settingsProof.confirm();
        this.#assertNativeAliasesConfirmed(id, nativeId, workspace);
        const existing = this.#load(id);
        const record = this.#adoptedRecord(
          id,
          existing,
          { ...current.target, ...proof },
          Math.max(localRevision, current.revision) - this.#hostState.read(id).revision,
        );
        const adoption = this.#prepareTerminalAdoption(
          record,
          current,
          reportOwner,
          settingsProof.settings,
          (source) => bridge.finishTerminalHandover(source),
        );
        if (!remote) {
          if (automatic) {
            // Ownership checks awaited subprocesses. The lead can be paused or removed meanwhile.
            if (this.#shuttingDown || !automatic.canAdopt())
              return result("not-dispatched", "report-authorization-changed");
            const refusal = automaticClaudeHandoverRefusal(this.dataDir, existing);
            if (refusal) return result("not-dispatched", refusal);
            record.terminalAutoAdoptedAt = new Date().toISOString();
          }
          const replay = receipt.claim(id, deviceId, evidence);
          if (replay) return replay;
          receipt.dispatch();
          this.#automaticReconciliation.remember(id);
          externalEffect = true;
        }
        adoption(
          continueId ? { id: continueId, deviceId, text: TERMINAL_CONTINUE_TEXT } : undefined,
        );
        const host = this.#hostState.read(id);
        this.#sendHistory.takeover(record, host, this.bootId, automatic ? undefined : deviceId);
        const accepted = result("accepted");
        receipt.finish(accepted);
        this.#catalogChanged?.();
        const live = await this.#live(id, true).catch(() => undefined);
        if (live) {
          publishClaudeLive(this.#publishConversationEvent, id, () => live);
          try {
            this.#publishConversationEvent?.(id, "invalidate", { domains: ["capabilities"] });
          } catch {
            // The accepted takeover already committed.
          }
        }
        return accepted;
      } catch (error) {
        if (externalEffect) return result("unknown", "control-outcome-unconfirmed");
        throw error;
      } finally {
        if (release) {
          this.#ownerLocks.delete(id);
          release();
        }
      }
    })(value);
  }

  #prepareTerminalAdoption(
    record: ClaudeRecord,
    source: ClaudeTerminalHandoverSource,
    reportOwner: (id: string) => string | undefined,
    settings: ClaudeSettings,
    finish: TerminalHandoverBridge["finishTerminalHandover"],
  ) {
    const id = record.id;
    const reportDeviceId = reportOwner(id);
    if (source.reports.length && !validClaudeDeviceId(reportDeviceId))
      throw new Error("claude-terminal-report-owner-unavailable");
    return (continuation?: { id: string; deviceId: string; text: string }) => {
      record.terminalHandover = true;
      this.#lastPermission.delete(id);
      if (source.lastLeaseId) record.terminalHandoverLeaseId = source.lastLeaseId;
      record.terminalHandoverInstanceId = source.lastInstanceId;
      record.terminalHandoverAt = new Date().toISOString();
      this.#hostState.importTerminalHandover(
        id,
        settings,
        source.reports,
        reportDeviceId,
        continuation,
      );
      this.#save(record, true);
      finish(source);
    };
  }

  /** Establish the verified execution identity as part of this message's preparation. */
  async #sessionForSend(
    id: string,
    expectedRevision: number,
    handover: ClaudeContinuationOptions["terminalHandover"],
    worker: boolean,
    ownershipRead: ClaudeOwnershipRead,
  ): Promise<{ record: ClaudeRecord; terminalAdoption?: StagedTerminalAdoption }> {
    const previous = await this.#live(id, true, 0, ownershipRead);
    if (previous.activity === "compacting") throw new Error("session-compacting");
    if (previous.status === "outcome-unknown" || claudeHasPendingOwnership(this.dataDir, id, true))
      throw new Error("control-outcome-unconfirmed");
    if (previous.revision !== expectedRevision) throw new Error("stale-Claude-revision");
    if (previous.sendEnabled !== true)
      throw new Error(
        typeof previous.ownershipReason === "string" ? previous.ownershipReason : "session-busy",
      );
    if (worker) {
      const refusal = await this.idleSendRefusal(id);
      if (refusal) throw new Error(refusal);
    }
    if ((await this.#installationVersion()) === null) throw new Error(this.#installationMissing());
    this.#privateDirectory(true);
    const owned = this.#ownerLocks.has(id);
    if (!owned) {
      const release = this.#tryLock(id);
      if (!release) throw new Error("session-managed-by-another-runtime");
      this.#ownerLocks.set(id, release);
    }
    try {
      const existing = this.#load(id);
      if (existing && !existing.released) throw new Error("stale-Claude-revision");
      if (existing) this.#validate(existing);
      const target = existing?.fresh ? existing : this.#nativeTarget(id);
      const before = existing?.fresh
        ? null
        : this.#transcriptProofs.resume(target.nativeId, target.workspace);
      await this.#ensureNoExternalOwner(target.nativeId);
      if (
        before &&
        before.version !== this.#transcriptProofs.resume(target.nativeId, target.workspace).version
      )
        throw new Error("claude-session-fingerprint-changed");
      this.#assertNativeAliasesConfirmed(id, target.nativeId, target.workspace);
      const source = handover?.source(id);
      if (
        source &&
        (source.target.nativeId !== target.nativeId || source.target.workspace !== target.workspace)
      )
        throw new Error("claude-terminal-handover-unavailable");
      if (source?.reason) throw new Error(source.reason);
      const record = this.#adoptedRecord(
        id,
        existing,
        { ...target, fingerprint: before?.fingerprint ?? existing?.fingerprint ?? null },
        expectedRevision - this.#hostState.read(id).revision,
      );
      // Keep the binding and its reports intact until this send passes admission.
      if (source && handover)
        return { record, terminalAdoption: { bridge: handover, bindingId: source.bindingId } };
      if (worker && before) return await stageUnboundClaudeWorkerSend(record, before);
      this.#save(record, true);
      return { record };
    } catch (error) {
      if (!owned && !this.#runners.has(id)) {
        this.#ownerLocks.get(id)?.();
        this.#ownerLocks.delete(id);
      }
      throw error;
    }
  }

  #prepareTerminalSend(record: ClaudeRecord, adoption: StagedTerminalAdoption, worker: boolean) {
    return prepareClaudeTerminalSend(record, adoption, worker, {
      verifyNoOwner: () => this.#ensureNoExternalOwner(record.nativeId),
      resume: () => this.#transcriptProofs.resume(record.nativeId, record.workspace),
      source: () => this.continuation.terminalHandover?.source(record.id),
      settingsProof: (source, worker) =>
        this.#terminalHandoverSettingsProof(source, undefined, worker),
      installUnbound: (mode) => {
        this.#hostState.update(record.id, (state) =>
          applyUnboundWorkerPermission(state.settings, mode),
        );
        this.#save(record, true);
      },
      prepareBound: (source, settings, bridge) =>
        this.#prepareTerminalAdoption(record, source, bridge.reportOwner, settings, (current) =>
          bridge.finish(current),
        ),
    });
  }

  #adoptedRecord(
    id: string,
    existing: ClaudeRecord | null,
    target: ClaudeAdoptionTarget,
    revision: number,
  ) {
    return claudeAdoptedRecord(id, existing, target, revision, {
      registeredWorkspace: () => canonicalize(this.store.workspacePath(target.workspaceId)),
      home: () => this.#home(),
      nativeTitle: () => this.#nativeMetadata(target.nativeId, target.workspace)?.title,
    });
  }

  async #release(value: Record<string, any>, id: string): Promise<Record<string, unknown>> {
    const allowed = new Set([
      "operation",
      "sessionId",
      "requestId",
      "deviceId",
      "runtimeBootId",
      "expectedRevision",
    ]);
    const requestId = value.requestId;
    if (!supportsClaudeManagedRunner()) throw new Error("platform-unsupported");
    if (
      !validClaudeDeviceId(value.deviceId) ||
      typeof requestId !== "string" ||
      !uuidPattern.test(requestId) ||
      typeof value.runtimeBootId !== "string" ||
      !Number.isSafeInteger(value.expectedRevision) ||
      Number(value.expectedRevision) < 0 ||
      Object.keys(value).some((key) => !allowed.has(key))
    )
      throw new Error("invalid-managed-release");
    const logical = { ...value };
    delete logical.runtimeBootId;
    const receipt = admitControlReceipt(this.dataDir, requestId, stableJson(logical));
    if (receipt.previous) return receipt.previous;

    this.#privateDirectory(false);
    const ownerRelease = this.#ownerLocks.get(id);
    const releaseLock = ownerRelease ? null : this.#tryLock(id);
    if (!ownerRelease && !releaseLock) throw new Error("session-managed-by-another-runtime");
    let releasedOwned = false;
    try {
      const record = this.#load(id);
      if (!record) throw new Error("session-unavailable");
      this.#validate(record);
      if (record.released) throw new Error("session-released");
      const live = await this.#live(id, true);
      if (value.runtimeBootId !== this.bootId) throw new Error("stale-runtime-boot");
      const runner = this.#runners.get(id);
      const cold =
        record.terminalHandover &&
        live.status === "outcome-unknown" &&
        !runner?.hasWorker &&
        !this.#starting.has(id) &&
        claudeReconcileBlockReason(record) !== "claude-owner-check-unavailable";
      if (
        (live.status === "outcome-unknown" && !cold) ||
        claudeReleaseHasPendingInput(this.dataDir, id, this.#hostState.peek(id)?.work)
      )
        throw new Error("control-outcome-unconfirmed");
      if (live.activity === "compacting") return compactingClaudeSend(id, requestId, this.bootId);
      if (Number(value.expectedRevision) !== live.revision)
        throw new Error("stale-Claude-revision");
      if (
        (live.status !== "idle" && !cold) ||
        (record.terminalHandover && !claudeReleaseOwnerAvailable(live.ownershipReason, true))
      )
        throw new Error("session-busy");
      if (record.terminalHandover) {
        const share = this.#ownershipCache.freshObservation();
        const owner = await this.#ownership.check(record.nativeId, runner?.processId, share);
        if (
          owner.kind !== "idle" &&
          !(await this.#ownership.foregroundProcess(
            record.nativeId,
            share,
            runner?.processId,
            record.workspace,
          ))
        )
          throw new Error("claude-owner-busy");
      }
      const evidence = {
        operation: "release",
        workspaceId: record.workspaceId,
        runtimeBootId: this.bootId,
        expectedRevision: value.expectedRevision,
        turnId: null,
        inputFingerprint: null,
        executionMode: "claude-managed",
      };
      const claimed = receipt.claim(id, value.deviceId, evidence);
      if (claimed) return claimed;
      receipt.dispatch();
      this.#automaticReconciliation.remember(id);
      await runner?.shutdown();
      const returning = this.#load(id) ?? record;
      if (
        returning.terminalHandover &&
        !(await retireClaudeManagedReceiptsForHandback(
          this.dataDir,
          returning,
          () => this.sessions.verifiedClaudeControlTarget(returning.nativeId, returning.workspace),
          () => this.#validate(returning),
          requestId,
        ))
      )
        throw new Error("control-outcome-unconfirmed");
      if (cold) returning.snapshot = settledClaudeSnapshot(returning.snapshot, null);
      this.#commitTerminalReturn(returning, "manual");
      releasedOwned = true;
      const result = {
        accepted: true,
        completed: true,
        requestId,
        sessionId: id,
        runtimeBootId: this.bootId,
        controlOutcome: "accepted",
      };
      receipt.finish(result);
      await this.#publishReleasedPermission(id);
      return result;
    } finally {
      if (releaseLock) releaseLock();
      if (ownerRelease && releasedOwned) {
        this.#ownerLocks.delete(id);
        ownerRelease();
      }
    }
  }

  #commitTerminalReturn(record: ClaudeRecord, terminalReturn: "manual" | "terminal") {
    if (record.terminalHandover)
      this.#hostState.retireScheduleDispatchAfterReconcile(record.id, record.completedRequests);
    this.#runners.delete(record.id);
    this.invalidateSchedulePermits(record.id);
    this.#hostState.pause(record.id, "released");
    record.released = true;
    record.terminalReturn = terminalReturn;
    this.#save(record, true);
    this.#ownershipCache.forget(record.id);
    this.#catalogChanged?.();
  }

  /**
   * Permanently deletes a Claude Code session: its transcript, its folder and the per-session
   * files Claude Desktop's own delete removes, then AgentKib's records of it. Refused while a
   * Claude Code process or the terminal bridge has the session, or a Claude Desktop record
   * names it (deleting the transcript would break Desktop's session).
   */
  async #delete(value: Record<string, any>, id: string): Promise<Record<string, unknown>> {
    const requestId = readClaudeRemovalRequest(value, id);
    const receipt = admitControlReceipt(
      this.dataDir,
      requestId,
      claudeCommandFingerprintInput(value),
    );
    if (receipt.previous) return receipt.previous;
    if (value.runtimeBootId !== this.bootId) throw new Error("stale-runtime-boot");
    let workspaceId: string | null = null;
    const outcome = (fields: Record<string, unknown>, request = requestId) => ({
      ...fields,
      requestId: request,
      sessionId: id,
      runtimeBootId: this.bootId,
    });
    const claim = () =>
      receipt.claim(id, value.deviceId, {
        operation: value.operation,
        workspaceId,
        executionMode: "claude-managed",
        runtimeBootId: this.bootId,
        expectedRevision: value.expectedRevision,
        turnId: null,
        ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
      });
    // Refusals keep a receipt as well, so a lost answer replays instead of looking unknown.
    const reject = (reason: string) => {
      const result = outcome({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        error: reason,
        reason,
      });
      const claimed = claim();
      if (claimed) return claimed;
      receipt.finish(result);
      return result;
    };
    const archive = value.operation === "archive";
    if (!archive && !supportsClaudeManagedRunner()) return reject("platform-unsupported");
    this.#privateDirectory(true);
    const held = this.#ownerLocks.get(id);
    const lock = held ? null : this.#tryLock(id, archive);
    if (!held && !lock) return reject("session-managed-by-another-runtime");
    let deleted = false;
    try {
      const record = this.#load(id);
      let nativeId: string;
      let workspace: string;
      try {
        if (record) {
          this.#validate(record);
          ({ nativeId, workspace, workspaceId } = record);
        } else ({ nativeId, workspace, workspaceId } = this.#resolveNative(id));
      } catch (error) {
        return reject(error instanceof Error ? error.message : "session-unavailable");
      }
      if (archive)
        return await this.#missingHistory.archive(record, {
          revision: value.expectedRevision,
          live: () => this.#live(id, true),
          read: () => this.#validatedRecord(id),
          reject,
          commit: (current) => {
            if (this.#protectProjectAgentRecord(current)) return reject("operation-unavailable");
            const claimed = claim();
            if (claimed) return claimed;
            this.#save({ ...current, catalogDismissed: true });
            this.#missingHistory.forget(id);
            this.#catalogChanged?.();
            const result = outcome({
              accepted: true,
              completed: true,
              archived: true,
              controlOutcome: "accepted",
            });
            receipt.finish(result);
            return result;
          },
        });
      const home = this.#home();
      // Only an earlier delete may still be unconfirmed: retrying it is how that outcome resolves.
      const unconfirmed = this.#missingHistory.confirmed(record)
        ? readPendingManagedCommands(this.dataDir, id)
        : readUnknownManagedCommands(this.dataDir, id);
      if (unconfirmed.some((command) => command.evidence?.operation !== "delete"))
        return reject("control-outcome-unconfirmed");
      if ((await this.#installationVersion()) === null) return reject(this.#installationMissing());
      const live = await this.#live(id, true);
      if (live.revision !== value.expectedRevision) return reject("stale-Claude-revision");
      const runner = this.#runners.get(id);
      if (
        this.#starting.has(id) ||
        (runner && (live.status !== "idle" || live.activity === "compacting"))
      )
        return reject("session-busy");
      try {
        await this.#ensureNoExternalOwner(nativeId, runner?.processId ?? null);
      } catch (error) {
        return reject(error instanceof Error ? error.message : "claude-owner-check-unavailable");
      }
      const target = record ?? ({ id, nativeId, home, workspace } as ClaudeRecord);
      if (this.#isSessionBridged(target)) return reject("session-already-bridged");
      let claims: Set<string>;
      try {
        claims = claudeDesktopClaims(claudeDesktopSessionRecords(this.environment));
      } catch {
        return reject("claude-desktop-check-unavailable");
      }
      if (claims.has(nativeId.toLowerCase())) return reject("claude-desktop-session");
      let transcript: string | null;
      try {
        transcript = this.sessions.verifiedClaudeControlTarget(nativeId, workspace);
      } catch (error) {
        // Fresh sessions and earlier deletes can lack a transcript. Other sessions need a
        // renewed absence proof before the user can delete their remaining records.
        if (
          !record?.fresh &&
          unconfirmed.length === 0 &&
          !(record && (await this.#missingHistory.recheck(record)))
        )
          return reject(error instanceof Error ? error.message : "session-unavailable");
        transcript = null;
      }
      const claimed = claim();
      if (claimed) return claimed;
      receipt.dispatch();
      // AgentKib's own worker and its scheduled work end first; nothing writes the session after.
      this.invalidateSchedulePermits(id);
      if (record) this.#hostState.pause(id, "delete-requested");
      await this.#goalEndpoints.get(id)?.close();
      this.#goalEndpoints.delete(id);
      if (runner) {
        await runner.shutdown();
        this.#runners.delete(id);
        this.#goalRunners.delete(id);
      }
      let removal: ReturnType<typeof removeClaudeSessionFiles>;
      try {
        removal = removeClaudeSessionFiles(home, transcript, nativeId);
      } catch {
        removal = { transcriptGone: false, leftBehind: [] };
      }
      if (!removal.transcriptGone) {
        const result = outcome({
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          error: "claude-delete-failed",
          reason: "claude-delete-failed",
        });
        receipt.finish(result);
        return result;
      }
      deleted = true;
      this.#forgetSession(id, nativeId, home);
      const result = outcome({
        accepted: true,
        completed: true,
        deleted: true,
        controlOutcome: "accepted",
      });
      receipt.finish(result);
      for (const earlier of unconfirmed)
        finishManagedCommand(
          this.dataDir,
          earlier.requestId,
          outcome({ accepted: true, completed: true, deleted: true }, earlier.requestId),
        );
      return result;
    } finally {
      if (deleted) {
        this.#ownerLocks.get(id)?.();
        this.#ownerLocks.delete(id);
      }
      lock?.();
      if (deleted)
        try {
          unlinkSync(this.#path(id).replace(/\.json$/, ".lock"));
        } catch {
          // A lock file left behind names no session and is reused by none.
        }
    }
  }

  /** An explicit deletion includes aliases in the same HOME. Retirement only owns its record. */
  #forgetSession(id: string, nativeId: string, aliasHome?: string): void {
    const ids = new Set([id]);
    for (const alias of aliasHome ? this.#listRecords() : [])
      if (alias.nativeId.toLowerCase() === nativeId.toLowerCase() && alias.home === aliasHome)
        ids.add(alias.id);
    for (const sessionId of ids) {
      this.#hostState.forget(sessionId);
      this.#automaticReconciliation.forget(sessionId);
      try {
        unlinkSync(this.#path(sessionId));
        this.#attributionChanged?.({ sessions: [sessionId], nativeIds: [nativeId] });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      this.#ownershipCache.forget(sessionId);
      this.#ownershipCache.invalidateQueue(sessionId);
      this.#catalogUnconfirmed.delete(sessionId);
      this.#idleSince.delete(sessionId);
      this.#observed.delete(sessionId);
      this.#continuationNotices.delete(sessionId);
      this.#continuationNoticeIds.delete(sessionId);
      this.#lastPermission.delete(sessionId);
      this.#turnMetaRevisions.delete(sessionId);
    }
    this.#turnMeta.forget(nativeId);
    const indexed = [...ids, this.store.sessions.id("claude-code", nativeId)];
    if (this.#forgetIndexed) this.#forgetIndexed(indexed);
    else this.store.sessions.forget(indexed);
    this.#catalogChanged?.();
  }

  #targetFingerprint(nativeId: string, workspace: string): string {
    return this.#transcriptProofs.read(nativeId, workspace).fingerprint;
  }

  async #ensureNoExternalOwner(
    nativeId: string,
    ownedPid: number | null = null,
    probe = this.#ownership,
  ): Promise<void> {
    const owner = await probe.check(nativeId, ownedPid, this.#ownershipCache.freshObservation());
    if (owner.kind !== "idle")
      throw new Error(
        owner.kind === "background" ? "claude-background-session-running" : "claude-owner-busy",
      );
  }

  #assertNativeAliasesConfirmed(id: string, nativeId: string, workspace: string): void {
    const home = this.#home();
    for (const alias of this.#listRecords()) {
      if (
        alias.id === id ||
        alias.nativeId !== nativeId ||
        alias.workspace !== workspace ||
        alias.home !== home
      )
        continue;
      const held = this.#ownerLocks.has(alias.id);
      const release = held ? null : this.#tryLock(alias.id);
      if (!release && !held) throw new Error("session-managed-by-another-runtime");
      try {
        const current = this.#recoverStartupCleanup(alias, true);
        if (
          current.nativeId !== nativeId ||
          current.workspace !== workspace ||
          current.home !== home
        )
          continue;
        if (
          current.snapshot.status !== "idle" ||
          claudeHasPendingOwnership(this.dataDir, current.id, true)
        )
          throw new Error("control-outcome-unconfirmed");
      } finally {
        release?.();
      }
    }
  }

  #refreshIdleHistory(
    record: ClaudeRecord,
    persist = true,
    checkInterleaving = false,
  ): ClaudeResumeProof | undefined {
    this.#validate(record);
    if (record.fresh) return;
    const target = this.#nativeTarget(record.id);
    if (target.nativeId !== record.nativeId || target.workspace !== record.workspace)
      throw new Error("unverified-session-identity");
    const proof = this.#transcriptProofs.resume(record.nativeId, record.workspace);
    if (proof.fingerprint !== null) {
      const interleaved =
        checkInterleaving && record.fingerprint && record.fingerprint !== proof.fingerprint;
      record.fingerprint = proof.fingerprint;
      if (persist) this.#save(record);
      if (interleaved) throw new ClaudeUndispatchedError("turn-interleaved");
    }
    return proof;
  }

  async #beforeRunnerStart(id: string): Promise<void> {
    if (this.#shuttingDown) throw new Error("session-unavailable");
    const record = this.#load(id);
    if (!record || record.released) throw new Error("session-unavailable");
    this.#validate(record);
    if (
      claudeOwnershipPending(
        readPendingManagedCommands(this.dataDir, id).filter(
          (command) => command.requestId !== this.#activeHostClaims.get(id),
        ),
      )
    )
      throw new Error("control-outcome-unconfirmed");
    if (this.#isSessionBridged(record)) throw new Error("session-already-bridged");
    const runner = this.#runners.get(id);
    this.#starting.add(id);
    const starting = runner ? this.#streamLive(id, runner.snapshot(), record) : null;
    if (starting) this.#publishConversationEvent?.(id, "state", starting, starting);
    if ((await this.#installationVersion()) === null) throw new Error(this.#installationMissing());
    const owner = claudeLiveOwner(record, runner, true);
    const currentRecord = () => {
      const current = this.#load(id);
      if (
        !current ||
        this.#shuttingDown ||
        current.fresh !== record.fresh ||
        current.registeredWorkspace !== record.registeredWorkspace ||
        !sameClaudeLiveOwner(
          owner,
          claudeLiveOwner(current, this.#runners.get(id), this.#starting.has(id)),
        )
      )
        throw new ClaudeUndispatchedError("session-unavailable");
      if (this.#isSessionBridged(current))
        throw new ClaudeUndispatchedError("session-already-bridged");
      return current;
    };
    await this.#ensureNoExternalOwner(record.nativeId);
    await verifyClaudeResumeBeforeStart(
      () => this.#refreshIdleHistory(currentRecord()),
      () => this.#ensureNoExternalOwner(record.nativeId),
    );
    this.#validate(currentRecord());
    this.#assertNativeAliasesConfirmed(id, record.nativeId, record.workspace);
    this.#ownershipCache.set(id, { at: Date.now(), reason: null });
    this.#continuationNotices.delete(id);
    this.#continuationNoticeIds.delete(id);
    this.#idleSince.delete(id);
    if (this.continuation.isSessionObserved?.(id)) this.#observed.add(id);
  }

  #isSessionBridged(record: ClaudeRecord, ignoreManagedReceipts = false): boolean {
    if (!this.continuation.isSessionBridged) return false;
    const aliases = new Set([
      record.id,
      this.store.sessions.id("claude-code", record.nativeId),
      ...this.#listRecords()
        .filter(
          (other) =>
            other.nativeId === record.nativeId &&
            other.home === record.home &&
            other.workspace === record.workspace,
        )
        .map((other) => other.id),
    ]);
    return [...aliases].some((id) =>
      this.continuation.isSessionBridged!(id, ignoreManagedReceipts && id === record.id),
    );
  }

  /** Called synchronously when a session subscription is installed. */
  observeSession(id: string): void {
    if (this.#runners.has(id) || this.#sessionQueues.has(id) || this.#starting.has(id))
      this.#observed.add(id);
  }

  *runningSessionIds(): Iterable<string> {
    for (const [id, runner] of this.#runners)
      if (runner.hasWorker && !runner.isRetiring && runner.state.status === "running") yield id;
  }

  async #stopForExternalOwner(
    id: string,
    runner: ClaudeManagedRunnerProcess,
    publish = true,
  ): Promise<void> {
    const snapshot = runner.snapshot();
    try {
      await runner.shutdown();
    } catch {
      this.#ownershipCache.set(id, {
        at: Date.now(),
        reason: "control-outcome-unconfirmed",
      });
      throw new Error("control-outcome-unconfirmed");
    }
    if (runner.hasWorker) throw new Error("control-outcome-unconfirmed");
    this.#goalRunners.delete(id);
    await this.#goalEndpoints.get(id)?.close();
    this.#goalEndpoints.delete(id);
    if (snapshot.turnId)
      this.#hostState.complete(id, snapshot.turnId, {
        success: false,
        usage: null,
        cancelled: true,
      });
    this.#hostState.pause(id, "owner-opened-elsewhere");
    this.invalidateSchedulePermits(id);
    const current = this.#load(id);
    if (!current) return;
    current.snapshot = {
      ...snapshot,
      status: "idle",
      turnId: null,
      sendEnabled: true,
      stopEnabled: false,
      approvals: [],
      questions: [],
      activity: null,
      reason: null,
      ...(snapshot.turnId && snapshot.status !== "idle" ? { lastOutcome: "cancelled" } : {}),
    };
    this.#save(current);
    this.#ownershipCache.set(id, { at: Date.now(), reason: "owner-opened-elsewhere" });
    this.#continuationNotices.set(id, "owner-opened-elsewhere");
    this.#runners.delete(id);
    if (publish) {
      const live = await this.#live(id, false);
      this.#publishConversationEvent?.(id, "state", live, live);
    }
  }

  #protectProjectAgentRecord({ id, nativeId }: ClaudeRecord) {
    const indexed = this.store.sessions.id("claude-code", nativeId);
    const member = this.continuation.isProjectAgentMember;
    return member?.(id) || (indexed !== id && member?.(indexed));
  }

  #missingHistoryBlocked(record: ClaudeRecord) {
    const { id, nativeId } = record;
    const indexed = this.store.sessions.id("claude-code", nativeId);
    return (
      this.#shuttingDown ||
      this.#protectProjectAgentRecord(record) ||
      this.#isSessionBridged(record, true) ||
      [...(this.continuation.terminalHandover?.inflightInputSessions?.() ?? [])].some(
        (input) => input === id || input === indexed,
      ) ||
      this.continuation.quitContinuationPending?.(id) === true ||
      hasClaudeMissingHistoryWork(record, this.#hostState.peek(id), this.dataDir, indexed)
    );
  }

  #catalogMaintenanceLock(id: string) {
    if (this.#shuttingDown) return null;
    return this.#ownerLocks.has(id) ? undefined : this.#tryLock(id, true);
  }

  #retireMissingHistory({ id }: ClaudeRecord) {
    return this.#serializeSession(id, () =>
      this.#missingHistory.retire({
        lock: () => this.#catalogMaintenanceLock(id),
        read: () => this.#validatedRecord(id),
        blocked: (record) =>
          this.#runners.get(id)?.hasWorker === true ||
          this.#runners.get(id)?.isRetiring === true ||
          this.#starting.has(id) ||
          this.#activeHostClaims.has(id) ||
          this.#missingHistoryBlocked(record),
        verifyNoOwner: (nativeId) => this.#ensureNoExternalOwner(nativeId),
        forget: ({ nativeId }) => this.#forgetSession(id, nativeId),
      }),
    );
  }

  async #maintain(): Promise<void> {
    void this.#missingHistory
      .sweep((record) => this.#retireMissingHistory(record))
      .catch(() => undefined);
    const external = this.continuation.isCatalogObserved?.()
      ? this.refreshExternalTurns()
      : undefined;
    // One read-only observation per tick serves every live worker, so the patrol cost does not
    // grow with the number of sessions. Each worker is still evaluated with its own process.
    const share = this.#ownershipCache.freshObservation();
    const runners = [...this.#runners];
    const workers = new Map(runners.map(([id, runner]) => [id, runner.processId] as const));
    await Promise.allSettled([
      external,
      ...[...this.#ownershipCache.entries()]
        .filter(([id, { reason }]) => reason === "claude-owner-busy" && !this.#runners.has(id))
        .map(([id]) =>
          this.#serializeSession(id, () =>
            this.#requestLocked(
              "live",
              async () => {
                const record = this.#load(id);
                if (record?.terminalHandover && !record.released)
                  await this.#returnToForeground(record, undefined, share);
              },
              id,
            ),
          ),
        ),
      ...runners.map(async ([id, runner]) => {
        if (this.#shuttingDown || runner.isRetiring) return;
        await this.#serializeSession(id, async () => {
          if (this.#shuttingDown || this.#runners.get(id) !== runner || !runner.hasWorker) return;
          const record = this.#load(id);
          if (!record || record.released) return;
          const observed = this.continuation.isSessionObserved?.(id) === true;
          if (observed) this.#observed.add(id);
          // A worker started during this tick waits for the next one: the shared observation
          // may predate it and still show its predecessor writing the same session.
          if (runner.processId !== workers.get(id)) return;
          let owner;
          try {
            owner = await this.#ownership.check(record.nativeId, runner.processId, share);
          } catch {
            // An unreadable ownership source is never treated as evidence of freedom.
            this.#ownershipCache.set(id, {
              at: Date.now(),
              reason: "claude-owner-check-unavailable",
            });
            return;
          }
          if (this.#shuttingDown || this.#runners.get(id) !== runner) return;
          const snapshot = runner.snapshot();
          if (owner.kind !== "idle") {
            if (
              owner.kind === "interactive" &&
              record.terminalHandover &&
              (await this.#returnToForeground(record, undefined, share).catch(() => false))
            )
              return;
            if (runner.hasWorker) await this.#stopForExternalOwner(id, runner);
            return;
          }
          this.#ownershipCache.set(id, { at: Date.now(), reason: null });
          if (
            snapshot.status !== "idle" ||
            snapshot.activity ||
            snapshot.approvals.length ||
            snapshot.questions.length ||
            // Background work is the session still working, with nobody watching it or not.
            snapshot.backgroundTasks.length
          ) {
            this.#idleSince.delete(id);
            return;
          }
          const since = this.#idleSince.get(id) ?? Date.now();
          this.#idleSince.set(id, since);
          const left = this.#observed.has(id) && !observed;
          // After a rejected login or key the next send must start a worker that reads it again.
          const requested = runner.retireRequested;
          if (!left && !requested && Date.now() - since < this.#idleTimeoutMs) return;
          const retirement = runner.retireIfInactive();
          if (retirement && (await retirement)) {
            this.#idleSince.delete(id);
            if (!requested && observed && this.continuation.isSessionObserved?.(id) === true) {
              this.#continuationNotices.set(id, "background-ended");
              this.#continuationNoticeIds.set(id, randomUUID());
            } else {
              this.#continuationNotices.delete(id);
              this.#continuationNoticeIds.delete(id);
            }
            const live = await this.#live(id, false);
            this.#publishConversationEvent?.(id, "state", live, live);
          }
        });
      }),
    ]);
  }

  // Compatibility: Accept manual reconciliation for older clients.
  async #reconcile(value: Record<string, unknown>, id: string): Promise<Record<string, unknown>> {
    const { requestId, deviceId, end, expectedRevision } = readClaudeReconcileRequest(
      value,
      this.bootId,
    );
    if (end && !supportsClaudeManagedRunner()) throw new Error("platform-unsupported");
    const receipt = admitControlReceipt(this.dataDir, requestId, stableJson(value));
    if (receipt.previous) return receipt.previous;
    const record = this.#load(id);
    if (!record || record.released) throw new Error("session-unavailable");
    if (!supportsClaudeReconcile(record)) throw new Error("platform-unsupported");
    try {
      this.#validate(record);
    } catch {
      throw new Error("session-unavailable");
    }
    const release = this.#runners.has(id) ? this.#ownerLocks.get(id) : undefined;
    const read = () => this.#live(id, true);
    const before = end ? await read() : undefined;
    if (before && (before.revision !== expectedRevision || before.status !== "outcome-unknown"))
      throw new Error("stale-Claude-revision");
    const runner = end ? this.#runners.get(id) : undefined;
    if (end && (!release || !runner?.canEndOwnedProcess))
      throw new Error("claude-owner-check-unavailable");
    const phase = this.#reconciliation.observe(id, this.#publishConversationEvent, {
      load: () => this.#load(id),
      save: (current) => this.#save(current),
    });
    try {
      return await runClaudeReconcile(
        receipt,
        {
          requestId,
          sessionId: id,
          deviceId,
          workspaceId: record.workspaceId,
          runtimeBootId: this.bootId,
          expectedRevision,
        },
        read,
        async (live) => {
          if (runner) {
            if (live.revision !== expectedRevision || this.#runners.get(id) !== runner)
              return false;
            receipt.dispatch();
            try {
              await runner.shutdown();
            } catch {
              throw new Error("claude-owner-check-unavailable");
            }
            this.#runners.delete(id);
            const current = this.#load(id);
            if (!current) return false;
            if (claudeReconcileBlockReason(current) === "claude-owner-check-unavailable") {
              current.snapshot.reason = null;
              this.#save(current);
            }
          }
          return this.#recoverHandoverCompletion(id, requestId);
        },
        () =>
          scheduleRequiresReconcile(this.#observedHostState(id)) ||
          hasOtherPendingClaudeReceipts(this.dataDir, id, requestId) ||
          hasPendingClaudeSteeringRecovery(this.dataDir, this.#load(id)),
        phase.started,
        (live, failure, recovered) => {
          if (!failure) this.#automaticReconciliation.forget(id);
          phase.settled(live, failure, recovered);
        },
      );
    } finally {
      this.#reconciliation.finish(id);
      if (release && !this.#runners.has(id) && this.#ownerLocks.get(id) === release) {
        this.#ownerLocks.delete(id);
        release();
      }
      phase.publishSettled();
    }
  }

  #tryLock(id: string, readOrReconcile = false): (() => void) | null {
    if (!supportsClaudeManagedRunner() && !(readOrReconcile && process.platform === "win32"))
      return null;
    this.#privateDirectory(false);
    const file = this.#path(id).replace(/\.json$/, ".lock");
    try {
      return acquirePortableFileLease(file);
    } catch (error) {
      if (error instanceof Error && error.message === "session-managed-by-another-runtime")
        return null;
      throw error;
    }
  }

  #setCatalogUnconfirmed(id: string, value: boolean): void {
    const previous = this.#catalogUnconfirmed.has(id);
    if (value) this.#catalogUnconfirmed.add(id);
    else this.#catalogUnconfirmed.delete(id);
    if (previous !== value) this.#catalogChanged?.();
  }

  /**
   * Whether managed sessions may keep background tasks: the person's preference, and whether this
   * computer's Claude Code can (macOS, where the worker's whole process tree ends with it, and a
   * CLI that reports when the turn of a message starts). A change applies from the next worker.
   */
  async backgroundTasksStatus(): Promise<{
    enabled: boolean;
    available: boolean;
    reason: "platform-unsupported" | "claude-cli-unavailable" | "claude-cli-too-old" | null;
    minimumVersion: string;
    cliVersion: string | null;
  }> {
    const enabled = this.continuation.backgroundTasks?.() === true;
    const status = { enabled, minimumVersion: CLAUDE_BACKGROUND_TASKS_MINIMUM };
    if (process.platform !== "darwin" || !supportsClaudeManagedRunner())
      return { ...status, available: false, reason: "platform-unsupported", cliVersion: null };
    const version = await this.#installationVersion();
    if (!version) {
      const old = this.#installationMissing() === "claude-cli-too-old";
      const found = this.#version?.installation.version;
      return {
        ...status,
        available: false,
        reason: old ? "claude-cli-too-old" : "claude-cli-unavailable",
        cliVersion: old && found ? found.replace(/ \(Claude Code\)$/, "") : null,
      };
    }
    const cliVersion = version.replace(/ \(Claude Code\)$/, "");
    if (!supportsClaudeVersion(version, CLAUDE_BACKGROUND_TASKS_MINIMUM))
      return { ...status, available: false, reason: "claude-cli-too-old", cliVersion };
    return { ...status, available: true, reason: null, cliVersion };
  }

  /** Read only the resident worker that provided the caller's live turn. */
  workerQueueAdmission(id: string) {
    return claudeWorkerQueueAdmission(this.#hostState.peek(id));
  }

  workerObservation(id: string, turnId: unknown) {
    const runner = this.#runners.get(id);
    return runner?.hasWorker && runner.state.turnId === turnId
      ? runner.state.workerObservation()
      : {};
  }

  /** Catalog presentation never probes processes or starts a runner. */
  catalogContinuation(
    id: string,
    persisted?: Record<string, unknown>,
    unconfirmed = this.#catalogUnconfirmed.has(id),
    missingHistory = false,
  ): Record<string, unknown> | undefined {
    const runner = this.#runners.get(id);
    const runnerStatus =
      unconfirmed && !runner?.hasWorker
        ? "outcome-unknown"
        : (runner?.status ?? (persisted && coldClaudeStatus(persisted)));
    if (missingHistory)
      return { status: "outcome-unknown", executionLocation: null, reason: CLAUDE_HISTORY_MISSING };
    const status = runnerStatus === "waiting-approval" ? "awaiting-approval" : runnerStatus;
    // A cached external owner cannot turn an unresolved outcome into a fork choice.
    if (status === "outcome-unknown")
      return {
        status,
        executionLocation: runner?.hasWorker ? "agentkib" : null,
        ownershipReason: null,
        reason: "control-outcome-unconfirmed",
      };
    if (runner?.isRetiring)
      return {
        status: status ?? "idle",
        executionLocation: "agentkib",
        ownershipReason: null,
        reason: "session-retiring",
      };
    const ownership = this.#ownershipCache.get(id);
    const reason = ownership && Date.now() - ownership.at < 5000 ? ownership.reason : null;
    if (runner?.hasWorker || this.#starting.has(id))
      return {
        status: this.#starting.has(id) ? "starting" : (status ?? "idle"),
        executionLocation: "agentkib",
        ownershipReason: reason,
        ...(runner?.backgroundTaskCount ? { backgroundTasks: runner.backgroundTaskCount } : {}),
      };
    if (reason)
      return {
        status: "idle",
        executionLocation: [
          "claude-owner-busy",
          "claude-background-session-running",
          "owner-opened-elsewhere",
        ].includes(reason)
          ? "external"
          : null,
        ownershipReason: reason,
        reason,
      };
    if (!supportsClaudeManagedRunner())
      return { status: "unsupported", executionLocation: null, reason: "platform-unsupported" };
    if (this.#version && this.#version.value === null)
      return {
        status: "unsupported",
        executionLocation: null,
        reason: this.#installationMissing(),
      };
    return undefined;
  }

  #nativeMetadata(nativeId: string, workspace: string, share?: ClaudeControlMetadataShare) {
    try {
      return this.sessions.verifiedClaudeControlMetadata(nativeId, workspace, share);
    } catch {
      // Display-only fallback: unavailable or mismatched native history must never lend a
      // title/activity time to this record. Control retains its separate mandatory proof.
      return undefined;
    }
  }

  catalogScopes(sessionId: string, includeNativeAliases: boolean) {
    return this.catalog(sessionId, includeNativeAliases, "scope");
  }
  catalog(
    sessionId?: string,
    includeNativeAliases = true,
    facts?: ClaudeCatalogFacts | "scope",
    selection?: ClaudeCatalogSelection,
  ) {
    const direct =
      sessionId && !includeNativeAliases
        ? sessionIdPattern.test(sessionId) && this.#load(sessionId)
        : undefined;
    const records = direct === undefined ? this.#listRecords() : direct ? [direct] : [];
    const metadataShare: ClaudeControlMetadataShare = {};
    const indexedId = (nativeId: string) => this.store.sessions.id("claude-code", nativeId);
    return records.flatMap<Record<string, unknown>>((record) => {
      const identity = claudeCatalogIdentity(
        record,
        indexedId(record.nativeId),
        sessionId,
        selection,
      );
      if (!identity) return [];
      try {
        this.#validate(record);
        if (record.released && record.adopted) return [];
        if (facts === "scope") return [{ ...identity, agent: "claude-code" }];
        const native = record.fresh
          ? undefined
          : this.#nativeMetadata(record.nativeId, record.workspace, metadataShare);
        if (record.catalogDismissed && !native) {
          selection?.hiddenAliases.add(identity.indexedSessionId);
          selection?.hiddenAliases.add(identity.id);
          return [];
        }
        if (record.catalogDismissed)
          this.#missingHistory.reveal(record.id, (run) => this.#serializeSession(record.id, run), {
            lock: () => this.#catalogMaintenanceLock(record.id),
            read: () => this.#validatedRecord(record.id),
            present: ({ nativeId, workspace }) => !!this.#nativeMetadata(nativeId, workspace),
            save: (current) => this.#save(current),
          });
        this.#missingHistory.observe(record, native !== undefined);
        const title = claudeCatalogRecordTitle(
          record,
          native?.title ?? undefined,
          (id) => this.#nativeMetadata(id, record.workspace, metadataShare)?.title ?? undefined,
        );
        const forkSourceId = claudeCatalogForkSourceId(record, records, indexedId);
        const host = this.#hostState.peek(record.id);
        const commands = facts?.commands.get(record.id) ?? [];
        const unconfirmed = claudeOwnershipPending(commands);
        if (!record.released && (commands.length || record.snapshot.status === "outcome-unknown"))
          this.#automaticReconciliation.remember(record.id);
        if (!record.released) facts?.owners.add(record.id);
        return [
          {
            ...identity,
            agent: "claude-code",
            title: host?.localTitle ?? host?.title ?? title,
            origin: "interactive",
            created_at: record.createdAt,
            updated_at: native?.updated_at ?? record.createdAt,
            forked_from_session_id: forkSourceId,
            spawned_by_session_id: null,
            message_count: null,
            git_branch: null,
            archived: false,
            sidechain: false,
            availability: "readable",
            executionMode: "claude-managed",
            continuation: this.catalogContinuation(
              record.id,
              record.snapshot,
              unconfirmed,
              this.#missingHistory.confirmed(record),
            ),
            sourceSessionId: record.nativeId,
          },
        ];
      } catch {
        if (facts !== "scope") facts?.owners.delete(record.id);
        return [];
      }
    });
  }

  projectAgentToolsReady(id: string): boolean | null {
    return this.#runners.get(id)?.hasWorker && !this.#leadToolKeys.has(id) ? false : null;
  }

  async projectAgentControlRefusal(id: string) {
    if (this.#starting.has(id)) return "session-busy";
    // A changing or inaccessible source leaves the original fence in place.
    if (this.automaticReconciliationNeeded(id))
      await this.#serializeSession(id, () =>
        this.#requestLocked("live", () => undefined, id),
      ).catch(() => undefined);
    return this.#projectAgentControlRefusal(id);
  }

  #projectAgentControlRefusal(id: string, includeInput = false) {
    if (this.#starting.has(id)) return "session-busy";
    const record = this.#load(id);
    if (this.#missingHistory.confirmed(record)) return CLAUDE_HISTORY_MISSING;
    if (
      claudeHasPendingOwnership(this.dataDir, id, includeInput) ||
      claudeReconcileBlockReason(record) === "claude-owner-check-unavailable" ||
      (record && claudeStartupWriterUnconfirmed(this.dataDir, record))
    )
      return "control-outcome-unconfirmed";
  }

  async idleSendRefusal(id: string, observation: ClaudeIdleSendObservation = {}) {
    const worker = observation.worker !== false;
    if (worker) {
      const control = this.#projectAgentControlRefusal(id, true);
      if (control) return control;
    }
    const target = observation.target ?? this.sessions.verifiedClaudeReadSource(id);
    if (target.directoryMissing) return "session-directory-missing";
    if (!supportsClaudeManagedRunner()) return "platform-unsupported";
    const version =
      observation.version === undefined ? await this.#installationVersion() : observation.version;
    if (!version) return this.#installationMissing();
    const reason = await this.#ownershipCache.reason(
      this.#ownership,
      id,
      target.nativeId,
      null,
      worker ? 3000 : (this.continuation.maintenanceIntervalMs ?? 3000),
      observation.freshOwnership,
    );
    if (reason || !worker) return reason;
    if (this.store.sessions.get(id)?.availability !== "readable" && !this.#load(id))
      return "session-unavailable";
    return (
      idleClaudeBindingRefusal(target, this.continuation.terminalHandover?.source(id)) ??
      automaticClaudeHandoverRefusal(this.dataDir, this.#load(id)) ??
      null
    );
  }

  automaticReconciliationNeeded(
    id: string,
    record = this.#load(id),
    observed?: ClaudeRecoveryObservation,
  ): boolean {
    // A live writer settles its own input. Its non-idle record is not abandoned evidence.
    const runner = this.#runners.get(id);
    if (this.#starting.has(id)) return false;
    if (record && claudeOwnedWriterUnconfirmed(record))
      return canObserveClaudeWriterCleanup(record, runner);
    if (runner?.hasWorker) return false;
    return (
      this.#hasColdRecovery(id, record, observed) ||
      (supportsClaudeManagedRunner() &&
        (this.continuation.terminalHandover?.hasInflightInput?.(id) ||
          hasClaudeOwnershipRecoveryReceipts(this.dataDir, id, observed?.commands)))
    );
  }

  #hasColdRecovery(id: string, record = this.#load(id), observed?: ClaudeRecoveryObservation) {
    return claudeHasColdRecovery(
      this.dataDir,
      record,
      this.bootId,
      () => this.#hostState.unknownScheduleRequestIds(id, observed?.host).size > 0,
      observed?.commands,
    );
  }

  #canProvePreviousWriterExited(id: string) {
    const runner = this.#runners.get(id);
    return (
      supportsClaudeManagedRunner() &&
      this.#ownerLocks.has(id) &&
      !this.#shuttingDown &&
      !this.#starting.has(id) &&
      !runner?.hasWorker &&
      !runner?.isRetiring &&
      !runner?.cleanupError
    );
  }

  async #recoverOwnershipReceipts(
    id: string,
    finalize: boolean,
    claim?: ClaudeTerminalResumeClaim,
  ) {
    if (!this.#canProvePreviousWriterExited(id)) return;
    if (
      await recoverClaudeLeaseReceipts(this.dataDir, id, finalize, {
        record: () => this.#load(id),
        terminal: this.continuation.terminalHandover,
        validate: (record, terminal) => {
          if (record) this.#validate(record);
          if (terminal)
            this.validateNativeBridgeTarget(terminal.target, true, terminal.bindingId, true);
        },
        verifyNoOwner: (nativeId) => this.#ensureNoExternalOwner(nativeId),
        verifyReleasedOwner: (record) =>
          verifyCommittedClaudeRelease(this.#ownership, record, claim),
      })
    ) {
      this.#ownershipCache.forget(id);
      this.#catalogChanged?.();
      this.#publishConversationEvent?.(id, "invalidate", { domains: ["receipts", "ownership"] });
    }
  }

  /** Assignment can be the first read since startup. Recover facts without starting a runner. */
  async #recoverHandoverCompletion(
    id: string,
    reconcileId?: string,
    holdUnproven = false,
    forWrite = false,
  ): Promise<boolean> {
    let record = this.#load(id);
    const steeringOnly = process.platform === "win32";
    if (!record || !supportsClaudeReconcile(record)) return false;
    record = this.#recoverStartupCleanup(record);
    if (claudeStartupWriterUnconfirmed(this.dataDir, record)) return false;
    if (claudeOwnedWriterUnconfirmed(record)) return this.#recoverWriterCleanup(record);
    const runner = this.#runners.get(id);
    const pendingLease = !steeringOnly && hasClaudeLeaseReceipts(this.dataDir, id);
    const pendingSchedule = () => this.#hostState.peek(id);
    const busy = (schedule = pendingSchedule()) =>
      this.#shuttingDown ||
      !this.#ownerLocks.has(id) ||
      this.#starting.has(id) ||
      runner?.hasWorker ||
      runner?.isRetiring ||
      runner?.cleanupError ||
      this.#activeHostClaims.has(id) ||
      (!pendingLease && this.#isSessionBridged(record, true)) ||
      (schedule?.bootId === this.bootId &&
        schedule.work.some((item) => item.status === "claimed" || item.status === "dispatched"));
    const preparedScheduleIds = steeringOnly
      ? undefined
      : this.#hostState.unknownScheduleRequestIds(id);
    if (
      busy() ||
      (!reconcileId &&
        !preparedScheduleIds?.size &&
        !claudeHasColdRecovery(this.dataDir, record, this.bootId))
    )
      return false;
    this.#validate(record);
    let delivered: ReadonlySet<string> | undefined;
    let incompleteDelivery = false;
    const settled = await reconcileColdClaudeSession(record, {
      dataDir: this.dataDir,
      reconcileId,
      steeringOnly,
      holdUnproven,
      forWrite,
      runtimeBootId: this.bootId,
      preparedScheduleIds,
      observeDelivery: (ids, incomplete) => {
        delivered = ids;
        incompleteDelivery = incomplete;
      },
      current: () =>
        !busy() &&
        this.#runners.get(id) === runner &&
        JSON.stringify(this.#load(id)) === JSON.stringify(record),
      transcript: () =>
        this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace),
      onFailedTurn: (turnId, limit) =>
        this.#hostState.complete(id, turnId, claudeRecoveredFailure(limit)),
      verifyNoOwner: () =>
        steeringOnly
          ? ensureNoWindowsClaudeRecoveryOwner(this.environment, record.nativeId)
          : pendingLease
            ? verifyPreviousManagedWriterExited(this.#ownership, record)
            : this.#ensureNoExternalOwner(record.nativeId),
    });
    if (!settled) return false;
    delete record.reconcileFailure;
    this.#save(record);
    // Preflight may resolve receipt evidence. Queue settlement changes the live revision and
    // belongs to the independent read or the caller's own release transaction.
    if (!forWrite && !steeringOnly && (reconcileId || preparedScheduleIds?.size))
      this.#hostState.retireScheduleDispatchAfterReconcile(
        id,
        record.completedRequests,
        delivered,
        holdUnproven || incompleteDelivery,
      );
    if (runner) {
      this.#runners.delete(id);
      if (!reconcileId) {
        this.#ownerLocks.get(id)?.();
        this.#ownerLocks.delete(id);
      }
    }
    if (!steeringOnly) this.#catalogUnconfirmed.delete(id);
    this.#ownershipCache.forget(id);
    this.#catalogChanged?.();
    this.#publishConversationEvent?.(id, "invalidate", { domains: ["receipts", "ownership"] });
    return reconcileId !== undefined || !this.automaticReconciliationNeeded(id);
  }

  async #recoverWriterCleanup(record: ClaudeRecord): Promise<boolean> {
    const { id, nativeId } = record;
    const runner = this.#runners.get(id);
    const lease = this.#ownerLocks.get(id);
    const blocked = (current: ClaudeRecord) =>
      this.#shuttingDown ||
      !lease ||
      this.#ownerLocks.get(id) !== lease ||
      this.#runners.get(id) !== runner ||
      this.#starting.has(id) ||
      this.#activeHostClaims.has(id) ||
      this.#isSessionBridged(current, true) ||
      this.#hostState.unknownScheduleRequestIds(id).size > 0 ||
      this.#hostState
        .peek(id)
        ?.work.some(({ status }) => status === "claimed" || status === "dispatched") ||
      readPendingManagedCommands(this.dataDir, id).length > 0 ||
      (Array.isArray(current.snapshot.pendingSteeringIds) &&
        current.snapshot.pendingSteeringIds.length > 0);
    this.#validate(record);
    const settled = await recoverClaudeWriterCleanup(record, runner, {
      read: () => this.#load(id),
      save: (current) => this.#save(current),
      stillAllowed: (current) => !blocked(current),
      verifyNoOwner: async () => {
        this.#assertNativeAliasesConfirmed(id, nativeId, record.workspace);
        await this.#ensureNoExternalOwner(nativeId);
        this.#assertNativeAliasesConfirmed(id, nativeId, record.workspace);
      },
    });
    if (!settled) return false;
    this.#goalRunners.delete(id);
    this.#runners.delete(id);
    runner?.dropExitedWorker();
    if (runner && lease) {
      this.#ownerLocks.delete(id);
      lease();
    }
    this.#ownershipCache.forget(id);
    this.#catalogChanged?.();
    this.#publishConversationEvent?.(id, "invalidate", { domains: ["receipts", "ownership"] });
    return true;
  }

  hasManagedSession(id: string): boolean {
    return sessionIdPattern.test(id) && this.#load(id) !== null;
  }

  savedScope(id: string) {
    return sessionIdPattern.test(id) ? claudeRecordScope(this.#load(id)) : null;
  }

  async hasRunningNativeTerminal(id: string, shareObservation = false): Promise<boolean> {
    try {
      if (this.managedWorkspace(id)) return false;
      const target = this.sessions.verifiedClaudeReadSource(id);
      if (target.directoryMissing || this.#desktopClaimed(target.nativeId) !== false) return false;
      const observation = shareObservation
        ? this.#ownershipCache.observation(3_000)
        : this.#ownershipCache.freshObservation();
      const owner = await this.#ownership.check(target.nativeId, null, observation);
      const terminal =
        owner.kind === "interactive" &&
        (owner.source === "ps" ||
          !!(await this.#ownership.foregroundProcess(target.nativeId, observation)));
      return terminal && !this.managedWorkspace(id);
    } catch {
      return false;
    }
  }

  /**
   * Queues a lead's report from its lanes; it is sent as a turn of its own once the session is
   * idle, after the person's own queued messages (`ClaudeHostStateStore.addReport`).
   */
  /** Returns whether it joined a report still waiting, so that no new turn is needed. */
  queueReport(id: string, deviceId: string, text: string, reportId?: string): boolean {
    const record = sessionIdPattern.test(id) ? this.#load(id) : null;
    if (!record || this.#missingHistory.confirmed(record))
      throw new LeadReportNotDispatched("session-unavailable");
    return this.#hostState.addReport(id, deviceId, text, reportId);
  }

  /** Reports waiting to start a turn of this session, or starting it now (read only). */
  queuedReports(id: string): number {
    return (
      this.#hostState
        .peek(id)
        ?.work.filter(
          (work) =>
            work.kind === "report" && ["pending", "claimed", "dispatched"].includes(work.status),
        ).length ?? 0
    );
  }

  renameLocalTitle(value: Record<string, unknown>, scope: ClaudeLocalTitleScope) {
    const result = this.#hostState.renameLocalTitle(value, scope);
    if (result.changed) this.#catalogChanged?.();
    return result;
  }

  projectLocalTitles(rows: unknown[]) {
    return this.#hostState.projectLocalTitles(rows);
  }

  /** The workspace a managed session belongs to, also before its first turn is indexed. */
  managedWorkspace(id: string): string | null {
    if (!sessionIdPattern.test(id)) return null;
    const record = this.#load(id);
    return record && !record.released ? record.workspaceId : null;
  }
  recordPersonStop = (id: string) =>
    preserveWorkerOutcome(() => this.managedWorkspace(id) && this.#hostState.stopUserSchedule(id));

  readStateTarget(id: string): ReadStateTarget | null {
    if (!sessionIdPattern.test(id)) return null;
    const record = this.#load(id);
    if (!record || (record.released && record.adopted)) return null;
    this.#validate(record);
    let transcript: string | null = null;
    try {
      transcript = this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace);
    } catch {
      /* A fresh turn may not have a transcript yet. */
    }
    return {
      provider: "claude-code",
      home: record.home,
      nativeId: record.nativeId,
      workspace: record.workspace,
      transcript,
    };
  }

  /**
   * Native IDs this catalog lists. They run with `--print`, so Claude Code records them as
   * `sdk-cli`; the index keeps them as conversations instead of hiding them like other SDK runs.
   * A returned terminal session may still have an SDK tail even though it is interactive.
   */
  managedNativeIds(): Set<string> {
    return new Set(
      this.#listRecords()
        .filter((record) => !record.released || !record.adopted || record.terminalHandover)
        .map((record) => record.nativeId.toLowerCase()),
    );
  }

  #directory(): string {
    return path.join(this.dataDir, "claude-managed");
  }

  #path(id: string): string {
    if (!sessionIdPattern.test(id)) throw new Error("invalid-session");
    return path.join(this.#directory(), `${id}.json`);
  }

  /** The CLI writes the session files here, so an unusable CLAUDE_CONFIG_DIR fails closed. */
  #home(): string {
    const config = resolveClaudeConfig(this.environment, this.environment.HOME ?? homedir());
    assertClaudeConfigWritable(config);
    const configured = config.dir;
    if (lstatSync(configured, { throwIfNoEntry: false })) return canonicalize(configured);
    const parent = path.dirname(configured);
    return path.join(canonicalize(parent), path.basename(configured));
  }

  #privateDirectory(create: boolean): void {
    verifyClaudeRecordDirectory(this.#directory(), create);
  }

  #load(id: string): ClaudeRecord | null {
    return readClaudeRecord(this.#path(id), id);
  }

  #save(record: ClaudeRecord, attributionChanged = false): void {
    if (record.released) delete record.reconcileFailure;
    if (!claudeOwnedWriterUnconfirmed(record)) delete record.writerCleanup;
    this.#privateDirectory(true);
    writeClaudeRecord(
      this.#path(record.id),
      record,
      attributionChanged ? this.#attributionChanged : undefined,
    );
    if (
      hasUnconfirmedClaudeSnapshot(record) &&
      (!claudeOwnedWriterUnconfirmed(record) ||
        canObserveClaudeWriterCleanup(record, this.#runners.get(record.id)))
    )
      this.#automaticReconciliation.remember(record.id);
    if (attributionChanged) this.#ownershipCache.invalidateQueue(record.id);
  }

  #listRecords(): ClaudeRecord[] {
    return listClaudeRecords(this.#directory());
  }

  #validatedRecord(id: string): ClaudeRecord | null {
    const record = this.#load(id);
    if (record) this.#validate(record);
    return record;
  }

  #validate(record: ClaudeRecord): void {
    validateClaudeRecordLocation(record, this.store.workspacePath(record.workspaceId), () =>
      this.#home(),
    );
  }

  #installationVersion(): Promise<string | null> {
    return this.#installation.read(this.commands, this.environment);
  }
  get #version() {
    return this.#installation.current;
  }
  workerCliUnavailableSample() {
    return this.#installation.unavailableSample;
  }
  recheckWorkerInstallation() {
    return this.#installation.recheck(this.commands, this.environment);
  }

  /** The Claude Code CLI managed sessions run, or why there is none. */
  async #installationExecutable(): Promise<string> {
    if ((await this.#installationVersion()) === null) throw new Error(this.#installationMissing());
    const executable = this.#version?.installation.executable;
    if (!executable) throw new Error("claude-cli-unavailable");
    return executable;
  }

  #installationMissing(): "claude-cli-unavailable" | "claude-cli-too-old" {
    return this.#version?.installation.reason ?? "claude-cli-unavailable";
  }

  #cachedNewSessionCatalog(workspace: string, cliVersion: string, resumeSession?: string) {
    const executable = this.#version?.value && this.#version.installation.executable;
    if (executable)
      return this.#startupDiscovery.cached(
        workspace,
        executable,
        cliVersion,
        this.#home(),
        undefined,
        resumeSession,
      );
  }

  async #readNewSessionCatalog(
    workspace: string,
    cliVersion: string,
    revalidate = false,
    autoModel?: string | null,
    resumeSession?: string,
  ) {
    const executable = this.#version?.value && this.#version.installation.executable;
    if (executable && !this.#shuttingDown)
      return this.#startupDiscovery.read(
        workspace,
        executable,
        cliVersion,
        this.#home(),
        this.environment,
        revalidate,
        autoModel,
        resumeSession,
      );
  }

  #observeAutoPermission(id: string, workspace: string, cliVersion: string, model: string | null) {
    const executable = this.#version?.installation.executable;
    return (
      !!executable &&
      this.#startupDiscovery.observeAutoPermission(
        workspace,
        executable,
        cliVersion,
        this.#home(),
        this.environment,
        model,
        id,
        () => this.#publishConversationEvent?.(id, "invalidate", { domains: ["settings"] }),
      )
    );
  }

  async #autoPermissionAvailable(workspace: string, model: string | null, revalidate: boolean) {
    const version = await this.#installationVersion();
    if (!version) return false;
    const snapshot = await this.#readNewSessionCatalog(workspace, version, revalidate, model).catch(
      () => undefined,
    );
    return snapshot?.autoPermissionAvailable === true;
  }

  async options(workspaceId?: unknown): Promise<Record<string, unknown>> {
    const cliVersion = supportsClaudeManagedRunner() ? await this.#installationVersion() : null;
    const available = cliVersion !== null;
    const supportsSettings = cliVersion !== null && supportsClaudeVersion(cliVersion, "2.1.286");
    if (
      workspaceId !== undefined &&
      (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 256)
    )
      throw new Error("invalid-workspace-id");
    const catalog =
      supportsSettings && typeof workspaceId === "string"
        ? await this.#readNewSessionCatalog(
            canonicalize(this.store.workspacePath(workspaceId)),
            cliVersion,
          ).catch(() => undefined)
        : undefined;
    const models = catalog?.settingsAcknowledged ? catalog.models : [];
    const reportedModel = catalog?.settings.model;
    const model = reportedModel ? claudeModelOption(models, reportedModel) : undefined;
    const effort = catalog?.settings.effort;
    return {
      available,
      ...(available ? {} : { reason: "unverified-installation" }),
      workspaces: available
        ? (this.store.listWorkspaces() as Array<Record<string, unknown>>).map(({ id, name }) => ({
            id,
            name,
          }))
        : [],
      models: projectClaudeModelOptions(models),
      ...(model
        ? {
            defaults: {
              model: model.value,
              effort: effort && model.supportedEffortLevels?.includes(effort) ? effort : null,
            },
          }
        : {}),
      permissionModes: supportsSettings
        ? CLAUDE_CREATION_PERMISSION_MODES.map((id) => ({ id, name: id }))
        : [],
      cliVersion,
      permissionMode: "cli-configured",
    };
  }

  async #live(
    id: string,
    controls: boolean,
    ownershipReadAttempt = 0,
    freshOwnership: ClaudeOwnershipRead = false,
    captureSettings?: (snapshot: ReturnType<typeof captureClaudeSettings>) => void,
  ): Promise<Record<string, unknown>> {
    if (
      this.#continuationNotices.get(id) === "background-ended" &&
      this.continuation.isSessionObserved?.(id) !== true
    ) {
      this.#continuationNotices.delete(id);
      this.#continuationNoticeIds.delete(id);
    }
    let record = this.#load(id);
    const version = supportsClaudeManagedRunner() ? await this.#installationVersion() : null;
    if (!record) {
      // A status observation needs identity, not a complete history document or
      // a control fingerprint. Mutations retain their fresh #resolveNative proof.
      const target = this.sessions.verifiedClaudeReadSource(id);
      const reason = await this.idleSendRefusal(id, {
        target,
        version,
        freshOwnership,
        worker: false,
      });
      if (this.#load(id)) {
        this.#ownershipCache.forget(id);
        if (ownershipReadAttempt > 0) throw new Error("claude-owner-check-unavailable");
        return this.#live(id, controls, ownershipReadAttempt + 1, freshOwnership, captureSettings);
      }
      const unconfirmed = claudeHasPendingOwnership(this.dataDir, id);
      const host = this.#observedHostState(id);
      captureSettings?.(captureClaudeSettings(host, null, null, undefined, unconfirmed));
      const live = unownedClaudeLive(
        id,
        this.bootId,
        target,
        reason,
        unconfirmed,
        host.revision,
        controls,
        version,
        this.#savedTranscript.observation(id, { source: target }).usage,
      );
      return this.#sendHistory.capture(id, live, null, host);
    }
    this.#validate(record);
    const previousOwner = claudeLiveOwner(record, this.#runners.get(id), this.#starting.has(id));
    const ownershipReason = !supportsClaudeManagedRunner()
      ? "platform-unsupported"
      : !version
        ? this.#installationMissing()
        : await this.#ownershipCache.reason(
            this.#ownership,
            id,
            record.nativeId,
            previousOwner.pid,
            this.continuation.maintenanceIntervalMs ?? 3000,
            freshOwnership,
          );
    const current = this.#load(id);
    if (!current) throw new Error("session-unavailable");
    const runner = this.#runners.get(id);
    if (
      !sameClaudeLiveOwner(previousOwner, claudeLiveOwner(current, runner, this.#starting.has(id)))
    ) {
      // The observation excluded the previous worker. A replacement or completed
      // startup needs a fresh check, never the old worker's cached idle result.
      this.#ownershipCache.forget(id);
      if (ownershipReadAttempt > 0) throw new Error("claude-owner-check-unavailable");
      return this.#live(id, controls, ownershipReadAttempt + 1, freshOwnership, captureSettings);
    }
    // No later await may let a captured starting snapshot outlive cleanup/retirement.
    record = current;
    this.#validate(record);
    record = this.#recoverStartupCleanup(record);
    this.#recoverCompletions(record);
    let observations: ClaudeRunnerSnapshot["subagents"];
    if (runner) {
      const snapshot = runner.snapshot();
      if (runner.hasWorker) observations = snapshot.subagents;
      const turnId = snapshot.turnId;
      if (completedClaudeRunnerTurn(snapshot) && !record.completedRequests.includes(turnId)) {
        // The runner records the content fingerprint on completion. Replaying its
        // snapshot here must not hash the transcript again or grant write authority.
        record.completedRequests.push(turnId, ...(snapshot.terminalResult?.steeringIds ?? []));
      }
      record.snapshot = snapshot as unknown as Record<string, unknown>;
      this.#save(record);
      this.#recoverCompletions(record);
    }
    if (supportsClaudeManagedRunner() && !runner && interruptedSelfTurn(record.snapshot)) {
      // The worker is gone and no command is pending. Its persisted running state
      // cannot establish how the round actually ended.
      record.snapshot = {
        ...settledClaudeSnapshot(record.snapshot, null),
        reason: record.snapshot.reason,
      };
      this.#save(record);
    }
    const commands = readPendingManagedCommands(this.dataDir, id);
    const unconfirmed = claudeOwnershipPending(commands);
    this.#setCatalogUnconfirmed(id, unconfirmed);
    const cleanupUnconfirmed =
      claudeReconcileBlockReason(record) === "claude-owner-check-unavailable" ||
      (!runner?.hasWorker && claudeStartupWriterUnconfirmed(this.dataDir, record));
    const live = claudeManagedLiveSnapshot(
      record,
      runner?.hasWorker === true,
      unconfirmed,
      cleanupUnconfirmed,
    );
    live.sessionId = record.id;
    // Runner observations carry native ids internally; only the parent-scoped projection is public.
    delete live.subagents;
    projectClaudeSteeringRecovery(live);
    // Background work lives in the worker: without one none runs, whatever was last stored.
    const backgroundTasks = runner?.hasWorker ? live.backgroundTasks : [];
    live.backgroundTasks = publicBackgroundTasks(backgroundTasks);
    projectClaudeManagedActivities(live, {
      id,
      record,
      tasks: backgroundTasks,
      observations,
      bootId: this.bootId,
      readIdentitySalt: () => this.store.sessions.identitySalt(),
    });
    if (live.turnOrigin !== "self") live.turnOrigin = "host";
    Object.assign(
      live,
      projectClaudeManagedLiveSource(record, this.bootId, this.sessions.claudeBlockScope),
    );
    live.permissionMode = "cli-configured";
    live.cliVersion = version;
    if (!runner?.hasWorker && isObject(live.usage))
      live.usage = projectContextUsage(
        {
          ...live.usage,
          // Persisted reports can belong to another backend process; only a resident runner
          // owns a generation in this runtime, including when its worker has retired.
          reportGeneration: runner ? live.usage.reportGeneration : undefined,
          state: "stale",
          reason: "connection-unavailable",
        },
        Number(live.revision),
      );
    live.executionLocation = runner?.hasWorker ? "agentkib" : null;
    live.ownershipReason = ownershipReason;
    live.continuationNotice = this.#continuationNotices.get(id) ?? null;
    live.continuationNoticeId = this.#continuationNoticeIds.get(id) ?? null;
    if (this.#starting.has(id) && (live.status !== "outcome-unknown" || runner?.startupPending)) {
      live.status = "starting";
      live.executionLocation = "agentkib";
      live.sendEnabled = false;
      live.stopEnabled = false;
      if (runner?.startupPending) live.reason = null;
    }
    projectClaudeLiveOwnership(live, ownershipReason);
    this.#rememberConfirmedOptions(id);
    const host = this.#observedHostState(id);
    live.revision = Number(live.revision ?? 0) + host.revision;
    live.goal = host.goal;
    live.schedule = claudeScheduleView(host, record.released);
    live.usageLimit = usageLimitView(host.usageLimit, this.bootId);
    live.queueAppendScope = this.#ownershipCache.queueScope(id, record, live);
    if (!runner?.hasWorker && this.#missingHistory.confirmed(record))
      projectClaudeMissingHistory(live);
    this.#sendHistory.capture(id, live, record, host);
    if (controls && !unconfirmed) {
      live.sendClaimSequence = this.#sendClaims.snapshot(id);
      live.sendAdmission = this.#sendAdmissions.proof(live, record, host);
    }
    if (record.released) this.#lastPermission.delete(id);
    const settingsUnknown =
      record.terminalHandover &&
      (record.released ||
        ownershipReason ||
        (!runner?.hasWorker && live.status === "outcome-unknown"));
    if (!settingsUnknown) void this.#handoverModel.observe(record, host);
    Object.assign(live, projectNativeHandoverModel(host, Boolean(settingsUnknown)));
    live.settings = settingsUnknown
      ? { available: false, current: {}, applicationStatus: "unknown" }
      : projectManagedClaudeSettings(host, live.status, runner);
    const permission =
      settingsUnknown || record.released ? { mode: null } : this.#permissionView(id, version, host);
    if (permission) live.permission = permission;
    live.execution = projectSessionExecution(live, !record.released);
    // Compatibility: Project Claude reconciliation on the legacy live snapshot.
    const recovering =
      unconfirmed || this.automaticReconciliationNeeded(id, record, { commands, host });
    live.reconciliation = this.#reconciliation.project(id, record, live, recovering);
    captureSettings?.(captureClaudeSettings(host, live.status, record, runner, unconfirmed));
    return controls && !unconfirmed ? live : restrictClaudeLiveControls(live);
  }

  #streamLive(
    id: string,
    snapshot: ClaudeRunnerSnapshot,
    record = this.#load(id),
  ): Record<string, unknown> {
    // Streaming frames only publish progress; persist the options catalog at idle ACK/turn boundaries.
    if (snapshot.status === "idle") this.#rememberConfirmedOptions(id);
    const host = this.#hostState.read(id);
    if (snapshot.status === "idle") void this.#handoverModel.observe(record, host);
    // Same version source as #live: the cached value, never a fresh probe per CLI frame.
    const version = this.#version?.value ?? null;
    const permission = this.#permissionView(id, version, host);
    const pendingStartup = this.#runners.get(id)?.startupPending;
    const live: Record<string, unknown> = {
      ...snapshot,
      ...projectNativeHandoverModel(host),
      backgroundTasks: publicBackgroundTasks(snapshot.backgroundTasks),
      ...(this.#starting.has(id) && (snapshot.status !== "outcome-unknown" || pendingStartup)
        ? {
            status: "starting",
            sendEnabled: false,
            stopEnabled: false,
            ...(pendingStartup ? { reason: null } : {}),
          }
        : {}),
      revision: snapshot.revision + host.revision,
      sessionId: id,
      ...projectClaudeManagedLiveSource(record, this.bootId, this.sessions.claudeBlockScope),
      executionLocation:
        this.#runners.get(id)?.hasWorker || this.#starting.has(id) ? "agentkib" : null,
      ownershipReason: this.#ownershipCache.get(id)?.reason ?? null,
      continuationNotice: this.#continuationNotices.get(id) ?? null,
      continuationNoticeId: this.#continuationNoticeIds.get(id) ?? null,
      permissionMode: "cli-configured",
      cliVersion: version,
      ...(permission ? { permission } : {}),
    };
    projectClaudeSteeringRecovery(live);
    live.queueAppendScope = this.#ownershipCache.queueScope(id, record, live);
    live.execution = projectSessionExecution(live, !!record && !record.released);
    // Compatibility: Project Claude reconciliation on legacy live state patches.
    const recovering = this.automaticReconciliationNeeded(id, record);
    live.reconciliation = this.#reconciliation.project(id, record, live, recovering);
    projectClaudeManagedActivities(live, {
      bootId: this.bootId,
      readIdentitySalt: () => this.store.sessions.identitySalt(),
      id,
      record,
      tasks: snapshot.backgroundTasks,
      observations: snapshot.subagents,
      includeSubagents: true,
    });
    return this.#sendHistory.capture(id, live, record ?? null, host);
  }

  #permissionView(id: string, version: string | null, host: ClaudeHostState) {
    return projectClaudePermissionView(
      id,
      this.#runners.get(id),
      this.#lastPermission,
      version,
      host,
    );
  }

  /** State patches merge shallowly, so clear the permission notice explicitly after release. */
  async #publishReleasedPermission(id: string): Promise<void> {
    this.#lastPermission.delete(id);
    try {
      const released = await this.#live(id, false);
      const record = this.#load(id);
      if (!record?.released || this.#isSessionBridged(record, true)) return;
      publishClaudeLive(this.#publishConversationEvent, id, () => ({
        ...released,
        permission: { mode: null },
      }));
    } catch {
      /* The release already committed; nothing to roll back. */
    }
  }

  publishLiveState(id: string, live: Record<string, unknown>): void {
    publishClaudeLive(this.#publishConversationEvent, id, () => live);
  }

  async live(id: string, controls = false, freshOwnership = false) {
    const checking = this.#reconciliation.current(id, controls);
    if (checking && !this.#starting.has(id) && !this.#runners.get(id)?.hasWorker) return checking;
    const live = await this.#live(id, controls, 0, freshOwnership);
    return this.#terminalAdoption.pending(id, live) ? claudeTakeoverPending(live) : live;
  }

  #runningForQuit(id: string, checkAutomatic = true) {
    const record = this.#load(id);
    const runner = this.#runners.get(id);
    const pid = runner?.processId;
    if (
      this.#shuttingDown ||
      !record ||
      record.released ||
      record.fresh ||
      !runner?.hasWorker ||
      pid == null ||
      !this.#ownerLocks.has(id) ||
      this.#starting.has(id) ||
      this.#isSessionBridged(record) ||
      claudeHasPendingOwnership(this.dataDir, id)
    )
      return;
    const snapshot = runner.snapshot();
    if (
      !uuidPattern.test(snapshot.turnId) ||
      snapshot.terminalResult ||
      !["running", "waiting-approval", "waiting-input"].includes(snapshot.status)
    )
      return;
    this.#validate(record);
    const host = this.#hostState.peek(id);
    const settings = host?.settings ?? {};
    const automatic =
      checkAutomatic &&
      host?.reason !== "usage-limit" &&
      !this.#runnerSelectionPending(runner, settings)
        ? automaticClaudeQuitSettings(runner, snapshot, settings)
        : undefined;
    return { record, runner, pid, snapshot, automatic };
  }

  manualQuitCandidates() {
    return collectClaudeQuitTurns(this.#runners.keys(), (id) => this.#runningForQuit(id, false));
  }

  #quitTranscript(record: ClaudeRecord): string {
    return this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace);
  }

  #quitObservation(id: string): ClaudeQuitObservation {
    return {
      current: () => this.#runningForQuit(id),
      verifyOwner: ({ record, pid }, probe) =>
        this.#ensureNoExternalOwner(record.nativeId, pid, probe),
      transcript: (record) => this.#quitTranscript(record),
      mark: (record, turnId) =>
        readClaudeQuitTranscriptMark(this.dataDir, record, this.bootId, turnId),
    };
  }

  quitCandidate(sessionId: string, note?: NoteQuitWorkReason) {
    return inspectClaudeQuitCandidate(this.#quitObservation(sessionId), note);
  }

  interruptForQuit(sessionId: string, turnId: string) {
    return this.#serializeSession(sessionId, () =>
      interruptClaudeForQuit(
        {
          ...this.#quitObservation(sessionId),
          environment: this.environment,
          quitCommands: () => this.continuation.quitCommands?.(),
          prepareStop: () => {
            const resumeQueue = this.#hostState.pauseQueueForQuit(sessionId);
            this.#quitInterruptions.set(sessionId, turnId);
            return resumeQueue;
          },
          recordStop: async () => {
            this.#hostState.complete(sessionId, turnId, {
              success: false,
              usage: null,
              cancelled: true,
            });
            this.invalidateSchedulePermits(sessionId);
            await this.#goalEndpoints.get(sessionId)?.close();
            this.#goalEndpoints.delete(sessionId);
            await this.#retireGoalRunner(sessionId);
          },
          clearInterruption: () => this.#quitInterruptions.delete(sessionId),
        },
        turnId,
      ),
    );
  }

  #quitRecord(id: string, evidence: QuitIdentity): ClaudeRecord | undefined {
    const record = this.#load(id);
    if (
      this.#shuttingDown ||
      !matchesClaudeQuitIdentity(record, evidence) ||
      this.#isSessionBridged(record)
    )
      return;
    this.#validate(record);
    return record;
  }

  #matchingQuitRecord(id: string, evidence: QuitEvidence) {
    const host = this.#hostState.peek(id);
    if (host?.reason !== "usage-limit" && stableJson(host?.settings ?? {}) === evidence.settingsKey)
      return this.#quitRecord(id, evidence);
  }

  #canResumeQuit(id: string, evidence: QuitEvidence, note?: NoteQuitWorkReason): Promise<boolean> {
    return canResumeClaudeQuit(
      evidence.turnId,
      {
        record: () => this.#matchingQuitRecord(id, evidence),
        verifyOwner: (record) => this.#ensureNoExternalOwner(record.nativeId),
        available: () => !this.#runners.has(id) && !claudeHasPendingOwnership(this.dataDir, id),
        matchesTranscript: (record) =>
          evidence.transcript
            ? verifyClaudeQuitTranscript(this.#quitTranscript(record), evidence.transcript)
            : this.#targetFingerprint(record.nativeId, record.workspace) === evidence.fingerprint,
      },
      note,
    );
  }

  async checkAfterQuit(id: string, value: Record<string, unknown>, note?: NoteQuitWorkReason) {
    const manual = manualClaudeQuitIdentity(value);
    if (manual) {
      try {
        if (this.#quitRecord(id, manual)) return "open-session" as const;
      } catch {
        // An unreadable current record cannot hide the recorded interruption from the lead.
      }
    }
    const evidence = quitEvidence(value);
    return evidence
      ? this.#canResumeQuit(id, evidence, note)
      : quitWorkBlocked(false, note, REMOTE_ERROR_CODES.quitWorkEvidenceChanged);
  }

  /** Called once there is a durable receipt proving the continuation prompt reached Claude. */
  restoreQuitQueue(id: string, value: Record<string, unknown>, note?: NoteQuitWorkReason): void {
    const evidence = quitEvidence(value);
    if (evidence?.resumeQueue)
      restoreClaudeQuitQueue(
        () =>
          this.#matchingQuitRecord(id, evidence)
            ? this.#hostState.resumeQueueAfterQuit(id)
            : undefined,
        note,
      );
  }

  #assertQuitDispatch(
    id: string,
    runner: ClaudeManagedRunnerProcess,
    evidence: QuitEvidence,
  ): void {
    try {
      const current = this.#matchingQuitRecord(id, evidence);
      const options = runner.optionsSnapshot;
      if (
        current &&
        this.#runners.get(id) === runner &&
        this.#ownerLocks.has(id) &&
        options.settingsAcknowledged &&
        options.settings.model === evidence.launch.model &&
        options.settings.permissionMode === evidence.launch.permissionMode &&
        (options.settings.effort ?? undefined) === evidence.launch.effort &&
        (evidence.transcript
          ? matchesClaudeQuitTranscriptVersion(this.#quitTranscript(current), evidence.transcript)
          : this.#targetFingerprint(current.nativeId, current.workspace) === evidence.fingerprint)
      )
        return;
    } catch {
      // The normal send path records that the continuation did not reach the worker.
    }
    throw new ClaudeUndispatchedError("quit-continuation-stale");
  }

  resumeAfterQuit(
    sessionId: string,
    value: Record<string, unknown>,
    requestId: string,
    text: string,
    note?: NoteQuitWorkReason,
  ): Promise<"continued" | "skipped" | "unknown"> {
    return this.#serializeSession(sessionId, async () => {
      const evidence = quitEvidence(value);
      if (!evidence)
        return quitWorkBlocked("skipped", note, REMOTE_ERROR_CODES.quitWorkEvidenceChanged);
      if (!(await this.#canResumeQuit(sessionId, evidence, note))) return "skipped";
      try {
        await this.#requestLocked("send", () => undefined, sessionId);
        const live = await this.#live(sessionId, true);
        const result = await this.#control(
          {
            operation: "send",
            sessionId,
            requestId,
            deviceId: "desktop-local",
            runtimeBootId: this.bootId,
            expectedRevision: live.revision,
            experimentalEnabled: true,
            text,
          },
          sessionId,
          evidence,
        );
        if (result.accepted === true) {
          // Regular scheduler sends still require idle; pending messages stay behind this turn.
          this.restoreQuitQueue(sessionId, evidence, note);
          return "continued";
        }
        if (result.controlOutcome === "unknown") return "unknown";
        return quitWorkBlocked(
          "skipped",
          note,
          quitWorkReason(result.reason) ?? REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
        );
      } catch (error) {
        // Once a receipt is unresolved, never replay the prompt.
        if (
          readUnknownManagedCommands(this.dataDir, sessionId).some(
            (row) => row.requestId === requestId,
          )
        )
          return "unknown";
        return quitWorkBlocked(
          "skipped",
          note,
          quitWorkReason(error) ?? REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
        );
      }
    });
  }

  reconcileWorkerRestart(lease: WorkerRestartLease): Promise<boolean> {
    const id = lease.sessionId;
    const current = () => {
      const record = this.#canProvePreviousWriterExited(id) ? this.#load(id) : null;
      if (record) this.#validate(record);
      return record;
    };
    return this.#serializeSession(id, () =>
      this.#requestLocked(
        "live",
        () => reconcileClaudeWorkerRestart(this.dataDir, lease, this.#ownership, current),
        id,
      ),
    ).then((result) => result === true);
  }

  restartWorker(
    request: WorkerRestartRequest,
    beforeDispatch: () => void,
  ): Promise<WorkerRestartResult> {
    const { sessionId: id, requestId, deviceId } = request;
    return this.#serializeSession(id, async () => {
      const refused = (
        reason: string,
        controlOutcome: "not-dispatched" | "unknown" = "not-dispatched",
      ): WorkerRestartResult => ({
        accepted: false,
        controlOutcome,
        requestId,
        reason,
      });
      let dispatched = false;
      let finishReceipt: ((result: Record<string, unknown>) => void) | undefined;
      let replay: WorkerRestartResult | undefined;
      try {
        if (
          !sessionIdPattern.test(id) ||
          !uuidPattern.test(requestId) ||
          !validClaudeDeviceId(deviceId) ||
          request.experimentalEnabled !== true ||
          !Number.isSafeInteger(request.expectedRevision) ||
          request.expectedRevision < 0
        )
          return refused("invalid-managed-control");
        const value = { ...request, operation: "worker-restart" };
        const receipt = admitControlReceipt(
          this.dataDir,
          requestId,
          claudeCommandFingerprintInput(value),
        );
        if (receipt.previous) return receipt.previous as WorkerRestartResult;
        if (this.#shuttingDown) return refused("session-unavailable");
        if (request.runtimeBootId !== this.bootId) return refused("stale-runtime-boot");

        const record = this.#load(id);
        if (!record || record.released || this.#isSessionBridged(record))
          return refused("worker-restart-user-only");
        this.#validate(record);
        if (request.workspaceId !== record.workspaceId) return refused("workspace-not-allowed");
        if (this.#missingHistory.confirmed(record)) return refused(CLAUDE_HISTORY_MISSING);
        if (claudeHasPendingOwnership(this.dataDir, id))
          return refused("control-outcome-unconfirmed", "unknown");
        const runner = this.#runners.get(id);
        const pid = runner?.processId;
        if (!runner?.hasWorker || !this.#ownerLocks.has(id) || pid == null)
          return refused("worker-restart-not-ready");

        const live = await this.#live(id, true);
        const owner = await this.#ownership.check(
          record.nativeId,
          pid,
          this.#ownershipCache.freshObservation(),
        );
        if (owner.kind !== "idle") return refused("worker-restart-user-only");
        const snapshot = runner.snapshot();
        if (live.status === "outcome-unknown" || snapshot.status === "outcome-unknown")
          return refused("control-outcome-unconfirmed", "unknown");
        if (live.executionLocation === "external" || this.#isSessionBridged(record))
          return refused("worker-restart-user-only");
        if (
          this.#shuttingDown ||
          this.#runners.get(id) !== runner ||
          runner.processId !== pid ||
          live.workspaceId !== record.workspaceId ||
          live.executionLocation !== "agentkib" ||
          live.ownershipReason ||
          this.#starting.has(id)
        )
          return refused("worker-restart-not-ready");
        const hostRevision = this.#hostState.peek(id)?.revision ?? 0;
        if (
          request.expectedRevision !== live.revision ||
          request.expectedRevision !== snapshot.revision + hostRevision ||
          request.turnId !== (snapshot.turnId || null)
        )
          return refused("stale-Claude-revision");

        await runner.restartForDelegation(snapshot.revision, () => {
          const prior = receipt.claim(id, deviceId, {
            operation: value.operation,
            workspaceId: record.workspaceId,
            executionMode: "claude-managed",
            runtimeBootId: this.bootId,
            expectedRevision: request.expectedRevision,
            turnId: request.turnId,
          });
          if (prior) {
            replay = prior as WorkerRestartResult;
            throw new Error("worker-restart-already-claimed");
          }
          finishReceipt = receipt.finish;
          beforeDispatch();
          receipt.dispatch();
          dispatched = true;
        });
        if (runner.hasWorker) throw new Error("control-outcome-unconfirmed");
        if (snapshot.status !== "idle" && snapshot.turnId) {
          new ReadStateLedger(this.dataDir).record(
            conversationReadKey("claude-code", record.home, record.nativeId),
            {
              id: `turn:${snapshot.turnId}`,
              turnId: snapshot.turnId,
              itemId: null,
              outcome: "cancelled",
              completedAt: new Date().toISOString(),
            },
          );
          this.#hostState.complete(id, snapshot.turnId, {
            success: false,
            usage: null,
            cancelled: true,
          });
        }
        this.invalidateSchedulePermits(id);
        await this.#goalEndpoints.get(id)?.close();
        this.#goalEndpoints.delete(id);
        await this.#retireGoalRunner(id);
        const result = {
          accepted: true,
          completed: true,
          controlOutcome: "accepted",
          requestId,
          sessionId: id,
          runtimeBootId: this.bootId,
        } as const;
        receipt.finish(result);
        return result;
      } catch (error) {
        if (replay) return replay;
        if (dispatched) return refused("control-outcome-unconfirmed", "unknown");
        const result = refused(error instanceof Error ? error.message : "worker-restart-failed");
        finishReceipt?.(result);
        return result;
      }
    });
  }

  /** Bounded identity discovery for a borrowed native host; this never transfers execution. */
  async nativeBridgeTarget(
    id: string,
    nativeId?: string,
    activeWorkspace?: string,
    acquiring = false,
  ) {
    const record = this.#load(id);
    if (record) {
      this.#validate(record);
      if (
        (nativeId && nativeId !== record.nativeId) ||
        (activeWorkspace && canonicalize(activeWorkspace) !== record.workspace)
      )
        throw new Error("unverified-session-identity");
      this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace);
      if (!acquiring) this.#assertBridgeAvailable(id, record);
      return {
        sessionId: id,
        nativeId: record.nativeId,
        workspaceId: record.workspaceId,
        workspace: record.workspace,
        registeredWorkspace: canonicalize(this.store.workspacePath(record.workspaceId)),
      };
    }
    const indexed = this.store.sessions.get(id);
    if (!indexed || indexed.agent !== "claude-code" || indexed.sidechain)
      throw new Error("session-not-controllable");
    if (nativeId && this.store.sessions.id("claude-code", nativeId) !== id)
      throw new Error("unverified-session-identity");
    const registeredWorkspace = canonicalize(this.store.workspacePath(indexed.workspace_id));
    if (!nativeId) {
      const listing = await this.sessions.list("claude-code", registeredWorkspace);
      nativeId = listing.sessions.find(
        (candidate) =>
          this.store.sessions.id("claude-code", candidate.native_ref) === id &&
          !candidate.sidechain,
      )?.native_ref;
    }
    if (!nativeId) throw new Error("session-unavailable");
    const sourceWorkspace = this.sessions.claudeControlWorkspace(nativeId, registeredWorkspace);
    const workspace = activeWorkspace ?? sourceWorkspace;
    this.sessions.verifiedClaudeBridgeTranscript(nativeId, sourceWorkspace, workspace);
    if (!acquiring) this.#assertBridgeAvailable(id, record, nativeId, workspace);
    return {
      sessionId: id,
      nativeId,
      workspaceId: indexed.workspace_id,
      workspace,
      registeredWorkspace,
    };
  }

  validateNativeBridgeTarget(
    target: {
      sessionId: string;
      nativeId: string;
      workspaceId: string;
      workspace: string;
      registeredWorkspace: string;
    },
    forControl: boolean,
    bindingId?: string,
    acquiring = false,
  ): string | undefined {
    const record = this.#load(target.sessionId);
    if (!acquiring)
      this.#assertBridgeAvailable(
        target.sessionId,
        record,
        target.nativeId,
        target.workspace,
        bindingId ? { bindingId, workspaceId: target.workspaceId } : undefined,
      );
    if (record) {
      this.#validate(record);
      if (
        record.nativeId !== target.nativeId ||
        record.workspaceId !== target.workspaceId ||
        record.workspace !== target.workspace ||
        canonicalize(this.store.workspacePath(record.workspaceId)) !== target.registeredWorkspace
      )
        throw new Error("unverified-session-identity");
      return forControl
        ? this.sessions.verifiedClaudeControlTarget(target.nativeId, target.workspace)
        : undefined;
    }
    const indexed = this.store.sessions.get(target.sessionId);
    if (
      !indexed ||
      indexed.agent !== "claude-code" ||
      indexed.sidechain ||
      indexed.workspace_id !== target.workspaceId ||
      this.store.sessions.id("claude-code", target.nativeId) !== target.sessionId ||
      canonicalize(this.store.workspacePath(target.workspaceId)) !== target.registeredWorkspace ||
      canonicalize(target.workspace) !== target.workspace
    )
      throw new Error("unverified-session-identity");
    if (forControl) {
      const sourceWorkspace = this.sessions.claudeControlWorkspace(
        target.nativeId,
        target.registeredWorkspace,
      );
      return this.sessions.verifiedClaudeBridgeTranscript(
        target.nativeId,
        sourceWorkspace,
        target.workspace,
      );
    }
  }

  async acquireNativeTerminal(
    target: Parameters<ClaudeManagedReadOwner["validateNativeBridgeTarget"]>[0],
    claim: ClaudeTerminalResumeClaim,
    accept: (returned?: boolean) => void,
  ): Promise<void> {
    const id = target.sessionId;
    await this.#serializeSession(id, async () => {
      const record = this.#load(id);
      if (this.#shuttingDown) throw new Error("session-unavailable");
      if (claim.instanceId === record?.terminalHandoverInstanceId)
        throw new Error("stale-instance");
      this.validateNativeBridgeTarget(target, true, claim.bindingId, true);
      const install = (returned?: ClaudeRecord) => {
        claim.assertAuthorized();
        this.validateNativeBridgeTarget(target, true, claim.bindingId);
        installReturnedClaudeTerminal(returned, (current) => this.#save(current), accept);
      };
      if (record?.terminalHandover || record?.released) {
        const release = this.#ownerLocks.has(id) ? undefined : this.#tryLock(id);
        if (release === null) throw new Error("held:lease-pending");
        if (release) this.#ownerLocks.set(id, release);
        try {
          const current = this.#load(id);
          if (!current || (!current.released && !current.terminalHandover))
            throw new Error("held:lease-pending");
          if (!current.released) {
            this.#assertBridgeAvailable(
              id,
              current,
              target.nativeId,
              target.workspace,
              undefined,
              true,
            );
            if (!(await this.#returnToForeground(current, claim)))
              throw new Error("held:lease-pending");
          } else if (current.terminalHandover) {
            await verifyCommittedClaudeRelease(this.#ownership, current, claim);
            await this.#recoverOwnershipReceipts(id, false, claim);
          }
          return install(current);
        } finally {
          if (release && this.#ownerLocks.get(id) === release) {
            this.#ownerLocks.delete(id);
            release();
          }
        }
      }
      install();
    });
  }

  ownedTerminalReportIds(id: string): ReadonlySet<string> {
    return this.#hostState.ownedTerminalReportIds(id);
  }

  drainReturnedReports(id: string, save: StoreReturnedTerminalReports): boolean {
    const record = this.#load(id);
    if (record && !record.released) return false;
    return this.#hostState.drainReturnedTerminalReports(id, save);
  }

  async #returnToForeground(
    record: ClaudeRecord,
    claim?: ClaudeTerminalResumeClaim,
    share?: ClaudeOwnerObservationShare,
  ): Promise<boolean> {
    const id = record.id;
    const runner = this.#runners.get(id);
    if (this.#starting.has(id) || runner?.isRetiring) throw new Error("held:writer-unconfirmed");
    if (
      runner?.cleanupError ||
      claudeReconcileBlockReason(record) === "claude-owner-check-unavailable"
    )
      throw new Error("held:writer-unconfirmed");
    if (this.#isSessionBridged(record, true) || claudeHasPendingOwnership(this.dataDir, id, true))
      throw new Error("held:lease-pending");
    if (this.#activeHostClaims.has(id)) throw new Error("held:input-pending");
    const foreground = await this.#ownership
      .foregroundProcess(record.nativeId, share, runner?.processId, record.workspace)
      .catch(() => undefined);
    assertNewClaudeForeground(record, foreground, claim?.instanceId);
    claim?.assertAuthorized();
    if (runner?.hasWorker) {
      try {
        await this.#stopForExternalOwner(id, runner, false);
      } catch {
        throw new Error("held:writer-unconfirmed");
      }
    }
    const current = this.#load(id);
    if (!current || current.released || this.#shuttingDown) return false;
    const confirmed = await this.#ownership
      .foregroundProcess(current.nativeId, undefined, null, current.workspace)
      .catch(() => undefined);
    if (confirmed?.pid !== foreground.pid || confirmed.start !== foreground.start)
      throw new Error("held:terminal-unverified");
    this.#validate(current);
    this.sessions.verifiedClaudeControlTarget(current.nativeId, current.workspace);
    claim?.assertAuthorized();
    if (
      this.#hostState
        .peek(id)
        ?.work.some(({ status }) => status === "claimed" || status === "dispatched")
    )
      throw new Error("held:input-pending");
    if (
      !(await retireClaudeManagedReceiptsForHandback(
        this.dataDir,
        current,
        () => this.sessions.verifiedClaudeControlTarget(current.nativeId, current.workspace),
        async () => {
          const owner = await this.#ownership.foregroundProcess(
            current.nativeId,
            undefined,
            null,
            current.workspace,
          );
          if (owner?.pid !== foreground.pid || owner.start !== foreground.start)
            throw new Error("held:terminal-unverified");
          claim?.assertAuthorized();
          this.#validate(current);
        },
      ))
    )
      throw new Error("held:lease-pending");
    if (current.snapshot.status !== "idle")
      current.snapshot = settledClaudeSnapshot(current.snapshot, null);
    this.#commitTerminalReturn(current, "terminal");
    record.released = true;
    record.terminalReturn = "terminal";
    this.#ownerLocks.get(id)?.();
    this.#ownerLocks.delete(id);
    void this.#publishReleasedPermission(id);
    return true;
  }

  #assertBridgeAvailable(
    id: string,
    record: ClaudeRecord | null,
    nativeId = record?.nativeId,
    workspace = record?.workspace,
    binding?: { bindingId: string; workspaceId: string },
    allowOwnHandback = false,
  ): void {
    if (this.#shuttingDown) throw new Error("session-unavailable");
    const aliases = new Map([[id, record]]);
    if (nativeId)
      for (const other of this.#listRecords())
        if (
          other.nativeId === nativeId &&
          (other.workspace === workspace ||
            (workspace !== undefined &&
              path.dirname(workspace) === path.join(other.workspace, ".claude", "worktrees"))) &&
          other.home === this.#home()
        )
          aliases.set(other.id, other);
    for (const [alias, candidate] of aliases) {
      if (allowOwnHandback && alias === id) continue;
      const runner = this.#runners.get(alias);
      assertClaudeBridgeUnclaimed(
        candidate,
        !!(runner?.hasWorker || runner?.isRetiring || this.#starting.has(alias)),
        () => readUnknownManagedCommands(this.dataDir, alias),
        binding && alias === id ? { ...binding, nativeId } : undefined,
      );
    }
  }

  #inputReceiptMark(record: ClaudeRecord, proof?: ClaudeResumeProof) {
    return markClaudeManagedInput(
      record,
      () => this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace),
      proof,
    );
  }

  receipt(value: unknown, deviceId: string): Promise<unknown> {
    return reconcileClaudeManagedInputReceipt(value, deviceId, {
      dataDir: this.dataDir,
      bootId: this.bootId,
      load: (id) => this.#load(id),
      transcript: (record) => {
        this.#validate(record);
        return this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace);
      },
      refresh: (sessionId) => this.request({ operation: "live", sessionId }),
      settledScheduledReceipt: (id, requestId) =>
        this.#observedHostState(id).settledRequests.includes(requestId),
      deliveryChanged: (id) =>
        this.#setCatalogUnconfirmed(id, claudeHasPendingOwnership(this.dataDir, id)),
    });
  }

  #recoverCompletions(record: ClaudeRecord): void {
    if (!supportsClaudeManagedRunner() || record.completedRequests.length === 0) return;
    const commands = readUnknownManagedCommands(this.dataDir, record.id);
    const unresolved = commands.filter((command) => {
      if (
        !isClaudeTurnInput(command.evidence?.operation) ||
        !record.completedRequests.includes(command.requestId)
      ) {
        return true;
      }
      finishManagedCommand(this.dataDir, command.requestId, {
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        requestId: command.requestId,
        sessionId: record.id,
        sourceSessionId: record.nativeId,
        runtimeBootId:
          typeof command.evidence?.runtimeBootId === "string"
            ? command.evidence.runtimeBootId
            : this.bootId,
        completionObserved: true,
      });
      return false;
    });
    // The existing completion scan is authoritative for the remaining ledger
    // identities. An ordinary idle frame alone cannot clear another host's fence.
    this.#setCatalogUnconfirmed(record.id, claudeOwnershipPending(unresolved));
  }

  async capabilities(id: string, controls = false): Promise<Record<string, unknown>> {
    const version = supportsClaudeManagedRunner() && (await this.#installationVersion()) !== null;
    const live = await this.live(id, controls);
    const record = this.#load(id);
    const owned = Boolean(record && !record.released);
    const checking = isObject(live.reconciliation) && live.reconciliation.phase === "reconciling";
    const returnToTerminal = owned && record?.terminalHandover === true;
    const reconcileBlock = claudeReconcileUnavailableReason(
      this.dataDir,
      record,
      live.status === "outcome-unknown" && claudeHasColdRecovery(this.dataDir, record, this.bootId),
    );
    const continuable = !live.ownershipReason && live.status !== "outcome-unknown";
    const host = owned ? this.#observedHostState(id) : null;
    const schedule = host && claudeScheduleView(host);
    const writable = version && controls && owned && continuable;
    const idleTurn = writable && live.status === "idle" && live.activity !== "compacting";
    const idle = idleTurn && !live.ownershipReason;
    const recoveryFork =
      !checking &&
      version &&
      controls &&
      record !== null &&
      live.status === "outcome-unknown" &&
      reconcileBlock === "claude-owner-check-unavailable" &&
      live.activity !== "compacting" &&
      (await canRecoverClaudeFork(
        record,
        () => this.#starting.has(id),
        () => this.#verifiedForkCutoff(record, false),
      ));
    const inactiveDraft = version && controls && this.#inactiveDraftAvailable(id, live);
    const readableResources = owned || inactiveDraft;
    const goalBudgetReason =
      host?.goal && host.goal.tokenBudget !== null
        ? host.goal.usageIncomplete
          ? "usage-unavailable"
          : host.goal.tokensUsed >= host.goal.tokenBudget
            ? "token-budget-exhausted"
            : null
        : null;
    const map: Record<string, boolean> = {
      send: version && controls && continuable && live.sendEnabled === true,
      stop: writable && live.stopEnabled === true,
      steer:
        writable &&
        !live.ownershipReason &&
        live.status === "running" &&
        live.activity !== "compacting",
      approve:
        writable &&
        !live.ownershipReason &&
        Array.isArray(live.approvals) &&
        live.approvals.length > 0,
      answer:
        writable &&
        !live.ownershipReason &&
        Array.isArray(live.questions) &&
        live.questions.length > 0,
      attachments: (writable || inactiveDraft) && live.activity !== "compacting",
      files: true,
      release:
        (idleTurn ||
          (version &&
            controls &&
            returnToTerminal &&
            live.status === "outcome-unknown" &&
            !this.#runners.get(id)?.hasWorker &&
            !this.#starting.has(id) &&
            reconcileBlock !== "claude-owner-check-unavailable")) &&
        claudeReleaseOwnerAvailable(live.ownershipReason, returnToTerminal) &&
        !claudeReleaseHasPendingInput(this.dataDir, id, host?.work),
      inspect: true,
      reconcile: owned && !checking && !reconcileBlock,
      usage: true,
      context: readableResources,
      resources: readableResources,
      settings: idle || inactiveDraft || (writable && this.#canStageRunningSettings(id, live)),
      "settings-state": owned || inactiveDraft,
      queue: writable,
      "queue-list": owned,
      "queue-add": writable,
      "queue-update": writable,
      "queue-steer":
        writable &&
        !live.ownershipReason &&
        live.status === "running" &&
        live.activity !== "compacting" &&
        this.#runners.get(id)?.hasWorker === true,
      "queue-delete": writable,
      "queue-reorder": writable,
      "queue-resume": idle && host !== null && canResumeClaudeScheduleQueue(host),
      "queue-pause": writable && (host?.paused !== true || host.reason === "cancelled"),
      "usage-limit-cancel": writable && typeof host?.usageLimit?.continueAt === "number",
      "usage-limit-continue":
        writable && !live.ownershipReason && usageLimitArmable(host?.usageLimit, this.bootId),
      fork:
        !checking &&
        version &&
        controls &&
        live.activity !== "compacting" &&
        record?.fresh !== true &&
        (live.status === "idle" || recoveryFork),
      rename: owned
        ? idle && supportsClaudeVersion(this.#version?.value ?? "", "2.1.286")
        : controls,
      goal: owned,
      "goal-draft": inactiveDraft && (!owned || !idle),
      "goal-set": idle,
      "goal-pause": writable && host?.goal?.status === "active",
      "goal-resume":
        idle &&
        !!host?.goal &&
        !goalBudgetReason &&
        ["paused", "blocked", "budget-exhausted"].includes(host.goal.status),
      "goal-clear": writable && !!host?.goal,
    };
    if (!supportsClaudeVersion(this.#version?.value ?? "", "2.1.286")) {
      // Reading the queue only needs the local ledger.
      for (const feature of [
        "steer",
        "settings",
        "settings-state",
        "queue",
        "queue-add",
        "queue-update",
        "queue-steer",
        "queue-delete",
        "queue-reorder",
        "queue-resume",
        "queue-pause",
        "usage-limit-cancel",
        "usage-limit-continue",
        "fork",
        "goal",
        "goal-draft",
        "goal-set",
        "goal-pause",
        "goal-resume",
        "goal-clear",
        "context",
        "resources",
      ])
        map[feature] = false;
    }
    const features: Record<string, { available: boolean; reason?: unknown }> = Object.fromEntries(
      Object.entries(map).map(([key, available]) => [
        key,
        available
          ? { available: true }
          : {
              available: false,
              reason:
                key === "goal-resume" && goalBudgetReason
                  ? goalBudgetReason
                  : !version
                    ? "unverified-installation"
                    : !owned
                      ? (live.reason ?? "operation-unavailable")
                      : (live.ownershipReason ?? "operation-unavailable"),
            },
      ]),
    );
    const missingHistory = live.reason === CLAUDE_HISTORY_MISSING;
    if (missingHistory && record && !this.#protectProjectAgentRecord(record))
      features.archive = { available: controls };
    if (reconcileBlock) features.reconcile = { available: false, reason: reconcileBlock };
    // Deleting needs no worker. It waits for AgentKib's own to be idle, and refuses while
    // Claude Code or Claude Desktop still has the session.
    const desktopClaimed = this.#desktopClaimed(record?.nativeId ?? live.sourceSessionId);
    const deleteReason = !supportsClaudeManagedRunner()
      ? "platform-unsupported"
      : !version
        ? "unverified-installation"
        : !controls
          ? "control-disabled"
          : (live.status === "outcome-unknown" && !missingHistory) ||
              (missingHistory
                ? readPendingManagedCommands(this.dataDir, id)
                : readUnknownManagedCommands(this.dataDir, id)
              ).some((command) => command.evidence?.operation !== "delete")
            ? "control-outcome-unconfirmed"
            : typeof live.ownershipReason === "string"
              ? live.ownershipReason
              : this.#starting.has(id) ||
                  (this.#runners.has(id) &&
                    (live.status !== "idle" || live.activity === "compacting"))
                ? "session-busy"
                : desktopClaimed === null
                  ? "claude-desktop-check-unavailable"
                  : desktopClaimed
                    ? "claude-desktop-session"
                    : null;
    features.delete = deleteReason
      ? { available: false, reason: deleteReason }
      : { available: true };
    if (controls)
      projectClaudeRecoveryFeatures(
        features,
        live,
        !checking &&
          live.status === "outcome-unknown" &&
          this.#ownerLocks.has(id) &&
          this.#runners.get(id)?.canEndOwnedProcess === true,
        recoveryFork && map.fork,
      );
    return {
      sessionId: id,
      executionMode: live.executionMode,
      execution: live.execution,
      status: live.status,
      reason: live.reason,
      ...(returnToTerminal ? { returnToTerminal: true } : {}),
      ...(schedule && { schedule }),
      // For the `/` menu. Clients filter it with the rules the backend enforces on send.
      commands: this.#commandCatalog(id),
      features,
    };
  }

  #verifiedForkCutoff(record: ClaudeRecord, idle: boolean) {
    return verifiedClaudeForkCutoff(this.sessions, this.dataDir, record, idle);
  }

  /** Whether a Claude Desktop record names this session; null when its records cannot be read. */
  #desktopClaimed(nativeId: unknown): boolean | null {
    if (typeof nativeId !== "string") return null;
    if (!this.#desktopClaims || Date.now() - this.#desktopClaims.at >= 10_000) {
      let claims: Set<string> | null;
      try {
        claims = claudeDesktopClaims(claudeDesktopSessionRecords(this.environment));
      } catch {
        claims = null;
      }
      this.#desktopClaims = { at: Date.now(), claims };
    }
    return this.#desktopClaims.claims?.has(nativeId.toLowerCase()) ?? null;
  }

  async inspect(id: string, controls = false): Promise<Record<string, unknown>> {
    const live = await this.#live(id, controls);
    const record = this.#load(id);
    if (record?.fresh)
      return {
        sessionId: id,
        live,
        workspaceId: record.workspaceId,
        sourceSessionId: record.nativeId,
        reconciled: false,
      };
    const target = this.#nativeTarget(id, true);
    return {
      sessionId: id,
      workspaceId: target.workspaceId,
      sourceSessionId: target.nativeId,
      live,
      reconciled: false,
    };
  }

  async resumeCommand(id: string) {
    const target = async () => {
      const native = this.#nativeTarget(id, true);
      const config = this.#home();
      const configOverridden = isClaudeConfigDirSet(this.environment);
      const directories = [native.workspace, config].map((directory) => {
        const info = lstatSync(directory);
        if (!info.isDirectory() || info.isSymbolicLink())
          throw new Error("claude-context-unavailable");
        return [pathIdentity(directory), info.dev, info.ino];
      });
      return {
        ...native,
        config,
        configOverridden,
        key: JSON.stringify([native.workspaceId, native.nativeId, directories, configOverridden]),
      };
    };
    const before = await target();
    const after = await target();
    if (before.key !== after.key) throw new Error("session-unavailable");
    // Generating a command must remain possible on unsupported CLI/platforms and
    // while another client owns the session. It never checks out a runner or a lease.
    return claudeResumeCommand(
      after.workspace,
      after.configOverridden ? after.config : undefined,
      after.nativeId,
    );
  }

  async context(id: string): Promise<Record<string, unknown>> {
    const record = this.#load(id);
    const native = record ? null : this.sessions.verifiedClaudeReadSource(id);
    if (native?.directoryMissing) throw new Error("session-directory-missing");
    const workspace = record ? (this.#validate(record), record.workspace) : native!.workspace;
    let sourceFile: string | null = null;
    if (!record?.fresh) {
      try {
        sourceFile = this.sessions.verifiedClaudeControlTarget(
          record?.nativeId ?? native!.nativeId,
          workspace,
        );
      } catch {
        // The source is optional display metadata. If it cannot be verified, omit
        // it without blocking the workspace context validated above. Never infer
        // a path or relax the separate control-path identity checks.
      }
    }
    return { available: true, cwd: workspace, sourceFile, projectId: null, branchAtCreation: null };
  }

  /** `retain` false keeps no cursor for the page, for stream snapshots (see SessionPaging.read). */
  async image(id: string, imageId: string) {
    const record = this.#load(id);
    if (!record || record.fresh) throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
    this.#validate(record);
    const result = await this.sessions.imageForNative(
      "claude-code",
      record.nativeId,
      record.workspace,
      imageId,
    );
    const latest = this.#load(id);
    if (
      !latest ||
      latest.nativeId !== record.nativeId ||
      latest.workspace !== record.workspace ||
      latest.workspaceId !== record.workspaceId ||
      latest.home !== record.home
    )
      throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
    this.#validate(latest);
    return result;
  }

  async endedTurns(id: string): Promise<LaneEndedTurn[]> {
    const record = this.#load(id);
    if (record) this.#validate(record);
    const native = record ? undefined : this.sessions.verifiedClaudeReadSource(id);
    const nativeId = record?.nativeId ?? native!.nativeId;
    const home =
      record?.home ?? resolveClaudeConfig(this.environment, userHome(this.environment)).dir;
    const transcript =
      record && !record.fresh
        ? this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace)
        : native?.transcript;
    return readClaudeWorkerEndedTurns(this.dataDir, home, nativeId, transcript);
  }

  #mayAwaitFirstTranscript(record: ClaudeRecord): boolean {
    return !record.adopted && !record.forkSourceNativeId && record.fingerprint === null;
  }

  async events(id: string, cursor: unknown, limit: unknown, retain = true): Promise<unknown> {
    const record = this.#load(id);
    if (record) {
      this.#validate(record);
      if (record.fresh || this.#missingHistory.confirmed(record))
        return {
          events: [],
          next_cursor: null,
          warnings: record.fresh ? [] : ["CLAUDE_TRANSCRIPT_MISSING"],
        };
      const count = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, Number(limit))) : 50;
      const page =
        typeof cursor !== "string" && this.#mayAwaitFirstTranscript(record)
          ? await this.sessions.claudeFirstEvents(record.nativeId, record.workspace, count, retain)
          : await this.sessions.eventsForNative(
              "claude-code",
              record.nativeId,
              record.workspace,
              typeof cursor === "string" ? cursor : null,
              count,
              undefined,
              retain,
            );
      const runner = typeof cursor !== "string" ? this.#runners.get(id) : undefined;
      const firstTurn = runner?.firstTurnItems() ?? [];
      if (!page) return { events: firstTurn.slice(-count), warnings: [] };
      const history = this.#turnMeta.withTurnEnds(record.nativeId, page);
      if (firstTurn.length && history.next_cursor === null) {
        const ids = new Set(history.events.map((item) => item.id));
        const pending = firstTurn.filter((item) => !ids.has(String(item.id)));
        if (pending.length)
          // The verified file may already have the prompt and still be waiting for its reply.
          return {
            events: [
              ...pending.filter((item) => item.kind === "user-message"),
              ...history.events,
              ...pending.filter((item) => item.kind === "agent-message"),
            ].slice(-count),
            warnings: history.warnings,
            ...(history.block_source_scope && { block_source_scope: history.block_source_scope }),
          };
        runner?.forgetFirstTurnItems();
      }
      return history;
    }
    const count = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, Number(limit))) : 50;
    return this.sessions.claudeEventsForSession(
      id,
      typeof cursor === "string" ? cursor : null,
      count,
      retain,
    );
  }

  /** Read-only children are always resolved from this verified parent, never from a supplied path. */
  async subagents(id: string, value: Record<string, unknown>): Promise<unknown> {
    const childId = value.operation === "subagent-events" ? value.subagentId : undefined;
    if (childId !== undefined && (typeof childId !== "string" || !/^[a-f0-9]{64}$/.test(childId)))
      throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
    if (
      value.cursor !== undefined &&
      value.cursor !== null &&
      (typeof value.cursor !== "string" || value.cursor.length > 1024)
    )
      throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
    if (
      value.limit !== undefined &&
      (!Number.isSafeInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 100)
    )
      throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
    const record = this.#load(id);
    const runner = this.#runners.get(id);
    let parent: SubagentParent;
    if (record) {
      this.#validate(record);
      parent = {
        sessionId: id,
        nativeId: record.nativeId,
        workspace: record.workspace,
        agent: "claude-code",
        transcript: record.fresh
          ? ""
          : this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace),
      };
    } else {
      const source = this.sessions.verifiedClaudeReadSource(id);
      parent = {
        sessionId: id,
        nativeId: source.nativeId,
        workspace: source.workspace,
        transcript: source.transcript,
        agent: "claude-code",
      };
    }
    const observed = (runner?.snapshot() ?? record?.snapshot)?.subagents;
    const observations: SubagentObservation[] = Array.isArray(observed)
      ? observed.map((entry: SubagentObservation) => ({
          ...entry,
          // A saved spawn is not proof that its worker survived this backend process.
          ...(!runner?.hasWorker &&
          ["starting", "running", "waiting-input", "waiting-approval"].includes(entry.status)
            ? { status: "unknown" as const, readable: false }
            : {}),
        }))
      : [];
    const cursor = typeof value.cursor === "string" ? value.cursor : null;
    const limit = typeof value.limit === "number" ? value.limit : 50;
    if (typeof childId !== "string")
      return this.sessions.subagentsForNative(parent, undefined, null, limit, observations);
    const callId = this.sessions.subagentObservationId(parent, childId, observations);
    const memory = callId ? runner?.subagentEvents(callId) : null;
    if (!cursor?.startsWith("subagent-memory-v1:")) {
      try {
        return await this.sessions.subagentsForNative(parent, childId, cursor, limit, observations);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== REMOTE_ERROR_CODES.subagentUnavailableDetail ||
          !memory
        )
          throw error;
      }
    }
    if (memory && (cursor === null || cursor.startsWith("subagent-memory-v1:"))) {
      const epoch = createHmac("sha256", this.store.sessions.identitySalt())
        .update(
          JSON.stringify([
            "subagent-memory",
            parent.sessionId,
            parent.nativeId,
            childId,
            runner!.subagentEpoch,
          ]),
        )
        .digest("hex");
      const prefix = `subagent-memory-v1:${childId}:${epoch}:`;
      if (cursor && !cursor.startsWith(prefix))
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      const encoded = cursor?.slice(prefix.length);
      if (encoded !== undefined && !/^[A-Za-z0-9_-]+$/.test(encoded))
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorInvalid);
      const anchor = encoded ? Buffer.from(encoded, "base64url").toString("utf8") : null;
      const offset =
        anchor === null ? memory.length : memory.findIndex((item) => item.id === anchor);
      if (offset < 0) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      const start = Math.max(0, offset - limit);
      return {
        version: 1,
        sessionId: id,
        subagentId: childId,
        epoch,
        events: memory.slice(start, offset),
        next_cursor: start ? prefix + Buffer.from(memory[start].id).toString("base64url") : null,
        warnings: ["SUBAGENT_LIVE_WINDOW"],
      };
    }
    return this.sessions.subagentsForNative(parent, childId, cursor, limit, observations);
  }

  /** Only invalidates observation projections; never proves ownership or control admission. */
  async historyVersion(id: string): Promise<string | null> {
    const record = this.#load(id);
    const indexed = this.store.sessions.get(id);
    const indexedIdentity = indexed
      ? [
          indexed.agent,
          indexed.workspace_id,
          indexed.sidechain,
          this.store.workspacePath(indexed.workspace_id),
        ]
      : null;
    let transcript: string;
    let identity: unknown[];
    if (record) {
      this.#validate(record);
      identity = [
        record.createdAt,
        record.nativeId,
        record.workspaceId,
        record.workspace,
        record.home,
        record.fresh,
      ];
      if (record.fresh) return JSON.stringify([id, indexedIdentity, identity, "empty"]);
      // Stored turn ends are part of what a history read returns.
      identity.push(this.#turnMetaRevisions.get(id) ?? 0);
      const verified = this.#mayAwaitFirstTranscript(record)
        ? this.sessions.claudeFirstTranscript(record.nativeId, record.workspace)
        : this.sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace);
      // The first turn's live projection can change independently of the native transcript.
      if (!verified || this.#runners.get(id)?.firstTurnItems().length) return null;
      transcript = verified;
    } else {
      const source = this.sessions.verifiedClaudeReadSource(id);
      transcript = source.transcript;
      identity = [source.nativeId, source.workspaceId, source.workspace];
    }
    const stat = lstatSync(transcript, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("invalid-Claude-transcript");
    return JSON.stringify([
      id,
      indexedIdentity,
      identity,
      transcript,
      ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String),
    ]);
  }

  #rememberConfirmedOptions(id: string): void {
    const runner = this.#runners.get(id);
    const selection = runner && this.#runnerSelections.get(runner);
    rememberClaudeConfirmedOptions(this.#hostState, id, runner, selection);
  }

  async #prepareSettings(value: Record<string, unknown>, id: string) {
    const revision = prepareClaudeSettingsRevision(value, this.bootId);
    if (!supportsClaudeManagedRunner()) throw new Error("platform-unsupported");
    const cliVersion = await this.#installationVersion();
    if (!cliVersion || !supportsClaudeVersion(cliVersion, "2.1.286"))
      throw new Error("unsupported-Claude-version");
    const remembered = this.#observedHostState(id).lastConfirmedOptions?.options;
    if (!this.#runners.get(id)?.hasWorker) {
      const { source } = await this.#inactiveSettingsSource(id, revision);
      if (remembered) return this.settingsState(id);
      const catalog = await this.#readNewSessionCatalog(
        source.workspace,
        cliVersion,
        false,
        undefined,
        catalogResumeSession(this.#load(id)),
      );
      if (!catalog?.settingsAcknowledged) throw new Error("claude-startup-models-unavailable");
      await this.#inactiveSettingsSource(id, revision, source);
      return this.settingsState(id, catalog);
    }
    const owned = this.#ownerLocks.has(id);
    if (!owned) {
      const release = this.#tryLock(id);
      if (!release) throw new Error("session-managed-by-another-runtime");
      this.#ownerLocks.set(id, release);
    }
    try {
      // The record may have changed while acquiring the lease. As with send, validate the
      // authoritative record after acquiring it before any process is prepared.
      let record = this.#load(id);
      if (!record || record.released) throw new Error("session-unavailable");
      this.#validate(record);
      const live = await this.#live(id, true);
      if (live.status === "outcome-unknown" || claudeHasPendingOwnership(this.dataDir, id))
        throw new Error("control-outcome-unconfirmed");
      if (live.revision !== revision) throw new Error("stale-Claude-revision");
      if (live.status !== "idle" || live.activity === "compacting") throw new Error("session-busy");
      if (live.ownershipReason) throw new Error(String(live.ownershipReason));
      // The live read can recover a proved, interrupted startup. Prepare from that durable
      // revision rather than the pre-recovery snapshot captured above.
      record = this.#load(id);
      if (!record || record.released) throw new Error("session-unavailable");
      this.#validate(record);
      try {
        await this.#prepareRunner(record);
      } catch (error) {
        // A fresh startup probe can reject ownership after the cached idle preflight.
        this.#ownershipCache.forget(id);
        try {
          await this.#publishCurrentState(id);
        } catch {
          // A failed best-effort notification must not replace the original startup error.
        }
        throw error;
      }
      // Success and cleanup callbacks run before the startup guard clears. Publish the
      // authoritative terminal state afterward, including any new unknown/owner fence.
      await this.#publishCurrentState(id);
      return this.settingsState(id);
    } finally {
      if (!owned && !this.#runners.has(id)) {
        this.#ownerLocks.get(id)?.();
        this.#ownerLocks.delete(id);
      }
    }
  }

  #inactiveDraftAvailable(id: string, live: Record<string, unknown>, hasWorker?: boolean) {
    const ownership = live.ownershipReason;
    const externalOwner =
      ownership === "claude-owner-busy" ||
      ownership === "claude-background-session-running" ||
      ownership === "owner-opened-elsewhere";
    return (
      !(hasWorker ?? this.#runners.get(id)?.hasWorker) &&
      live.status === "idle" &&
      live.activity !== "compacting" &&
      (!ownership || externalOwner) &&
      (!live.reason || (externalOwner && live.reason === ownership))
    );
  }

  async #inactiveSettingsSource(
    id: string,
    expectedRevision: number,
    previous?: {
      workspaceId: string;
      workspace: string;
      nativeId: string;
      generation: string | null;
    },
  ) {
    this.#ownershipCache.forget(id);
    const live = await this.#live(id, true);
    const record = this.#load(id);
    if (this.#runners.get(id)?.hasWorker) throw new Error("stale-Claude-revision");
    if (claudeHasPendingOwnership(this.dataDir, id)) throw new Error("control-outcome-unconfirmed");
    if (live.revision !== expectedRevision) throw new Error("stale-Claude-revision");
    if (!this.#inactiveDraftAvailable(id, live))
      throw new Error(typeof live.reason === "string" ? live.reason : "session-busy");
    if (record) this.#validate(record);
    const native = record ? null : this.sessions.verifiedClaudeReadSource(id);
    const source = {
      workspaceId: record?.workspaceId ?? native!.workspaceId,
      workspace: record?.workspace ?? native!.workspace,
      nativeId: record?.nativeId ?? native!.nativeId,
      generation: record ? stableJson([record.createdAt, record.released, record.fresh]) : null,
    };
    if (
      native?.directoryMissing ||
      source.nativeId !== live.sourceSessionId ||
      source.workspaceId !== live.workspaceId ||
      (previous &&
        (source.nativeId !== previous.nativeId ||
          source.workspaceId !== previous.workspaceId ||
          source.generation !== previous.generation ||
          pathIdentity(source.workspace) !== pathIdentity(previous.workspace)))
    )
      throw new Error("unverified-session-identity");
    return { source, live };
  }

  /** Without a worker, settings are applied when the next turn restores the native session. */
  async #stageInactiveSettings(value: Record<string, unknown>, id: string) {
    this.#privateDirectory(true);
    if (!this.#ownerLocks.has(id)) {
      const release = this.#tryLock(id);
      if (!release) throw new Error("session-managed-by-another-runtime");
      this.#ownerLocks.set(id, release);
    }
    const expectedRevision = value.expectedRevision as number;
    const { source } = await this.#inactiveSettingsSource(id, expectedRevision);
    const state = this.#hostState.read(id);
    let next = readClaudeHostSettingsInput(value, state);
    if (
      value.permissionMode !== undefined ||
      value.model !== undefined ||
      value.resetDefaults === true
    )
      this.#startupDiscovery.invalidateAutoPermission(source.workspace);
    if (
      value.resetDefaults !== true &&
      (value.model !== undefined || typeof value.effort === "string")
    ) {
      const version = await this.#installationVersion();
      if (!version || !supportsClaudeVersion(version, "2.1.286"))
        throw new Error("unsupported-Claude-version");
      const catalog =
        state.lastConfirmedOptions?.options ??
        (await this.#readNewSessionCatalog(
          source.workspace,
          version,
          false,
          undefined,
          catalogResumeSession(this.#load(id)),
        ));
      if (!catalog?.models.length) throw new Error("claude-startup-models-unavailable");
      next = verifyClaudeCatalogSelection(next, catalog);
    }
    if (
      next.permissionMode === "auto" &&
      (value.permissionMode === "auto" || value.model !== undefined) &&
      !(await this.#autoPermissionAvailable(
        source.workspace,
        next.model ?? this.#savedTranscript.model(id) ?? null,
        true,
      ))
    )
      throw new Error("unsupported-permission-mode");
    const { live } = await this.#inactiveSettingsSource(id, expectedRevision, source);
    const result = this.#hostState.command(id, value, source.workspaceId, (host) => {
      // The public revision also includes the persisted native snapshot. The transaction
      // compares only the host baseline captured before the asynchronous catalog read.
      if (host.revision !== state.revision) throw new Error("stale-Claude-revision");
      commitClaudeSettings(host, next, live.turnId, value.resetDefaults);
      return {
        settings: next,
        appliesTo: "next-turn",
        ...(value.resetDefaults !== true && { revision: expectedRevision + 1 }),
      };
    });
    this.#sendHistory.settings(
      id,
      live,
      this.#load(id),
      this.#hostState.read(id),
      state.revision,
      isClaudeWorkerControl(value) ? undefined : String(value.deviceId),
    );
    this.#runners.delete(id);
    this.#goalRunners.delete(id);
    this.#leadToolKeys.delete(id);
    const currentLive = projectStagedClaudeSettings(
      live,
      state,
      next,
      expectedRevision + 1,
      value.resetDefaults,
    );
    this.#publishConversationEvent?.(id, "state", currentLive, currentLive);
    return result;
  }

  async settingsState(
    id: string,
    prepared?: ClaudeRunnerOptionsSnapshot | "refresh",
  ): Promise<Record<string, unknown>> {
    let snapshot!: ReturnType<typeof captureClaudeSettings>;
    const live = await this.#live(id, true, 0, false, (captured) => {
      snapshot = captured;
    });
    if (isObject(live.settings) && live.settings.applicationStatus === "unknown")
      return { ...live.settings, revision: live.revision, executionMode: "claude-managed" };
    const cliVersion = live.cliVersion;
    if (typeof cliVersion !== "string" || !supportsClaudeVersion(cliVersion, "2.1.286"))
      return { available: false, reason: "unsupported-Claude-version", revision: live.revision };
    const { host: state, record, runner, blocked: settingsBlocked, native, hasWorker } = snapshot;
    const inactiveDraft = this.#inactiveDraftAvailable(id, live, hasWorker) && !settingsBlocked;
    let importedCatalog: ClaudeRunnerOptionsSnapshot | undefined;
    if (inactiveDraft && !native) {
      const workspace = record?.workspace ?? this.sessions.verifiedClaudeReadSource(id).workspace;
      const resume = catalogResumeSession(record);
      if (prepared === "refresh") {
        importedCatalog = await this.#readNewSessionCatalog(
          workspace,
          cliVersion,
          false,
          undefined,
          resume,
        ).catch(() => undefined);
        if (!importedCatalog?.settingsAcknowledged || !importedCatalog.models.length)
          throw new Error(REMOTE_ERROR_CODES.claudeStartupModelsUnavailable);
        return this.settingsState(id, importedCatalog);
      } else
        importedCatalog = prepared ?? this.#cachedNewSessionCatalog(workspace, cliVersion, resume);
    }
    const models = importedCatalog?.models ?? native?.models ?? [];
    const model = state.settings.model;
    const selected = {
      model: model ? (claudeModelOption(models, model)?.value ?? model) : null,
      effort: state.settings.effort ?? null,
      permissionMode: state.settings.permissionMode ?? null,
    };
    const { current } = snapshot.settings;
    const missingHandoverModel = record?.terminalHandover && !model && !current.model;
    const historicalModel =
      !record?.terminalHandover && !hasWorker && !current.model
        ? this.#savedTranscript.model(id)
        : undefined;
    const defaults = missingHandoverModel ? undefined : importedCatalog?.settings;
    const idle = live.status === "idle" && live.activity !== "compacting";
    const changed = () => {
      if (!this.#shuttingDown && this.#runners.get(id) === runner)
        this.#publishConversationEvent?.(id, "invalidate", { domains: ["settings"] });
    };
    const mutable =
      inactiveDraft ||
      (!settingsBlocked &&
        hasWorker &&
        record?.released === false &&
        !live.ownershipReason &&
        (idle || this.#canStageRunningSettings(id, live)));
    const autoModel = selected.model ?? current.model ?? historicalModel ?? defaults?.model;
    const autoOption = claudeModelOption(models, autoModel ?? "default");
    const autoAvailable =
      mutable &&
      autoOption?.supportsAutoMode === true &&
      this.#observeAutoPermission(
        id,
        record?.workspace ?? this.sessions.verifiedClaudeReadSource(id).workspace,
        cliVersion,
        autoModel ?? null,
      );
    return projectClaudeSettingsMenu(live, snapshot, models, selected, defaults, historicalModel, {
      mutable,
      auto: autoAvailable,
      restoreDefaults:
        mutable &&
        (!state.nativeHandoverModel ||
          inactiveDraft ||
          (idle &&
            !this.#goalEndpoints.has(id) &&
            runner?.canRestoreNativeDefaults(changed) === true)),
    });
  }

  #nativeTarget(id: string, verifyStoredTranscript = false) {
    return readClaudeNativeTarget(
      this.sessions,
      this.store.sessions,
      id,
      this.#validatedRecord(id),
      verifyStoredTranscript,
    );
  }

  #resolveNative(id: string) {
    const target = this.#nativeTarget(id);
    const managed = this.#load(id);
    return {
      ...target,
      fingerprint: managed?.fresh
        ? claudeFreshFingerprint(managed)
        : this.#targetFingerprint(target.nativeId, target.workspace),
    };
  }
}
