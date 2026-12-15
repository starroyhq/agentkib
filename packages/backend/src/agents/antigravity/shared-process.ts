import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { acpObject, stringifyAcpJson } from "../../acp-json";
import { canonicalize } from "../../paths";
import { ActiveTurnHistoryBusy } from "../../session-stream-reconciliation";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
  reusableSharedSlot,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import {
  AcpUndispatchedError,
  type AcpEvent,
  type AcpId,
  type AcpMcpServer,
  type AntigravityAcp,
  verifyAcpControlIdentity,
} from "./antigravity-acp";
import { waitForAntigravityExit } from "./session-lease";
import { antigravitySharedSlotPath } from "./shared-slot-path";

const START_SPACING_MS = 15_000;
const READ_WINDOW_MS = 1_000;
const hostInstanceId = randomUUID();
const unavailable = () => new AcpUndispatchedError("session-unavailable");

type ProcessIdentity = { pid: number; pgid: number; startTime: string };
export type SharedProcessObservation =
  | ({ kind: "live"; executable: string } & ProcessIdentity)
  | { kind: "gone" };

export class AcpSharedOutcomeUnknown extends Error {
  constructor() {
    super("Antigravity ACP request outcome unknown");
  }
}

export type AntigravitySharedProcessOptions = {
  dataDir: string;
  authBase: string;
  executable: string;
  environment: NodeJS.ProcessEnv;
  bindingHostId: string;
  launchRevision?: () => number | undefined;
};
export type AntigravitySharedProcessHost = {
  lock(authBase: string, dataDir: string): { unlock: () => void; ownershipExisted: boolean };
  scanOwnership(authBase: string, executable: string): void;
  inspect(pid: number): SharedProcessObservation;
  terminate(process: ProcessIdentity, options: AntigravitySharedProcessOptions): Promise<boolean>;
  spawn(
    options: AntigravitySharedProcessOptions,
    slotDir: string,
    onExit: () => boolean,
    beforeLoginRetirement: () => (() => void) | undefined,
    checkBeforeSpawn?: () => Promise<void>,
  ): Promise<AntigravityAcp>;
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
};

type Attach = {
  nativeId: string;
  workspace: string;
  slotId?: string;
  mcpServers?: AcpMcpServer[];
  beforeDispatch?: () => void;
  beforeNative?: () => Promise<void>;
  afterClose?: () => void;
  onEvent: (event: AcpEvent) => void;
};
type HistoryTarget = Pick<Attach, "slotId" | "nativeId" | "workspace">;
type HistoryChecks = {
  verifyRead(): void;
  beforeNative(): Promise<void>;
  beforeDispatch(): void;
  verifyRecovery?(): void;
  afterClose?(): void;
};

function historyKey(target: HistoryTarget) {
  return JSON.stringify([target.slotId, target.nativeId, target.workspace]);
}

/** History holds the session before a settings read or a cold resume can proceed. */
export class AntigravityHistoryBusy extends AcpUndispatchedError {
  constructor(readonly pending: Promise<unknown>) {
    super("operation-busy");
  }
}

type Reference = Pick<Attach, "mcpServers" | "onEvent"> & {
  workspace: string;
  historyRecovery?: () => void;
  recoveringHistory?: boolean;
  turnUncertain?: string;
  turnItems?: (turnId: string) => Record<string, unknown>[];
  loading?: (event: AcpEvent) => void;
  restored?: (
    value: unknown,
    configure: (key: string, value: string) => Promise<unknown>,
  ) => Promise<void>;
  readHistory?: (checks: HistoryChecks) => Promise<Record<string, unknown>[]>;
};
type Connection = {
  lease: SharedSlotLeaseHandle;
  client: AntigravityAcp;
  refs: Map<string, Reference>;
  waiting: Map<AcpId, (event: AcpEvent | null) => void>;
  earlyReplies: Map<AcpId, AcpEvent>;
  operations: number;
  onClosed: Set<() => void>;
  closing: boolean;
};

