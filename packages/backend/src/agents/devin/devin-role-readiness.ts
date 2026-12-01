import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import type { SessionStore } from "../../session-store";
import {
  devinSessionLockIds,
  devinSessionLockedElsewhere,
  type DevinManagedRunner,
} from "./devin-managed-runner";
import { DevinRoleLogin } from "./devin-role-login";

type RoleHost = {
  environment: NodeJS.ProcessEnv;
  store: { sessions: Pick<SessionStore, "get" | "id" | "nativeRefHint"> };
};

export class DevinRoleReadiness {
  #login = new DevinRoleLogin();
  #lockRefs?: Promise<Map<string, string>>;

  async refusal(
    { environment, store: { sessions } }: RoleHost,
    sessionId: string,
    runner?: Pick<DevinManagedRunner, "nativeId" | "writerPid">,
  ) {
    const row = sessions.get(sessionId);
    if (row?.agent !== "devin" || row.archived || row.availability !== "readable")
      return codes.workerNotControllable;
    const nativeId =
      runner?.nativeId ??
      sessions.nativeRefHint(sessionId) ??
      (await this.#readLockRefs(environment, sessions)).get(sessionId);
    if (nativeId && (await devinSessionLockedElsewhere(environment, nativeId, runner?.writerPid)))
      return codes.sessionOpenElsewhere;
    return this.#login.refusal(environment);
  }

  #readLockRefs(environment: NodeJS.ProcessEnv, sessions: RoleHost["store"]["sessions"]) {
    // Cold indexes hold a hashed ID but no native hint. Share only the in-flight
    // listing and check the actual owner again on each request.
    return (this.#lockRefs ??= devinSessionLockIds(environment)
      .then((ids) => new Map(ids.map((id) => [sessions.id("devin", id), id])))
      .finally(() => {
        this.#lockRefs = undefined;
      }));
  }
}
