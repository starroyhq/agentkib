import type { AntigravityUsageLimits } from "./usage-limit-state";
import { randomUUID } from "node:crypto";
import { managedSessionHasPendingCommands } from "../../managed-ledger";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityAttachOptions } from "./antigravity-managed-runner";
import { isRecord } from "./antigravity-frame-value";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import { duringAntigravityAttachment } from "./attachment-gate";
import {
  antigravityPromptAdmission,
  assertAttachmentVersion,
  assertReattachmentLease,
  prepareAntigravityReattachment,
  residentAntigravitySendVersion,
  type ReattachmentTarget,
} from "./recovery-attachment";
import {
  antigravitySettingsAttachGuard,
  type AntigravityRecoveryContinuation,
  withRecordedAntigravityRecovery,
} from "./recovery-progress";
import type { AntigravityControl, AntigravitySessionHost } from "./session-host";
import { closeBoundAntigravityRunners, connectAntigravityWithLease } from "./session-lease";
import type { AntigravitySessionSettings } from "./session-settings-store";
import {
  currentRunner,
  readableRunner,
  sameTarget,
  type AntigravityRunnerRecord,
  type AntigravityTarget,
  type AntigravityTargets,
  type LookupTarget,
} from "./session-target";
import type { AntigravityReservedSend } from "./shared-process";
import type { AntigravitySharedBindings } from "./shared-binding";
import { recoverUnboundAntigravityHistory } from "./unbound-history";

export type ControlAttachment = {
  target: LookupTarget;
  expectedRevision: number;
  scopedSettings: boolean;
  authorize?: () => void;
  reservation?: AntigravityReservedSend;
  opened?: AntigravityRunnerRecord;
};

export class AntigravityAttachmentLifecycle {
  readonly #runners = new Map<string, AntigravityRunnerRecord>();
  readonly #retiredRevisions = new Map<string, number>();
  readonly #runnerFlights = new Map<string, Promise<AntigravityRunnerRecord>>();

  constructor(
    private readonly host: AntigravitySessionHost,
    private readonly state: {
      initialRevision: number;
      targets: AntigravityTargets;
      settings: AntigravitySessionSettings;
      usageLimits: AntigravityUsageLimits;
      shared: AntigravitySharedBindings;
      deleting(sessionId: string): boolean;
      leadCapable(sessionId: string): boolean;
      leadEndpoint(): ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined;
      checkWritable(fresh: boolean, shared: boolean): Promise<void>;
      canOpenForWrite(): boolean;
      trajectoryVersion(
        nativeId: string,
        creating: boolean,
        binding?: AntigravityTarget["binding"],
      ): AntigravityTrajectoryVersion;
    },
  ) {}

  get(id: string) {
    return this.#runners.get(id);
  }

  entries() {
    return this.#runners.entries();
  }

  values() {
    return this.#runners.values();
  }

  attaching(id: string) {
    return this.#runnerFlights.has(id);
  }

  register(id: string, record: AntigravityRunnerRecord) {
    this.#runners.set(id, record);
  }