function eventSession(event: AcpEvent) {
  if (event.type === "permission") return event.request.sessionId;
  return "sessionId" in event ? event.sessionId : null;
}

export class AntigravitySharedProcess {
  #starting?: Promise<Connection>;
  #current?: Connection;
  #uncertain = false;
  readonly #stopping = new AbortController();
  #closing?: Promise<boolean>;
  #settledExit?: Promise<boolean>;
  #lastStart = -Infinity;

  constructor(
    readonly options: AntigravitySharedProcessOptions,
    private readonly host: AntigravitySharedProcessHost,
  ) {}

  get hasProcess(): boolean {
    return !!this.#starting || !!this.#current || this.#uncertain;
  }
  get promptAttachmentSupport() {
    return this.#current?.client.promptAttachmentSupport;
  }
  get allSlotsAwaitingApproval() {
    return this.#current?.client.allSlotsAwaitingApproval ?? false;
  }

  assertNoActiveHistoryTurn(target: HistoryTarget & Pick<HistoryChecks, "verifyRead">) {
    const connection = this.#current;
    if (
      !connection ||
      connection.closing ||
      !connection.client.transportOpen ||
      connection.lease.slotId !== target.slotId
    )
      return;
    const reference = connection.refs.get(target.nativeId);
    if (!reference || reference.workspace !== canonicalize(target.workspace)) return;
    const prompt = reference.turnUncertain ?? connection.client.activePromptId(target.nativeId);
    if (prompt === undefined) return;
    target.verifyRead();
    throw new ActiveTurnHistoryBusy(
      String(prompt),
      reference.turnUncertain !== undefined,
      reference.turnItems,
    );
  }

  /** Explicit recovery only. An intent has no identity with which to prove exit. */
  abandonIntent(expected: SharedSlotLeaseHandle): boolean {
    const { dataDir, authBase } = this.options;
    if (expected.authBase !== authBase || this.hasProcess) return false;
    const evidence = readSharedSlotLease(dataDir, authBase, { allowUnsettledRoot: true });
    if (evidence?.state !== "intent") return false;
    let unlock: (() => void) | undefined;
    let missing = false;
    try {
      lstatSync(authBase);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing = true;
    }
    // A vanished root cannot supply a live lock. The ledger transaction still
    // checks the exact handle before retiring; no process is inferred from intent.
    if (!missing) unlock = this.host.lock(authBase, dataDir).unlock;
    try {
      return retireSharedSlotLease(dataDir, { ...expected, state: "intent" }, this.host.now());
    } finally {
      unlock?.();
    }
  }

  beforeLoginRetirement = (): (() => void) | undefined => {
    const connection = this.#current;
    if (
      !connection ||
      connection.closing ||
      connection.operations ||
      !connection.client.transportOpen ||
      connection.client.sharedWorkPending
    )
      return;
    return () => {
      if (
        this.#current !== connection ||
        connection.operations ||
        connection.client.sharedWorkPending
      )
        return;
      this.#shutdown(connection);
    };
  };

  retireIfUnused(): boolean {
    const connection = this.#current;
    if (!connection || connection.refs.size) return false;
    const stop = this.beforeLoginRetirement();
    if (!stop) return false;
    stop();
    return true;
  }

