import type { DatabaseSync } from "node:sqlite";
import { ActiveTurnHistoryBusy } from "../../session-stream-reconciliation";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { within } from "../../files";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import {
  canonicalWorkerWorkspaceIdentity,
  sameWorkerWorkspaceIdentity,
} from "../../orchestration/worker-workspace-identity";
import type { SessionReaders } from "../../session-readers";
import {
  managedBindingHostId,
  readManagedBinding,
  readManagedBindingFrom,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import type { BackendStore } from "../../store";
import {
  traceAntigravityAdmission,
  traceAntigravityStoreCheck,
  type AntigravityAdmissionCheck,
} from "./admission-trace";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import type { AntigravitySessionLease } from "./session-lease";
import { eligibleAntigravityBinding } from "./binding-catalog";
import type { AntigravitySharedBindings } from "./shared-binding";
import { AntigravityHistoryBusy } from "./shared-process";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";
import {
  qualifyAntigravityAssignment,
  type AntigravityWorkerQualification,
} from "./worker-qualification";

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

export function sameManagedBinding(a: ManagedBinding | undefined, b: ManagedBinding | undefined) {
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
    (a.originRequestId ?? null) === (b.originRequestId ?? null) &&
    a.ownershipMode === b.ownershipMode &&
    a.createdAt === b.createdAt
  );
}

export type AntigravityRunnerRecord = AntigravityTarget & {
  quotaWorkerAuthority?: import("./quota-terminal-ownership").AntigravityQuotaAuthority;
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
};

type WorkerAssignmentProbe = (capture: (target: AntigravityTarget) => void) => Promise<{
  reason: string | null;
  live?: Record<string, unknown>;
  writerRefused?: string | null;
}>;

const workerEligibilityReasons = new Set([
  codes.sessionWorkspaceMismatch,
  codes.sessionOpenElsewhere,
  codes.sessionUnavailable,
  codes.controlOutcomeUnconfirmed,
  codes.workerNotControllable,
  codes.workerProbeFailed,
  "session-read-only",
  codes.antigravityAcpDisabled,
]);

function failureFieldsForReason(reason: string | null | undefined): string[] {
  switch (reason) {
    case codes.sessionWorkspaceMismatch:
      return ["workspaceRoot"];
    case codes.sessionOpenElsewhere:
      return ["writerOwnership"];
    case codes.controlOutcomeUnconfirmed:
      return ["controlState"];
    case codes.sessionUnavailable:
      return ["bindingEvidence"];
    default:
      return ["target"];
  }
}

