import type { DelegatedAcpRestart } from "../../managed/effect-handoff";
import { isRecord } from "./antigravity-frame-value";
import {
  combineEffectSources,
  withEffectPreparation,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { acpObject, stringifyAcpJson } from "../../acp-json";
import { AntigravityDispatchRefusal } from "./dispatch-refusal";
import { canonicalize } from "../../paths";
import { ActiveTurnHistoryBusy } from "../../session-stream-reconciliation";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  readSharedSlotLeaseForSlot,
  retireSharedSlotLease,
  sameSharedProcessIdentity,
  sharedSlotLeaseMatches,
  withSharedSlotReader,
  reusableSharedSlot,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import { antigravitySlotRepairsSettled } from "../../sessions/worker-restart-budget";
import {
  AcpUndispatchedError,
  type AcpEvent,
  type AcpId,
  type AcpMcpServer,
  type AntigravityAcp,
  verifyAcpControlIdentity,
} from "./antigravity-acp";
import { AntigravityActivityHistory } from "./activity-evidence";
import { traceAntigravitySharedProcess } from "./admission-trace";
import { waitForAntigravityExit } from "./session-lease";
import { antigravitySharedSlotPath } from "./shared-slot-path";
import type { AntigravityD4WriteObserver } from "./d4-write-observer";
import { AntigravityCredentialCleanupPending } from "./auth-supply";
import type { PrepareSharedFrame } from "./shared-write-evidence";

const START_SPACING_MS = 15_000;
const READ_WINDOW_MS = 1_000;
const MAX_ACTIVITY_HISTORIES = 64;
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
  observeD4Write?: AntigravityD4WriteObserver;
};
export type AntigravitySharedProcessHost = {
  lock(
    authBase: string,
    dataDir: string,
  ): {
    unlock: () => void;
    ownershipExisted: boolean;
    assertCurrent?(): void;
  };
  scanOwnership(authBase: string, executable: string): void;
  inspect(pid: number): SharedProcessObservation;
  groupGone: (pgid: number) => boolean;
  terminate(process: ProcessIdentity, options: AntigravitySharedProcessOptions): Promise<boolean>;
  prepareWriteTarget?(options: AntigravitySharedProcessOptions, slot: string): PrepareSharedFrame;
  sampleRetiredWriteDomain?(): Promise<EffectSourceCheck | void>;
  spawn(
    options: AntigravitySharedProcessOptions,
    slotDir: string,
    lifecycle: {
      onExit: () => boolean;
      signature: (outcome: "ready" | "failed" | "timeout", started: number) => void;
      ownLoginRelease: (release: () => void) => void;
      assertOwnership(): void;
      ownCredentialCleanup(cleanup: () => void): void;
      beforeSpawn(): void;
      beforeProcessStart(): void;
    },
    beforeLoginRetirement: () => (() => void) | undefined,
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
  onEvent: (event: AcpEvent) => void;
  beforeStart?: () => void;
  onResumeRefused?: () => boolean;
};
type HistoryTarget = Pick<Attach, "slotId" | "nativeId" | "workspace">;
type HistoryRequest = HistoryTarget & {
  beforeDispatch: () => void;
  beforeStart?: () => void;
  beforeBusyProjection?: () => void;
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
  activityHistory?: AntigravityActivityHistory;
  turnUncertain?: string;
  turnItems?: (turnId: string) => Record<string, unknown>[];
  loading?: (event: AcpEvent) => void;
  restored?: (
    value: unknown,
    configure: (key: string, value: string) => Promise<unknown>,
  ) => Promise<void>;
  readHistory?: (verify: () => void, verifyBusy: () => void) => Promise<Record<string, unknown>[]>;
};
type Connection = {
  lease: SharedSlotLeaseHandle;
  client: AntigravityAcp;
  refs: Map<string, Reference>;
  waiting: Map<AcpId, (event: AcpEvent | null) => void>;
  earlyReplies: Map<AcpId, AcpEvent>;
  operations: number;
  onClosed: Set<() => void>;
  ready: boolean;
  cliVersion?: string;
  closing: boolean;
};

function eventSession(event: AcpEvent) {
  if (event.type === "permission") return event.request.sessionId;
  return "sessionId" in event ? event.sessionId : null;
}

export class AntigravitySharedProcess {
  #starting?: Promise<Connection>;
  #current?: Connection;
  #uncertain?: "retirement" | "cleanup";
  readonly #stopping = new AbortController();
  #closing?: Promise<boolean>;
  #settledExit?: Promise<boolean>;
  #lastStart = -Infinity;
  readonly #activityHistories = new Map<string, AntigravityActivityHistory>();

  constructor(
    readonly options: AntigravitySharedProcessOptions,
    private readonly host: AntigravitySharedProcessHost,
  ) {}

  get hasProcess(): boolean {
    return !!this.#starting || !!this.#current || !!this.#uncertain;
  }
  get promptAttachmentSupport() {
    return this.#current?.client.promptAttachmentSupport;
  }
  get allSlotsAwaitingApproval() {
    return this.#current?.client.allSlotsAwaitingApproval ?? false;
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

  async prepareQueueWrite(slotId: string, nativeId: string) {
    const { authBase, dataDir, bindingHostId, launchRevision } = this.options;
    const current = this.#current;
    if (current?.client.transportOpen) {
      if (current.closing || current.lease.slotId !== slotId) throw unavailable();
      return current.client.prepareSharedAction(nativeId);
    }
    const revision = launchRevision?.();
    const writer = await this.host.sampleRetiredWriteDomain?.();
    const lease = readSharedSlotLease(dataDir, authBase);
    const prepare = this.host.prepareWriteTarget;
    if (
      !prepare ||
      lease?.state !== "retired" ||
      lease.slotId !== slotId ||
      lease.bindingHostId !== bindingHostId ||
      this.#uncertain ||
      this.#starting
    )
      throw unavailable();
    const target = prepare(this.options, antigravitySharedSlotPath(dataDir, slotId))(nativeId);
    return (database?: DatabaseSync) => {
      const observed = database
        ? readSharedSlotLeaseForSlot(database, slotId)
        : readSharedSlotLease(dataDir, authBase);
      if (
        observed?.state !== "retired" ||
        observed.authBase !== authBase ||
        observed.slotId !== slotId ||
        observed.bindingHostId !== bindingHostId ||
        observed.leaseEpoch !== lease.leaseEpoch ||
        observed.hostInstanceId !== lease.hostInstanceId ||
        observed.recordedAt !== lease.recordedAt ||
        !sameSharedProcessIdentity(observed.process, lease.process) ||
        launchRevision?.() !== revision ||
        this.#uncertain ||
        this.#starting ||
        this.#current?.client.transportOpen
      )
        throw unavailable();
      target(database);
      writer?.();
    };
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
    const connection = await this.#connection(target.slotId, target.beforeStart);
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
      const onResumeRefused = target.onResumeRefused;
      try {
        const configuration = await this.#resume(
          connection,
          target.nativeId,
          reference,
          () => {
            target.beforeDispatch?.();
            this.#assertAttachmentLease(connection);
          },
          onResumeRefused
            ? () => {
                try {
                  // Compatibility: agy 1.5.27 provides a terminal management resume refusal.
                  if (connection.cliVersion !== "1.5.27") return false;
                  this.#assertAttachmentLease(connection);
                  return onResumeRefused();
                } catch {
                  return false;
                }
              }
            : undefined,
        );
        return this.#reference(connection, target.nativeId, reference, configuration);
      } catch (error) {
        this.#forget(connection, target.nativeId, reference);
        throw error;
      }
    });
  }

  #readyLease(slotId: string | null) {
    const current = this.#current;
    if (
      current?.ready &&
      current.lease.slotId === slotId &&
      !current.closing &&
      current.client.transportOpen
    )
      return current.lease;
  }

  /** Only a completed handshake with the exact persisted lease proves a hot connection. */
  hasVerifiedTransport(slotId: string | null): boolean {
    const lease = this.#readyLease(slotId);
    return (
      !!lease &&
      withSharedSlotReader(this.options.dataDir, (database) =>
        sharedSlotLeaseMatches(database, lease),
      ) === true
    );
  }

  /** For the read-only recovery diagnostic, compare the lease in its own ledger snapshot. */
  observeVerifiedTransport(slotId: string | null, database: DatabaseSync): boolean {
    const lease = this.#readyLease(slotId);
    return !!lease && database.isTransaction && sharedSlotLeaseMatches(database, lease);
  }

  #assertAttachmentLease(connection: Connection) {
    try {
      if (connection === this.#current && this.hasVerifiedTransport(connection.lease.slotId))
        return;
    } catch {
      // Unavailable lease evidence leaves the old attachment fenced.
    }
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  }

  #readFlights = new Map<string, Promise<Record<string, unknown>[]>>();

  history(target: HistoryRequest) {
    const scoped = historyKey(target);
    const pending = this.#readFlights.get(scoped);
    // A coalesced reader must verify its own binding even when replay is
    // deferred for an active turn and the stream will use live controls only.
    if (pending)
      return pending.then(
        (updates) => {
          target.beforeDispatch();
          return updates;
        },
        (error: unknown) => {
          if (error instanceof ActiveTurnHistoryBusy)
            (target.beforeBusyProjection ?? target.beforeDispatch)();
          throw error;
        },
      );
    const reading = this.#readHistory(target).finally(() => this.#readFlights.delete(scoped));
    this.#readFlights.set(scoped, reading);
    return reading;
  }

  async #readHistory(target: Parameters<AntigravitySharedProcess["history"]>[0]) {
    const connection = await this.#connection(target.slotId, target.beforeStart);
    if (target.slotId !== connection.lease.slotId) throw unavailable();
    return this.#operation(connection, async () => {
      const resident = connection.refs.get(target.nativeId);
      if (resident) {
        if (resident.workspace !== canonicalize(target.workspace) || !resident.readHistory)
          throw new AcpUndispatchedError("session-busy");
        return resident.readHistory(
          target.beforeDispatch,
          target.beforeBusyProjection ?? target.beforeDispatch,
        );
      }
      const reference: Reference = { workspace: canonicalize(target.workspace), onEvent: () => {} };
      connection.refs.set(target.nativeId, reference);
      try {
        return await this.#loadHistory(
          connection,
          target.nativeId,
          reference,
          target.beforeDispatch,
        );
      } finally {
        this.#forget(connection, target.nativeId, reference);
      }
    });
  }

  async #loadHistory(
    connection: Connection,
    id: string,
    reference: Reference,
    verify?: () => void,
  ) {
    const updates: Record<string, unknown>[] = [];
    let bytes = 0;
    let rejected = false;
    let replay: ReturnType<AntigravityActivityHistory["beginReplay"]> | undefined;
    reference.loading = (event) => {
      if (event.type !== "session-update" || !replay) return;
      replay.observe(event.update);
      if (rejected) return;
      try {
        bytes += Buffer.byteLength(stringifyAcpJson(event.update));
      } catch {
        rejected = true;
        return;
      }
      if (updates.length >= 100_000 || bytes > 256 * 1024 * 1024) rejected = true;
      else updates.push(event.update);
    };
    try {
      await this.#request(connection, () =>
        connection.client.loadSession(id, reference.workspace, [], () => {
          verify?.();
          replay = this.#activityHistory(connection, id, reference).beginReplay();
        }),
      );
      await this.#request(connection, () => connection.client.closeSession(id, verify));
      if (rejected) throw unavailable();
      verify?.();
      replay?.confirmComplete();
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
      return this.#reference(connection, sessionId, reference, configuration, true);
    });
  }

  #activityHistory(connection: Connection, id: string, reference: Reference, created = false) {
    if (reference.activityHistory) return reference.activityHistory;
    const key = historyKey({
      nativeId: id,
      slotId: connection.lease.slotId,
      workspace: reference.workspace,
    });
    let history = this.#activityHistories.get(key);
    if (!history) {
      history = new AntigravityActivityHistory(created);
      if (this.#activityHistories.size >= MAX_ACTIVITY_HISTORIES)
        this.#activityHistories.delete(this.#activityHistories.keys().next().value!);
      this.#activityHistories.set(key, history);
    }
    return (reference.activityHistory = history);
  }

  #reference(
    connection: Connection,
    id: string,
    reference: Reference,
    configuration: unknown,
    created = false,
  ) {
    const checkLease = (verify?: () => void) => {
      verify?.();
      if (!created) this.#assertAttachmentLease(connection);
    };
    const scoped = historyKey({
      nativeId: id,
      slotId: connection.lease.slotId,
      workspace: reference.workspace,
    });
    let changing = false;
    const checked = () => {
      if (connection.refs.get(id) !== reference) throw unavailable();
      if (changing) throw new AcpUndispatchedError("operation-busy");
    };
    const handoff = (source: EffectSourceCheck | undefined, requireLease: boolean) =>
      source &&
      withEffectPreparation(
        () => {
          if (requireLease) this.#assertAttachmentLease(connection);
        },
        combineEffectSources(source, () => {
          if (connection !== this.#current || connection.closing) throw unavailable();
          checked();
        }),
      );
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
    reference.readHistory = (verify, verifyBusy) =>
      change(async () => {
        const prompt = reference.turnUncertain ?? connection.client.activePromptId(id);
        if (prompt !== undefined) {
          verifyBusy();
          throw new ActiveTurnHistoryBusy(
            String(prompt),
            reference.turnUncertain !== undefined,
            reference.turnItems,
          );
        }
        await this.#request(connection, () => connection.client.closeSession(id, verify));
        try {
          const updates = await this.#loadHistory(connection, id, reference, verify);
          const configuration = await this.#resume(connection, id, reference, verify);
          await reference.restored?.(configuration, (key, value) =>
            this.#request(connection, () =>
              connection.client.setConfigOption(id, key, value, verify),
            ),
          );
          return updates;
        } catch (error) {
          // If the session resumed but readback failed, close the unverified attachment.
          await this.#request(connection, () => connection.client.closeSession(id, verify)).catch(
            () => undefined,
          );
          this.#forget(connection, id, reference);
          throw error;
        }
      });
    return {
      nativeId: id,
      prepareWrite: async () => {
        checked();
        const verify = await connection.client.prepareSharedAction(id);
        return (database?: DatabaseSync) => {
          checked();
          verify(database);
        };
      },
      lease: connection.lease,
      configuration,
      activityHistory: this.#activityHistory(connection, id, reference, created),
      pendingHistory: () => this.#readFlights.get(scoped),
      retirementRefusal: () => this.#retirementRefusal(connection, id, reference),
      get transportOpen() {
        return (
          !connection.closing &&
          connection.client.transportOpen &&
          connection.refs.get(id) === reference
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
      assertRepairCapacity: () => connection.client.assertRepairCapacity(),
      prompt: (
        input: Parameters<AntigravityAcp["prompt"]>[1],
        verify?: Parameters<AntigravityAcp["prompt"]>[2],
        source?: Parameters<AntigravityAcp["prompt"]>[3],
      ) =>
        this.#operation(connection, async () => {
          checked();
          if (reference.turnUncertain) throw unavailable();
          return connection.client.prompt(
            id,
            input,
            (rpc, generation) => {
              if (!created) this.#assertAttachmentLease(connection);
              verify?.(rpc, generation);
            },
            handoff(source, !created),
          );
        }),
      cancel: (verify?: () => void, stop?: Parameters<AntigravityAcp["cancel"]>[2]) =>
        this.#operation(connection, async () => {
          checked();
          return connection.client.cancel(
            id,
            () => {
              this.#assertAttachmentLease(connection);
              checked();
              verify?.();
            },
            stop && { ...stop, source: handoff(stop.source, true)! },
          );
        }),
      setConfigOption: (key: string, value: string, verify?: () => void) =>
        this.#operation(connection, async () => {
          checked();
          if (reference.turnUncertain) throw unavailable();
          return this.#request(connection, () =>
            connection.client.setConfigOption(id, key, value, () => checkLease(verify)),
          );
        }),
      respondPermission: (
        request: AcpId,
        option: string | null,
        verify?: () => void,
        onWrite?: (inputBoundary: number) => void,
        source?: Parameters<AntigravityAcp["respondPermission"]>[5],
      ) =>
        this.#operation(connection, async () => {
          checked();
          return connection.client.respondPermission(
            request,
            option,
            () => {
              this.#assertAttachmentLease(connection);
              checked();
              verify?.();
            },
            id,
            onWrite,
            handoff(source, true),
          );
        }),
      close: (verify?: Parameters<AntigravityAcp["closeSession"]>[1], onLateReceipt?: () => void) =>
        change(async () => {
          const releaseReference = () => this.#forget(connection, id, reference);
          const receipt = await this.#request(connection, () =>
            connection.client.closeSession(
              id,
              (deadline) => {
                if (!created) this.#assertAttachmentLease(connection);
                verify?.(deadline);
                deadline();
              },
              onLateReceipt &&
                (() => {
                  releaseReference();
                  onLateReceipt();
                }),
            ),
          );
          if (onLateReceipt && !isRecord(receipt)) throw new AcpSharedOutcomeUnknown();
          releaseReference();
        }),
      restart: (
        verify: () => void,
        grant: DelegatedAcpRestart,
        settings: readonly (readonly [string, string])[],
        restore: (
          configuration: unknown,
          configure: (id: string, value: string) => Promise<unknown>,
        ) => Promise<void>,
      ) =>
        change(async () => {
          const originalTarget = withEffectPreparation(
            () => this.#assertAttachmentLease(connection),
            () => {
              if (
                connection !== this.#current ||
                connection.closing ||
                connection.refs.get(id) !== reference ||
                !changing
              )
                throw unavailable();
            },
          );
          const restart = connection.client.bindSharedRestart(
            grant,
            id,
            reference.workspace,
            reference.mcpServers,
            originalTarget,
            settings,
          );
          await this.#request(connection, () => restart.close(verify));
          let resumed: unknown;
          try {
            resumed = await this.#request(connection, () => restart.resume(verify));
          } catch (error) {
            this.#forget(connection, id, reference);
            throw error;
          }
          delete reference.turnUncertain;
          await restore(resumed, (id, value) =>
            this.#request(connection, () => restart.configure(id, value, verify)),
          );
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
    onRefused?: () => boolean,
  ) {
    return this.#request(connection, () =>
      connection.client.resumeSession(id, target.workspace, target.mcpServers, verify, onRefused),
    );
  }

  async #operation<T>(connection: Connection, run: () => Promise<T>): Promise<T> {
    if (connection !== this.#current) throw unavailable();
    if (connection.closing) throw new AntigravityDispatchRefusal("connection-closing");
    if (!connection.client.transportOpen) throw unavailable();
    connection.operations++;
    try {
      return await run();
    } finally {
      connection.operations--;
      this.#retireWhenUnusable(connection);
    }
  }

  #retirementRefusal(connection: Connection, id: string, reference: Reference) {
    if (
      !connection.closing ||
      connection !== this.#current ||
      connection.refs.get(id) !== reference
    )
      return;
    try {
      const active = withSharedSlotReader(this.options.dataDir, (database) =>
        sharedSlotLeaseMatches(database, connection.lease),
      );
      if (active)
        return new AntigravityDispatchRefusal(
          this.#uncertain ? "slot-retirement-unconfirmed" : "connection-closing",
        );
    } catch {
      // Unreadable or conflicting evidence cannot attribute the failure to this lease.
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

  async #connection(expectedSlot?: string, beforeStart?: () => void) {
    if (this.#stopping.signal.aborted) throw unavailable();
    if (this.#uncertain === "retirement")
      throw new AntigravityDispatchRefusal("slot-retirement-unconfirmed");
    if (this.#uncertain === "cleanup") throw unavailable();
    if (this.#starting) {
      const connection = await this.#starting;
      this.#assertAttachmentLease(connection);
      return connection;
    }
    if (this.#current) {
      if (this.#current.closing) throw new AntigravityDispatchRefusal("connection-closing");
      if (!this.#current.client.transportOpen) throw unavailable();
      this.#assertAttachmentLease(this.#current);
      return this.#current;
    }
    beforeStart?.();
    this.#starting = this.#start(expectedSlot, beforeStart);
    try {
      return await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #start(expectedSlot?: string, beforeStart?: () => void): Promise<Connection> {
    const { dataDir, authBase, bindingHostId, executable } = this.options;
    const launchRevision = this.options.launchRevision?.();
    let unlock: (() => void) | undefined;
    let lease: SharedSlotLeaseHandle | undefined;
    let connection: Connection | undefined;
    let state: "intent" | "active" = "intent";
    let childStarted = false;
    let exited = false;
    let reconciling = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let releaseLogin: (() => void) | undefined;
    let cleanupCredential: (() => void) | undefined;
    let settled = false;
    let exitStarted: number | undefined;
    let cliVersion: string | undefined;
    let leaseProcess: ProcessIdentity | undefined;
    let assertCurrent: (() => void) | undefined;
    let confirmSettlement!: (retired: boolean) => void;
    this.#settledExit = new Promise<boolean>((resolve) => {
      confirmSettlement = resolve;
    });

    const settleExit = () => {
      if (settled) return true;
      if (reconciling) return false;
      if (lease)
        traceAntigravitySharedProcess(
          { stage: "group-exit", outcome: "confirmed" },
          lease.leaseEpoch,
          exitStarted ?? performance.now(),
          cliVersion,
        );
      reconciling = true;
      exited = true;
      exitStarted ??= performance.now();
      let retirementConfirmed = false;
      try {
        assertCurrent?.();
        if (connection) this.#shutdown(connection);
        const current = lease && readSharedSlotLease(dataDir, authBase);
        if (
          lease &&
          current?.state === "active" &&
          !sameSharedProcessIdentity(current.process, leaseProcess ?? null)
        )
          throw unavailable();
        if (current?.state === "retired") {
          if (
            !lease ||
            current.slotId !== lease.slotId ||
            current.bindingHostId !== lease.bindingHostId ||
            current.leaseEpoch !== lease.leaseEpoch ||
            current.hostInstanceId !== lease.hostInstanceId ||
            !sameSharedProcessIdentity(current.process, leaseProcess ?? null)
          )
            throw unavailable();
        } else if (lease) {
          if (!retireSharedSlotLease(dataDir, { ...lease, state }, this.host.now()))
            throw unavailable();
        }
        if (this.#current === connection) this.#current = undefined;
        // A cleanup retry cannot change the already settled lease.
        retirementConfirmed = true;
        cleanupCredential?.();
        cleanupCredential = undefined;
        if (lease)
          traceAntigravitySharedProcess(
            { stage: "lease-retirement", outcome: "retired" },
            lease.leaseEpoch,
            exitStarted,
            cliVersion,
          );
        releaseLogin?.();
        releaseLogin = undefined;
        unlock?.();
        unlock = undefined;
        this.#uncertain = undefined;
        settled = true;
        confirmSettlement(true);
        return true;
      } catch {
        this.#uncertain = retirementConfirmed ? "cleanup" : "retirement";
        if (retirementConfirmed)
          traceAntigravitySharedProcess(
            { stage: "credential-cleanup", outcome: "retrying" },
            lease?.leaseEpoch ?? 0,
            exitStarted,
          );
        confirmSettlement(false);
        return false;
      } finally {
        reconciling = false;
        if (this.#uncertain && !retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            settleExit();
          }, 1_000);
          retryTimer.unref?.();
        }
      }
    };

    try {
      const ownership = this.host.lock(authBase, dataDir);
      unlock = ownership.unlock;
      assertCurrent = ownership.assertCurrent;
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
      const verifySlotRepairs = () => {
        if (!reusable) return;
        // Opening the old slot can affect its other sessions before any target frame.
        try {
          if (antigravitySlotRepairsSettled(dataDir, reusable)) return;
        } catch {
          // Unreadable repair evidence cannot establish a clean slot.
        }
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
      };
      const verifyStart = () => {
        if (this.options.launchRevision?.() !== launchRevision) throw unavailable();
        assertCurrent?.();
        verifySlotRepairs();
        beforeStart?.();
      };
      verifyStart();
      if (previous?.state === "intent")
        throw new AntigravityDispatchRefusal("slot-retirement-unconfirmed");
      if (previous?.process) {
        const observed = this.host.inspect(previous.process.pid);
        const sameProcess =
          observed.kind === "live" && observed.startTime === previous.process.startTime;
        if (
          sameProcess &&
          (observed.pid !== previous.process.pid ||
            observed.pgid !== previous.process.pgid ||
            observed.executable !== executable)
        )
          throw new AntigravityDispatchRefusal("slot-retirement-unconfirmed");
        if (previous.state === "retired" && observed.kind === "live" && !sameProcess) {
          let groupGone = false;
          try {
            groupGone = this.host.groupGone(previous.process.pgid);
          } catch {
            throw new AntigravityDispatchRefusal("slot-retirement-unconfirmed");
          }
          if (!groupGone) throw new AntigravityDispatchRefusal("slot-retirement-unconfirmed");
        }
        try {
          const mustTerminate = sameProcess || observed.kind === "gone";
          if (
            (mustTerminate && !(await this.host.terminate(previous.process, this.options))) ||
            (previous.state === "active" &&
              !retireSharedSlotLease(dataDir, previous, this.host.now()))
          )
            throw unavailable();
        } catch {
          // Once the old lease is known, termination and retirement failures both leave it unverified.
          throw new AntigravityDispatchRefusal("slot-retirement-unconfirmed");
        }
      }
      const lastLease = readSharedSlotLease(dataDir, authBase);
      const lastActivity = Math.max(this.#lastStart, lastLease?.recordedAt ?? -Infinity);
      const spacing = lastActivity + START_SPACING_MS - this.host.now();
      if (spacing > 0) await this.host.wait(spacing, this.#stopping.signal);
      this.#stopping.signal.throwIfAborted();
      if (ownership.ownershipExisted && !previous?.process)
        this.host.scanOwnership(authBase, executable);
      const slotId = reusable ?? randomUUID();
      const attemptStarted = performance.now();
      const reserveBeforeSpawn = () => {
        this.#stopping.signal.throwIfAborted();
        verifyStart();
        const reservation = beginSharedSlotLease(
          dataDir,
          { authBase, bindingHostId, slotId, hostInstanceId },
          this.host.now(),
        );
        if (reservation.status !== "reserved") throw unavailable();
        lease = reservation.lease;
        this.#lastStart = this.host.now();
      };
      const client = await this.host.spawn(
        this.options,
        antigravitySharedSlotPath(dataDir, slotId),
        {
          onExit: settleExit,
          signature: (outcome, started) =>
            traceAntigravitySharedProcess(
              { stage: "signature", outcome },
              (lastLease?.leaseEpoch ?? 0) + 1,
              started,
              cliVersion,
            ),
          ownLoginRelease: (release) => {
            releaseLogin = release;
          },
          assertOwnership: () => {
            if (!unlock) throw unavailable();
            assertCurrent?.();
          },
          ownCredentialCleanup: (cleanup) => {
            cleanupCredential = cleanup;
          },
          beforeSpawn: reserveBeforeSpawn,
          beforeProcessStart: () => {
            childStarted = true;
          },
        },
        this.beforeLoginRetirement,
      );
      childStarted = true;
      const startedLease = lease as SharedSlotLeaseHandle | undefined;
      if (exited || !startedLease) throw unavailable();
      traceAntigravitySharedProcess(
        { stage: "spawn", outcome: "ready" },
        startedLease.leaseEpoch,
        attemptStarted,
        cliVersion,
      );
      connection = {
        lease: startedLease,
        client,
        refs: new Map(),
        waiting: new Map(),
        earlyReplies: new Map(),
        operations: 0,
        onClosed: new Set(),
        ready: false,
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
          startedLease,
          {
            pid,
            pgid: observed.pgid,
            startTime: observed.startTime,
          },
          this.host.now(),
        )
      )
        throw unavailable();
      leaseProcess = { pid, pgid: observed.pgid, startTime: observed.startTime };
      state = "active";
      this.#stopping.signal.throwIfAborted();
      const slot = antigravitySharedSlotPath(dataDir, startedLease.slotId);
      const boundConnection = connection;
      const prepareTarget = this.host.prepareWriteTarget?.(this.options, slot);
      client.bindSharedWriteEvidence((nativeId) => {
        const actionRevision = this.options.launchRevision?.();
        const target = prepareTarget?.(nativeId);
        return (database) => {
          const leaseCurrent = database
            ? sharedSlotLeaseMatches(database, startedLease)
            : withSharedSlotReader(dataDir, (reader) =>
                sharedSlotLeaseMatches(reader, startedLease),
              );
          if (
            this.#current !== boundConnection ||
            boundConnection.closing ||
            !boundConnection.client.transportOpen ||
            this.options.launchRevision?.() !== actionRevision ||
            leaseCurrent !== true
          )
            throw unavailable();
          target?.(database);
        };
      });
      const ready = await client.initialize(verifyStart);
      const event = await client.nextEvent();
      if (event?.type !== "response" || event.id !== ready || event.error) throw unavailable();
      cliVersion = verifyAcpControlIdentity(event.result);
      traceAntigravitySharedProcess(
        { stage: "handshake", outcome: "ready" },
        startedLease.leaseEpoch,
        attemptStarted,
        cliVersion,
      );
      if (!client.supportsSharedLifecycle()) throw unavailable();
      connection.cliVersion = cliVersion;
      connection.ready = true;
      void this.#readEvents(connection);
      return connection;
    } catch (error) {
      if (connection) this.#shutdown(connection);
      else if (!childStarted) settleExit();
      // Without positive exit evidence, this host keeps the root locked.
      else if (!exited) this.#uncertain = "retirement";
      if (error instanceof AntigravityCredentialCleanupPending) {
        traceAntigravitySharedProcess(
          { stage: "credential-cleanup", outcome: "unverified" },
          lease?.leaseEpoch ?? 0,
          performance.now(),
        );
      }
      if (error instanceof AcpUndispatchedError) throw error;
      if (
        !unlock &&
        error instanceof Error &&
        error.message === codes.sessionManagedByAnotherRuntime
      )
        throw new AntigravityDispatchRefusal("slot-locked");
      throw unavailable();
    }
  }
}
