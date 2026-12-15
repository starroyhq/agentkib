import type { AntigravityCreationReservation } from "./creation-capacity";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { acpObject, stringifyAcpJson } from "../../acp-json";
import { withManagedLedgerReader, type ManagedDispatchCheck } from "../../managed-ledger";
import { canonicalize } from "../../paths";
import { ActiveTurnHistoryBusy } from "../../session-stream-reconciliation";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
  reusableSharedSlot,
  sharedSlotLeaseMatches,
  withSharedSlotReader,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import {
  AcpUndispatchedError,
  type AcpEvent,
  type AcpId,
  type AcpMcpServer,
  type AcpWriteGuard,
  type AntigravityAcp,
  verifyAcpControlIdentity,
} from "./antigravity-acp";
import { AntigravityRecoveryLedger } from "./recovery-ledger";
import type { ReservedAntigravityClose } from "./recovery-progress";
import { waitForAntigravityExit } from "./session-lease";
import { antigravitySharedSlotPath } from "./shared-slot-path";
import { assertAntigravitySlotStartup } from "./upgrade-work";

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
  runtimeBootId?: string;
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
    start: <T>(spawn: () => T) => T,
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
  writeGuard?: (lease: SharedSlotLeaseHandle) => AcpWriteGuard;
  onEvent: (event: AcpEvent) => void;
};
type HistoryTarget = Pick<Attach, "slotId" | "nativeId" | "workspace">;