function workerEligibilityRefusal(error: unknown): string {
  const reason = error instanceof Error ? error.message : undefined;
  return reason && workerEligibilityReasons.has(reason) ? reason : codes.sessionUnavailable;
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
  #passiveRefusals = new WeakMap<
    Record<string, unknown>,
    (sessionId: string) => string | undefined
  >();

  constructor(
    private readonly host: {
      dataDir: string;
      runtimeBootId: string;
      store: BackendStore;
      sessions: SessionReaders;
      launchRevision?(): number | undefined;
    },
    private readonly checks: {
      enabled(): boolean;
      verifyUnbound?(sessionId: string, nativeId?: string, database?: DatabaseSync): void;
      runner(id: string): AntigravityRunnerRecord | undefined;
      checkWritable(
        binding: ManagedBinding | undefined,
        check: AntigravityAdmissionCheck,
      ): Promise<void>;
      checkTrajectory(
        nativeId: string,
        binding?: ManagedBinding,
        check?: AntigravityAdmissionCheck,
        requireUniqueCli?: boolean,
      ): AntigravityTrajectoryVersion;
    },
  ) {}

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

  async observeWorkerLive(sessionId: string, read: () => Promise<Record<string, unknown>>) {
    const basis = this.#workerObservationScope(sessionId);
    const live = await read();
    const { reason, status, workspaceId } = live;
    if (
      !basis ||
      status !== "unsupported" ||
      live.sessionId !== sessionId ||
      workspaceId !== basis.workspaceId ||
      (reason !== "session-open-elsewhere" && reason !== "session-unavailable")
    )
      return live;
    this.#passiveRefusals.set(live, (currentId) => {
      if (currentId !== sessionId) return;
      const current = this.#workerObservationScope(currentId);
      if (current?.identity === basis.identity && current.runner === basis.runner) return reason;
    });
    return live;
  }

  /** A same-probe refusal is display evidence only. It cannot authorize any action. */
  observedWorkerRefusal(sessionId: string, live?: Record<string, unknown> | null) {
    if (!live) return;
    const check = this.#passiveRefusals.get(live);
    this.#passiveRefusals.delete(live);
    return check?.(sessionId);
  }

  #workerObservationScope(sessionId: string) {
    const launchRevision = this.host.launchRevision?.();
    if (launchRevision === undefined || !this.checks.enabled()) return;
    try {
      const sessions = this.host.store.sessions;
      const row = sessions.queueReadFacts(sessionId);
      const binding = this.#managedBinding(sessionId);
      if (
        binding?.storageScope !== "shared-slot" ||
        row?.agent !== "antigravity" ||
        row.availability !== "readable" ||
        row.workspaceId !== binding.workspaceId
      )
        return;
      const registered = this.host.store.workspaces.scopeRegistration(row.workspaceId);
      if (!registered) return;
      const runner = this.checks.runner(sessionId);
      return {
        workspaceId: row.workspaceId,
        runner,
        identity: JSON.stringify([
          row,
          binding,
          canonicalize(registered),
          launchRevision,
          runner?.runner.snapshot().revision,
        ]),
      };
    } catch {
      // An unverified scope cannot reuse any observation. Use the normal role probe.
      return;
    }
  }

  async workerRefusal(
    sessionId: string,
    live: Record<string, unknown>,
    writerRefusal: (shared: boolean) => Promise<string | null>,
  ) {
    if (live.reason === "session-read-only" || this.isViewOnly(sessionId))
      return this.#readOnlyWorker();
    if (live.status === "unsupported")
      return typeof live.reason === "string" ? live.reason : "worker-not-controllable";
    let binding;
    try {
      binding = this.#managedBinding(sessionId, "eligibility");
      // Eligibility reuses the live snapshot, not its earlier binding evidence.
      if (binding)
        this.verifyBinding(sessionId, this.#boundTarget(binding, "eligibility"), "eligibility");
      else {
        this.#registeredWorkspace(
          this.host.store.sessions.get(sessionId)?.workspace_id,
          "eligibility",
        );
        this.#traceBinding("eligibility", "missing");
      }
    } catch (error) {
      return workerEligibilityRefusal(error);
    }
    const refusal = await writerRefusal(binding?.storageScope === "shared-slot");
    if (refusal || !this.checks.enabled()) return refusal ?? ANTIGRAVITY_ACP_DISABLED;
    if (["idle", "running", "waiting-approval"].includes(String(live.status))) return null;
    return typeof live.reason === "string" ? live.reason : "worker-not-controllable";
  }

  #readOnlyWorker() {
    traceAntigravityAdmission(
      { stage: "target-scope", result: "local-reference" },
      performance.now(),
    );
    // The existing role/UI contract uses this reason and preserves an original unbound stop.
    return ANTIGRAVITY_ACP_DISABLED;
  }

  async workerAssignment(sessionId: string, probe: WorkerAssignmentProbe) {
    if (this.isViewOnly(sessionId)) return { reason: this.#readOnlyWorker() };
    let currentTarget: AntigravityTarget | undefined;
    let currentEvidence: {
      reason: string | null;
      live?: Record<string, unknown>;
      writerRefused?: string | null;
    };
    const runProbe = async () => {
      currentTarget = undefined;
      currentEvidence = await probe((value) => (currentTarget = value));
      return this.#assignmentCheck(currentTarget, currentEvidence);
    };
    let result = await runProbe();
    return {
      ...result,
      verifyAssignment: async () => {
        result = await runProbe();
        if (result.reason) throw new Error(result.reason);
        return result.identityFacts;
      },
      bindAssignment: (deviceId: string, laneId: string) =>
        result.identityFacts && deviceId && laneId
          ? {
              ...result.identityFacts,
              deviceId,
              laneId,
              assignmentGeneration: laneId,
            }
          : undefined,
    };
  }

  #assignmentCheck(
    target: AntigravityTarget | undefined,
    evidence: {
      reason: string | null;
      live?: Record<string, unknown>;
      writerRefused?: string | null;
    },
  ) {
    if (!target)
      return {
        reason: evidence.reason ?? "worker-probe-failed",
        failureFields: failureFieldsForReason(evidence.reason),
        identityFacts: undefined,
        verifyAssignment: () => {
          throw new Error("worker-probe-failed");
        },
      };

    // Keep the identity resolved by this probe even on a cold catalog. A resident
    // runner may remain readable while the files that permit writes have changed.
    const { nativeId, binding } = target;
    let identityFacts: AntigravityWorkerQualification["facts"];
    let failureFields: string[] = [];
    const refusal = () => {
      if (!this.checks.enabled()) {
        failureFields = ["acpEnabled"];
        return ANTIGRAVITY_ACP_DISABLED;
      }
      try {
        const trajectory = this.checks.checkTrajectory(nativeId, binding, "eligibility");
        const qualified = qualifyAntigravityAssignment(
          target,
          trajectory,
          evidence.live,
          evidence.writerRefused,
          this.host,
        );
        identityFacts = qualified.facts;
        failureFields = qualified.failureFields;
        if (qualified.facts && evidence.reason) {
          const reasonField =
            evidence.reason === codes.sessionWorkspaceMismatch
              ? "workspaceRoot"
              : evidence.reason === codes.sessionOpenElsewhere
                ? "writerOwnership"
                : "bindingEvidence";
          identityFacts = undefined;
          failureFields = [reasonField];
          traceAntigravityAdmission(
            { stage: "eligibility", result: "refused", failureFields },
            performance.now(),
          );
          return evidence.reason;
        }
        if (!qualified.facts) {
          traceAntigravityAdmission(
            { stage: "eligibility", result: "refused", failureFields: qualified.failureFields },
            performance.now(),
          );
          return evidence.reason ?? "session-unavailable";
        }
        return evidence.reason;
      } catch (error) {
        failureFields = failureFieldsForReason(error instanceof Error ? error.message : undefined);
        traceAntigravityAdmission(
          { stage: "eligibility", result: "refused", failureFields },
          performance.now(),
        );
        return error instanceof AcpUndispatchedError && error.reason === "session-read-only"
          ? this.#readOnlyWorker()
          : workerEligibilityRefusal(error);
      }
    };
    const reason = refusal();
    return {
      reason,
      ...(identityFacts && { identityFacts }),
      ...(failureFields.length && { failureFields }),
      verifyAssignment: () => {
        const blocked = refusal();
        if (blocked) throw new Error(blocked);
      },
    };
  }

  catalogWorkspace(sessionId: string): string | null {
    const cwd = this.host.store.sessions.directories([sessionId]).get(sessionId)?.cwd;
    if (!cwd) return null;
    return lexicalPathIdentity(canonicalize(cwd));
  }

  #managedBinding(
    sessionId: string,
    check?: AntigravityAdmissionCheck,
    nativeId?: string,
    database?: DatabaseSync,
  ): ManagedBinding | undefined {
    let evidence: "changed" | "unverified" = "unverified";
    try {
      const scope = {
        sessionId,
        provider: "antigravity" as const,
        hostId: managedBindingHostId(this.host.store.sessions.identitySalt()),
      };
      const result = database
        ? readManagedBindingFrom(database, scope)
        : readManagedBinding(this.host.dataDir, scope);
      if (result.status === "missing") {
        this.checks.verifyUnbound?.(sessionId, nativeId, database);
        return undefined;
      }
      if (result.status === "active" && eligibleAntigravityBinding(result.binding))
        return result.binding;
      if (result.status === "retired") evidence = "changed";
    } catch (error) {
      if (error instanceof AcpUndispatchedError) throw error;
      // Older sessions also require a successful ledger read to prove they have no binding.
    }
    if (check) this.#traceBinding(check, evidence);
    throw new AcpUndispatchedError("session-unavailable");
  }

  #traceBinding(
    check: AntigravityAdmissionCheck,
    result: "verified" | "missing" | "changed" | "unverified",
  ) {
    traceAntigravityAdmission({ stage: "binding-evidence", result, check }, performance.now());
  }

  #registeredWorkspace(workspaceId: string | undefined, check: AntigravityAdmissionCheck) {
    try {
      if (!workspaceId) throw new AcpUndispatchedError("session-unavailable");
      return canonicalize(this.host.store.workspacePath(workspaceId));
    } catch {
      this.#traceBinding(check, "unverified");
      throw new AcpUndispatchedError("session-unavailable");
    }
  }

  #boundTarget(binding: ManagedBinding, check: AntigravityAdmissionCheck): AntigravityTarget {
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
      this.#traceBinding(check, "unverified");
      throw new AcpUndispatchedError("session-unavailable");
    }
  }

  verifyBinding(
    sessionId: string,
    target: AntigravityTarget,
    check: AntigravityAdmissionCheck = "dispatch-check",
    database?: DatabaseSync,
  ): void {
    const { sessions, workspaces } = this.host.store;
    const binding = this.#managedBinding(sessionId, check, target.nativeId, database);
    if (!sameManagedBinding(binding, target.binding)) {
      this.#traceBinding(check, "changed");
      throw new AcpUndispatchedError("session-unavailable");
    }
    try {
      const current = sessions.get(sessionId);
      const hint = sessions.nativeRefHint(sessionId);
      if (
        current?.agent !== "antigravity" ||
        current.sidechain ||
        current.availability !== "readable" ||
        (hint !== undefined && hint !== target.nativeId) ||
        sessions.id("antigravity", target.nativeId) !== sessionId
      )
        throw new AcpUndispatchedError("session-unavailable");
      if (current.workspace_id !== target.workspaceId)
        throw new AcpUndispatchedError("session-workspace-mismatch");
      const workspace = lexicalPathIdentity(target.workspace);
      if (binding) {
        const registered = workspaces.scopeRegistration(binding.workspaceId);
        if (!registered) throw new AcpUndispatchedError("session-unavailable");
        const identity = canonicalWorkerWorkspaceIdentity({
          sessionId,
          workspaceId: binding.workspaceId,
          registeredPath: registered,
          nativeCwd: binding.verifiedCwd,
        });
        const targetIdentity = canonicalWorkerWorkspaceIdentity({
          sessionId,
          workspaceId: target.workspaceId,
          registeredPath: target.registeredWorkspace,
          nativeCwd: target.workspace,
        });
        if (
          !sameWorkerWorkspaceIdentity(identity, targetIdentity) ||
          (binding.workspaceRoot !== null &&
            lexicalPathIdentity(binding.workspaceRoot) !==
              lexicalPathIdentity(target.registeredWorkspace))
        )
          throw new AcpUndispatchedError("session-workspace-mismatch");
      }
      if (
        lexicalPathIdentity(canonicalize(this.host.store.workspacePath(target.workspaceId))) ===
          lexicalPathIdentity(target.registeredWorkspace) &&
        lexicalPathIdentity(canonicalize(target.workspace)) === workspace &&
        within(target.workspace, target.registeredWorkspace) &&
        this.catalogWorkspace(sessionId) === target.catalogWorkspace &&
        (target.catalogWorkspace === null || target.catalogWorkspace === workspace)
      ) {
        this.#traceBinding(check, binding ? "verified" : "missing");
        return;
      }
    } catch {
      // A directory that disappeared during attachment can no longer prove the binding.
    }
    this.#traceBinding(check, "unverified");
    throw new AcpUndispatchedError("session-unavailable");
  }

  async joinAttachment(
    sessionId: string,
    target: LookupTarget,
    pending: Promise<AntigravityRunnerRecord>,
  ) {
    const record = await pending;
    if (target.binding || !target.attachmentVersion) return record;
    this.verifyBinding(sessionId, target);
    const current = this.checks.checkTrajectory(target.nativeId, target.binding, "dispatch-check");
    const identity = target.attachmentVersion?.cliDatabaseIdentity;
    if (
      !identity ||
      identity !== current.cliDatabaseIdentity ||
      identity !== record.idleCliVersion.cliDatabaseIdentity
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
    return record;
  }

  captureWorkerQueueBinding(sessionId: string, workspaceId: string) {
    try {
      const binding = this.#managedBinding(sessionId);
      if (!binding || binding.workspaceId !== workspaceId) return;
      const original = this.#boundTarget(binding, "initial-live");
      return () => this.verifyBinding(sessionId, original, "initial-live");
    } catch {
      return;
    }
  }

  verifyWorkerRead(
    sessionId: string,
    record: AntigravityRunnerRecord,
    shared: AntigravitySharedBindings,
  ): void {
    if (this.checks.runner(sessionId) !== record)
      throw new AcpUndispatchedError("session-unavailable");
    this.verifyBinding(sessionId, record);
    const { nativeId, workspace, binding } = record;
    const version =
      binding?.storageScope === "shared-slot"
        ? shared.source(binding)?.proveSharedWorkspace(nativeId, workspace)
        : this.checks.checkTrajectory(nativeId, binding);
    // Appends do not change the owner of data held in a resident runner.
    if (
      !version?.cliDatabaseIdentity ||
      version.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity
    )
      throw new AcpUndispatchedError("session-unavailable");
  }

  verifyObservedSharedHistory(
    sessionId: string,
    record: AntigravityRunnerRecord,
    shared: AntigravitySharedBindings,
  ) {
    if (this.checks.runner(sessionId) !== record || !record.runner.connected)
      throw new AcpUndispatchedError("session-unavailable");
    this.verifyBinding(sessionId, record, "initial-live");
    const version = shared.source(record.binding)?.trajectoryVersion(record.nativeId);
    if (
      !version?.cliDatabaseIdentity ||
      version.appIde ||
      version.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity
    )
      throw new AcpUndispatchedError("session-unavailable");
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
      const current = this.checks.checkTrajectory(
        resident.nativeId,
        resident.binding,
        "dispatch-check",
      );
      const baseline = resident.idleCliVersion;
      if (
        current.cliDatabaseIdentity === baseline.cliDatabaseIdentity &&
        current.cli === baseline.cli
      )
        return true;
      traceAntigravityStoreCheck(baseline, current, "dispatch-check");
      return false;
    } catch {
      return false;
    }
  }

  #readInitialCatalogRow(sessionId: string, finalRead: boolean) {
    try {
      const row = this.host.store.sessions.get(sessionId);
      if (finalRead && (row?.agent !== "antigravity" || row.availability !== "readable")) {
        this.#traceBinding("initial-live", "unverified");
      }
      return row;
    } catch (error) {
      this.#traceBinding("initial-live", "unverified");
      throw error;
    }
  }

  sharedQueueTarget(sessionId: string) {
    const binding = this.#managedBinding(sessionId, "dispatch-check");
    if (binding?.storageScope !== "shared-slot") return;
    return { ...this.#boundTarget(binding, "dispatch-check"), binding };
  }

  boundRecoveryTarget(sessionId: string, workspaceId: string) {
    const binding = this.#managedBinding(sessionId, "dispatch-check");
    if (binding?.storageScope !== "shared-slot" || binding.workspaceId !== workspaceId)
      throw new AcpUndispatchedError("session-unavailable");
    const target = this.#boundTarget(binding, "dispatch-check");
    this.verifyBinding(sessionId, target);
    return { ...target, binding };
  }

  async lookup(
    sessionId: string,
    allowActiveRunner = false,
    purpose:
      | "read"
      | "read-refresh"
      | "settings"
      | "settings-refresh"
      | "send"
      | "send-reload"
      | "control" = "control",
  ): Promise<LookupTarget> {
    const observing = purpose === "read" || purpose === "read-refresh";
    const read = observing || purpose === "settings" || purpose === "settings-refresh";
    if (!this.checks.enabled()) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (
      process.platform !== "darwin" &&
      process.platform !== "win32" &&
      process.platform !== "linux"
    )
      throw new Error("platform-unsupported");
    const summary =
      purpose === "read-refresh"
        ? this.#readInitialCatalogRow(sessionId, true)
        : this.host.store.sessions.get(sessionId);
    if (!summary || summary.agent !== "antigravity") throw new Error("session-unavailable");
    // Check local-only rows first. An occupied App must not lead to an ACP load.
    const hint = this.host.store.sessions.nativeRefHint(sessionId);
    if (hint?.startsWith("antigravity-local-v1-") || summary.availability === "metadata-only") {
      traceAntigravityAdmission(
        { stage: "target-scope", result: "local-reference" },
        performance.now(),
      );
      throw new Error("session-read-only");
    }
    if (summary.availability !== "readable") throw new Error("session-unavailable");
    const check = read ? "initial-live" : "dispatch-check";
    const started = performance.now();
    let binding;
    try {
      binding = this.#managedBinding(
        sessionId,
        check,
        hint && this.host.store.sessions.id("antigravity", hint) === sessionId ? hint : undefined,
      );
    } catch (error) {
      traceAntigravityAdmission({ stage: "target-scope", result: "unverified", check }, started);
      throw error;
    }
    traceAntigravityAdmission(
      {
        stage: "target-scope",
        result: binding?.storageScope === "shared-slot" ? "shared" : "default",
        check,
      },
      started,
    );
    const resident = this.checks.runner(sessionId);
    const bound = binding && this.#boundTarget(binding, check);
    const registeredWorkspace =
      bound?.registeredWorkspace ?? this.#registeredWorkspace(summary.workspace_id, check);
    if (bound) this.verifyBinding(sessionId, bound, check);
    else this.#traceBinding(check, "missing");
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
    await this.checks.checkWritable(binding, check);
    // A verified settings-only reuse does not provide authority for a later send or control.
    const checkedHint =
      !bound && hint ? this.checks.checkTrajectory(hint, undefined, check) : undefined;
    if (purpose === "send" && resident && this.canReuseForSend(sessionId, resident)) {
      traceAntigravityAdmission({ stage: "runner-path", result: "resident", check }, started);
      return { ...resident, residentSend: resident };
    }
    if (
      (purpose === "read" || purpose === "settings") &&
      resident?.runner.connected &&
      resident.runner.client.transportOpen &&
      resident.runner.snapshot().status !== "failed" &&
      (hint === resident.nativeId || (purpose === "settings" && hint === undefined)) &&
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
    if (!read) traceAntigravityAdmission({ stage: "runner-path", result: "cold", check }, started);
    if (bound) {
      this.verifyBinding(sessionId, bound, check);
      const attachmentVersion = this.checks.checkTrajectory(bound.nativeId, bound.binding, check);
      if (attachmentVersion.cliDatabaseIdentity === null)
        throw new AcpUndispatchedError("session-unavailable");
      return { ...bound, attachmentVersion };
    }
    const physical = !observing && !hint ? await this.#coldTrajectories(check) : undefined;
    if (!this.checks.enabled()) throw new AcpUndispatchedError(ANTIGRAVITY_ACP_DISABLED);
    // Compatibility: unbound default sessions still require the native directory.
    const resolved = await this.host.sessions.resolve(
      sessionId,
      observing ? undefined : { requireCompleteSource: true },
    );
    if (resolved.native.agent !== "antigravity") throw new Error("session-not-antigravity");
    if (resolved.native.native_ref.startsWith("antigravity-local-v1-"))
      throw new Error("session-read-only");
    if (resolved.native.sidechain) throw new Error("auxiliary-session-not-controllable");
    const nativeId = resolved.native.native_ref;
    const workspace = canonicalize(resolved.native.cwd ?? resolved.workspace);
    const workspaceId = summary.workspace_id;
    if (!within(workspace, registeredWorkspace)) throw new Error("session-workspace-mismatch");
    const target = {
      nativeId,
      workspaceId,
      workspace,
      registeredWorkspace,
      catalogWorkspace: this.catalogWorkspace(sessionId),
    };
    this.verifyBinding(sessionId, target, check);
    if (observing) {
      if (!checkedHint) this.checks.checkTrajectory(nativeId, undefined, check);
      return target;
    }
    if (resolved.native.availability !== "readable") throw new Error("session-read-only");
    const version = checkedHint ?? physical?.get(nativeId.toLowerCase());
    if ((hint !== undefined && hint !== nativeId) || !version?.cliDatabaseIdentity)
      throw new AcpUndispatchedError("session-unavailable");
    const attachmentVersion = this.checks.checkTrajectory(nativeId, undefined, check, true);
    traceAntigravityStoreCheck({ ...version, appIde: null }, attachmentVersion, check);
    if (
      attachmentVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity ||
      attachmentVersion.cli !== version.cli
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
    return { ...target, attachmentVersion };
  }

  async #coldTrajectories(check: AntigravityAdmissionCheck) {
    const started = performance.now();
    try {
      return await this.host.sessions.antigravityCliTrajectorySnapshot();
    } catch (error) {
      traceAntigravityAdmission({ stage: "store-evidence", result: "unverified", check }, started);
      throw error;
    }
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
    const version = shared.source(binding)?.proveSharedWorkspace(nativeId, workspace);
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

  async observeSettings(sessionId: string) {
    const check = "initial-live";
    const resident = this.checks.runner(sessionId);
    if (!resident || !this.checks.enabled()) return;
    await this.checks.checkWritable(resident.binding, check);
    if (
      !this.checks.enabled() ||
      this.checks.runner(sessionId) !== resident ||
      resident.launchRevision !== this.host.launchRevision?.()
    )
      return;
    if (!this.#sameSettingsSource(sessionId, resident)) return;
    return readableRunner(resident, resident);
  }

  #sameSettingsSource(sessionId: string, resident: AntigravityRunnerRecord) {
    this.verifyBinding(sessionId, resident, "initial-live");
    const { nativeId, binding } = resident;
    const version = this.checks.checkTrajectory(nativeId, binding, "initial-live");
    return (
      version.cliDatabaseIdentity !== null &&
      version.cliDatabaseIdentity === resident.idleCliVersion.cliDatabaseIdentity
    );
  }

  async readSettings(
    sessionId: string,
    connect: (target: LookupTarget) => Promise<AntigravityRunnerRecord>,
  ) {
    const read = (target: LookupTarget) => {
      const resident = target.residentRead;
      if (!resident) return connect(target);
      const pending = resident.runner.pendingHistory;
      if (pending) throw new AntigravityHistoryBusy(pending);
      if (target.binding && !resident.runner.snapshot().sendEnabled) return resident;
      if (this.#sameSettingsSource(sessionId, resident)) return resident;
      // A stale resident cannot provide fresh source authority for an independent ACP reconnect.
      if (target.binding?.storageScope === "shared-slot")
        throw new AcpUndispatchedError("session-open-elsewhere");
      return this.lookup(sessionId, false, "settings-refresh").then(connect);
    };
    try {
      return await this.read(sessionId, false, read, "settings");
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
      return this.read(sessionId, false, read, "settings");
    }
  }

  #residentWithinRegisteredWorkspace(target: LookupTarget) {
    try {
      return within(
        target.workspace,
        canonicalize(this.host.store.workspacePath(target.workspaceId)),
      );
    } catch (error) {
      if (target.binding) this.#traceBinding("initial-live", "unverified");
      throw error;
    }
  }

  async read<T>(
    sessionId: string,
    allowActiveRunner: boolean,
    use: (target: LookupTarget) => T | Promise<T>,
    purpose: "read" | "settings" = "read",
  ): Promise<T> {
    let target = await this.lookup(sessionId, allowActiveRunner, purpose);
    const resident = target.residentRead;
    if (resident) {
      const current = this.#readInitialCatalogRow(sessionId, false);
      const hint = this.host.store.sessions.nativeRefHint(sessionId);
      if (
        this.checks.runner(sessionId) !== resident ||
        !readableRunner(resident, target) ||
        !this.checks.enabled() ||
        current?.workspace_id !== target.workspaceId ||
        current.availability !== "readable" ||
        (target.activeRead
          ? !resident.runner.running
          : resident.launchRevision !== this.host.launchRevision?.() ||
            (hint !== target.nativeId && (purpose !== "settings" || hint !== undefined))) ||
        !this.#residentWithinRegisteredWorkspace(target)
      ) {
        // Use fresh directory evidence after invalidating a resident read.
        target = await this.lookup(
          sessionId,
          false,
          purpose === "settings" ? "settings-refresh" : "read-refresh",
        );
      }
    }
    if (target.binding) this.verifyBinding(sessionId, target, "initial-live");
    return use(target);
  }
}
