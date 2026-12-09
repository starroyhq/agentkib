import { within } from "../../files";
import { canonicalize, pathIdentity } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";

export type AntigravityTarget = { nativeId: string; workspaceId: string; workspace: string };

export function sameTarget(a: AntigravityTarget, b: AntigravityTarget): boolean {
  return (
    a.nativeId === b.nativeId &&
    a.workspaceId === b.workspaceId &&
    pathIdentity(a.workspace) === pathIdentity(b.workspace)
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

type LookupTarget = AntigravityTarget & {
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

  async lookup(sessionId: string, allowActiveRunner = false, read = false): Promise<LookupTarget> {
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
    if (hint) this.checks.checkTrajectory(hint);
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
    if (nativeId !== hint) this.checks.checkTrajectory(nativeId);
    return { nativeId, workspaceId, workspace };
  }

  async read<T>(
    sessionId: string,
    allowActiveRunner: boolean,
    use: (target: LookupTarget) => T | Promise<T>,
  ): Promise<T> {
    let target = await this.lookup(sessionId, allowActiveRunner, true);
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
