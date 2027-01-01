import { withPersonStop } from "../../sessions/person-stop";
import { REMOTE_ERROR_CODES, SESSION_MESSAGE_LIMITS } from "@agentkib/runtime-protocol";
import {
  sessionResultProjectors,
  type SessionProvider,
  type SessionProviderRequest,
  type SessionProviderResponse,
  type SessionQuery,
  type TypedSessionProvider,
} from "../../session-provider";
import { quitWorkBlocked, type NoteQuitWorkReason } from "../../sessions/quit-work-result";
import { withProviderCapabilities } from "../../sessions/providers";
import { isSessionOperation, sessionQuerySchema } from "../../sessions/routing";
import { validateDeepSeekHarnessControl } from "../../sessions/validate/deepseek-harness";
import type { LeadReportDispatch } from "../../message-lead-reports";
import { isDshHostQueueOperation, type DshQueueOrigin } from "./dsh-host-queue";
import type { DshBridge } from "./dsh-bridge";

type NativeRequest = (value: Record<string, unknown>) => Promise<unknown>;
type Route = {
  run: NativeRequest;
  legacy?: NativeRequest;
  typed?: (value: SessionProviderRequest) => Promise<SessionProviderResponse>;
};

export class DshSessionProvider implements SessionProvider, TypedSessionProvider {
  readonly agent = "deepseek-harness" as const;
  readonly validateControl = validateDeepSeekHarnessControl;
  readonly createOperation = "dsh-create";
  readonly typed = this;
  readonly #routes = new Map<string, Route>();

  runningSessionIds(inspect?: (id: string) => void): Iterable<string> {
    return this.bridge?.runningSessionIds(inspect) ?? [];
  }

