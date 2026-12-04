import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { canonicalize } from "../../paths";
import type { SessionStore } from "../../session-store";
import type { ProviderRolePurpose } from "../project-agent-role-adapters";
import type { DevinManagedRunner } from "./devin-managed-runner";
import { devinExecutable } from "./devin-executable";
import { devinChildEnvironment, DevinRoleLogin } from "./devin-role-login";
import { devinSessionLockIds, devinSessionLock } from "./devin-session-lock";
import { DevinWorkspaceTrust } from "./devin-workspace-trust";

type RoleHost = {
  environment: NodeJS.ProcessEnv;
  launchRevision?(): number | undefined;
  store: {
    sessions: Pick<SessionStore, "get" | "id" | "nativeRefHint">;
    workspacePath(id: string): string;
  };
};

export class DevinRoleReadiness {
  readonly login = new DevinRoleLogin();
  readonly trust = new DevinWorkspaceTrust();
  #lockRefs?: Promise<Map<string, string>>;

  async canSuggest(
    executable: string,
    environment: NodeJS.ProcessEnv,
    revision?: RoleHost["launchRevision"],
  ) {
    const ready = await this.login.readiness(executable, environment, revision);
    return ready.reason === undefined;
  }

  async refusal(
    { environment: inherited, launchRevision, store }: RoleHost,
    sessionId: string,
    purpose: ProviderRolePurpose,
    runner?: Pick<DevinManagedRunner, "nativeId" | "writerPid" | "workspace">,
  ) {
    const { sessions } = store;
    const row = sessions.get(sessionId);
    if (row?.agent !== "devin" || row.archived || row.availability !== "readable")
      return codes.workerNotControllable;
    const environment = devinChildEnvironment({ ...process.env, ...inherited });
    let workspace: string;
    try {
      workspace = canonicalize(store.workspacePath(row.workspace_id));
      if (runner && canonicalize(runner.workspace) !== workspace)
        return codes.sessionWorkspaceMismatch;
      const nativeId =
        runner?.nativeId ??
        sessions.nativeRefHint(sessionId) ??
        (await this.#readLockRefs(environment, sessions)).get(sessionId);
      if (nativeId) {
        const lock = await devinSessionLock(environment, nativeId, runner?.writerPid);
        if (lock === "external") return codes.sessionOpenElsewhere;
        if (lock === "unverified") return codes.sessionUnavailable;
      }
    } catch {
      return codes.sessionUnavailable;
    }

    if (launchRevision && launchRevision() === undefined) return codes.sessionUnavailable;
    const ready = await this.login.readiness(
      devinExecutable(environment),
      environment,
      launchRevision,
    );
    if (ready.reason) return ready.reason;
    if (purpose === "assign") {
      const trust = await this.trust.read(workspace, ready.launch.binding.identity, environment);
      if (trust === "untrusted") return codes.devinWorkspaceUntrusted;
      if (trust === "unverified") return codes.devinWorkspaceTrustUnverified;
    }
    const current = sessions.get(sessionId);
    if (!current || current.archived || current.availability !== "readable")
      return codes.workerNotControllable;
    if (current.workspace_id !== row.workspace_id) return codes.sessionWorkspaceMismatch;
    try {
      ready.launch.binding.assertCurrent();
    } catch {
      return codes.sessionUnavailable;
    }
  }

  #readLockRefs(environment: NodeJS.ProcessEnv, sessions: RoleHost["store"]["sessions"]) {
    // Cold indexes hold a hashed ID but no native hint. Share only the in-flight listing.
    return (this.#lockRefs ??= devinSessionLockIds(environment)
      .then((ids) => new Map(ids.map((id) => [sessions.id("devin", id), id])))
      .finally(() => {
        this.#lockRefs = undefined;
      }));
  }
}