  /** Host shutdown only. Session close and idle retirement keep their separate semantics. */
  close(): Promise<boolean> {
    if (this.#closing) return this.#closing;
    this.#stopping.abort();
    if (this.#current) this.#shutdown(this.#current);
    return (this.#closing = this.#settledExit
      ? waitForAntigravityExit(this.#settledExit)
      : Promise.resolve(!this.#uncertain));
  }

  withSlotCustody<T>(slotId: string, nativeId: string, run: () => T): T {
    return this.#withSlotCustody(slotId, nativeId, run, false);
  }

  withDeletionCustody<T>(slotId: string, nativeId: string, run: () => T): T {
    return this.#withSlotCustody(slotId, nativeId, run, true);
  }

  #withSlotCustody<T>(slotId: string, nativeId: string, run: () => T, explicitDelete: boolean): T {
    if (this.#uncertain || this.#starting) throw unavailable();
    const { authBase, bindingHostId, dataDir } = this.options;
    const current = this.#current;
    if (current) {
      if (
        current.closing ||
        !current.client.transportOpen ||
        current.lease.slotId !== slotId ||
        current.refs.has(nativeId)
      )
        throw unavailable();
      return run();
    }
    const { unlock } = this.host.lock(authBase, dataDir);
    try {
      if (reusableSharedSlot(dataDir, authBase, bindingHostId) !== slotId) throw unavailable();
      const lease = readSharedSlotLease(dataDir, authBase);
      if (lease?.state === "retired") return run();
      // Only the authorized delete path may clear an exact intent within the held lock.
      if (
        explicitDelete &&
        lease?.state === "intent" &&
        lease.slotId === slotId &&
        lease.bindingHostId === bindingHostId &&
        retireSharedSlotLease(dataDir, lease, this.host.now())
      )
        return run();
      throw unavailable();
    } finally {
      unlock();
    }
  }

  async connect(target: Attach) {
    const connection = await this.#connection(target.slotId);
    if (target.slotId !== undefined && target.slotId !== connection.lease.slotId)
      throw unavailable();
    return this.#operation(connection, async () => {
      const existing = connection.refs.get(target.nativeId);
      const { beforeDispatch, beforeNative, afterClose } = target;
      const recovery = beforeDispatch &&
        beforeNative && { beforeDispatch, beforeNative, afterClose };
      if (existing) {
        const pending = this.#readFlights.get(historyKey(target));
        if (pending) throw new AntigravityHistoryBusy(pending);
        if (!existing.historyRecovery || existing.workspace !== canonicalize(target.workspace))
          throw new AcpUndispatchedError("operation-busy");
        if (!recovery) throw unavailable();
        await this.#recoverHistory(connection, target.nativeId, existing, recovery);
      }
      if (connection.refs.has(target.nativeId)) throw new AcpUndispatchedError("operation-busy");
      const reference = {
        workspace: canonicalize(target.workspace),
        mcpServers: target.mcpServers,
        onEvent: target.onEvent,
      };
      connection.refs.set(target.nativeId, reference);
      try {
        const configuration =
          existing && recovery
            ? await this.#historyFrame(
                connection,
                target.nativeId,
                reference,
                recovery,
                (verify, observe) =>
                  this.#resume(connection, target.nativeId, reference, verify, observe),
              )
            : await this.#resume(connection, target.nativeId, reference, beforeDispatch);
        return this.#reference(connection, target.nativeId, reference, configuration);
      } catch (error) {
        if (existing?.historyRecovery) {
          this.#releaseHistory(connection, target.nativeId, reference, existing.historyRecovery);
        } else this.#forget(connection, target.nativeId, reference);
        throw error;
      }
    });
  }

  #readFlights = new Map<string, Promise<Record<string, unknown>[]>>();

  history(target: HistoryTarget & HistoryChecks, options?: { existingConnectionOnly: true }) {
    const scoped = historyKey(target);
    const pending = this.#readFlights.get(scoped);
    // A coalesced reader must verify its own binding even when replay is
    // deferred for an active turn and the stream will use live controls only.
    if (pending)
      return pending.then(
        (updates) => {
          target.verifyRead();
          return updates;
        },
        (error: unknown) => {
          if (error instanceof ActiveTurnHistoryBusy) target.verifyRead();
          throw error;
        },
      );
    const reading = this.#readHistory(target, options?.existingConnectionOnly).finally(() =>
      this.#readFlights.delete(scoped),
    );
    this.#readFlights.set(scoped, reading);
    return reading;
  }

  async #readHistory(target: HistoryTarget & HistoryChecks, existingConnectionOnly?: true) {
    const { beforeDispatch, beforeNative } = target;
    const beforeStart = async () => {
      await beforeNative();
      beforeDispatch();
    };
    const connection = existingConnectionOnly
      ? this.#current
      : await this.#connection(target.slotId, beforeStart);
    if (!connection || target.slotId !== connection.lease.slotId) throw unavailable();
    return this.#operation(connection, async () => {
      const id = target.nativeId;
      const workspace = canonicalize(target.workspace);
      const resident = connection.refs.get(id);
      if (resident) {
        if (resident.workspace !== workspace) throw unavailable();
        if (resident.historyRecovery) await this.#recoverHistory(connection, id, resident, target);
        else if (resident.readHistory) return resident.readHistory(target);
        else throw new AcpUndispatchedError("session-busy");
      }
      if (connection.refs.has(id)) throw new AcpUndispatchedError("operation-busy");
      const reference: Reference = { workspace, onEvent: () => {} };
      connection.refs.set(id, reference);
      try {
        return await this.#loadHistory(connection, id, reference, target);
      } finally {
        this.#releaseHistory(connection, id, reference, target.verifyRecovery ?? target.verifyRead);
      }
    });
  }

  #verifyHistoryLease(connection: Connection) {
    const { lease, client } = connection;
    const current = readSharedSlotLease(this.options.dataDir, lease.authBase);
    if (
      current?.state !== "active" ||
      current.slotId !== lease.slotId ||
      current.leaseEpoch !== lease.leaseEpoch ||
      current.hostInstanceId !== lease.hostInstanceId ||
      current.bindingHostId !== lease.bindingHostId ||
      !current.process
    )
      throw unavailable();
    const { pid, pgid, startTime } = current.process;
    const observed = this.host.inspect(pid);
    if (
      client.childPid !== pid ||
      observed.kind !== "live" ||
      observed.pid !== pid ||
      observed.pgid !== pgid ||
      observed.startTime !== startTime ||
      observed.executable !== this.options.executable
    )
      throw unavailable();
  }

  #historyFrame<T>(
    connection: Connection,
    id: string,
    reference: Reference,
    checks: Pick<HistoryChecks, "beforeNative" | "beforeDispatch">,
    send: (verify: () => void, observe: () => Promise<void>) => Promise<T>,
  ) {
    return send(
      this.#verifyReference(connection, id, reference, checks.beforeDispatch),
      checks.beforeNative,
    );
  }

  #verifyReference(connection: Connection, id: string, reference: Reference, verify?: () => void) {
    return () => {
      if (
        this.#current !== connection ||
        connection.closing ||
        !connection.client.transportOpen ||
        connection.refs.get(id) !== reference
      )
        throw unavailable();
      this.#verifyHistoryLease(connection);
      verify?.();
    };
  }

  async #closeHistory(
    connection: Connection,
    id: string,
    reference: Reference,
    checks: Pick<HistoryChecks, "beforeNative" | "beforeDispatch" | "afterClose">,
  ) {
    await this.#historyFrame(connection, id, reference, checks, (verify, observe) =>
      this.#request(connection, () =>
        connection.client.closeSession(
          id,
          () => {
            if (connection.client.sharedSessionPhase(id) !== "attached")
              throw new AcpUndispatchedError("control-outcome-unconfirmed");
            verify();
          },
          observe,
        ),
      ),
    );
    checks.afterClose?.();
  }

  #releaseHistory(
    connection: Connection,
    id: string,
    reference: Reference,
    verifyRecovery: () => void,
  ) {
    const phase = connection.client.sharedSessionPhase(id);
    if (phase === "detached" || phase === "closed") this.#forget(connection, id, reference);
    // An abandoned borrow is never a connection that can be used to send or approve.
    else reference.historyRecovery = verifyRecovery;
  }

  async #recoverHistory(
    connection: Connection,
    id: string,
    reference: Reference,
    checks: Pick<HistoryChecks, "beforeNative" | "beforeDispatch" | "afterClose">,
  ) {
    if (reference.recoveringHistory) throw new AcpUndispatchedError("operation-busy");
    if (!reference.historyRecovery) throw unavailable();
    reference.historyRecovery();
    const phase = connection.client.sharedSessionPhase(id);
    if (phase === "attached") {
      reference.recoveringHistory = true;
      try {
        await this.#closeHistory(connection, id, reference, {
          ...checks,
          beforeDispatch: () => {
            reference.historyRecovery?.();
            checks.beforeDispatch();
          },
        });
      } finally {
        reference.recoveringHistory = false;
      }
    } else if (phase !== "closed") {
      // A close or attach without a confirmed result cannot safely be repeated.
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    }
    this.#forget(connection, id, reference);
  }

  async #loadHistory(
    connection: Connection,
    id: string,
    reference: Reference,
    checks: HistoryChecks,
  ) {
    const updates: Record<string, unknown>[] = [];
    let bytes = 0;
    let rejected = false;
    reference.loading = (event) => {
      if (event.type !== "session-update" || rejected) return;
      bytes += Buffer.byteLength(stringifyAcpJson(event.update));
      if (updates.length >= 100_000 || bytes > 256 * 1024 * 1024) rejected = true;
      else updates.push(event.update);
    };
    try {
      await this.#historyFrame(connection, id, reference, checks, (verify, observe) =>
        this.#request(connection, () =>
          connection.client.loadSession(id, reference.workspace, [], verify, observe),
        ),
      );
      await this.#closeHistory(connection, id, reference, checks);
      if (rejected) throw unavailable();
      return updates;
    } finally {
      delete reference.loading;
    }
  }

  async create(target: Omit<Attach, "nativeId" | "slotId">) {
    const connection = await this.#connection();
    return this.#operation(connection, async () => {
      const workspace = canonicalize(target.workspace);
      const configuration = await this.#request(connection, () =>
        connection.client.newSession(workspace, target.mcpServers, target.beforeDispatch),
      );
      const { sessionId } = acpObject(configuration);
      if (typeof sessionId !== "string" || !sessionId || connection.refs.has(sessionId))
        throw unavailable();
      const reference = {
        workspace,
        mcpServers: target.mcpServers,
        onEvent: target.onEvent,
      };
      connection.refs.set(sessionId, reference);
      return this.#reference(connection, sessionId, reference, configuration);
    });
  }

  #reference(connection: Connection, id: string, reference: Reference, configuration: unknown) {
    const scoped = historyKey({
      nativeId: id,
      slotId: connection.lease.slotId,
      workspace: reference.workspace,
    });
    let changing = false;
    const checked = () => {
      if (connection.refs.get(id) !== reference || reference.historyRecovery) throw unavailable();
      if (changing) throw new AcpUndispatchedError("operation-busy");
    };
    const change = <T>(action: () => Promise<T>) =>
      this.#operation(connection, async () => {
        checked();
        changing = true;
        try {
          return await action();
        } finally {
          changing = false;
        }
      });
    reference.readHistory = (checks) =>
      change(async () => {
        const prompt = reference.turnUncertain ?? connection.client.activePromptId(id);
        if (prompt !== undefined) {
          checks.verifyRead();
          throw new ActiveTurnHistoryBusy(
            String(prompt),
            reference.turnUncertain !== undefined,
            reference.turnItems,
          );
        }
        try {
          await this.#closeHistory(connection, id, reference, checks);
        } catch (error) {
          if (connection.client.sharedSessionPhase(id) !== "attached")
            this.#releaseHistory(
              connection,
              id,
              reference,
              checks.verifyRecovery ?? checks.verifyRead,
            );
          throw error;
        }
        try {
          const updates = await this.#loadHistory(connection, id, reference, checks);
          const configuration = await this.#historyFrame(
            connection,
            id,
            reference,
            checks,
            (verify, observe) => this.#resume(connection, id, reference, verify, observe),
          );
          await reference.restored?.(configuration, (key, value) =>
            this.#historyFrame(connection, id, reference, checks, (verify, observe) =>
              this.#request(connection, () =>
                connection.client.setConfigOption(id, key, value, verify, observe),
              ),
            ),
          );
          return updates;
        } catch (error) {
          // Only a confirmed attachment can receive a new close. Never repeat an unknown close.
          if (connection.client.sharedSessionPhase(id) === "attached")
            await this.#closeHistory(connection, id, reference, checks).catch(() => {
              // Keep custody for a fresh request if the cleanup could not be confirmed.
            });
          this.#releaseHistory(
            connection,
            id,
            reference,
            checks.verifyRecovery ?? checks.verifyRead,
          );
          throw error;
        }
      });
    return {
      nativeId: id,
      lease: connection.lease,
      configuration,
      pendingHistory: () => this.#readFlights.get(scoped),
      get transportOpen() {
        return (
          !connection.closing &&
          connection.client.transportOpen &&
          connection.refs.get(id) === reference &&
          !reference.historyRecovery
        );
      },
      onTurnItems: (read: NonNullable<Reference["turnItems"]>) => {
        reference.turnItems = read;
      },
      onRestored: (callback: NonNullable<Reference["restored"]>) => {
        reference.restored = callback;
      },
      onTransportClosed: (release: () => void) => {
        if (connection.closing) release();
        else connection.onClosed.add(release);
        return () => connection.onClosed.delete(release);
      },
      get compatibility() {
        return connection.client.compatibility;
      },
      prompt: (input: Parameters<AntigravityAcp["prompt"]>[1], verify?: () => void) =>
        this.#operation(connection, async () => {
          checked();
          if (reference.turnUncertain) throw unavailable();
          return connection.client.prompt(id, input, verify);
        }),
      cancel: (verify?: () => void) =>
        this.#operation(connection, async () => {
          checked();
          return connection.client.cancel(id, verify);
        }),
      setConfigOption: (
        key: string,
        value: string,
        verify?: () => void,
        observe?: () => Promise<void>,
      ) =>
        this.#operation(connection, async () => {
          checked();
          if (reference.turnUncertain) throw unavailable();
          const check = observe
            ? this.#verifyReference(connection, id, reference, () => {
                checked();
                verify?.();
              })
            : verify;
          return this.#request(connection, () =>
            connection.client.setConfigOption(id, key, value, check, observe),
          );
        }),
      respondPermission: (request: AcpId, option: string | null, verify?: () => void) =>
        this.#operation(connection, async () => {
          checked();
          return connection.client.respondPermission(request, option, verify, id);
        }),
      close: (verify?: () => void, observe?: () => Promise<void>) =>
        change(async () => {
          if (verify && observe)
            await this.#closeHistory(connection, id, reference, {
              beforeDispatch: verify,
              beforeNative: observe,
            });
          else await this.#request(connection, () => connection.client.closeSession(id, verify));
          this.#forget(connection, id, reference);
        }),
      retainForRecovery: (verify: () => void) => {
        if (connection.refs.get(id) === reference && !reference.historyRecovery)
          this.#releaseHistory(connection, id, reference, verify);
      },
      restart: (verify?: () => void) =>
        change(async () => {
          await this.#request(connection, () => connection.client.closeSession(id, verify));
          try {
            // Resume has no history replay window. The ACP client keeps the new
            // generation closed to updates until its first native prompt starts.
            const resumed = await this.#resume(connection, id, reference, verify);
            delete reference.turnUncertain;
            return resumed;
          } catch (error) {
            this.#forget(connection, id, reference);
            throw error;
          }
        }),
    };
  }

  #forget(connection: Connection, id: string, reference: Reference) {
    if (connection.refs.get(id) === reference) connection.refs.delete(id);
  }

  #resume(
    connection: Connection,
    id: string,
    target: Reference,
    verify?: () => void,
    observe?: () => Promise<void>,
  ) {
    return this.#request(connection, () =>
      connection.client.resumeSession(id, target.workspace, target.mcpServers, verify, observe),
    );
  }

  async #operation<T>(connection: Connection, run: () => Promise<T>): Promise<T> {
    if (connection !== this.#current || connection.closing || !connection.client.transportOpen)
      throw unavailable();
    connection.operations++;
    try {
      return await run();
    } finally {
      connection.operations--;
      this.#retireWhenUnusable(connection);
    }
  }

  #retireWhenUnusable(connection: Connection) {
    if (
      connection === this.#current &&
      (connection.client.unconfirmedCreate || connection.client.sharedNeedsIdleRecycle)
    )
      this.retireIfUnused();
  }

  async #request(connection: Connection, send: () => Promise<AcpId>): Promise<unknown> {
    const id = await send();
    if (connection.closing) throw new AcpSharedOutcomeUnknown();
    const received = connection.earlyReplies.get(id);
    connection.earlyReplies.delete(id);
    const event =
      received ??
      (await new Promise<AcpEvent | null>((resolve) => connection.waiting.set(id, resolve)));
    if (event?.type !== "response") throw new AcpSharedOutcomeUnknown();
    if (event.error)
      throw Object.assign(new Error("Antigravity ACP request rejected"), {
        code: event.error.code,
      });
    return event.result;
  }

  async #readEvents(connection: Connection) {
    try {
      for (;;) {
        const event = await connection.client.nextEvent(READ_WINDOW_MS);
        if (!event) continue;
        if (event.type === "request-unknown" || event.type === "response") {
          const waiting = connection.waiting.get(event.id);
          if (waiting) {
            connection.waiting.delete(event.id);
            waiting(event);
            continue;
          }
          // The event pump can see a quick native reply before send() yields its id.
          if (event.method !== "session/prompt") {
            if (connection.earlyReplies.size >= 64) throw unavailable();
            connection.earlyReplies.set(event.id, event);
            continue;
          }
        }
        const sessionId = eventSession(event);
        if (sessionId) {
          const reference = connection.refs.get(sessionId);
          if (reference && event.type === "request-unknown" && event.method === "session/prompt")
            reference.turnUncertain = String(event.id);
          try {
            (reference?.loading ?? reference?.onEvent)?.(event);
          } catch {
            // Projection failures are local to the session that owns the event.
          }
        }
        this.#retireWhenUnusable(connection);
      }
    } catch {
      this.#shutdown(connection);
    }
  }

  #shutdown(connection: Connection) {
    if (connection.closing) return;
    connection.closing = true;
    for (const settle of connection.waiting.values()) settle(null);
    connection.waiting.clear();
    connection.earlyReplies.clear();
    for (const notify of connection.onClosed) {
      try {
        notify();
      } catch {
        // Isolate observers during transport teardown.
      }
    }
    connection.onClosed.clear();
    connection.client.shutdown();
  }

  async #connection(expectedSlot?: string, beforeStart?: () => Promise<void>) {
    if (this.#stopping.signal.aborted || this.#uncertain) throw unavailable();
    if (this.#starting) return this.#starting;
    if (this.#current) {
      if (this.#current.closing) throw new AcpUndispatchedError("operation-busy");
      if (!this.#current.client.transportOpen) throw unavailable();
      return this.#current;
    }
    this.#starting = this.#start(expectedSlot, beforeStart);
    try {
      return await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #start(expectedSlot?: string, beforeStart?: () => Promise<void>): Promise<Connection> {
    const { dataDir, authBase, bindingHostId, executable } = this.options;
    let unlock: (() => void) | undefined;
    let lease: SharedSlotLeaseHandle | undefined;
    let connection: Connection | undefined;
    let state: "intent" | "active" = "intent";
    let childStarted = false;
    let exited = false;
    let confirmSettlement!: (retired: boolean) => void;
    this.#settledExit = new Promise<boolean>((resolve) => {
      confirmSettlement = resolve;
    });

    const settleExit = () => {
      if (exited) return !this.#uncertain;
      exited = true;
      try {
        if (connection) this.#shutdown(connection);
        if (lease && !retireSharedSlotLease(dataDir, { ...lease, state }, this.host.now()))
          throw unavailable();
        unlock?.();
        if (this.#current === connection) this.#current = undefined;
        confirmSettlement(true);
        return true;
      } catch {
        this.#uncertain = true;
        confirmSettlement(false);
        return false;
      }
    };

    try {
      // A history reader must prove write access before process recovery or startup.
      if (beforeStart) await beforeStart();
      const ownership = this.host.lock(authBase, dataDir);
      unlock = ownership.unlock;
      let previous: ReturnType<typeof readSharedSlotLease>;
      try {
        previous = readSharedSlotLease(dataDir, authBase);
      } catch (error) {
        // An unreadable ledger supplies no process identity and still blocks startup.
        if (ownership.ownershipExisted) this.host.scanOwnership(authBase, executable);
        throw error;
      }
      const reusable = reusableSharedSlot(dataDir, authBase, bindingHostId);
      if (expectedSlot !== undefined && reusable !== expectedSlot) throw unavailable();
      if (previous?.state === "intent") throw unavailable();
      if (previous?.process) {
        const observed = this.host.inspect(previous.process.pid);
        if (observed.kind === "live" && observed.startTime === previous.process.startTime) {
          if (
            observed.pid !== previous.process.pid ||
            observed.pgid !== previous.process.pgid ||
            observed.executable !== executable ||
            !(await this.host.terminate(previous.process, this.options))
          )
            throw unavailable();
        }
        if (
          observed.kind === "gone" &&
          !(await this.host.terminate(previous.process, this.options))
        )
          throw unavailable();
        if (
          previous.state === "active" &&
          !retireSharedSlotLease(dataDir, previous, this.host.now())
        )
          throw unavailable();
      }
      const lastLease = readSharedSlotLease(dataDir, authBase);
      const lastActivity = Math.max(this.#lastStart, lastLease?.recordedAt ?? -Infinity);
      const spacing = lastActivity + START_SPACING_MS - this.host.now();
      if (spacing > 0) await this.host.wait(spacing, this.#stopping.signal);
      this.#stopping.signal.throwIfAborted();
      if (beforeStart) await beforeStart();
      if (ownership.ownershipExisted && !previous?.process)
        this.host.scanOwnership(authBase, executable);
      const slotId = reusable ?? randomUUID();
      const reservation = beginSharedSlotLease(
        dataDir,
        {
          authBase,
          bindingHostId,
          slotId,
          hostInstanceId,
        },
        this.host.now(),
      );
      if (reservation.status !== "reserved") throw unavailable();
      lease = reservation.lease;
      this.#lastStart = this.host.now();
      const client = await this.host.spawn(
        this.options,
        antigravitySharedSlotPath(dataDir, slotId),
        settleExit,
        this.beforeLoginRetirement,
        beforeStart,
      );
      childStarted = true;
      if (exited) throw unavailable();
      connection = {
        lease,
        client,
        refs: new Map(),
        waiting: new Map(),
        earlyReplies: new Map(),
        operations: 0,
        onClosed: new Set(),
        closing: false,
      };
      this.#current = connection;
      const pid = client.childPid;
      if (!pid) throw unavailable();
      const observed = this.host.inspect(pid);
      if (
        observed.kind !== "live" ||
        observed.pid !== pid ||
        observed.pgid !== pid ||
        observed.executable !== executable ||
        !activateSharedSlotLease(
          dataDir,
          lease,
          {
            pid,
            pgid: observed.pgid,
            startTime: observed.startTime,
          },
          this.host.now(),
        )
      )
        throw unavailable();
      state = "active";
      this.#stopping.signal.throwIfAborted();
      const ready = await client.initialize();
      const event = await client.nextEvent();
      if (event?.type !== "response" || event.id !== ready || event.error) throw unavailable();
      verifyAcpControlIdentity(event.result);
      if (!client.supportsSharedLifecycle()) throw unavailable();
      void this.#readEvents(connection);
      return connection;
    } catch (error) {
      if (connection) this.#shutdown(connection);
      else if (!childStarted) settleExit();
      // Without positive exit evidence, this host keeps the root locked.
      else if (!exited) this.#uncertain = true;
      if (!childStarted && error instanceof AcpUndispatchedError) throw error;
      throw unavailable();
    }
  }
}
