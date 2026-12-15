import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import { readManagedUsageLimit, saveManagedUsageLimit } from "../../managed-ledger";
import {
  AUTO_CONTINUE_TEXT,
  holdUsageLimit,
  parseUsageLimit,
  usageLimitAutoContinue,
  usageLimitTimerDelay,
  usageLimitView,
  UsageLimitResumeSpacing,
  type LeadUsageState,
  type UsageLeadAuthority,
  type UsageLimit,
  type UsageLimitView,
} from "../../usage-limit";
import { devinChildEnvironment, readDevinAccountIdentity } from "./devin-role-login";
import type { DevinTurnEnd } from "./devin-managed-runner";
import { devinExecutable } from "./devin-executable";
import {
  devinLimitReset,
  DevinUsageReads,
  observeDevinWorkerUsage,
  readDevinUsage,
} from "./devin-usage";

export type DevinSendSource =
  | "person"
  | "report"
  | "delegated"
  | "queue"
  | "personal-queue"
  | "continuation";

type Turn = {
  requestId: string;
  turnId?: string;
  deviceId: string;
  account?: string;
  automatic: boolean;
};
type Hold = {
  limit: UsageLimit;
  binding: string | undefined;
  lead?: UsageLeadAuthority;
  launch?: number;
  account?: string;
  pending?: boolean;
  attempt?: string;
  checking?: boolean;
  misses?: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Host = {
  dataDir: string;
  runtimeBootId: string;
  environment: NodeJS.ProcessEnv;
  closed(): boolean;
  isShuttingDown(): boolean;
  launchRevision?(): number | undefined;
  route(id: string): string | undefined;
  cliVersion(file: string): string | undefined;
  live(id: string): Promise<Record<string, unknown>>;
  send(value: Record<string, unknown>): Promise<unknown>;
  show(id: string, view: UsageLimitView | null): void;
  queuePaused?(id: string): boolean;
  personalQueueRetry?(id: string): boolean;
  queueHasWork?(id: string): boolean;
  userDelegationPaused?(id: string): boolean;
  usageLeadAuthority?(id: string): UsageLeadAuthority | undefined;
  usageChanged?(id: string): void;
  limitEnded?(id: string): void;
};

const MINUTE = 60_000;
const UNKNOWN_LIMIT_AGE = 7 * 24 * 60 * MINUTE;

export class DevinQuotaRecovery {
  #limits = new Map<string, Hold>();
  #turns = new Map<string, Turn>();
  #cleared = new Set<string>();
  #abort = new AbortController();
  #reads = new DevinUsageReads();
  #spacing = new UsageLimitResumeSpacing();

  constructor(private readonly host: Host) {}

  #restore(id: string): Hold | null {
    const current = this.#limits.get(id);
    if (current) return current;
    const saved = readManagedUsageLimit(this.host.dataDir, id);
    if (
      !saved ||
      (Date.now() - saved.savedAt >= UNKNOWN_LIMIT_AGE && !this.host.usageLeadAuthority?.(id))
    )
      return null;
    const limit = parseUsageLimit(saved.limit, "devin");
    if (!limit) throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
    const hold = this.#snapshot(
      id,
      limit.continueAt === null ? limit : { ...limit, continueAt: null, manual: "restarted" },
    );
    this.#limits.set(id, hold);
    return hold;
  }

  #snapshot(id: string, limit: UsageLimit, account?: string): Hold {
    let lead: UsageLeadAuthority | undefined;
    try {
      lead = this.host.usageLeadAuthority?.(id);
    } catch {
      // Keep the quota interruption even when its delegation cannot be verified.
      return { limit: { ...limit, continueAt: null, manual: "restarted" }, binding: undefined };
    }
    return {
      limit,
      account,
      binding: this.host.route(id),
      lead,
      launch: this.host.launchRevision?.(),
    };
  }

  state(id: string): LeadUsageState {
    try {
      const hold = this.#restore(id);
      return hold
        ? hold.attempt || hold.pending
          ? "checking"
          : hold.limit.continueAt === null
            ? "manual"
            : "scheduled"
        : this.#cleared.has(id)
          ? "cleared"
          : "unrestricted";
    } catch {
      // The absence of readable evidence does not grant a new automatic write.
      return "manual";
    }
  }

  generation(id: string): object | undefined {
    const hold = this.#limits.get(id);
    return hold && !hold.attempt ? hold : undefined;
  }

  view(id: string): UsageLimitView | null {
    try {
      return usageLimitView(this.#restore(id)?.limit, this.host.runtimeBootId);
    } catch {
      return null;
    }
  }

  observeWorker(id: string, startedAt: number) {
    return observeDevinWorkerUsage(
      this.host.dataDir,
      id,
      startedAt,
      this.#limits.get(id)?.pending === true,
    );
  }

  editable(id: string) {
    const hold = this.#limits.get(id);
    return hold && !hold.attempt ? hold.limit : undefined;
  }

  async verifyChoice(id: string, limit: UsageLimit): Promise<string | undefined> {
    const environment = devinChildEnvironment({ ...process.env, ...this.host.environment });
    const executable = devinExecutable(environment);
    if (!executable) return;
    const authority = this.#snapshot(id, limit);
    const account = await readDevinAccountIdentity(executable, environment).catch(() => undefined);
    const lead = this.host.usageLeadAuthority?.(id);
    return this.editable(id) === limit &&
      this.host.route(id) === authority.binding &&
      this.host.launchRevision?.() === authority.launch &&
      lead?.generation === authority.lead?.generation &&
      lead?.deviceId === authority.lead?.deviceId &&
      lead?.pauseReason !== "authorization-changed"
      ? account
      : undefined;
  }

  choose(id: string, limit: UsageLimit, account?: string): void {
    const old = this.#limits.get(id);
    this.#install(id, this.#snapshot(id, limit, account ?? old?.account));
  }

  forget(id: string) {
    clearTimeout(this.#limits.get(id)?.timer);
    this.#limits.delete(id);
    this.#turns.delete(id);
    this.#cleared.delete(id);
    try {
      saveManagedUsageLimit(this.host.dataDir, id, null);
    } catch {
      // Deleting the native session does not depend on retiring its old notice.
    }
  }

  invalidate(device?: string): void {
    for (const [id, hold] of this.#limits)
      if (!device || hold.limit.deviceId === device || hold.lead?.deviceId === device)
        this.configurationChanged(id);
  }

  configurationChanged(id: string): void {
    const hold = this.#limits.get(id);
    if (
      hold &&
      (!hold.attempt || this.#turns.get(id)?.requestId !== hold.attempt) &&
      (hold.pending || hold.limit.continueAt !== null)
    )
      this.#manual(id, hold, hold.limit.manual ?? "cancelled");
  }

  close(): void {
    this.#abort.abort();
    for (const hold of this.#limits.values()) clearTimeout(hold.timer);
  }

  #current(id: string, hold: Hold): boolean {
    if (this.#limits.get(id) !== hold || this.host.closed() || this.host.isShuttingDown())
      return false;
    let lead: UsageLeadAuthority | undefined;
    try {
      lead = this.host.usageLeadAuthority?.(id);
    } catch {
      return false;
    }
    return (
      hold.binding !== undefined &&
      this.host.launchRevision?.() === hold.launch &&
      this.host.route(id) === hold.binding &&
      lead?.generation === hold.lead?.generation &&
      lead?.deviceId === hold.lead?.deviceId &&
      lead?.pauseReason !== "authorization-changed"
    );
  }

  #paused(id: string): boolean {
    const reason = this.host.usageLeadAuthority?.(id)?.pauseReason;
    return (
      this.host.userDelegationPaused?.(id) === true ||
      this.host.queuePaused?.(id) === true ||
      this.host.personalQueueRetry?.(id) === true ||
      (reason != null && reason !== "usage-limit")
    );
  }

  #install(id: string, hold: Hold): void {
    clearTimeout(this.#limits.get(id)?.timer);
    this.#limits.set(id, hold);
    try {
      saveManagedUsageLimit(this.host.dataDir, id, hold.limit);
    } catch {
      hold.limit = { ...hold.limit, continueAt: null, manual: "restarted" };
    }
    this.#publish(id, hold);
    this.wake(id);
  }

  #publish(id: string, hold: Hold | null) {
    if (hold) this.host.usageChanged?.(id);
    this.host.show(id, usageLimitView(hold?.limit, this.host.runtimeBootId));
    if (!hold) this.host.usageChanged?.(id);
  }

  #manual(id: string, hold: Hold, manual: UsageLimit["manual"]): void {
    this.#install(id, {
      ...hold,
      limit: { ...hold.limit, continueAt: null, manual },
      pending: false,
      checking: false,
      attempt: undefined,
      timer: undefined,
    });
  }

  beforeWrite(
    request: { sessionId: string; requestId: string; deviceId?: string },
    source: DevinSendSource,
  ) {
    const { sessionId: id, requestId, deviceId = "" } = request;
    const personal = source === "person" || source === "personal-queue";
    const lead = this.host.usageLeadAuthority?.(id);
    const pausedForQuota = lead?.pauseReason === "usage-limit";
    const worker = source === "delegated" && !lead;
    let hold: Hold | null;
    try {
      hold = this.#restore(id);
    } catch (error) {
      if (!personal) throw new Error(REMOTE_ERROR_CODES.reportLeadUsageLimited, { cause: error });
      hold = null;
    }
    if (source === "continuation") {
      if (
        !hold ||
        hold.attempt !== requestId ||
        !this.#current(id, hold) ||
        this.#paused(id) ||
        !usageLimitAutoContinue(this.host.dataDir)
      )
        throw new Error(REMOTE_ERROR_CODES.accessChanged);
      // The old format remains readable after a crash. It cannot rearm this in-flight send.
      saveManagedUsageLimit(this.host.dataDir, id, {
        ...hold.limit,
        continueAt: null,
        manual: "restarted",
      });
    } else if (
      (hold || pausedForQuota) &&
      source === "person" &&
      (this.host.queuePaused?.(id) || this.host.queueHasWork?.(id))
    ) {
      throw new Error(REMOTE_ERROR_CODES.sessionBusy);
    } else if ((hold || (pausedForQuota && !this.#cleared.has(id))) && !personal && !worker) {
      throw new Error(REMOTE_ERROR_CODES.reportLeadUsageLimited);
    }
    if (hold?.attempt && this.#turns.get(id)?.requestId === hold.attempt)
      throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    return () => {
      if (hold) {
        clearTimeout(hold.timer);
        hold.attempt = requestId;
        hold.pending = false;
        if (source === "continuation")
          hold.limit = { ...hold.limit, autoContinues: hold.limit.autoContinues + 1 };
      }
      this.#turns.set(id, { requestId, deviceId, automatic: source === "continuation" });
    };
  }

  accountForAttempt(id: string, requestId: string) {
    const hold = this.#limits.get(id);
    return hold?.attempt === requestId ? hold.account : undefined;
  }

  started(id: string, requestId: string, turnId: string, account?: string): void {
    const turn = this.#turns.get(id);
    if (turn?.requestId === requestId) Object.assign(turn, { turnId, account });
  }

  uncertain(id: string, requestId: string): void {
    const hold = this.#limits.get(id);
    if (hold?.attempt === requestId) this.#manual(id, hold, hold.limit.manual ?? "restarted");
    if (this.#turns.get(id)?.requestId === requestId) this.#turns.delete(id);
    // The existing managed-command receipt blocks additional writes until reconciled.
  }

  terminal(id: string, workspace: string, end: DevinTurnEnd): void {
    const turn = this.#turns.get(id);
    const ended = turn?.turnId === end.turnId ? turn : undefined;
    if (ended) this.#turns.delete(id);
    const old = this.#limits.get(id);
    if (end.usageLimit) {
      this.#cleared.delete(id);
      const context = {
        deviceId: ended?.deviceId ?? old?.limit.deviceId ?? "",
        bootId: this.host.runtimeBootId,
        previous: ended?.automatic ? old?.limit : null,
        autoContinue: !this.host.closed() && usageLimitAutoContinue(this.host.dataDir),
      };
      const hold = this.#snapshot(
        id,
        holdUsageLimit("devin", end.usageLimit, context),
        ended?.account,
      );
      hold.pending = !this.host.closed() && !this.host.isShuttingDown();
      this.#install(id, hold);
      if (hold.pending) void this.#probe(id, workspace, hold, end.usageLimit, context);
      return;
    }
    if (end.outcome === "completed" && ended && (!old || old.attempt === ended.requestId)) {
      const recover = old || this.host.usageLeadAuthority?.(id)?.pauseReason === "usage-limit";
      if (recover) {
        try {
          saveManagedUsageLimit(this.host.dataDir, id, null);
        } catch {
          if (old) this.#manual(id, old, old.limit.manual ?? "restarted");
          return;
        }
        clearTimeout(old?.timer);
        this.#limits.delete(id);
        this.#cleared.add(id);
        this.#publish(id, null);
      }
      this.host.limitEnded?.(id);
    } else if (old && ended && old.attempt === ended.requestId) {
      this.#manual(id, old, old.limit.manual ?? "restarted");
    } else if (old) {
      this.wake(id);
    }
  }

  async #probe(
    id: string,
    workspace: string,
    hold: Hold,
    hit: NonNullable<DevinTurnEnd["usageLimit"]>,
    context: Parameters<typeof holdUsageLimit>[2],
  ) {
    const environment = devinChildEnvironment({ ...process.env, ...this.host.environment });
    const executable = devinExecutable(environment);
    const open = () =>
      executable
        ? readDevinUsage(executable, workspace, environment, {
            signal: this.#abort.signal,
            cliVersion: this.host.cliVersion(executable),
          })
        : Promise.resolve(null);
    const windows = await (
      hold.account
        ? this.#reads.read(open, JSON.stringify([hold.account, hold.launch, workspace]))
        : open()
    ).catch(() => null);
    if (this.#limits.get(id) !== hold || !hold.pending || this.#abort.signal.aborted) return;
    if (!this.#current(id, hold)) return this.#manual(id, hold, hold.limit.manual ?? "restarted");
    const reset = windows ? devinLimitReset(windows, hit) : null;
    const account =
      reset && executable && hold.account
        ? await readDevinAccountIdentity(executable, environment).catch(() => undefined)
        : undefined;
    if (this.#limits.get(id) !== hold || !hold.pending || this.#abort.signal.aborted) return;
    if (!this.#current(id, hold)) return this.#manual(id, hold, hold.limit.manual ?? "restarted");
    const next = reset
      ? holdUsageLimit(
          "devin",
          { ...hit, ...reset },
          {
            ...context,
            autoContinue:
              context.autoContinue &&
              !!account &&
              account === hold.account &&
              usageLimitAutoContinue(this.host.dataDir),
          },
        )
      : hold.limit;
    this.#install(id, { ...hold, limit: next, pending: false, timer: undefined });
  }

  wake(id: string): void {
    const hold = this.#limits.get(id);
    if (
      !hold ||
      hold.attempt ||
      hold.checking ||
      hold.limit.continueAt === null ||
      this.#abort.signal.aborted
    )
      return;
    clearTimeout(hold.timer);
    if (this.#paused(id)) return;
    hold.timer = setTimeout(
      () =>
        void this.#continue(id, hold).catch(() => {
          if (this.#limits.get(id) === hold) this.#manual(id, hold, "restarted");
        }),
      usageLimitTimerDelay(hold.limit.continueAt),
    );
    hold.timer.unref?.();
  }

  async #continue(id: string, hold: Hold): Promise<void> {
    if (!this.#current(id, hold)) {
      if (this.#limits.get(id) === hold && !this.#abort.signal.aborted)
        this.#manual(id, hold, "restarted");
      return;
    }
    if (this.#paused(id)) return;
    const next = this.#spacing.plan(hold.limit, this.host);
    if (next === "never") return this.#manual(id, hold, "restarted");
    if (next !== "due") return this.#install(id, { ...hold, limit: next });
    if (!usageLimitAutoContinue(this.host.dataDir) || !hold.account)
      return this.#manual(id, hold, "off");
    hold.checking = true;
    const live = await this.host.live(id).catch(() => null);
    hold.checking = false;
    if (!this.#current(id, hold)) {
      if (this.#limits.get(id) === hold) this.#manual(id, hold, "restarted");
      return;
    }
    if (hold.attempt || this.#paused(id)) return;
    if (
      live?.status === "running" ||
      live?.status === "waiting-approval" ||
      live?.cancelling === true
    )
      return; // The actual terminal notification wakes the same hold.
    if (!live || live.status === "unsupported" || live.sendEnabled !== true) {
      if ((hold.misses ?? 0) >= 1) return this.#manual(id, hold, "restarted");
      return this.#install(id, {
        ...hold,
        misses: (hold.misses ?? 0) + 1,
        limit: { ...hold.limit, continueAt: Date.now() + MINUTE },
      });
    }
    const requestId = randomUUID();
    hold.attempt = requestId;
    const result = (await this.host
      .send({
        operation: "send",
        sessionId: id,
        requestId,
        ...(hold.limit.deviceId ? { deviceId: hold.limit.deviceId } : {}),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: AUTO_CONTINUE_TEXT.devin,
      })
      .catch(() => null)) as Record<string, unknown> | null;
    if (this.#limits.get(id) === hold && hold.attempt === requestId && result?.accepted !== true) {
      if (this.#paused(id) && result?.controlOutcome === "not-dispatched") {
        hold.attempt = undefined;
        return;
      }
      this.#manual(id, hold, hold.limit.manual ?? "restarted");
    }
  }
}