export type AntigravityReservedSend = {
  ticket: AntigravityCreationReservation;
  assertHeld(): void;
  release(): void;
};
type HistoryRead = HistoryTarget & {
  beforeDispatch(): void;
  checkReplay?(): void;
  coldScope: string;
  recovery?: {
    check(): void;
    writable(): Promise<void>;
    writeGuard(lease: SharedSlotLeaseHandle, verify: () => void): AcpWriteGuard;
    close(
      lease: SharedSlotLeaseHandle,
      expiredLoad: AcpId,
      close: (reserve: () => ReservedAntigravityClose, confirmedLate: () => void) => Promise<void>,
    ): Promise<void>;
  };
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
  turnUncertain?: string;
  turnItems?: (turnId: string) => Record<string, unknown>[];
  loading?: (event: AcpEvent) => void;
  restored?: (
    value: unknown,
    configure: (key: string, value: string) => Promise<unknown>,
  ) => Promise<void>;
  readHistory?: (verify: () => void) => Promise<Record<string, unknown>[]>;
  onLateClose?: () => void;
};
type Connection = {
  lease: SharedSlotLeaseHandle;
  client: AntigravityAcp;
  refs: Map<string, Reference>;
  waiting: Map<AcpId, (event: AcpEvent | null) => void>;
  lateCloseChecks: Map<string, () => void>;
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

  async reserveSend(
    nativeId: string,
    slotId: string | undefined,
    requestId: string,
    verify: () => void,
    authorizeStart?: ManagedDispatchCheck,
  ): Promise<AntigravityReservedSend> {
    verify();
    const connection = await this.#connection(slotId, authorizeStart);
    return this.#operation(connection, async () => {
      if (slotId !== connection.lease.slotId) throw unavailable();
      verify();
      const ticket = connection.client.reserveSend(requestId, nativeId);
      return {
        ticket,
        assertHeld: () => connection.client.assertReservedSend(ticket, nativeId),
        release: () => connection.client.releaseCreation(ticket),
      };
    });
  }

  async connect(target: Attach) {
    const connection = await this.#connection(target.slotId);
    if (target.slotId !== undefined && target.slotId !== connection.lease.slotId)
      throw unavailable();
    return this.#operation(connection, async () => {
      if (connection.refs.has(target.nativeId)) {
        const pending = this.#readFlights.get(historyKey(target));
        if (pending) throw new AntigravityHistoryBusy(pending);
        throw new AcpUndispatchedError("operation-busy");
      }
      const reference = {
        workspace: canonicalize(target.workspace),
        mcpServers: target.mcpServers,
        onEvent: target.onEvent,
      };
      connection.refs.set(target.nativeId, reference);
      try {
        const configuration = await this.#resume(
          connection,
          target.nativeId,
          reference,
          target.beforeDispatch,
          target.writeGuard?.(connection.lease),
        );
        return this.#reference(connection, target.nativeId, reference, configuration);
      } catch (error) {
        this.#forget(connection, target.nativeId, reference);
        throw error;
      }
    });
  }

  #readFlights = new Map<string, Promise<Record<string, unknown>[]>>();

  history(target: HistoryRead) {
    const scoped = historyKey(target);
    const pending = this.#readFlights.get(scoped);
    // A coalesced reader must verify its own binding even when replay is
    // deferred for an active turn and the stream will use live controls only.
    if (pending)
      return pending.then(
        (updates) => {
          target.beforeDispatch();
          target.checkReplay?.();
          return updates;
        },
        (error: unknown) => {
          if (error instanceof ActiveTurnHistoryBusy) {
            target.beforeDispatch();
            target.checkReplay?.();
          }
          throw error;
        },
      );
    const reading = this.#readHistory(target).finally(() => this.#readFlights.delete(scoped));
    this.#readFlights.set(scoped, reading);
    return reading;
  }

  async #readHistory(target: HistoryRead) {
    const verifyReplay = () => {
      target.beforeDispatch();
      target.checkReplay?.();
    };
    target.checkReplay?.();
    const connection = await this.#connection(target.slotId);
    if (target.slotId !== connection.lease.slotId) throw unavailable();
    return this.#operation(connection, async () => {
      if (connection.client.sharedCloseUnconfirmed(target.nativeId))
        throw new AcpUndispatchedError("session-unavailable");
      const resident = connection.refs.get(target.nativeId);
      if (resident) {
        if (resident.workspace !== canonicalize(target.workspace) || !resident.readHistory)
          throw new AcpUndispatchedError("session-busy");
        return resident.readHistory(verifyReplay);
      }
      const reference: Reference = { workspace: canonicalize(target.workspace), onEvent: () => {} };
      connection.refs.set(target.nativeId, reference);
      try {
        const { nativeId, coldScope, recovery } = target;
        const expired = connection.client.expiredHistoryLoad(nativeId, coldScope);
        const verifyIdleReplay = () => {
          verifyReplay();
          this.#assertHistoryIdle(connection, nativeId);
        };
        if (!expired)
          return await this.#loadHistory(
            connection,
            nativeId,
            reference,
            verifyIdleReplay,
            coldScope,
          );
        if (!recovery) throw unavailable();
        const verifyReference = () => {
          if (
            this.#current !== connection ||
            connection.closing ||
            connection.refs.get(nativeId) !== reference
          )
            throw unavailable();
          this.#assertHistoryIdle(connection, nativeId);
          target.beforeDispatch();
        };
        const verify = () => {
          if (
            !withSharedSlotReader(this.options.dataDir, (db) =>
              sharedSlotLeaseMatches(db, connection.lease),
            )
          )
            throw unavailable();
          recovery.check();
          verifyReference();
        };
        const recheck = async () => {
          verify();
          await recovery.writable();
          verify();
        };
        const writeGuard = recovery.writeGuard(connection.lease, verifyReference);
        if (expired.phase === "closing") {
          await recheck();
          await recovery.close(connection.lease, expired.id, async (reserve, confirmedLate) => {
            connection.lateCloseChecks.set(nativeId, () => {
              if (connection !== this.#current || connection.closing) throw unavailable();
              confirmedLate();
            });
            try {
              await this.#request(connection, () =>
                connection.client.closeSession(
                  nativeId,
                  () => {
                    verify();
                    if (
                      connection.client.expiredHistoryLoad(nativeId, coldScope)?.id !== expired.id
                    )
                      throw unavailable();
                  },
                  expired.id,
                  { submit: (write) => reserve()(verifyReference, write) },
                ),
              );
              connection.lateCloseChecks.delete(nativeId);
            } catch (error) {
              if (!connection.client.sharedCloseUnconfirmed(nativeId))
                connection.lateCloseChecks.delete(nativeId);
              throw error;
            }
          });
        } else if (expired.phase === "attached") {
          // The earlier new load finished, but its cleanup could not write.
          await recheck();
          await this.#request(connection, () =>
            connection.client.closeSession(nativeId, verify, expired.id, writeGuard),
          );
        }
        return await this.#loadHistory(connection, nativeId, reference, verify, coldScope, {
          id: expired.id,
          recheck,
          writeGuard,
        });
      } finally {
        this.#forget(connection, target.nativeId, reference);
      }
    });
  }

  #assertHistoryIdle(connection: Connection, nativeId: string) {
    if (connection.client.sharedPromptWorkPending(nativeId))
      throw new AcpUndispatchedError("operation-busy");
  }

  async #loadHistory(
    connection: Connection,
    id: string,
    reference: Reference,
    verify?: () => void,
    coldScope?: string,
    recovery?: { id: AcpId; recheck(): Promise<void>; writeGuard: AcpWriteGuard },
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
      if (recovery) await recovery.recheck();
      await this.#request(connection, () =>
        connection.client.loadSession(
          id,
          reference.workspace,
          [],
          verify,
          coldScope,
          recovery?.id,
          recovery?.writeGuard,
        ),
      );
      if (recovery) await recovery.recheck();
      await this.#request(connection, () =>
        connection.client.closeSession(id, verify, recovery?.id, recovery?.writeGuard),
      );
      if (recovery) {
        await recovery.recheck();
        // Preserve the original scope across every retry until the whole read is verified.
        connection.client.finishHistoryCleanup(id, recovery.id);
      }
      if (rejected) throw unavailable();
      return updates;
    } finally {
      delete reference.loading;
    }
  }

  async create(
    target: Omit<Attach, "nativeId" | "slotId">,
    admission?: { requestId: string; deadline: number },
  ) {
    const connection = await this.#connection();
    return this.#operation(connection, async () => {
      const workspace = canonicalize(target.workspace);
      const reservation =
        admission && connection.client.reserveCreation(admission.requestId, admission.deadline);
      try {
        const configuration = await this.#request(connection, () =>
          connection.client.newSession(
            workspace,
            target.mcpServers,
            target.beforeDispatch,
            reservation,
          ),
        );
        const { sessionId } = acpObject(configuration);
        if (typeof sessionId !== "string" || !sessionId || connection.refs.has(sessionId))
          throw unavailable();
        const reference = {
          workspace,
          mcpServers: target.mcpServers,
          onEvent: target.onEvent,
        };
        if (reservation) {
          try {
            connection.client.bindCreation(reservation, sessionId);
          } catch (error) {
            // The create succeeded after its reservation expired. Detach only
            // that new reference and keep the refusal distinct from capacity.
            await this.#request(connection, () =>
              connection.client.closeSession(sessionId, target.beforeDispatch),
            ).catch(() => undefined);
            throw error;
          }
        }
        connection.refs.set(sessionId, reference);
        return this.#reference(connection, sessionId, reference, configuration, reservation);
      } catch (error) {
        if (reservation) connection.client.releaseCreation(reservation);
        throw error;
      }
    });
  }

  #reference(
    connection: Connection,
    id: string,
    reference: Reference,
    configuration: unknown,
    firstPrompt?: AntigravityCreationReservation,
  ) {
    const scoped = historyKey({
      nativeId: id,
      slotId: connection.lease.slotId,
      workspace: reference.workspace,
    });
    let changing = false;
    const verifyReference = () => {
      if (
        connection !== this.#current ||
        connection.closing ||
        connection.refs.get(id) !== reference
      )
        throw unavailable();
    };
    const checked = () => {
      verifyReference();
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
    reference.readHistory = (verify) =>
      change(async () => {
        const prompt = reference.turnUncertain ?? connection.client.activePromptId(id);
        if (prompt !== undefined) {
          verify();
          throw new ActiveTurnHistoryBusy(
            String(prompt),
            reference.turnUncertain !== undefined,
            reference.turnItems,
          );
        }
        const verifyIdle = () => {
          verify();
          this.#assertHistoryIdle(connection, id);
        };
        await this.#request(connection, () => connection.client.closeSession(id, verifyIdle));
        try {
          const updates = await this.#loadHistory(connection, id, reference, verifyIdle);
          const configuration = await this.#resume(connection, id, reference, verifyIdle);
          await reference.restored?.(configuration, (key, value) =>
            this.#request(connection, () =>
              connection.client.setConfigOption(id, key, value, verifyIdle),
            ),
          );
          return updates;
        } catch (error) {
          // If the session resumed but readback failed, close the unverified attachment.
          await this.#request(connection, () =>
            connection.client.closeSession(id, verifyIdle),
          ).catch(() => undefined);
          this.#forget(connection, id, reference);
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
          connection.refs.get(id) === reference
        );
      },
      onLateClose: (closed: () => void) => {
        reference.onLateClose = closed;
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
      prompt: (
        input: Parameters<AntigravityAcp["prompt"]>[1],
        verify?: () => void,
        requestId?: string,
        send?: AntigravityReservedSend,
        guard?: AcpWriteGuard,
      ) =>
        this.#operation(connection, async () => {
          checked();
          if (reference.turnUncertain) throw unavailable();
          if (send) {
            if (send.ticket.requestId !== requestId) throw unavailable();
            connection.client.assertReservedSend(send.ticket, id);
            connection.client.bindCreation(send.ticket, id);
          }
          const reservation =
            send?.ticket ??
            (requestId && firstPrompt?.requestId === requestId ? firstPrompt : undefined);
          return connection.client.prompt(id, input, verify, reservation, guard);
        }),
      cancel: (verify?: () => void, guard?: AcpWriteGuard) =>
        this.#operation(connection, async () => {
          checked();
          return connection.client.cancel(id, verify, guard);
        }),
      setConfigOption: (key: string, value: string, verify?: () => void, guard?: AcpWriteGuard) =>
        this.#operation(connection, async () => {
          checked();
          if (reference.turnUncertain) throw unavailable();
          return this.#request(connection, () =>
            connection.client.setConfigOption(id, key, value, verify, guard),
          );
        }),
      respondPermission: (
        request: AcpId,
        option: string | null,
        verify?: () => void,
        guard?: AcpWriteGuard,
      ) =>
        this.#operation(connection, async () => {
          checked();
          return connection.client.respondPermission(request, option, verify, id, guard);
        }),
      close: (verify?: () => void, confirmLate?: () => void, guard?: AcpWriteGuard) =>
        change(async () => {
          try {
            await this.#request(connection, () =>
              connection.client.closeSession(
                id,
                () => {
                  verify?.();
                  if (confirmLate) connection.lateCloseChecks.set(id, confirmLate);
                },
                undefined,
                guard && {
                  deadline: guard.deadline,
                  submit: (write) =>
                    guard.submit(() => {
                      verifyReference();
                      write();
                    }),
                },
              ),
            );
            this.#forget(connection, id, reference);
          } finally {
            if (!connection.client.sharedCloseUnconfirmed(id))
              connection.lateCloseChecks.delete(id);
            if (firstPrompt) connection.client.releaseCreation(firstPrompt);
          }
        }),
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
    guard?: AcpWriteGuard,
  ) {
    return this.#request(connection, () =>
      connection.client.resumeSession(
        id,
        target.workspace,
        target.mcpServers,
        verify,
        guard && {
          deadline: guard.deadline,
          submit: (write) =>
            guard.submit(() => {
              if (
                connection !== this.#current ||
                connection.closing ||
                connection.refs.get(id) !== target
              )
                throw unavailable();
              write();
            }),
        },
      ),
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
        if (event.type === "response" && event.late) {
          // The expired caller has already completed. Never retain this in earlyReplies.
          const nativeId = event.sessionId;
          if (nativeId) {
            const confirm = connection.lateCloseChecks.get(nativeId);
            connection.lateCloseChecks.delete(nativeId);
            try {
              confirm?.();
            } catch {
              // A failed scope check or ledger commit leaves this target fenced.
            }
          }
          const ref = nativeId && connection.refs.get(nativeId);
          if (event.sessionId && ref) {
            this.#forget(connection, event.sessionId, ref);
            try {
              ref.onLateClose?.();
            } catch {
              // A detached reference cannot affect the peer sessions.
            }
          }
          continue;
        }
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
    connection.lateCloseChecks.clear();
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

  async #connection(expectedSlot?: string, authorizeStart?: ManagedDispatchCheck) {
    if (this.#stopping.signal.aborted || this.#uncertain) throw unavailable();
    if (this.#starting) return this.#starting;
    if (this.#current) {
      if (this.#current.closing) throw new AcpUndispatchedError("operation-busy");
      if (!this.#current.client.transportOpen) throw unavailable();
      return this.#current;
    }
    this.#starting = this.#start(expectedSlot, authorizeStart);
    try {
      return await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #start(
    expectedSlot: string | undefined,
    authorizeStart?: ManagedDispatchCheck,
  ): Promise<Connection> {
    const authorize = (database?: Parameters<ManagedDispatchCheck>[0]) => {
      try {
        authorizeStart?.(database);
      } catch (error) {
        if (error instanceof AcpUndispatchedError) throw error;
        throw new AcpUndispatchedError(
          error instanceof Error ? error.message : "session-unavailable",
        );
      }
    };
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
      if (
        reusable &&
        !withManagedLedgerReader(
          dataDir,
          (db) => {
            assertAntigravitySlotStartup(db, this.options, reusable);
            return true;
          },
          "no-wait",
        )
      )
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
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
      authorize();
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
        (spawn) => {
          // Hold the ledger write gate only for the final check and synchronous spawn.
          return new AntigravityRecoveryLedger(dataDir).submitWrite((db) => {
            if (!lease || !sharedSlotLeaseMatches(db, lease, "intent")) throw unavailable();
            assertAntigravitySlotStartup(db, this.options, slotId);
            authorize(db);
          }, spawn);
        },
      );
      childStarted = true;
      if (exited) throw unavailable();
      connection = {
        lease,
        client,
        refs: new Map(),
        waiting: new Map(),
        lateCloseChecks: new Map(),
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
      if (error instanceof AcpUndispatchedError) throw error;
      throw unavailable();
    }
  }
}
