import { ActiveTurnHistoryBusy } from "../../session-stream-reconciliation";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { within } from "../../files";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import {
  managedBindingHostId,
  readManagedBinding,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import type { BackendStore } from "../../store";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import { AcpUndispatchedError } from "./antigravity-acp";
import {
  isAntigravityDefaultHistorySource,
  type AntigravityDefaultSource,
} from "./antigravity-history";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import type { AntigravitySessionLease } from "./session-lease";
import { eligibleAntigravityBinding } from "./binding-catalog";
import type { AntigravitySharedBindings } from "./shared-binding";
import { AntigravityHistoryBusy } from "./shared-process";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";

export type AntigravityTarget = {
  nativeId: string;
  workspaceId: string;
  workspace: string;
  registeredWorkspace: string;
  catalogWorkspace: string | null;
  binding?: ManagedBinding;
};

export function sameTarget(a: AntigravityTarget, b: AntigravityTarget): boolean {
  return (
    a.nativeId === b.nativeId &&
    a.workspaceId === b.workspaceId &&
    lexicalPathIdentity(a.workspace) === lexicalPathIdentity(b.workspace) &&
    lexicalPathIdentity(a.registeredWorkspace) === lexicalPathIdentity(b.registeredWorkspace) &&
    a.catalogWorkspace === b.catalogWorkspace &&
    sameManagedBinding(a.binding, b.binding)
  );
}

function sameManagedBinding(a: ManagedBinding | undefined, b: ManagedBinding | undefined) {
  if (!a || !b) return a === b;
  return (
    a.sessionId === b.sessionId &&
    a.hostId === b.hostId &&
    a.provider === b.provider &&
    a.nativeId === b.nativeId &&
    a.workspaceId === b.workspaceId &&
    a.workspaceRoot === b.workspaceRoot &&
    a.verifiedCwd === b.verifiedCwd &&
    a.storageScope === b.storageScope &&
    a.slotId === b.slotId &&
    a.ownershipMode === b.ownershipMode &&
    a.createdAt === b.createdAt
  );
}

export type AntigravityRunnerRecord = AntigravityTarget & {
  runner: AntigravityManagedRunner;
  lease?: AntigravitySessionLease;
  /** The Project Agent worker tools this connection offered, if any. */
  leadUrl: string | null;
  idleCliVersion: AntigravityTrajectoryVersion;
  settingsScope: string;
  launchRevision?: number;
  reloadBeforeNextTurn?: boolean;
  controlStarted?: boolean;
};

export type LookupTarget = AntigravityTarget & {
  residentSend?: AntigravityRunnerRecord;
  attachmentVersion?: AntigravityTrajectoryVersion;
  residentRead?: AntigravityRunnerRecord;
  activeRead?: true;
  defaultSource?: AntigravityDefaultSource;
};

type TargetRead = "read" | "settings-read" | "settings-observation";

export function unavailableAntigravityAttachment(): never {
  throw new AcpUndispatchedError("session-unavailable");
}

export function currentRunner(
  cached: AntigravityRunnerRecord | undefined,
  target: AntigravityTarget,
) {
  return cached?.runner.connected &&
    cached.runner.snapshot().status !== "failed" &&
    sameTarget(cached, target)
    ? cached.runner
    : undefined;
}

export function readableRunner(
  cached: AntigravityRunnerRecord | undefined,
  target: AntigravityTarget,
) {
  return cached?.runner.client.transportOpen ? currentRunner(cached, target) : undefined;
}

export class AntigravityTargets {
  constructor(
    private readonly host: {
      dataDir: string;
      store: BackendStore;
      sessions: SessionReaders;
      launchRevision?(): number | undefined;
    },
    private readonly checks: {
      enabled(): boolean;
      runner(id: string): AntigravityRunnerRecord | undefined;
      deleting?(id: string): boolean;
      checkWritable(binding?: ManagedBinding, fresh?: boolean): Promise<void>;
      checkTrajectory(nativeId: string, binding?: ManagedBinding): AntigravityTrajectoryVersion;
    },
  ) {}

  isShared(sessionId: string) {
    try {
      return this.#managedBinding(sessionId)?.storageScope === "shared-slot";
    } catch {
      return false;
    }
  }

  /** An App or IDE surface is view-only even when the external writer exits. */
  isViewOnly(sessionId: string): boolean {
    const ref =
      this.host.store.sessions.nativeRefHint(sessionId) ?? this.checks.runner(sessionId)?.nativeId;
    return !!ref && this.host.sessions.antigravityIsAppIdeReference(ref);
  }

  // Compatibility: unbound turns can still be stopped on the original connection.
  // A bound turn must pass the same trajectory check as a new write.
  canStopUnboundTurn(sessionId: string, live: Record<string, unknown>) {
    const record = this.checks.runner(sessionId);
    if (
      !record ||
      record.binding ||
      !this.checks.enabled() ||
      record.launchRevision !== this.host.launchRevision?.() ||
      !record.runner.running ||
      !record.runner.connected ||
      !record.runner.client.transportOpen ||
      live.sessionId !== sessionId ||
      live.workspaceId !== record.workspaceId ||
      live.stopEnabled !== true ||
      typeof live.turnId !== "string"
    )
      return false;
    const current = record.runner.snapshot();
    if (
      !current.stopEnabled ||
      current.cancelling ||
      current.status !== live.status ||
      current.turnId !== live.turnId ||
      current.revision !== live.revision
    )
      return false;
    try {
      this.verifyBinding(sessionId, record);
      return (
        this.isViewOnly(sessionId) &&
        !managedSessionHasUnknownCommands(this.host.dataDir, sessionId)
      );
    } catch {
      return false;
    }
  }

  async workerRefusal(
    sessionId: string,
    live: Record<string, unknown>,
    writerRefusal: (shared: boolean) => Promise<string | null>,
  ) {
    if (live.reason === "session-read-only" || this.isViewOnly(sessionId))
      return ANTIGRAVITY_ACP_DISABLED;
    const refusal = await writerRefusal(this.isShared(sessionId));
    if (refusal || !this.checks.enabled()) return refusal ?? ANTIGRAVITY_ACP_DISABLED;
    if (["idle", "running", "waiting-approval"].includes(String(live.status))) return null;
    return typeof live.reason === "string" ? live.reason : "worker-not-controllable";
  }

  async workerAssignment(
    sessionId: string,
    probe: (capture: (target: LookupTarget) => void) => Promise<string | null>,
  ) {
    if (this.isViewOnly(sessionId)) return { reason: ANTIGRAVITY_ACP_DISABLED };
    let target: LookupTarget | undefined;
    const reason = await probe((value) => (target = value));
    return reason ? { reason } : this.#assignmentCheck(sessionId, target);
  }

  #assignmentCheck(sessionId: string, target: LookupTarget | undefined) {
    if (!target) return { reason: "worker-probe-failed" };

    // Keep the identity resolved by this probe even on a cold catalog. A resident
    // runner may remain readable while the files that permit writes have changed.
    const { nativeId, binding } = target;
    const refusal = () => {
      if (!this.checks.enabled()) return ANTIGRAVITY_ACP_DISABLED;
      try {
        this.verifyBinding(sessionId, target);
        this.checks.checkTrajectory(nativeId, binding);
        if (!target.binding && target.defaultSource) this.verifyDefaultSource(target, true);
        return null;
      } catch (error) {
        return error instanceof AcpUndispatchedError && error.reason === "session-read-only"
          ? ANTIGRAVITY_ACP_DISABLED
          : "session-unavailable";
      }
    };
    return {
      reason: refusal(),
      verifyAssignment: () => {
        const blocked = refusal();
        if (blocked) throw new Error(blocked);
      },
    };
  }

  verifyDefaultSource(target: LookupTarget, requireVersion = false) {
    if (target.binding) return;
    const source = target.defaultSource;
    if (
      !source ||
      source.nativeRef !== target.nativeId ||
      lexicalPathIdentity(source.workspace) !== lexicalPathIdentity(target.registeredWorkspace)
    )
      throw new AcpUndispatchedError("session-unavailable");
    try {
      this.host.sessions.verifyAntigravityDefaultSource(source, requireVersion);
    } catch (error) {
      throw this.#sourceFailure(error);
    }
  }

  #sourceFailure(error: unknown) {
    if (error instanceof Error && error.message === REMOTE_ERROR_CODES.historySourceChanged)
      return new AcpUndispatchedError("session-open-elsewhere");
    if (error instanceof Error && error.message === REMOTE_ERROR_CODES.transcriptUnreadable)
      return new AcpUndispatchedError("session-read-only");
    return error;
  }

  catalogWorkspace(sessionId: string): string | null {
    const cwd = this.host.store.sessions.directories([sessionId]).get(sessionId)?.cwd;
    if (!cwd) return null;
    return lexicalPathIdentity(canonicalize(cwd));
  }

  #managedBinding(sessionId: string): ManagedBinding | undefined {
    try {
      const result = readManagedBinding(this.host.dataDir, {
        sessionId,
        provider: "antigravity",
        hostId: managedBindingHostId(this.host.store.sessions.identitySalt()),
      });
      if (result.status === "missing") return undefined;
      if (result.status === "active" && eligibleAntigravityBinding(result.binding))
        return result.binding;
    } catch {
      // Older sessions also require a successful ledger read to prove they have no binding.
    }
    throw new AcpUndispatchedError("session-unavailable");
  }

  #boundTarget(binding: ManagedBinding): AntigravityTarget {
    try {
      const registration = this.host.store.workspaces.scopeRegistration(binding.workspaceId);
      if (!registration) throw new AcpUndispatchedError("session-unavailable");
      const registeredWorkspace = canonicalize(registration);
      const workspace = canonicalize(binding.verifiedCwd);
      const catalogWorkspace = this.catalogWorkspace(binding.sessionId);
      if (catalogWorkspace !== lexicalPathIdentity(workspace))
        throw new AcpUndispatchedError("session-unavailable");
      return {
        nativeId: binding.nativeId,
        workspaceId: binding.workspaceId,
        workspace,
        registeredWorkspace,
        catalogWorkspace,
        binding,
      };
    } catch {
      throw new AcpUndispatchedError("session-unavailable");
    }
  }

  verifyBinding(sessionId: string, target: AntigravityTarget): void {
    const { sessions, workspaces } = this.host.store;
    const binding = this.#managedBinding(sessionId);
    if (!sameManagedBinding(binding, target.binding))
      throw new AcpUndispatchedError("session-unavailable");
    const current = sessions.get(sessionId);
    const hint = sessions.nativeRefHint(sessionId);
    if (
      current?.agent !== "antigravity" ||
      current.sidechain ||
      current.availability !== "readable" ||
      current.workspace_id !== target.workspaceId ||
      (hint !== undefined && hint !== target.nativeId) ||
      sessions.id("antigravity", target.nativeId) !== sessionId
    )
      throw new AcpUndispatchedError("session-unavailable");
    try {
      const workspace = lexicalPathIdentity(target.workspace);
      if (binding) {
        const registered = workspaces.scopeRegistration(binding.workspaceId);
        if (
          !registered ||
          lexicalPathIdentity(canonicalize(registered)) !==
            lexicalPathIdentity(target.registeredWorkspace) ||
          (binding.workspaceRoot !== null &&
            lexicalPathIdentity(binding.workspaceRoot) !==
              lexicalPathIdentity(target.registeredWorkspace)) ||
          lexicalPathIdentity(binding.verifiedCwd) !== workspace
        )
          throw new AcpUndispatchedError("session-unavailable");
      }
      if (
        lexicalPathIdentity(canonicalize(this.host.store.workspacePath(target.workspaceId))) ===
          lexicalPathIdentity(target.registeredWorkspace) &&
        lexicalPathIdentity(canonicalize(target.workspace)) === workspace &&
        within(target.workspace, target.registeredWorkspace) &&
        this.catalogWorkspace(sessionId) === target.catalogWorkspace &&
        (target.catalogWorkspace === null || target.catalogWorkspace === workspace)
      )
        return;
    } catch {
      // A directory that disappeared during attachment can no longer prove the binding.
    }
    throw new AcpUndispatchedError("session-unavailable");
  }

  attachmentCheck(
    sessionId: string,
    target: LookupTarget,
    launchRevision: number | undefined,
    databaseIdentity: AntigravityTrajectoryVersion["cliDatabaseIdentity"],
  ): () => AntigravityTrajectoryVersion {
    return () => {
      if (this.checks.deleting?.(sessionId)) throw new AcpUndispatchedError("session-busy");
      this.verifyBinding(sessionId, target);
      if (!this.checks.enabled() || this.host.launchRevision?.() !== launchRevision)
        throw new AcpUndispatchedError("stale-or-disabled-control");
      const current = this.checks.checkTrajectory(target.nativeId, target.binding);
      this.verifyDefaultSource(target);
      // An acknowledged management operation may update this file, but cannot replace it.
      if (current.cliDatabaseIdentity !== databaseIdentity)
        throw new AcpUndispatchedError("session-open-elsewhere");
      return current;
    };
  }

  createdAttachmentCheck(
    created: { binding: ManagedBinding; version: AntigravityTrajectoryVersion },
    launchRevision: number | undefined,
  ): () => void {
    const { binding, version } = created;
    const target = this.#boundTarget(binding);
    return this.attachmentCheck(
      binding.sessionId,
      target,
      launchRevision,
      version.cliDatabaseIdentity,
    );
  }

  creationCheck(workspaceId: string, workspace: string, launchRevision: number | undefined) {
    return () => {
      if (
        !this.checks.enabled() ||
        this.host.launchRevision?.() !== launchRevision ||
        canonicalize(this.host.store.workspacePath(workspaceId)) !== workspace
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
    };
  }

  async closeForReload(
    sessionId: string,
    resident: AntigravityRunnerRecord,
    target: LookupTarget,
  ): Promise<LookupTarget> {
    const version = target.attachmentVersion;
    if (!sameTarget(resident, target) || !version)
      throw new AcpUndispatchedError("session-unavailable");
    const verify = this.attachmentCheck(
      sessionId,
      resident,
      this.host.launchRevision?.(),
      resident.idleCliVersion.cliDatabaseIdentity,
    );
    const closed = await resident.runner.closeSharedForReload(
      () => {
        if (this.checks.runner(sessionId) !== resident || !resident.runner.snapshot().sendEnabled)
          throw new AcpUndispatchedError("stale-or-disabled-control");
        if (verify().cli !== version.cli) throw new AcpUndispatchedError("session-open-elsewhere");
      },
      () => this.checks.checkWritable(resident.binding, true),
    );
    return closed ? { ...target, attachmentVersion: verify() } : target;
  }

  canReuseForSend(sessionId: string, resident: AntigravityRunnerRecord): boolean {
    if (
      this.checks.runner(sessionId) !== resident ||
      !resident.runner.client.transportOpen ||
      !resident.runner.connected ||
      resident.runner.snapshot().status === "failed" ||
      resident.reloadBeforeNextTurn ||
      resident.launchRevision !== this.host.launchRevision?.() ||
      (!resident.binding && this.host.store.sessions.nativeRefHint(sessionId) !== resident.nativeId)
    )
      return false;
    try {
      this.verifyBinding(sessionId, resident);
      const current = this.checks.checkTrajectory(resident.nativeId, resident.binding);
      return (
        current.cliDatabaseIdentity === resident.idleCliVersion.cliDatabaseIdentity &&
        current.cli === resident.idleCliVersion.cli
      );
    } catch {
      return false;
    }
  }

  async lookup(
    sessionId: string,
    allowActiveRunner = false,
    purpose: TargetRead | "send" | "send-reload" | "control" = "control",
    skipResidentRead = false,
  ): Promise<LookupTarget> {
    const read =
      purpose === "read" || purpose === "settings-read" || purpose === "settings-observation";
    if (!this.checks.enabled()) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (
      process.platform !== "darwin" &&
      process.platform !== "win32" &&
      process.platform !== "linux"
    )
      throw new Error("platform-unsupported");
    const summary = this.host.store.sessions.get(sessionId);
    if (!summary || summary.agent !== "antigravity") throw new Error("session-unavailable");
    // Check local-only rows first. An occupied App must not lead to an ACP load.
    const hint = this.host.store.sessions.nativeRefHint(sessionId);
    if (hint?.startsWith("antigravity-local-v1-") || summary.availability === "metadata-only")
      throw new Error("session-read-only");
    if (summary.availability !== "readable") throw new Error("session-unavailable");
    const binding = this.#managedBinding(sessionId);
    const resident = this.checks.runner(sessionId);
    const bound = binding && this.#boundTarget(binding);
    const registeredWorkspace =
      bound?.registeredWorkspace ??
      canonicalize(this.host.store.workspacePath(summary.workspace_id));
    if (bound) this.verifyBinding(sessionId, bound);
    if (
      allowActiveRunner &&
      resident?.runner.connected &&
      resident.runner.running &&
      (!bound || sameTarget(resident, bound)) &&
      resident.workspaceId === summary.workspace_id &&
      (!hint || hint === resident.nativeId) &&
      within(resident.workspace, registeredWorkspace)
    )
      return read ? { ...resident, residentRead: resident, activeRead: true } : resident;
    await this.checks.checkWritable(binding);
    const hintedVersion = hint && !bound ? this.checks.checkTrajectory(hint) : undefined;
    if (purpose === "send" && resident && this.canReuseForSend(sessionId, resident))
      return { ...resident, residentSend: resident };
    if (
      read &&
      !skipResidentRead &&
      resident?.runner.connected &&
      resident.runner.client.transportOpen &&
      resident.runner.snapshot().status !== "failed" &&
      hint === resident.nativeId &&
      resident.workspaceId === summary.workspace_id &&
      within(resident.workspace, registeredWorkspace) &&
      (!bound || sameTarget(resident, bound)) &&
      resident.launchRevision === this.host.launchRevision?.()
    )
      return {
        nativeId: resident.nativeId,
        workspaceId: resident.workspaceId,
        workspace: resident.workspace,
        registeredWorkspace: resident.registeredWorkspace,
        catalogWorkspace: resident.catalogWorkspace,
        binding: bound?.binding,
        residentRead: resident,
      };
    if (bound) {
      this.verifyBinding(sessionId, bound);
      const attachmentVersion = this.checks.checkTrajectory(bound.nativeId, bound.binding);
      if (attachmentVersion.cliDatabaseIdentity === null)
        throw new AcpUndispatchedError("session-unavailable");
      return { ...bound, attachmentVersion };
    }
    // The Project Agent observation can use verified existing state only.
    if (purpose === "settings-observation") throw new AcpUndispatchedError("session-unavailable");
    // Compatibility: unbound default sessions still require the native directory.
    const resolved = await this.host.sessions.resolve(sessionId).catch((error: unknown) => {
      throw this.#sourceFailure(error);
    });
    if (resolved.native.agent !== "antigravity") throw new Error("session-not-antigravity");
    if (
      resolved.proof === "antigravity-app-ide" ||
      resolved.native.native_ref.startsWith("antigravity-local-v1-")
    )
      throw new Error("session-read-only");
    if (resolved.native.sidechain) throw new Error("auxiliary-session-not-controllable");
    // A local history resolution carries no control authority. Require a native list match.
    if (
      !isAntigravityDefaultHistorySource(resolved.proof) ||
      resolved.native.availability !== "readable"
    )
      throw new AcpUndispatchedError("session-unavailable");
    const nativeId = resolved.native.native_ref;
    const workspace = canonicalize(resolved.workspace);
    const workspaceId = summary.workspace_id;
    if (!within(workspace, registeredWorkspace)) throw new Error("session-workspace-mismatch");
    const target = {
      nativeId,
      workspaceId,
      workspace,
      registeredWorkspace,
      catalogWorkspace: this.catalogWorkspace(sessionId),
      defaultSource: resolved.antigravityDefaultSource,
    };
    this.verifyBinding(sessionId, target);
    this.verifyDefaultSource(target, true);
    const listed = target.defaultSource?.trajectory;
    if (!listed?.cli || !listed.cliDatabaseIdentity)
      throw new AcpUndispatchedError("session-unavailable");
    if (purpose === "read") return target;
    const attachmentVersion = this.checks.checkTrajectory(nativeId);
    if (
      listed.cliDatabaseIdentity !== attachmentVersion.cliDatabaseIdentity ||
      listed.cli !== attachmentVersion.cli
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
    if (
      nativeId === hint &&
      hintedVersion &&
      (attachmentVersion.cliDatabaseIdentity !== hintedVersion.cliDatabaseIdentity ||
        attachmentVersion.cli !== hintedVersion.cli)
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
    return { ...target, attachmentVersion };
  }

  snapshotHistoryVersion(
    id: string,
    live: Record<string, unknown>,
    generation: bigint,
    shared: AntigravitySharedBindings,
  ) {
    const resident = this.checks.runner(id);
    if (
      !resident?.binding ||
      resident.binding.storageScope !== "shared-slot" ||
      live.sessionId !== id ||
      live.status !== "idle" ||
      !live.sendEnabled ||
      !this.checks.enabled() ||
      !resident.runner.connected ||
      resident.launchRevision !== this.host.launchRevision?.()
    )
      return null;
    const current = resident.runner.snapshot();
    if (current.status !== "idle" || !current.sendEnabled || live.revision !== current.revision)
      return null;
    this.verifyBinding(id, resident);
    const { nativeId, workspace, binding } = resident;
    const version = shared.source(binding)?.proveSharedWorkspace(nativeId, workspace, "read");
    if (
      !version?.cli ||
      version.cliDatabaseIdentity !== resident.idleCliVersion.cliDatabaseIdentity
    )
      return null;
    return JSON.stringify([
      String(generation),
      resident.settingsScope,
      current.revision,
      version.cli,
      version.summary,
    ]);
  }

  async waitForIdleReplay(id: string) {
    const runner = this.checks.runner(id)?.runner;
    const pending = runner?.pendingHistory;
    if (!pending || runner.snapshot().status !== "idle") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new AcpUndispatchedError("operation-busy")), 250);
        }),
      ]);
    } catch {
      throw new AcpUndispatchedError("operation-busy");
    } finally {
      clearTimeout(timer);
    }
  }

  async readSettings(
    sessionId: string,
    connect: (target?: LookupTarget) => Promise<AntigravityRunnerRecord>,
  ) {
    const read = (target: LookupTarget) => {
      const resident = target.residentRead;
      if (!resident) return connect(target);
      const pending = resident.runner.pendingHistory;
      if (pending) throw new AntigravityHistoryBusy(pending);
      if (!resident.runner.snapshot().sendEnabled) return resident;
      const version = this.checks.checkTrajectory(target.nativeId, target.binding);
      // A replaced database requires a fresh lookup before connecting another runner.
      return version.cliDatabaseIdentity === resident.idleCliVersion.cliDatabaseIdentity
        ? resident
        : connect();
    };
    try {
      return await this.read(sessionId, false, read, "settings-read");
    } catch (error) {
      if (!(error instanceof AntigravityHistoryBusy)) throw error;
      // History borrows the native session until close or restoration. Revalidate once afterwards.
      try {
        await error.pending;
      } catch (failure) {
        // The active turn kept its original attachment. Read its choices only
        // after the same fresh target checks as a completed history reload.
        if (!(failure instanceof ActiveTurnHistoryBusy)) throw failure;
      }
      return this.read(sessionId, false, read, "settings-read");
    }
  }

  async settingsObservation(sessionId: string): Promise<LookupTarget | undefined> {
    try {
      return await this.read(sessionId, false, (target) => target, "settings-observation");
    } catch (error) {
      if (!(error instanceof AcpUndispatchedError) || error.reason !== "session-unavailable")
        throw error;
    }
  }

  async read<T>(
    sessionId: string,
    allowActiveRunner: boolean,
    use: (target: LookupTarget) => T | Promise<T>,
    purpose: TargetRead = "read",
  ): Promise<T> {
    let target = await this.lookup(sessionId, allowActiveRunner, purpose);
    const resident = target.residentRead;
    if (resident) {
      const current = this.host.store.sessions.get(sessionId);
      if (
        this.checks.runner(sessionId) !== resident ||
        !readableRunner(resident, target) ||
        !this.checks.enabled() ||
        current?.workspace_id !== target.workspaceId ||
        current.availability !== "readable" ||
        (target.activeRead
          ? !resident.runner.running
          : resident.launchRevision !== this.host.launchRevision?.() ||
            this.host.store.sessions.nativeRefHint(sessionId) !== target.nativeId) ||
        !within(target.workspace, canonicalize(this.host.store.workspacePath(target.workspaceId)))
      )
        target = await this.lookup(sessionId, false, purpose, true);
    }
    if (target.binding) this.verifyBinding(sessionId, target);
    return use(target);
  }
}