  forget(id: string, record: AntigravityRunnerRecord | undefined) {
    if (this.#runners.get(id) === record) this.#runners.delete(id);
  }

  retire(id: string, record: AntigravityRunnerRecord) {
    if (this.#runners.get(id) !== record) return;
    this.#retiredRevisions.set(id, Number(record.runner.snapshot().revision));
    this.#runners.delete(id);
  }

  close(): Promise<void> {
    const closing = closeBoundAntigravityRunners(this.#runners.values());
    this.#runners.clear();
    this.#retiredRevisions.clear();
    return closing;
  }

  saveNativeMode(record: AntigravityRunnerRecord | undefined, mode: string) {
    if (!record?.runner.connected) return;
    try {
      this.state.settings.save(record.nativeId, { mode });
    } catch {
      console.warn("Could not save the Antigravity native permission mode");
    }
  }

  async runner(
    sessionId: string,
    operation: AntigravityControl["operation"],
    attachment?: ControlAttachment,
    settingsReadTarget?: AntigravityTarget,
  ): Promise<AntigravityRunnerRecord> {
    // A change of Project Agent tools takes effect by reconnecting between turns.
    const leadTools = this.state.leadCapable(sessionId)
      ? ((await this.state
          .leadEndpoint()?.(sessionId)
          .catch(() => null)) ?? null)
      : null;
    const leadUrl = leadTools?.url ?? null;
    if (this.state.deleting(sessionId)) throw new AcpUndispatchedError("session-busy");
    let target = settingsReadTarget;
    let residentVersion: AntigravityTrajectoryVersion | undefined;
    if (operation === "send") {
      // Reuse the result of preflight. A resident invalidated while awaiting lead tools
      // needs a fresh directory proof before we can reconnect or send.
      target = attachment?.target;
      const resident = attachment?.target.residentSend;
      if (resident) {
        if (
          resident.leadUrl === leadUrl &&
          this.state.targets.canReuseForSend(sessionId, resident)
        ) {
          residentVersion = residentAntigravitySendVersion(resident, () =>
            this.state.trajectoryVersion(resident.nativeId, false, resident.binding),
          );
        }
        if (!residentVersion)
          target = await this.state.targets.lookup(sessionId, false, "send-reload");
      }
    }
    target ??= await this.state.targets.lookup(
      sessionId,
      operation === "stop" || operation === "approve",
    );
    const { nativeId } = target;
    const cached = this.#runners.get(sessionId);
    const runner = settingsReadTarget
      ? readableRunner(cached, target)
      : currentRunner(cached, target);
    const current = runner?.snapshot();
    if (
      attachment &&
      (!sameTarget(attachment.target, target) ||
        (attachment.scopedSettings && runner
          ? !runner.acceptsSettingsRevision(attachment.expectedRevision)
          : (current?.revision ?? this.inactiveRevision(sessionId, cached)) !==
            attachment.expectedRevision))
    )
      throw new Error("stale-or-disabled-control");
    if (cached && current) {
      const latest = current.sendEnabled
        ? (residentVersion ?? this.state.trajectoryVersion(nativeId, false, cached.binding))
        : cached.idleCliVersion;
      const sameDatabase = latest.cliDatabaseIdentity === cached.idleCliVersion.cliDatabaseIdentity;
      if (cached.idleCliVersion.cli !== latest.cli) cached.reloadBeforeNextTurn = true;
      // Ordinary WAL/DB updates need a history reload before a turn, not before settings.
      const reloadForTurn =
        operation !== "settings" &&
        (cached.leadUrl !== leadUrl ||
          cached.reloadBeforeNextTurn ||
          (operation === "send" && cached.launchRevision !== this.host.launchRevision?.()));
      if (current.status !== "idle" || (sameDatabase && !reloadForTurn)) return cached;
    }
    if (this.state.deleting(sessionId)) throw new AcpUndispatchedError("session-busy");
    const authorize =
      operation === "settings"
        ? antigravitySettingsAttachGuard(this.host, target, attachment?.authorize)
        : attachment &&
          (() => {
            attachment.reservation?.assertHeld();
            attachment.authorize?.();
          });
    if (operation === "settings") authorize?.();
    const pending = this.#runnerFlights.get(sessionId);
    if (pending) return pending;
    const initialRevision = this.inactiveRevision(sessionId, cached);
    const launchRevision = this.host.launchRevision?.();
    const flight = duringAntigravityAttachment(
      this.host.dataDir,
      sessionId,
      cached?.binding?.storageScope === "shared-slot" && cached.runner.client.transportOpen,
      () =>
        withRecordedAntigravityRecovery(this.host, cached, async (writes) => {
          const shared = target.binding?.storageScope === "shared-slot";
          const next = await prepareAntigravityReattachment(cached, target, {
            writable: () => this.state.checkWritable(true, shared),
            verify: (lease, observeOnly) => {
              this.state.targets.verifyBinding(sessionId, target);
              if (
                !this.state.canOpenForWrite() ||
                this.state.deleting(sessionId) ||
                this.#runners.get(sessionId) !== cached ||
                this.host.launchRevision?.() !== launchRevision
              )
                throw new AcpUndispatchedError("stale-or-disabled-control");
              if (!observeOnly) authorize?.();
              assertReattachmentLease(this.host.dataDir, lease);
              return this.state.trajectoryVersion(nativeId, false, target.binding);
            },
            prove: () =>
              this.state.shared
                .source(target.binding)!
                .proveSharedWorkspace(nativeId, target.workspace),
            reserveClose: writes.reserveClose,
            deadline: attachment?.reservation?.ticket.deadline,
            confirmClose: writes.confirmClose,
            confirmLateClose: writes.confirmLateClose,
          });
          if (cached) {
            this.#retiredRevisions.set(sessionId, initialRevision - 1);
            this.#runners.delete(sessionId);
          }
          return this.#connectRunner(
            sessionId,
            next,
            initialRevision,
            leadTools,
            authorize,
            next.closedLease
              ? {
                  continuation: writes.continuation,
                  markResume: writes.markResume,
                  deadline: attachment?.reservation?.ticket.deadline,
                }
              : undefined,
          );
        }),
    );
    this.#runnerFlights.set(sessionId, flight);
    try {
      const record = await flight;
      if (attachment) attachment.opened = record;
      return record;
    } finally {
      if (this.#runnerFlights.get(sessionId) === flight) this.#runnerFlights.delete(sessionId);
    }
  }
  inactiveRevision(sessionId: string, cached?: AntigravityRunnerRecord): number {
    const last = cached?.runner.snapshot().revision ?? this.#retiredRevisions.get(sessionId);
    return Number.isSafeInteger(last) ? Number(last) + 1 : this.state.initialRevision;
  }
  async #connectRunner(
    sessionId: string,
    target: ReattachmentTarget,
    initialRevision: number,
    leadTools: LeadToolRegistration | null,
    authorize?: () => void,
    recovery?: {
      continuation: AntigravityRecoveryContinuation;
      markResume(): void;
      deadline?: number;
    },
  ): Promise<AntigravityRunnerRecord> {
    const { nativeId, workspaceId, workspace, registeredWorkspace, catalogWorkspace } = target;
    const launchRevision = this.host.launchRevision?.();
    const { binding } = target;
    const shared = binding?.storageScope === "shared-slot";
    const executable = this.host.sessions.antigravityControlExecutable();
    const { version, verify } = await antigravityPromptAdmission(
      () => this.state.checkWritable(true, shared),
      () => this.state.trajectoryVersion(nativeId, false, binding),
    );
    assertAttachmentVersion(target, version);
    const verifyAttachment = () => {
      if (shared) authorize?.();
      this.state.targets.verifyBinding(sessionId, target);
      assertReattachmentLease(this.host.dataDir, target.closedLease);
      if (!this.state.canOpenForWrite() || this.host.launchRevision?.() !== launchRevision)
        throw new AcpUndispatchedError("stale-or-disabled-control");
      const current = this.state.trajectoryVersion(nativeId, false, binding);
      // Resume can change the database's contents, but must stay on the same file.
      if (current.cliDatabaseIdentity !== version.cliDatabaseIdentity)
        throw new AcpUndispatchedError("session-open-elsewhere");
      return current;
    };
    const recoveryWrite: AntigravityAttachOptions["recoveryWrite"] =
      target.closedLease && recovery
        ? (operation, lease) => {
            if (lease !== target.closedLease) throw new AcpUndispatchedError("session-unavailable");
            const guard = recovery.continuation(
              lease,
              () => {
                verifyAttachment();
                if (operation === "attach") verify();
              },
              recovery.deadline,
            );
            if (operation !== "attach") return guard;
            return {
              ...guard,
              submit: (write) =>
                guard.submit(() => {
                  write();
                  recovery.markResume();
                }),
            };
          }
        : undefined;
    let record: AntigravityRunnerRecord | undefined;
    const { runner, lease } = await connectAntigravityWithLease(
      this.host.dataDir,
      target.binding?.sessionId,
      verifyAttachment,
      executable,
      workspace,
      nativeId,
      { ...process.env, ...this.host.environment },
      (type, payload, live) => {
        const current = {
          ...(type === "snapshot" || type === "state"
            ? this.state.usageLimits.project(sessionId, target, live)
            : live),
          sessionId,
          runtimeBootId: this.host.runtimeBootId,
          workspaceId,
        };
        const eventPayload = isRecord(payload.live) ? { ...payload, live: current } : payload;
        this.host.publishConversationEvent?.(sessionId, type, eventPayload, current);
      },
      shared ? undefined : recoverUnboundAntigravityHistory(this.host.sessions, nativeId),
      initialRevision,
      this.host.observeTurn(sessionId),
      {
        launchRevision: this.host.launchRevision,
        shared: shared ? this.state.shared.connection(executable, binding) : undefined,
        leadTools: leadTools ?? undefined,
        config: this.state.settings.saved(nativeId),
        confirmSettings: true,
        recoveryWrite,
        verifyManagedWrite: target.binding
          ? (operation) => {
              verifyAttachment();
              if (operation === "attach") verify();
            }
          : undefined,
        canRetireForLogin: () =>
          this.#runners.get(sessionId) === record &&
          record !== undefined &&
          !managedSessionHasPendingCommands(this.host.dataDir, sessionId) &&
          this.state.trajectoryVersion(nativeId, false, binding).cliDatabaseIdentity ===
            record.idleCliVersion.cliDatabaseIdentity,
        onNativeMode: (mode) => this.saveNativeMode(record, mode),
        onPromptTerminal: (terminal) =>
          this.state.usageLimits.terminal(sessionId, target, terminal),
        onIdle: () => {
          if (record) this.state.targets.rememberIdleVersion(record);
          this.host.publishConversationEvent?.(sessionId, "invalidate", { domains: ["queue"] });
        },
        beforeAttach: async () => {
          await this.state.checkWritable(true, shared);
          verifyAttachment();
          verify();
        },
        beforeConfigure: async () => {
          await this.state.checkWritable(true, shared);
          verifyAttachment();
        },
      },
    );
    try {
      await this.state.checkWritable(true, shared);
      const idleCliVersion = verifyAttachment();
      record = {
        nativeId,
        workspaceId,
        workspace,
        registeredWorkspace,
        catalogWorkspace,
        binding: target.binding,
        lease,
        runner,
        leadUrl: leadTools?.url ?? null,
        idleCliVersion,
        settingsScope: randomUUID(),
        launchRevision,
      };
      this.state.settings.save(nativeId, runner.confirmedSettings);
      this.#runners.set(sessionId, record);
      return record;
    } catch (error) {
      if (!recoveryWrite) runner.close();
      else if (runner.sharedLease) {
        try {
          // An unpublished attachment still needs a fresh permit for its cleanup frame.
          await runner.closeShared(
            undefined,
            undefined,
            recoveryWrite("settings", runner.sharedLease),
          );
        } catch {
          // Keep the session lease for an unconfirmed attachment until transport exit.
        }
      }
      throw error;
    }
  }
}