  constructor(
    readonly bridge?: DshBridge,
    private readonly notePersonControl?: (
      sessionId: string,
      operation: string,
      nativeDispatched?: boolean,
    ) => void,
    private readonly hostQueue?: (
      value: Record<string, unknown> & { sessionId: string },
      origin: DshQueueOrigin,
    ) => Promise<unknown>,
  ) {
    for (const [operation, native] of bridge?.sessionOperations ?? []) {
      // The old web channel leaves resources to the shared reader.
      if (operation === "resources") continue;
      let run: NativeRequest = (value) => this.#run(operation, value, native);
      if (operation === "capabilities" || operation === "inspect") {
        const raw = run;
        run = async (value) => raw(sessionQuerySchema.parse(value));
      }
      const legacy: NativeRequest =
        operation === "settings-state"
          ? async (value) => withProviderCapabilities(this, await run(value))
          : run;
      this.#register(operation, run, legacy);
    }
    if (bridge && hostQueue)
      for (const operation of ["queue-reorder", "queue-pause", "queue-resume"]) {
        const run: NativeRequest = (value) =>
          this.#run(operation, value, (input) => bridge.request(input));
        this.#register(operation, run, run);
      }
    const create: NativeRequest = (value) => this.create(value);
    this.#register("dsh-create", create, create);
    this.#register("create", (value) => {
      const { prompt: _prompt, ...fields } = value;
      return create({ ...fields, operation: this.createOperation });
    });
    const options: NativeRequest = async (value) =>
      withProviderCapabilities(
        this,
        {
          ...((await this.bridge?.createOptions(value.includeModels === true)) ?? {
            available: false,
            reason: "platform-unsupported",
          }),
          messageTextLimitBytes: SESSION_MESSAGE_LIMITS.legacyBytes,
        },
        true,
      );
    this.#register("dsh-options", options, options);
  }

  #register(operation: string, run: NativeRequest, legacy?: NativeRequest): void {
    const route: Route = { run, legacy };
    if (isSessionOperation(operation)) {
      const project = sessionResultProjectors[operation];
      route.typed = async (value) =>
        ({
          operation,
          result: project(this.agent, await run(value)),
        }) as SessionProviderResponse;
    }
    this.#routes.set(operation, route);
  }

  async #run(operation: string, value: Record<string, unknown>, native: NativeRequest) {
    const { sessionId } = value;
    if (typeof sessionId !== "string" || !this.bridge?.handles(sessionId))
      throw new Error("session-unavailable");
    if (operation === "send" && value.allowQueue === true) {
      const { allowQueue: _allowQueue, ...direct } = value;
      const result = await (this.#requestHostQueue({ ...value, sessionId }, { kind: "person" }) ??
        native(direct));
      if (result && typeof result === "object" && "accepted" in result && result.accepted === true)
        this.notePersonControl?.(sessionId, operation);
      return result;
    }
    this.notePersonControl?.(sessionId, operation);
    return withPersonStop(
      value,
      () =>
        (operation === "stop"
          ? this.hostQueue?.({ ...value, sessionId }, { kind: "person" })
          : this.#requestHostQueue({ ...value, sessionId }, { kind: "person" })) ?? native(value),
      (id) => this.notePersonControl?.(id, "stop", true),
    );
  }

  #requestHostQueue(
    value: Record<string, unknown> & { sessionId: string },
    origin: DshQueueOrigin,
  ) {
    const operation = String(value.operation);
    if (
      isDshHostQueueOperation(operation) ||
      operation === "capabilities" ||
      (operation === "send" && value.allowQueue === true)
    )
      return this.hostQueue?.(value, origin);
  }

  orchestrationRequest(
    value: Record<string, unknown> & { sessionId: string },
    delegated: boolean,
    beforeDecisionDispatch?: () => void,
  ) {
    if (!this.bridge) throw new Error("dsh-bridge-unavailable");
    if (typeof delegated !== "boolean") return this.bridge.delegatedRequest(value, undefined);
    if (delegated && typeof beforeDecisionDispatch !== "function")
      return this.bridge.delegatedRequest(value, beforeDecisionDispatch);
    return (
      this.#requestHostQueue(
        value,
        delegated ? { kind: "delegated", source: beforeDecisionDispatch } : { kind: "person" },
      ) ??
      (delegated
        ? this.bridge.delegatedRequest(value, beforeDecisionDispatch)
        : this.bridge.request(value))
    );
  }

  reportRequest(
    value: Record<string, unknown> & { sessionId: string },
    report: LeadReportDispatch | undefined,
  ) {
    if (!this.bridge) throw new Error("dsh-bridge-unavailable");
    if (typeof report?.beforeDispatch !== "function")
      return this.bridge.delegatedRequest(value, undefined);
    return (
      this.#requestHostQueue(value, { kind: "report", report }) ??
      this.bridge.delegatedRequest(value, () => report.beforeDispatch())
    );
  }

  legacy(operation: string, value: Record<string, unknown>): Promise<unknown> | undefined {
    return this.#routes.get(operation)?.legacy?.(value);
  }

  request<Request extends SessionProviderRequest>(
    request: Request,
  ): Promise<SessionProviderResponse<Request["operation"]>>;
  async request(request: SessionProviderRequest): Promise<SessionProviderResponse> {
    const run = this.#routes.get(request.operation)?.typed;
    if (!run) throw new Error("unsupported-session-provider-operation");
    return run(request);
  }

  async #invoke(operation: string, value: Record<string, unknown>) {
    const run = this.#routes.get(operation)?.run;
    return run ? run(value) : this.#run(operation, value, (input) => this.bridge!.request(input));
  }

  async options({
    workspaceId,
    includeModels,
  }: {
    workspaceId?: unknown;
    includeModels?: boolean;
  }) {
    if (!this.bridge) throw new Error("session-unavailable");
    return {
      ...(await this.bridge.createOptions(workspaceId !== undefined || includeModels === true)),
      messageTextLimitBytes: SESSION_MESSAGE_LIMITS.legacyBytes,
    };
  }

  async create(fields: Record<string, unknown>) {
    if (!this.bridge) throw new Error("session-unavailable");
    return this.bridge.create(fields);
  }

  live(sessionId: string, experimentalEnabled: boolean) {
    return this.#invoke("live", { operation: "live", sessionId, experimentalEnabled });
  }

  query(value: SessionQuery) {
    return this.#invoke(value.operation, { ...value });
  }

  settingsState(value: Record<string, unknown>) {
    return this.#invoke("settings-state", value);
  }

  updateSettings(value: Record<string, unknown>) {
    return this.#invoke("settings", value);
  }

  control(value: Record<string, unknown>) {
    return this.#invoke(String(value.operation), value);
  }

  contextUsage(sessionId: string) {
    return this.#invoke("usage", { operation: "usage", sessionId });
  }

  async quitCandidate(sessionId: string, note?: NoteQuitWorkReason) {
    return this.bridge?.quitCandidate(sessionId, note);
  }

  async interruptForQuit(sessionId: string, turnId: string) {
    return this.bridge?.interruptForQuit(sessionId, turnId);
  }

  async checkAfterQuit(
    sessionId: string,
    evidence: Record<string, unknown>,
    note?: NoteQuitWorkReason,
  ) {
    return (
      this.bridge?.checkAfterQuit(sessionId, evidence, note) ??
      quitWorkBlocked(false, note, REMOTE_ERROR_CODES.dshRuntimeOffline)
    );
  }

  async resumeAfterQuit(
    sessionId: string,
    evidence: Record<string, unknown>,
    requestId: string,
    text: string,
    _upgrade?: boolean,
    note?: NoteQuitWorkReason,
  ) {
    return (
      this.bridge?.resumeAfterQuit(sessionId, evidence, requestId, text, note) ??
      quitWorkBlocked("skipped" as const, note, REMOTE_ERROR_CODES.dshRuntimeOffline)
    );
  }

  queue(value: Extract<SessionProviderRequest, { operation: "queue-list" }>) {
    return this.#invoke("queue-list", value);
  }
}
