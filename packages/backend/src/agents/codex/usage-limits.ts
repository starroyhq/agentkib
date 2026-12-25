import { randomUUID } from "node:crypto";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { z } from "zod";
import {
  claimManagedCommand,
  finishManagedCommand,
  listManagedUsageLimits,
  readManagedUsageLimit,
  saveManagedUsageLimit,
} from "../../managed-ledger";
import { queueReadFactsChanged } from "../../sessions/queue-read-world";
import { writeReadDeliveryFacts } from "../../sessions/read-delivery-write";
import { PROJECT_AGENT_LOCAL_OWNER } from "../../orchestration-request";
import type { managedControlSchema } from "../../sessions/control-admission";
import {
  AUTO_CONTINUE_TEXT,
  armUsageLimit,
  codexUsageLimitHit,
  holdUsageLimit,
  parseUsageLimit,
  usageLimitArmable,
  usageLimitAutoContinue,
  UsageLimitResumeSpacing,
  usageLimitTimerDelay,
  usageLimitView,
  type UsageLimit,
  type UsageLimitView,
} from "../../usage-limit";
import { usageLimitAccountChanged, usageLimitAccountKey } from "../../sessions/usage-limit-account";
import {
  CODEX_ACCOUNT_LIMIT_METHOD,
  CODEX_ACCOUNT_LIMIT_PARAMS,
  CODEX_ACCOUNT_SESSIONS_METHOD,
  codexAccountUpdateChangesIdentity,
  type CodexAppServerSession,
} from "./codex-app-server";
import type { EndedTurn } from "./codex-external-turns";
import { codexUserTaskRequestId } from "./codex-worker-command";
import { codexCredentialVersion } from "./codex-send-auth";
import type { ManagedCodexState } from "./managed-codex-state";
import type { ManagedRecord } from "./managed-records";
import { isLocalCodexSender } from "./owner-wait";

type UsageLimitRequest = Pick<
  z.infer<typeof managedControlSchema>,
  "sessionId" | "requestId" | "deviceId" | "operation" | "runtimeBootId" | "expectedRevision"
>;
type UsageLimitRecord = Pick<ManagedRecord, "workspace_id"> | undefined;

type CodexUsageLimitDependencies = {
  dataDir: string;
  runtimeBootId: string;
  isShuttingDown(): boolean;
  userDelegationPaused?(sessionId: string): boolean;
  readLive(sessionId: string): Promise<Record<string, unknown>>;
  controlSession(value: Record<string, unknown>, restrictNativePolicy: boolean): Promise<unknown>;
  publishLimit(sessionId: string, view: UsageLimitView | null): void;
  limitEnded(sessionId: string): void;
  home(): string;
  readAccountLimit(sessionId: string): Promise<unknown>;
  readAccount?(sessionId: string): Promise<unknown>;
  readColdLeadQuota?(sessionId: string): Promise<unknown>;
  accountSalt?(): string;
  target?(
    sessionId: string,
    mode?: "no-wait",
  ): { stored: object | null; indexed?: { archived?: boolean } | null };
  endedTurns?(sessionId: string): Promise<EndedTurn[]>;
  reloadIdleRunner(sessionId: string): Promise<void>;
};

export { CODEX_ACCOUNT_LIMIT_METHOD, CODEX_ACCOUNT_LIMIT_PARAMS, CODEX_ACCOUNT_SESSIONS_METHOD };
const localUsageLimitOwner = (deviceId: string): boolean =>
  isLocalCodexSender(deviceId || undefined) || deviceId === PROJECT_AGENT_LOCAL_OWNER;
const THIRTY_MINUTES_MS = 30 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
const FIRST_RETRY_MS = 60_000;

type CodexUsageHold = {
  limit: UsageLimit;
  savedAt: number;
  probe?: { since: number; delay: number };
  timer?: ReturnType<typeof setTimeout>;
  continuing?: string;
  restoredCredentialVersion?: string;
  pendingRead?: { cancelled: boolean };
  hostedRestricted?: boolean;
};

type HostQueueSender = {
  requestId: string;
  deviceId: string;
  restrictNativePolicy: boolean;
  turnId?: string;
  revoked?: true;
};

