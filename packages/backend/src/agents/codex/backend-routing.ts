import { withPersonStop } from "../../sessions/person-stop";
import { RpcFault } from "../../rpc";
import { REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import type { BackendRoutingDependencies } from "../../sessions/backend-routing-dependencies";

export class CodexBackendRouting {
  constructor(private readonly deps: BackendRoutingDependencies) {}

  /**
   * A control from a person's device. When the session is a lead's lane,
   * the lead hears that the person stepped in; the service's own controls do not come here.
   */
  codexControl(params: Record<string, unknown>, restrictCodexNativePolicy = false) {
    const sessionId = params.sessionId;
    const operation = String(params.operation);
    const noteControl = () => {
      if (typeof sessionId === "string") this.deps.workerObserver.controlled(sessionId, operation);
    };
    const run = (restrict: boolean) =>
      withPersonStop(
        params,
        () =>
          this.deps.sessionRouting.withWebRead((owner) =>
            restrict ? owner.managedControl(params, true) : owner.managedControl(params),
          ),
        (id) => this.deps.workerObserver.controlled(id, "stop", true),
      );
    const agent =
      typeof sessionId === "string" ? this.deps.store?.sessions.get(sessionId)?.agent : undefined;
    if (!restrictCodexNativePolicy && agent !== "devin" && agent !== "antigravity") {
      noteControl();
      return run(false);
    }
    // Worker bookkeeping still follows acceptance. A lead's stop waits for a fresh dispatch.
    return run(restrictCodexNativePolicy).then((result) => {
      if (result && typeof result === "object" && "accepted" in result && result.accepted === true)
        noteControl();
      return result;
    });
  }

  requestCodexSession(params: Record<string, unknown>, restrictCodexNativePolicy = false) {
    if (typeof params.sessionId === "string") {
      const agent = this.deps.store!.sessions.get(params.sessionId)?.agent;
      if (agent && agent !== "codex") throw new Error("unsupported-session-provider");
    }
    if (params.operation === "options")
      return this.deps.sessionRouting.withWebRead((owner) => owner.managedOptions());
    if (params.operation === "reconcile")
      return this.deps.sessionRouting.withWebRead((owner) =>
        owner.managedReconcile(params, restrictCodexNativePolicy),
      );
    if (params.operation === "resume")
      return this.deps.sessionRouting.withWebRead((owner) =>
        owner.managedResume(params, restrictCodexNativePolicy),
      );
    if (params.operation === "queue-list")
      return this.deps.sessionRouting.withWebRead((owner) => owner.managedQueueList(params));
    if (params.operation === "unarchive")
      return this.deps.sessionRouting.withWebRead((owner) => owner.managedUnarchive(params));
    if (params.operation === "delete")
      return this.deps.sessionRouting.deleted(
        params,
        this.deps.sessionRouting.withWebRead((owner) => owner.managedDelete(params)),
      );
    if (params.operation === "settings-state")
      return this.deps.sessionRouting.withWebRead((owner) => owner.managedSettingsState(params));
    if (["capabilities", "inspect"].includes(String(params.operation)))
      return this.deps.sessionRouting.withWebRead((owner) => owner.managedQuery(params));
    if (params.operation === "create")
      return this.deps.sessionRouting.withWebRead((owner) =>
        owner.sessionProviderCreate("codex", params),
      );
    if (params.operation === "release")
      return this.deps.sessionRouting.withWebRead((owner) => owner.managedLifecycle(params));
    if (
      [
        "send",
        "stop",
        "approve",
        "answer",
        "steer",
        "queue-add",
        "queue-update",
        "queue-delete",
        "queue-reorder",
        "rename",
        "archive",
        "settings",
        "goal-set",
        "goal-pause",
        "goal-resume",
        "goal-clear",
        "fork",
        "compact",
        "terminals-clean",
      ].includes(String(params.operation))
    )
      return this.codexControl(params, restrictCodexNativePolicy);
    throw new RpcFault(REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode, "Method not found");
  }
}
