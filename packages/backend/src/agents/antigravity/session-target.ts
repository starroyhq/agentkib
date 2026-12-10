import { within } from "../../files";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";

export type AntigravityTarget = {
  nativeId: string;
  workspaceId: string;
  workspace: string;
  registeredWorkspace: string;
  catalogWorkspace: string | null;
};

export function sameTarget(a: AntigravityTarget, b: AntigravityTarget): boolean {
  return (
    a.nativeId === b.nativeId &&
    a.workspaceId === b.workspaceId &&
    lexicalPathIdentity(a.workspace) === lexicalPathIdentity(b.workspace) &&
    lexicalPathIdentity(a.registeredWorkspace) === lexicalPathIdentity(b.registeredWorkspace) &&
    a.catalogWorkspace === b.catalogWorkspace
  );
}

export type AntigravityRunnerRecord = AntigravityTarget & {
  runner: AntigravityManagedRunner;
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
  listedVersion?: AntigravityTrajectoryVersion;
  residentRead?: AntigravityRunnerRecord;
  activeRead?: true;
};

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
      store: BackendStore;
      sessions: SessionReaders;
      launchRevision?(): number | undefined;
    },
    private readonly checks: {
      enabled(): boolean;
      runner(id: string): AntigravityRunnerRecord | undefined;
      checkWritable(): Promise<void>;
      checkTrajectory(nativeId: string): AntigravityTrajectoryVersion;
    },
  ) {}

  catalogWorkspace(sessionId: string): string | null {
    const cwd = this.host.store.sessions.directories([sessionId]).get(sessionId)?.cwd;
    if (!cwd) return null;
    return lexicalPathIdentity(canonicalize(cwd));
  }

  verifyBinding(sessionId: string, target: AntigravityTarget): void {
    const { sessions } = this.host.store;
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

  canReuseForSend(sessionId: string, resident: AntigravityRunnerRecord): boolean {
    if (
      this.checks.runner(sessionId) !== resident ||
      !resident.runner.client.transportOpen ||
      !resident.runner.connected ||
      resident.runner.snapshot().status === "failed" ||
      resident.reloadBeforeNextTurn ||
      resident.launchRevision !== this.host.launchRevision?.() ||
      this.host.store.sessions.nativeRefHint(sessionId) !== resident.nativeId
    )
      return false;
    try {
      this.verifyBinding(sessionId, resident);
      const current = this.checks.checkTrajectory(resident.nativeId);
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
    purpose: "read" | "send" | "send-reload" | "control" = "control",
  ): Promise<LookupTarget> {
    const read = purpose === "read";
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
    const resident = this.checks.runner(sessionId);
    const registeredWorkspace = canonicalize(this.host.store.workspacePath(summary.workspace_id));
    if (
      allowActiveRunner &&
      resident?.runner.connected &&
      resident.runner.running &&
      resident.workspaceId === summary.workspace_id &&
      (!hint || hint === resident.nativeId) &&
      within(resident.workspace, registeredWorkspace)
    )
      return read ? { ...resident, residentRead: resident, activeRead: true } : resident;
    await this.checks.checkWritable();
    const hintedVersion = hint ? this.checks.checkTrajectory(hint) : undefined;
    if (purpose === "send" && resident && this.canReuseForSend(sessionId, resident))
      return { ...resident, residentSend: resident };
    if (
      read &&
      resident?.runner.connected &&
      resident.runner.client.transportOpen &&
      resident.runner.snapshot().status !== "failed" &&
      hint === resident.nativeId &&
      resident.workspaceId === summary.workspace_id &&
      within(resident.workspace, registeredWorkspace) &&
      resident.launchRevision === this.host.launchRevision?.()
    )
      return {
        nativeId: resident.nativeId,
        workspaceId: resident.workspaceId,
        workspace: resident.workspace,
        registeredWorkspace: resident.registeredWorkspace,
        catalogWorkspace: resident.catalogWorkspace,
        residentRead: resident,
      };
    const resolved = await this.host.sessions.resolve(sessionId);
    if (resolved.native.agent !== "antigravity") throw new Error("session-not-antigravity");
    if (resolved.native.native_ref.startsWith("antigravity-local-v1-"))
      throw new Error("session-read-only");
    if (resolved.native.sidechain) throw new Error("auxiliary-session-not-controllable");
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
    };
    this.verifyBinding(sessionId, target);
    if (purpose !== "send" && purpose !== "send-reload") {
      if (nativeId !== hint) this.checks.checkTrajectory(nativeId);
      return target;
    }
    const listedVersion = this.checks.checkTrajectory(nativeId);
    if (
      nativeId === hint &&
      hintedVersion &&
      (listedVersion.cliDatabaseIdentity !== hintedVersion.cliDatabaseIdentity ||
        listedVersion.cli !== hintedVersion.cli)
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
    return { ...target, listedVersion };
  }

  async read<T>(
    sessionId: string,
    allowActiveRunner: boolean,
    use: (target: LookupTarget) => T | Promise<T>,
  ): Promise<T> {
    let target = await this.lookup(sessionId, allowActiveRunner, "read");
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
        target = await this.lookup(sessionId);
    }
    return use(target);
  }
}