function nonblankAccountField(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function activeCodexUsageAccount(read: unknown) {
  if (
    !isObject(read) ||
    !nonblankAccountField(read.activeSessionId) ||
    !Array.isArray(read.sessions)
  )
    return;
  const [current, duplicate] = read.sessions.filter(
    (value: unknown) =>
      isObject(value) && value.sessionId === read.activeSessionId && value.isActive === true,
  );
  if (
    duplicate ||
    !nonblankAccountField(current?.userId) ||
    !nonblankAccountField(current.selectedWorkspaceAccountId)
  )
    return;
  return {
    sessionId: read.activeSessionId,
    userId: current.userId,
    workspace: current.selectedWorkspaceAccountId,
  };
}

export function codexUsageLimitAccount(read: unknown, salt: () => string): string | null {
  const current = activeCodexUsageAccount(read);
  return current
    ? usageLimitAccountKey(salt(), "codex", [current.userId, current.workspace])
    : null;
}

function coldLeadQuotaAllowed(evidence: unknown): boolean {
  if (!isObject(evidence) || !isObject(evidence.quota)) return false;
  const before = activeCodexUsageAccount(evidence.before);
  const after = activeCodexUsageAccount(evidence.after);
  // A reply without an accountId still needs matching active identities on the same connection.
  return (
    !!before &&
    !!after &&
    before.sessionId === after.sessionId &&
    before.userId === after.userId &&
    before.workspace === after.workspace &&
    (evidence.quota.accountId == null || evidence.quota.accountId === after.workspace) &&
    evidence.quota.ordinaryUsageAllowed === true
  );
}

export class CodexUsageLimits {
  /**
   * The usage limit each managed Codex session's last turn met, and the continue armed for it
   * The durable record survives a host restart.
   * `continuing` is the request of the continue AgentKib sent, until that turn ends.
   */
  #limits = new Map<string, CodexUsageHold>();
  /** The device whose message each managed Codex session last took. */
  #senders = new Map<string, { deviceId: string; restrictNativePolicy: boolean }>();
  // A hosted add can overlap the preceding turn's terminal. Keep the queued sender
  // off the session default until native evidence identifies the turn it owns.
  #hostQueueSenders = new Map<string, HostQueueSender>();
  #credentialVersion?: string;
  #refreshing?: { result: Promise<boolean>; workers: Set<string> };
  #accountProbe?: { version: string; result: Promise<string | null> };
  #resumeSpacing = new UsageLimitResumeSpacing();
  #restored = false;
  #runnerCredentials = new WeakMap<
    Pick<CodexAppServerSession, "request">,
    {
      version: string | undefined;
      account?: Promise<string | null>;
    }
  >();
  #checkRestoredAccount = false;
  #emptyLeadChecks = new Map<
    string,
    {
      version: string;
      retryAt: number;
      result: Promise<boolean>;
    }
  >();

  constructor(private readonly dependencies: CodexUsageLimitDependencies) {}

  #restore(): void {
    if (this.#restored) return;
    const rows = listManagedUsageLimits(this.dependencies.dataDir, "codex");
    this.#credentialVersion ??= this.#credentials();
    for (const { session_id, record, saved_at } of rows) {
      const stored = JSON.parse(record);
      const limit = parseUsageLimit(stored, "codex");
      if (!limit) continue;
      if (this.#targetGone(session_id)) {
        saveManagedUsageLimit(this.dependencies.dataDir, session_id, null);
        continue;
      }
      // A prior runtime's in-process permission check cannot authorize a remote write.
      this.#checkRestoredAccount ||= !!limit.accountKey;
      const remote =
        limit.bootId !== this.dependencies.runtimeBootId && !localUsageLimitOwner(limit.deviceId);
      const restored =
        remote && limit.continueAt !== null
          ? { ...limit, continueAt: null, manual: "restarted" as const }
          : limit;
      const since = stored.quotaProbeStartedAt;
      const probe =
        Number.isSafeInteger(since) && since > 0 ? { since, delay: FIRST_RETRY_MS } : undefined;
      this.#arm(session_id, restored, { persist: false, publish: false, savedAt: saved_at, probe });
    }
    this.#restored = true;
  }

  stopTimers(): void {
    for (const entry of this.#limits.values()) clearTimeout(entry.timer);
  }

  resumeDueUsageLimit(sessionId: string): void {
    const held = this.#limits.get(sessionId);
    if (held && !held.continuing && held.limit.continueAt !== null)
      this.#arm(sessionId, held.limit, {
        savedAt: held.savedAt,
        probe: held.probe,
        persist: false,
        publish: false,
      });
  }

  forget(sessionId: string): void {
    this.#hostQueueSenders.delete(sessionId);
    this.#emptyLeadChecks.delete(sessionId);
    try {
      this.#restore();
      if (this.#limits.has(sessionId)) this.#arm(sessionId, null);
    } catch {
      // Archive and deletion already committed. A later quota scan can retry cleaning the row.
    }
  }

  #targetGone(sessionId: string, mode?: "no-wait"): boolean {
    const target = this.dependencies.target?.(sessionId, mode);
    return (
      !!target &&
      ((target.stored && "archived" in target.stored && target.stored.archived === true) ||
        target.indexed?.archived === true ||
        (!target.stored && !target.indexed))
    );
  }

  async #usedSinceSave(sessionId: string, savedAt: number): Promise<boolean | undefined> {
    const turns = await this.dependencies.endedTurns?.(sessionId).catch(() => null);
    if (turns === null) return undefined;
    // Use the new turn's start, so a delayed native terminal frame from the limited turn
    // cannot erase its own hold.
    return (
      turns?.some(
        ({ startedAt, endedAt }) =>
          Date.parse(startedAt ?? "") > savedAt && Date.parse(endedAt ?? "") > savedAt,
      ) === true
    );
  }

  view(sessionId: string): UsageLimitView | null {
    this.#restore();
    const held = this.#limits.get(sessionId);
    return usageLimitView(held?.pendingRead ? null : held?.limit, this.dependencies.runtimeBootId);
  }

  #observableLimit(sessionId: string, mode?: "no-wait"): UsageLimit | undefined {
    if (this.#restored || this.#limits.has(sessionId)) return this.#limits.get(sessionId)?.limit;
    const stored = readManagedUsageLimit(this.dependencies.dataDir, sessionId, mode);
    if (!stored || this.#targetGone(sessionId, mode)) return;
    const limit = parseUsageLimit(stored.limit, "codex");
    return limit &&
      limit.bootId !== this.dependencies.runtimeBootId &&
      !localUsageLimitOwner(limit.deviceId) &&
      limit.continueAt !== null
      ? { ...limit, continueAt: null, manual: "restarted" }
      : (limit ?? undefined);
  }

  canCancel(sessionId: string): boolean {
    return typeof this.#observableLimit(sessionId)?.continueAt === "number";
  }

  canContinue(sessionId: string): boolean {
    return usageLimitArmable(this.#observableLimit(sessionId), this.dependencies.runtimeBootId);
  }

  observeContinueCapabilities(sessionId: string): [cancel: boolean, resume: boolean] {
    const limit = this.#observableLimit(sessionId, "no-wait");
    return [
      typeof limit?.continueAt === "number",
      usageLimitArmable(limit, this.dependencies.runtimeBootId),
    ];
  }

  beforeControl(request: UsageLimitRequest, restrictNativePolicy: boolean): void {
    if (!["send", "queue-add", "steer", "goal-resume"].includes(request.operation)) return;
    this.#restore();
    // The person's message takes over from a continue armed after a usage limit.
    // Only the record changes here: the live revision this control was checked against stays,
    // and the turn it starts clears what the state shows.
    const held = this.#limits.get(request.sessionId);
    if (request.operation !== "queue-add" && held && held.continuing !== request.requestId)
      this.#arm(request.sessionId, null, { publish: false });
    if (request.deviceId)
      this.#senders.set(request.sessionId, {
        deviceId: request.deviceId,
        restrictNativePolicy,
      });
  }

  hostQueueAttempt(
    { sessionId, requestId, deviceId }: UsageLimitRequest,
    restrictNativePolicy: boolean,
    beforeDispatch: () => void,
  ) {
    return {
      beforeWrite: () => {
        beforeDispatch();
        if (deviceId)
          this.#hostQueueSenders.set(sessionId, { requestId, deviceId, restrictNativePolicy });
      },
      started: (turnId: string) => this.observeHostQueueStart(sessionId, requestId, turnId),
      refused: () => {
        const staged = this.#hostQueueSenders.get(sessionId);
        if (staged?.requestId === requestId && !staged.turnId)
          this.#hostQueueSenders.delete(sessionId);
      },
    };
  }

  observeHostQueueStart(sessionId: string, requestId: string, turnId: string): void {
    const staged = this.#hostQueueSenders.get(sessionId);
    if (staged?.requestId === requestId) staged.turnId ??= turnId;
  }

  #takeHostQueueSender(
    sessionId: string,
    turn: Record<string, unknown>,
  ): HostQueueSender | undefined {
    const staged = this.#hostQueueSenders.get(sessionId);
    if (
      !staged ||
      typeof turn.id !== "string" ||
      (staged.turnId === undefined
        ? !Array.isArray(turn.items) ||
          !turn.items.some((item) => codexUserTaskRequestId(item) === staged.requestId)
        : staged.turnId !== turn.id)
    )
      return undefined;
    this.#hostQueueSenders.delete(sessionId);
    return staged;
  }

  cancel(request: UsageLimitRequest, record: UsageLimitRecord, fingerprint: string) {
    return this.#choose(request, record, fingerprint, (limit) =>
      limit.continueAt === null ? null : { ...limit, continueAt: null, manual: "cancelled" },
    );
  }

  continue(request: UsageLimitRequest, record: UsageLimitRecord, fingerprint: string) {
    return this.#choose(request, record, fingerprint, (limit) => {
      const armed = armUsageLimit(limit, { bootId: this.dependencies.runtimeBootId });
      return armed && { ...armed, deviceId: request.deviceId ?? "" };
    });
  }

  projectLive(sessionId: string, live: Record<string, unknown>, worker = false) {
    if (live.executionMode !== "codex-managed") return live;
    return {
      ...live,
      usageLimit: this.view(sessionId),
      ...(worker && this.#limits.get(sessionId)?.pendingRead && { usageLimitPending: true }),
    };
  }

  /**
   * After a managed Codex turn: one that met the account's usage limit is held, with the continue
   * armed as `usage-limit.ts` says; a turn that completes ends the hold.
   */
  onTurnCompleted(
    sessionId: string,
    session: Pick<CodexAppServerSession, "request">,
    limited: ManagedCodexState["limitedTurn"],
    turn: Record<string, unknown>,
  ): void {
    const sender = this.#takeHostQueueSender(sessionId, turn);
    if (limited && limited.turnId === turn.id) {
      void this.#hold(sessionId, session, limited.message, sender).catch(() => undefined);
      return;
    }
    if (turn.status === "completed" && !turn.error && this.#limits.has(sessionId)) {
      this.#arm(sessionId, null);
      this.dependencies.limitEnded(sessionId);
    }
  }

  /** Whether a managed Codex session waits for its usage limit to reset. */
  isLimited(sessionId: string): boolean {
    this.#restore();
    const held = this.#limits.get(sessionId);
    return !!held && !held.continuing;
  }

  observeHostQueueHold(sessionId: string): boolean {
    return this.#observableLimit(sessionId, "no-wait") !== undefined;
  }

  blocksHostQueue(sessionId: string): boolean {
    this.#restore();
    return this.#limits.has(sessionId);
  }

  trackRunnerAccount(session: Pick<CodexAppServerSession, "request">): void {
    const version = this.#credentials();
    this.#runnerCredentials.set(session, { version });
  }

  probeQueuedRunnerAccount(session: Pick<CodexAppServerSession, "request">): void {
    const runner = this.#runnerCredentials.get(session);
    // Learn the original login only after an accepted enqueue, never on the first-send path.
    if (!runner || runner.account || this.#credentials() !== runner.version) return;
    const version = runner.version;
    runner.account = this.#accountKey(
      session.request(CODEX_ACCOUNT_SESSIONS_METHOD, {}, undefined, 1_000),
    )
      .then((key) => (this.#credentials() === version ? key : null))
      .catch(() => null);
  }

  async prepareQueueAdmission(
    sessionId: string,
    session: Pick<CodexAppServerSession, "request">,
  ): Promise<() => void> {
    const runner = this.#runnerCredentials.get(session);
    const version = this.#credentials();
    if (runner && version !== undefined && version !== runner.version) {
      const previous = await runner.account;
      if (previous && version === this.#credentials()) {
        const current = await this.#accountKey(this.dependencies.readAccount?.(sessionId));
        if (current === previous && version === this.#credentials()) runner.version = version;
      }
    }
    return () => {
      this.assertQueueAdmission(sessionId);
      // Only positive account evidence may reuse a runner after the credentials change.
      if (version !== this.#credentials() || (runner && runner.version !== version))
        throw new Error(REMOTE_ERROR_CODES.accountUnavailable);
    };
  }

  assertQueueAdmission(sessionId: string): void {
    if (this.isLimited(sessionId)) throw new Error(REMOTE_ERROR_CODES.workerUsageLimited);
  }

  isAutomaticContinue(sessionId: string, requestId: string): boolean {
    return this.#limits.get(sessionId)?.continuing === requestId;
  }

  assertAutomaticContinueDispatch(sessionId: string, requestId: string): void {
    const hold = this.#limits.get(sessionId);
    if (hold?.continuing !== requestId) return;
    if (this.dependencies.userDelegationPaused?.(sessionId))
      throw new Error(REMOTE_ERROR_CODES.delegationPaused);
    if (
      hold.restoredCredentialVersion !== undefined &&
      hold.restoredCredentialVersion !== this.#credentials()
    )
      throw new Error(REMOTE_ERROR_CODES.accountUnavailable);
  }

  #credentials(): string | undefined {
    try {
      return codexCredentialVersion(this.dependencies.home());
    } catch {
      return undefined;
    }
  }

  observeAccountUpdate(reason: unknown): void {
    // Keychain changes can leave the credentials file watermark unchanged.
    if (codexAccountUpdateChangesIdentity(reason)) this.#emptyLeadChecks.clear();
    this.observeAccount(true);
  }

  observeAccount(nativeUpdate = false): void {
    try {
      this.#restore();
    } catch {
      // The next maintenance tick can retry reading the ledger.
      return;
    }
    const sessionId = this.#limits.keys().next().value;
    if (!sessionId || this.#refreshing) return;
    const version = this.#credentials();
    if (this.#checkRestoredAccount) {
      this.#checkRestoredAccount = false;
      if (!nativeUpdate && version === this.#credentialVersion) {
        void this.#refresh(sessionId, undefined, true).catch(() => undefined);
        return;
      }
    }
    if (!nativeUpdate && (version === undefined || version === this.#credentialVersion)) return;
    this.#credentialVersion = version;
    void this.#refresh(sessionId).catch(() => undefined);
  }

  refreshWorker(sessionId: string, scope?: "cold-lead"): Promise<boolean> {
    this.#restore();
    return scope === "cold-lead"
      ? this.#checkEmptyLead(sessionId)
      : this.#refresh(sessionId, sessionId);
  }

  /** A persisted orchestration hold can outlive the provider's quota record. */
  #checkEmptyLead(id: string): Promise<boolean> {
    const version = this.#credentials();
    const current = () =>
      !this.dependencies.isShuttingDown() &&
      !this.#targetGone(id) &&
      !this.#limits.has(id) &&
      this.#credentials() === version;
    if (version === undefined || !current()) return Promise.resolve(false);
    const previous = this.#emptyLeadChecks.get(id);
    if (previous?.version === version && previous.retryAt > Date.now()) return previous.result;
    const check = {
      version,
      retryAt: Infinity,
      result: Promise.resolve()
        .then(async (): Promise<boolean> => {
          if (this.#emptyLeadChecks.get(id) !== check || !current()) return false;
          const evidence = await this.dependencies.readColdLeadQuota?.(id);
          return (
            this.#emptyLeadChecks.get(id) === check && current() && coldLeadQuotaAllowed(evidence)
          );
        })
        .catch(() => false),
    };
    this.#emptyLeadChecks.set(id, check);
    void check.result.then((matched) => {
      if (this.#emptyLeadChecks.get(id) !== check) return;
      if (matched) this.#emptyLeadChecks.delete(id);
      else check.retryAt = Date.now() + 60_000;
    });
    return check.result;
  }

  #refresh(sessionId: string, workerId?: string, checkRestored = false): Promise<boolean> {
    if (this.dependencies.isShuttingDown() || this.#limits.get(sessionId)?.pendingRead)
      return Promise.resolve(false);
    if (this.#refreshing) {
      if (workerId) this.#refreshing.workers.add(workerId);
      return this.#refreshing.result;
    }
    if (!this.#limits.has(sessionId)) return Promise.resolve(true);
    const workers = new Set(workerId ? [workerId] : []);
    const result = this.#refreshAccount(sessionId, workers, checkRestored).finally(() => {
      this.#refreshing = undefined;
    });
    this.#refreshing = { workers, result };
    return result;
  }

  async #refreshAccount(
    sessionId: string,
    workers: ReadonlySet<string>,
    checkRestored: boolean,
  ): Promise<boolean> {
    const version = this.#credentials();
    const held = new Map([...this.#limits].filter(([, entry]) => !entry.pendingRead));
    const read = await this.dependencies.readAccountLimit(sessionId).catch(() => null);
    const accountKey = await this.#readAccountKey(sessionId, version);
    if (!isObject(read) || version !== this.#credentials() || this.dependencies.isShuttingDown())
      return false;
    // Codex validates this field against the active account. A missing field or a
    // reset time that has passed does not prove that ordinary usage is available.
    if (read.ordinaryUsageAllowed !== true && read.ordinaryUsageAllowed !== false) return false;
    this.#credentialVersion = version;
    const recovered: string[] = [];
    const now = Date.now();
    const armedAfterReset = (limit: UsageLimit) =>
      read.ordinaryUsageAllowed === true &&
      !usageLimitAccountChanged(limit.accountKey, accountKey) &&
      limit.continueAt !== null &&
      limit.resetsAt !== null &&
      limit.resetsAt <= now;
    const refresh = async (id: string, entry: NonNullable<ReturnType<typeof held.get>>) => {
      const current = () => this.#limits.get(id) === entry && !entry.continuing;
      if (!current()) return;
      const changed = usageLimitAccountChanged(entry.limit.accountKey, accountKey);
      if (changed && entry.limit.bootId !== this.dependencies.runtimeBootId) {
        this.#arm(id, null);
        recovered.push(id);
        return;
      }
      if (checkRestored && !changed && !workers.has(id)) return;
      const hit = codexUsageLimitHit(read, entry.limit.message);
      if (read.ordinaryUsageAllowed === true) {
        // The runner that hit the hold may still have the previous auth cached.
        // Close only idle children, using the ordinary managed teardown fence.
        try {
          await this.dependencies.reloadIdleRunner(id);
        } catch {
          return;
        }
        if (!current() || version !== this.#credentials() || this.dependencies.isShuttingDown())
          return;
        this.#arm(id, null);
        recovered.push(id);
      } else if (
        hit.resetsAt !== entry.limit.resetsAt ||
        hit.kind !== entry.limit.kind ||
        hit.scope !== entry.limit.scope ||
        changed
      ) {
        const limit = {
          ...entry.limit,
          ...hit,
          accountKey: accountKey ?? entry.limit.accountKey,
          ...(changed ? { autoContinues: 0 } : {}),
        };
        this.#arm(id, limit.continueAt === null ? limit : this.#updatedContinue(limit));
      }
    };
    await Promise.all(
      [...held]
        .filter(([, entry]) => !armedAfterReset(entry.limit))
        .map(([id, entry]) => refresh(id, entry)),
    );
    // Preserve other sessions' armed resumes. A background probe's session is only a lookup key.
    for (const id of workers) {
      const entry = held.get(id);
      if (entry && armedAfterReset(entry.limit)) await refresh(id, entry);
    }
    for (const id of recovered) this.dependencies.limitEnded(id);
    return true;
  }

  #updatedContinue(limit: UsageLimit): UsageLimit {
    return holdUsageLimit("codex", limit, {
      deviceId: limit.deviceId,
      bootId: limit.bootId,
      accountKey: limit.accountKey,
      previous: limit,
      autoContinue: usageLimitAutoContinue(this.dependencies.dataDir),
    });
  }

  #readAccountKey(sessionId: string, version: string | undefined): Promise<string | null> {
    if (version === undefined || !this.dependencies.readAccount) return Promise.resolve(null);
    if (this.#accountProbe?.version === version) return this.#accountProbe.result;
    const probe = {
      version,
      result: this.#accountKey(this.dependencies.readAccount(sessionId)).finally(() => {
        if (this.#accountProbe === probe) this.#accountProbe = undefined;
      }),
    };
    this.#accountProbe = probe;
    return probe.result;
  }

  async #accountKey(read?: Promise<unknown>): Promise<string | null> {
    if (!read || !this.dependencies.accountSalt) return null;
    return codexUsageLimitAccount(await read.catch(() => null), this.dependencies.accountSalt);
  }

  async #hold(
    sessionId: string,
    session: Pick<CodexAppServerSession, "request">,
    message: string,
    hosted?: HostQueueSender,
  ): Promise<void> {
    this.#restore();
    const credentialVersion = this.#credentials();
    if (this.#limits.size === 0) this.#credentialVersion = credentialVersion;
    const held = this.#limits.get(sessionId);
    const sender = hosted ?? this.#senders.get(sessionId);
    const hostedRestricted =
      hosted?.restrictNativePolicy ?? (!!held?.continuing && held.hostedRestricted === true);
    const context = {
      deviceId: sender?.deviceId ?? held?.limit.deviceId ?? "",
      bootId: this.dependencies.runtimeBootId,
      // Only a turn AgentKib's continue started counts toward the three in a row.
      previous: held?.continuing ? held.limit : null,
      autoContinue: usageLimitAutoContinue(this.dependencies.dataDir),
    };
    // The terminal event proves the limit before the account read supplies a reset time.
    // Publish after the account read so the ordered live events and Worker report agree.
    const pendingRead = {
      // Codex can finish old native queue items after the person cancels this hold.
      cancelled:
        hosted?.revoked === true ||
        held?.limit.manual === "cancelled" ||
        held?.pendingRead?.cancelled === true,
    };
    const keepCancellation = (limit: UsageLimit): UsageLimit =>
      pendingRead.cancelled ? { ...limit, continueAt: null, manual: "cancelled" } : limit;
    const initial = holdUsageLimit("codex", codexUsageLimitHit(null, message), context);
    this.#arm(sessionId, keepCancellation(initial), {
      publish: false,
      pendingRead,
      hostedRestricted,
    });
    const read = await session
      .request(CODEX_ACCOUNT_LIMIT_METHOD, CODEX_ACCOUNT_LIMIT_PARAMS)
      .catch(() => null);
    const accountKey = await this.#accountKey(
      this.dependencies.accountSalt
        ? session.request(CODEX_ACCOUNT_SESSIONS_METHOD, {})
        : undefined,
    );
    if (
      this.#limits.get(sessionId)?.pendingRead !== pendingRead ||
      this.dependencies.isShuttingDown()
    )
      return;
    const currentAccount = credentialVersion === this.#credentials();
    const limit = holdUsageLimit(
      "codex",
      codexUsageLimitHit(currentAccount ? read : null, message),
      { ...context, accountKey: currentAccount ? accountKey : null },
    );
    this.#arm(sessionId, keepCancellation(limit), { hostedRestricted });
    if (!currentAccount) this.observeAccount(true);
  }

  /**
   * Holds the limit (null ends the hold) and arms its continue. Publication moves the live
   * revision, so defer it when a control or a terminal notification already owns that revision.
   */
  #arm(
    sessionId: string,
    limit: UsageLimit | null,
    options: {
      continuing?: string;
      restoredCredentialVersion?: string;
      publish?: boolean;
      persist?: boolean;
      pendingRead?: { cancelled: boolean };
      hostedRestricted?: boolean;
      savedAt?: number;
      probe?: CodexUsageHold["probe"];
      timerAt?: number;
    } = {},
  ): void {
    const savedAt = options.savedAt ?? Date.now();
    const held = this.#limits.get(sessionId);
    const hostedRestricted =
      options.hostedRestricted ??
      (held?.limit.deviceId === limit?.deviceId ? held?.hostedRestricted : undefined);
    const publish = () => {
      clearTimeout(held?.timer);
      if (limit) this.#emptyLeadChecks.delete(sessionId);
      if (!limit) this.#limits.delete(sessionId);
      else {
        const timer =
          limit.continueAt === null
            ? undefined
            : setTimeout(
                () => this.#fireContinueWithRetry(sessionId),
                usageLimitTimerDelay(options.timerAt ?? limit.continueAt),
              );
        timer?.unref?.();
        this.#limits.set(sessionId, {
          limit,
          timer,
          savedAt,
          probe: options.probe,
          continuing: options.continuing,
          restoredCredentialVersion: options.restoredCredentialVersion,
          pendingRead: options.pendingRead,
          hostedRestricted,
        });
      }
      queueReadFactsChanged(this.dependencies.dataDir, "queue", [sessionId]);
    };
    if (options.persist !== false) {
      const stored = limit && {
        ...limit,
        ...(options.continuing && { manual: "stale" }),
        // A restricted local permit is process-bound too. An older host can read the
        // existing restart state without silently resuming with unrestricted policy.
        ...(hostedRestricted &&
          localUsageLimitOwner(limit.deviceId) &&
          limit.continueAt !== null && {
            continueAt: null,
            manual: "restarted",
          }),
        ...(options.probe && { quotaProbeStartedAt: options.probe.since }),
      };
      saveManagedUsageLimit(this.dependencies.dataDir, sessionId, stored, savedAt, publish);
    } else writeReadDeliveryFacts(this.dependencies.dataDir, publish);
    if (options.publish !== false)
      this.dependencies.publishLimit(
        sessionId,
        usageLimitView(limit, this.dependencies.runtimeBootId),
      );
  }

  #retryRestoredHold(sessionId: string, held: CodexUsageHold, read?: unknown): void {
    const now = Date.now();
    const reset = codexUsageLimitHit(read, held.limit.message).resetsAt;
    if (reset !== null && reset > now && reset !== held.limit.resetsAt) {
      this.#arm(
        sessionId,
        { ...held.limit, resetsAt: reset, continueAt: reset + 30_000 },
        { savedAt: held.savedAt },
      );
      return;
    }
    const since = held.probe?.since ?? now;
    if (now - since >= ONE_DAY_MS) {
      this.#arm(
        sessionId,
        { ...held.limit, continueAt: null, manual: "stale" },
        { savedAt: held.savedAt },
      );
      return;
    }
    const delay = Math.min((held.probe?.delay ?? FIRST_RETRY_MS / 2) * 2, THIRTY_MINUTES_MS);
    const timerAt = Math.min(since + ONE_DAY_MS, now + delay);
    // The original deadline and cutoff survive a restart. Intermediate backoffs need no write.
    this.#arm(sessionId, held.limit, {
      savedAt: held.savedAt,
      probe: { since, delay },
      timerAt,
      persist: held.probe === undefined,
      publish: false,
    });
  }

  #fireContinueWithRetry(sessionId: string): void {
    const held = this.#limits.get(sessionId);
    void this.#fireContinue(sessionId).catch(() => {
      const current = this.#limits.get(sessionId);
      if (this.dependencies.isShuttingDown() || !current) return;
      // If the ledger did not consume the deadline, retry the write before any native input.
      if (held === current && current.limit.continueAt !== null) {
        current.timer = setTimeout(() => this.#fireContinueWithRetry(sessionId), 60_000);
        current.timer.unref?.();
      }
    });
  }

  /**
   * The continue armed after a usage limit is due: AgentKib resumes a goal Codex paused for the
   * limit, or sends its continue, in the name of the device whose turn met the limit.
   */
  async #fireContinue(sessionId: string): Promise<void> {
    const held = this.#limits.get(sessionId);
    if (!held || this.dependencies.isShuttingDown()) return;
    if (this.#targetGone(sessionId)) return this.#arm(sessionId, null);
    if (this.dependencies.userDelegationPaused?.(sessionId)) return;
    const next = this.#resumeSpacing.plan(held.limit, this.dependencies);
    if (next === "never") return;
    if (next !== "due")
      return this.#arm(sessionId, next, {
        savedAt: held.savedAt,
        probe: held.probe,
        persist: next !== held.limit,
      });
    const restored = held.limit.bootId !== this.dependencies.runtimeBootId;
    const version = restored ? this.#credentials() : undefined;
    if (restored) {
      const used = await this.#usedSinceSave(sessionId, held.savedAt);
      if (this.#limits.get(sessionId) !== held || this.dependencies.isShuttingDown()) return;
      if (used) return this.#arm(sessionId, null);
      if (used === undefined) return this.#retryRestoredHold(sessionId, held);
      if (Date.now() - held.limit.continueAt! > THIRTY_MINUTES_MS) {
        const live = await this.dependencies.readLive(sessionId).catch(() => null);
        if (this.#limits.get(sessionId) !== held || this.dependencies.isShuttingDown()) return;
        if (!live || live.status !== "idle") return this.#retryRestoredHold(sessionId, held);
        if (!isObject(live.goal) || live.goal.status !== "usageLimited")
          return this.#arm(
            sessionId,
            { ...held.limit, continueAt: null, manual: "stale" },
            { savedAt: held.savedAt },
          );
      }
      if (held.limit.accountKey) {
        const account = await this.#readAccountKey(sessionId, version);
        if (this.#limits.get(sessionId) !== held || this.dependencies.isShuttingDown()) return;
        if (!account || version !== this.#credentials())
          return this.#retryRestoredHold(sessionId, held);
        if (usageLimitAccountChanged(held.limit.accountKey, account)) {
          this.#arm(sessionId, null);
          this.dependencies.limitEnded(sessionId);
          return;
        }
      }
      const read = await this.dependencies.readAccountLimit(sessionId).catch(() => null);
      if (this.#limits.get(sessionId) !== held || this.dependencies.isShuttingDown()) return;
      if (version !== this.#credentials() || !isObject(read) || read.ordinaryUsageAllowed !== true)
        return this.#retryRestoredHold(
          sessionId,
          held,
          version === this.#credentials() ? read : null,
        );
      // Check the current account before any new native input. Never infer quota from elapsed time.
      try {
        await this.dependencies.reloadIdleRunner(sessionId);
      } catch {
        if (this.#limits.get(sessionId) === held) this.#retryRestoredHold(sessionId, held);
        return;
      }
      if (this.#limits.get(sessionId) !== held || this.dependencies.isShuttingDown()) return;
      if (version !== this.#credentials()) return this.#retryRestoredHold(sessionId, held);
    }
    const live = await this.dependencies.readLive(sessionId).catch(() => null);
    if (this.#limits.get(sessionId) !== held) return;
    if (restored) {
      const used = await this.#usedSinceSave(sessionId, held.savedAt);
      if (this.#limits.get(sessionId) !== held || this.dependencies.isShuttingDown()) return;
      if (used || this.#targetGone(sessionId)) return this.#arm(sessionId, null);
      if (used === undefined) return this.#retryRestoredHold(sessionId, held);
      if (version !== this.#credentials()) return this.#retryRestoredHold(sessionId, held);
    }
    if (this.dependencies.userDelegationPaused?.(sessionId)) return;
    if (!usageLimitAutoContinue(this.dependencies.dataDir))
      return this.#arm(sessionId, { ...held.limit, continueAt: null, manual: "off" });
    if (!live || live.status !== "idle") {
      // Something else runs: look again shortly.
      if (restored) return this.#retryRestoredHold(sessionId, held);
      return this.#arm(sessionId, { ...held.limit, continueAt: Date.now() + 60_000 });
    }
    const requestId = randomUUID();
    this.#arm(
      sessionId,
      {
        ...held.limit,
        bootId: this.dependencies.runtimeBootId,
        continueAt: null,
        autoContinues: held.limit.autoContinues + 1,
      },
      {
        continuing: requestId,
        publish: false,
        restoredCredentialVersion: restored && held.limit.accountKey ? version : undefined,
      },
    );
    const goal = isObject(live.goal) && live.goal.status === "usageLimited";
    const sender = this.#senders.get(sessionId);
    const result = (await this.dependencies
      .controlSession(
        {
          operation: goal ? "goal-resume" : "send",
          sessionId,
          requestId,
          ...(held.limit.deviceId ? { deviceId: held.limit.deviceId } : {}),
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...(goal ? {} : { text: AUTO_CONTINUE_TEXT.codex }),
        },
        !localUsageLimitOwner(held.limit.deviceId) ||
          held.hostedRestricted === true ||
          (sender?.deviceId === held.limit.deviceId && sender.restrictNativePolicy),
      )
      .catch(() => null)) as Record<string, unknown> | null;
    const current = this.#limits.get(sessionId);
    if (result?.accepted === true || current?.continuing !== requestId) return;
    const refusal =
      result?.controlOutcome === "not-dispatched" ? (result.reason ?? result.error) : null;
    const paused = refusal === REMOTE_ERROR_CODES.delegationPaused;
    const credentialsChanged =
      current.restoredCredentialVersion !== undefined &&
      refusal === REMOTE_ERROR_CODES.accountUnavailable;
    if (paused || credentialsChanged) {
      // A refusal at the dispatch boundary leaves the previous reservation eligible.
      this.#restoreRefusedContinue(sessionId, current, held, credentialsChanged);
      return;
    }
    // Without proof that our dispatch guard refused the attempt, leave the hold retired.
    this.#arm(sessionId, { ...current.limit, manual: "stale" }, { persist: false });
  }

  #restoreRefusedContinue(
    sessionId: string,
    current: CodexUsageHold,
    held: CodexUsageHold,
    credentialsChanged: boolean,
  ): void {
    if (this.#limits.get(sessionId) !== current || this.dependencies.isShuttingDown()) return;
    try {
      this.#arm(sessionId, held.limit, {
        savedAt: held.savedAt,
        probe: held.probe,
        ...(credentialsChanged ? { timerAt: Date.now() + FIRST_RETRY_MS } : {}),
      });
    } catch {
      // A busy ledger must not strand a proven pre-dispatch refusal. Retry only the save.
      if (this.#limits.get(sessionId) !== current) return;
      current.timer = setTimeout(
        () => this.#restoreRefusedContinue(sessionId, current, held, credentialsChanged),
        FIRST_RETRY_MS,
      );
      current.timer.unref?.();
    }
  }

  /** The person's choice about the continue: off this time (`usage-limit-cancel`), or on. */
  #choose(
    request: UsageLimitRequest,
    record: UsageLimitRecord,
    fingerprint: string,
    choose: (limit: UsageLimit) => UsageLimit | null,
  ): Record<string, unknown> {
    this.#restore();
    const held = this.#limits.get(request.sessionId);
    const next = held ? choose(held.limit) : null;
    if (!record || !next) throw new Error("usage-limit-continue-unavailable");
    const claimed = claimManagedCommand(
      this.dependencies.dataDir,
      request.requestId,
      request.sessionId,
      fingerprint,
      request.deviceId ?? null,
      {
        operation: request.operation,
        workspaceId: record.workspace_id,
        runtimeBootId: request.runtimeBootId,
        expectedRevision: request.expectedRevision,
        executionMode: "codex-managed",
        turnId: null,
        nativeRequestId: null,
      },
    );
    if (claimed) return claimed;
    this.#arm(request.sessionId, next);
    const result = {
      sessionId: request.sessionId,
      accepted: true,
      completed: true,
      requestId: request.requestId,
      runtimeBootId: this.dependencies.runtimeBootId,
    };
    finishManagedCommand(this.dependencies.dataDir, request.requestId, result);
    return result;
  }

  /** A device lost access: AgentKib no longer continues in its name after a usage limit. */
  invalidateDevice(deviceId: string): void {
    this.#restore();
    for (const staged of this.#hostQueueSenders.values())
      if (staged.deviceId === deviceId) staged.revoked = true;
    for (const [sessionId, held] of this.#limits) {
      if (held.limit.deviceId !== deviceId) continue;
      const pendingRead = held.pendingRead;
      if (pendingRead) pendingRead.cancelled = true;
      if (!pendingRead && held.limit.continueAt === null && !held.continuing) continue;
      this.#arm(
        sessionId,
        { ...held.limit, continueAt: null, manual: "cancelled" },
        pendingRead && { pendingRead, publish: false },
      );
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
