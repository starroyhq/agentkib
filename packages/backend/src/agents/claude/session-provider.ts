import { withPersonStop } from "../../sessions/person-stop";
import {
  REMOTE_ERROR_CODES,
  projectAgentRoleReason,
  type ProjectAgentRoleReason,
  type ClaudeSendPhase,
} from "@agentkib/runtime-protocol";
import {
  sessionResultProjectors,
  type SessionProvider,
  type SessionProviderRequest,
  type SessionProviderResponse,
  type SessionQuery,
  type TypedSessionProvider,
} from "../../session-provider";
import type { WorkerRestartRequest, WorkerRestartResult } from "../../orchestration-service";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { quitWorkBlocked, type NoteQuitWorkReason } from "../../sessions/quit-work-result";
import { withProviderCapabilities } from "../../sessions/providers";
import { legacySessionFields, sessionQuerySchema } from "../../sessions/routing";
import { validateClaudeControl } from "../../sessions/validate/claude-code";
import type { UsageLimitView } from "../../usage-limit";
import type { ClaudeBridge, ClaudeTerminalHandoverSource } from "./claude-bridge";
import { claudeExecutionSource, projectClaudeWorkerTerminalLive } from "./claude-execution";
import { claudeWorkerControlInput, claudeWorkerDispatchInput } from "./claude-host-control-input";
import { object } from "./claude-managed-io";
import {
  ClaudeHostControlPreflightError,
  type ClaudeManagedReadOwner,
} from "./claude-managed-read";
import { claudeQuitValidation } from "./claude-quit-resume";
import { recordClaudeControlPreflightRefusal } from "./claude-receipt-scope";
import { claudeTakeoverPending } from "./claude-terminal-auto-adoption";

type NativeRequest = (value: Record<string, unknown>) => Promise<unknown>;
type Route = { run: NativeRequest; legacy?: NativeRequest };
type OpenedWorker = {
  sessionId: string;
  workspaceId: string;
  stillAssigned: () => boolean;
  refusal?: { reason: ProjectAgentRoleReason; bindingId?: string; connectionId?: string };
};

const personOperations = new Set([
  "live",
  "capabilities",
  "inspect",
  "options",
  "create",
  "settings-state",
  "settings-prepare",
  "settings",
  "usage",
  "send",
  "stop",
  "approve",
  "answer",
  "steer",
  "queue-add",
]);

export class ClaudeSessionProvider implements SessionProvider, TypedSessionProvider {
  readonly agent = "claude-code" as const;
  readonly validateControl = validateClaudeControl;
  readonly createOperation = "create";
  readonly typed = this;
  readonly #routes = new Map<string, Route>();
  readonly #openedWorkerAdoptions = new Map<string, Promise<boolean>>();
  #openedWorker?: OpenedWorker;

  *runningSessionIds(inspect?: (id: string) => void): Iterable<string> {
    yield* this.managed.runningSessionIds(inspect);
    yield* this.bridge.runningSessionIds(inspect);
  }

  constructor(
    private readonly managed: ClaudeManagedReadOwner,
    private readonly bridge: ClaudeBridge,
    deleted: (value: Record<string, unknown>, result: Promise<unknown>) => Promise<unknown>,
    private readonly personControlled: (
      sessionId: string,
      operation: string,
      nativeDispatched?: boolean,
    ) => void,
    private readonly leadDevice: (sessionId: string) => string | undefined = () => undefined,
  ) {
    for (const operation of new Set([
      ...managed.sessionOperations.keys(),
      ...bridge.sessionOperations.keys(),
    ])) {
      const managedOperation =
        managed.sessionOperations.get(operation) ?? ((value) => managed.request(value));
      const managedRequest: NativeRequest =
        operation === "delete"
          ? (value) => deleted(value, managedOperation(value))
          : managedOperation;
      const terminalRequest =
        operation === "events" || operation === "resume-command"
          ? undefined
          : operation === "rename"
            ? (value: Record<string, unknown>) =>
                bridge.renameLocalTitle(value, (scope) => managed.renameLocalTitle(value, scope))
            : (bridge.sessionOperations.get(operation) ?? ((value) => bridge.request(value)));
      const run: NativeRequest = (value) => this.#run(value, managedRequest, terminalRequest);
      // The old desktop RPC also carries work from other providers' serial scheduler.
      const legacy = operation.startsWith("schedule-")
        ? undefined
        : this.#legacyRoute(operation, run);
      this.#routes.set(operation, { run, legacy });
    }
    for (const operation of [
      "bridge-status",
      "bridge-challenge",
      "bridge-disconnect",
      "bridge-auto-connect",
    ]) {
      const run: NativeRequest = (value) => this.bridge.management(value);
      this.#routes.set(operation, { run, legacy: run });
    }
    const adopt: NativeRequest = (value) =>
      this.managed.adoptTerminal(value, this.bridge, this.leadDevice);
    this.#routes.set("adopt-terminal", { run: adopt, legacy: adopt });
    this.#routes.set("handover-terminal", { run: adopt, legacy: adopt });
  }

  autoAdoptTerminalLead(sessionId: string, canAdopt: () => boolean): Promise<boolean> {
    return this.managed.adoptExitedTerminal(
      sessionId,
      this.bridge,
      this.leadDevice,
      () => this.bridge.handles(sessionId) && canAdopt(),
    );
  }

  adoptOpenedWorker(sessionId: string, workspaceId: string, stillAssigned: () => boolean) {
    this.#openedWorker = { sessionId, workspaceId, stillAssigned };
    return this.#adoptOpenedWorker(this.#openedWorker);
  }

  closeOpenedWorker(): false {
    this.#openedWorker = undefined;
    return false;
  }

  #adoptOpenedWorker({ sessionId, workspaceId, stillAssigned }: OpenedWorker) {
    const pending = this.#openedWorkerAdoptions.get(sessionId);
    if (pending) return pending;
    let refused = false;
    const adoption = this.managed
      .adoptExitedTerminal(
        sessionId,
        this.bridge,
        this.leadDevice,
        () =>
          this.#openedWorker?.sessionId === sessionId &&
          this.bridge.handles(sessionId) &&
          this.bridge.workspaceOf(sessionId) === workspaceId &&
          stillAssigned(),
        (reason, observed) => {
          refused = true;
          const opened = this.#openedWorker;
          // A refusal while a live lease owns the session becomes stale when it disconnects.
          if (
            opened?.sessionId === sessionId &&
            opened.workspaceId === workspaceId &&
            this.executionSource(sessionId) === null
          ) {
            opened.refusal = {
              reason:
                projectAgentRoleReason(reason) ??
                REMOTE_ERROR_CODES.claudeTerminalHandoverUnavailable,
              bindingId: observed?.bindingId,
              connectionId: observed?.lastLeaseId,
            };
          }
        },
      )
      .then(async (adopted) => {
        if (refused && !adopted)
          await this.#publishSendAfterRefusedTakeover(sessionId).catch(() => undefined);
        return adopted;
      })
      .finally(() => this.#openedWorkerAdoptions.delete(sessionId));
    this.#openedWorkerAdoptions.set(sessionId, adoption);
    return adoption;
  }

  async #publishSendAfterRefusedTakeover(sessionId: string) {
    if (!this.bridge.handles(sessionId) || this.executionSource(sessionId)) return;
    // The managed pending projection has ended. Re-read through the same route as the composer.
    const live = await this.live(sessionId, true);
    if (object(live) && !this.executionSource(sessionId))
      this.managed.publishLiveState(sessionId, live);
  }

  async workerLive(sessionId: string, intent?: "send"): Promise<Record<string, unknown>> {
    let source = this.executionSource(sessionId);
    // The terminal's exit can arrive after the desktop opens the view. Retry
    // the verified handover only from a send targeting the currently open Worker.
    const opened = this.#openedWorker;
    if (!source && intent === "send" && opened?.sessionId === sessionId) {
      await this.#adoptOpenedWorker(opened).catch(() => false);
      source = this.executionSource(sessionId);
    }
    if (source === "terminal") return this.#terminalWorkerContext(sessionId);
    const refusal =
      source === null
        ? await this.managed.idleSendRefusal(sessionId, { freshOwnership: intent === "send" })
        : null;
    const live = (await this.native({
      operation: "live",
      sessionId,
      experimentalEnabled: true,
    })) as Record<string, unknown>;
    // Terminal resume can take ownership while the managed live read is in flight.
    // Its revision and operation flags must come from the new bridge lease.
    source = this.executionSource(sessionId);
    if (source === "terminal") return this.#terminalWorkerContext(sessionId);
    if (source === null) {
      if (refusal)
        return { ...live, workerTerminalDisconnected: true, reason: refusal, sendEnabled: false };
      // The composer may show an in-flight takeover for an otherwise dispatchable Worker.
      if (live.status === "starting" && live.executionLocation !== "agentkib")
        return { ...live, status: "idle", sendEnabled: true, workerContinuationSupported: true };
    }
    return source === "agentkib"
      ? {
          ...live,
          ...this.managed.workerLiveControls(sessionId),
          workerContinuationSupported: true,
        }
      : { ...live, workerContinuationSupported: true };
  }

  #terminalWorkerContext(sessionId: string) {
    const live = this.#terminalWorkerLive(sessionId);
    return {
      ...live,
      workerContinuationSupported: true,
      workerRoleContextGeneration: live.connectionGeneration,
    };
  }

  #openedWorkerRefusal(sessionId: string, source?: ClaudeTerminalHandoverSource) {
    const opened = this.#openedWorker;
    if (opened?.sessionId !== sessionId || !opened.stillAssigned() || !opened.refusal) return;
    const current = source ?? this.bridge.terminalHandoverSource(sessionId);
    const { reason, bindingId, connectionId } = opened.refusal;
    // Display only the refusal observed in this bridge connection generation.
    if (current?.bindingId === bindingId && current?.lastLeaseId === connectionId) return reason;
  }

  #terminalWorkerLive(sessionId: string) {
    // The native outbox cannot revalidate a review claim at actual submission.
    const terminal = projectClaudeWorkerTerminalLive(
      this.bridge,
      sessionId,
      this.bridge.live(sessionId, true),
    );
    const live: Record<string, unknown> = { ...terminal, workerReviewSendOnly: true };
    if (live.status !== "idle" || live.terminalSend === true) return live;
    return {
      ...live,
      status: "unavailable",
      reason:
        projectAgentRoleReason(live.reason) ?? REMOTE_ERROR_CODES.workerStaleOrDisabledControl,
    };
  }

  executionSource(sessionId: string) {
    return claudeExecutionSource(sessionId, this.managed, this.bridge);
  }

  /** Worker catch-up keeps ordinary idle observations cheap and reconciles eligible cold state. */
  async observeWorker(
    sessionId: string,
    usageLimit: () => UsageLimitView | null,
  ): Promise<Record<string, unknown>> {
    const source = this.executionSource(sessionId);
    if (source === "terminal")
      return projectClaudeWorkerTerminalLive(
        this.bridge,
        sessionId,
        this.bridge.workerObservation(sessionId),
      );
    if (source === "agentkib") {
      const state = this.managed.catalogContinuation(sessionId);
      if (state?.status === "running") {
        const live = await this.managed.live(sessionId, false);
        return { ...live, ...this.managed.workerObservation(sessionId, live.turnId) };
      }
      if (!this.managed.automaticReconciliationNeeded(sessionId)) {
        const check = this.managed.recheckWorkerInstallation();
        if (!check) return { status: "idle", ...state, usageLimit: usageLimit() };
        await check;
        if (this.executionSource(sessionId) === "agentkib") {
          const latest = this.managed.catalogContinuation(sessionId);
          if (latest?.status !== "running")
            return {
              status: "idle",
              ...latest,
              usageLimit: usageLimit(),
              ...(latest?.reason === "claude-cli-unavailable" && {
                cliUnavailableSample: this.managed.workerCliUnavailableSample() ?? null,
              }),
            };
        }
      }
    }
    const live = (await this.native({ operation: "live", sessionId })) as Record<string, unknown>;
    return live.reason === "claude-cli-unavailable"
      ? { ...live, cliUnavailableSample: this.managed.workerCliUnavailableSample() ?? null }
      : live;
  }

  #legacyRoute(operation: string, run: NativeRequest): NativeRequest {
    let request = run;
    switch (operation) {
      case "options":
        request = async ({ workspaceId }) =>
          withProviderCapabilities(this, await run({ operation, workspaceId }), true);
        break;
      case "settings-state":
      case "settings-prepare":
        request = async (value) => withProviderCapabilities(this, await run(value));
        break;
      case "capabilities":
      case "inspect":
        request = async (value) => run(sessionQuerySchema.parse(value));
        break;
      case "live":
        request = async ({ sessionId, experimentalEnabled, terminalDisplay }) => {
          if (typeof sessionId !== "string")
            throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
          const live = await run({
            operation,
            sessionId,
            experimentalEnabled: experimentalEnabled === true,
          });
          // A composer refresh should show the same state as the conversation stream.
          return terminalDisplay === true && live && typeof live === "object"
            ? this.bridge.displayLive(sessionId, live as Record<string, unknown>)
            : live;
        };
        break;
      case "usage":
        request = (value) =>
          run(
            typeof value.sessionId === "string" ? { operation, sessionId: value.sessionId } : value,
          );
        break;
    }
    return this.#personControl(operation, request);
  }

  #personControl(operation: string, request: NativeRequest): NativeRequest {
    if (!personOperations.has(operation)) return request;
    return async (value) => {
      const result = await withPersonStop(
        value,
        () => request(value),
        (id) => {
          this.managed.recordPersonStop(id);
          this.personControlled(id, "stop", true);
        },
      );
      if (
        typeof value.sessionId === "string" &&
        result &&
        typeof result === "object" &&
        "accepted" in result &&
        result.accepted === true
      )
        this.personControlled(value.sessionId, operation);
      return result;
    };
  }

  async #run(
    value: Record<string, unknown>,
    managed: NativeRequest,
    terminal?: NativeRequest,
    managedSendOnly = false,
  ) {
    try {
      const { sessionId } = value;
      let source =
        (terminal || managedSendOnly) && typeof sessionId === "string"
          ? this.executionSource(sessionId)
          : null;
      if (source === null && typeof sessionId === "string") {
        switch (value.operation) {
          case "settings-state":
          case "settings-prepare":
          case "settings": {
            const handover = this.bridge.terminalHandoverSource(sessionId);
            if (handover) {
              if (value.operation === "settings") {
                const reason = REMOTE_ERROR_CODES.claudeTerminalHandoverUnavailable;
                const refusal = recordClaudeControlPreflightRefusal(
                  this.managed.dataDir,
                  this.managed.bootId,
                  sessionId,
                  value,
                  reason,
                );
                if (refusal) return refusal;
                throw new Error(reason);
              }
              const model =
                handover.reason === null
                  ? await this.managed.terminalHandoverModel(handover).catch(() => undefined)
                  : undefined;
              // Ownership can change during a read of the native tail.
              source = this.executionSource(sessionId);
              if (source === null)
                return {
                  executionMode: "claude-managed",
                  revision: handover.revision,
                  available: false,
                  current: model ? { model } : {},
                  applicationStatus: model ? "confirmed" : "unknown",
                };
            }
          }
        }
      }
      if (
        source === "terminal" &&
        typeof sessionId === "string" &&
        value.operation === "send" &&
        (managedSendOnly || typeof value.sendAdmission === "string")
      ) {
        const reason = managedSendOnly
          ? REMOTE_ERROR_CODES.bindingChanged
          : "stale-Claude-revision";
        const refusal = recordClaudeControlPreflightRefusal(
          this.managed.dataDir,
          this.managed.bootId,
          sessionId,
          value,
          reason,
        );
        if (refusal) return refusal;
        throw new Error(reason);
      }
      let request = value;
      if (value.operation === "queue-delete" && value.expectedClaudeQueueMode !== undefined) {
        const { expectedClaudeQueueMode, ...queueDelete } = value;
        // The Web host authorized exactly one queue. Keep that routing proof out of its receipt.
        const executionMode =
          source === "terminal"
            ? "claude-follower"
            : source === "agentkib"
              ? "claude-managed"
              : null;
        if (executionMode !== expectedClaudeQueueMode && typeof sessionId === "string") {
          const reason = REMOTE_ERROR_CODES.staleClaudeRevision;
          const refusal = recordClaudeControlPreflightRefusal(
            this.managed.dataDir,
            this.managed.bootId,
            sessionId,
            queueDelete,
            reason,
          );
          if (refusal) return refusal;
          throw new Error(reason);
        }
        request = queueDelete;
      }
      const liveOrResult = await (terminal && source === "terminal"
        ? terminal(request)
        : managed(request));
      if (
        (value.operation === "live" || value.operation === "capabilities") &&
        typeof sessionId === "string" &&
        value.experimentalEnabled === true &&
        liveOrResult &&
        typeof liveOrResult === "object"
      ) {
        const response = liveOrResult as Record<string, unknown>;
        if (source === "agentkib") return response;
        const handover = this.bridge.terminalHandoverSource(sessionId);
        if (!handover) return response;
        const live =
          value.operation === "live"
            ? response
            : source === "terminal"
              ? this.bridge.live(sessionId, true)
              : await this.managed.live(sessionId, true);
        const flag = await this.managed.terminalHandoverAvailability(
          sessionId,
          live,
          handover,
          this.bridge.remoteTerminalExitSource(sessionId),
        );
        if (flag && value.operation === "live") {
          // A rejected automatic takeover does not disable the explicit action.
          const automaticReason =
            source === null ? this.#openedWorkerRefusal(sessionId, handover) : undefined;
          const opened = this.#openedWorker;
          const awaitingAutomaticTakeover =
            source === null &&
            flag.available &&
            opened?.sessionId === sessionId &&
            opened.workspaceId === handover.target.workspaceId &&
            opened.stillAssigned() &&
            this.#openedWorkerAdoptions.has(sessionId) &&
            !automaticReason;
          return {
            ...(awaitingAutomaticTakeover ? claudeTakeoverPending(live) : live),
            terminalHandover: { ...flag, ...(automaticReason && { automaticReason }) },
          };
        }
        if (flag)
          return {
            ...response,
            features: {
              ...(response.features as Record<string, unknown>),
              ...(source === null && {
                settings: { available: false },
                "settings-state": { available: true },
              }),
              "adopt-terminal": { available: flag.available, reason: flag.reason },
              "handover-terminal": { available: flag.remoteAvailable === true },
            },
          };
      }
      return liveOrResult;
    } catch (error) {
      if (error instanceof ClaudeHostControlPreflightError) return error.result;
      throw error;
    }
  }

  #route(value: Record<string, unknown>): Route | undefined {
    return typeof value.operation === "string" ? this.#routes.get(value.operation) : undefined;
  }

  legacy(value: Record<string, unknown>): Promise<unknown> | undefined {
    return this.#route(value)?.legacy?.(value);
  }

  hostSend(value: Record<string, unknown>, phase: ClaudeSendPhase) {
    const managed: NativeRequest = (input) => this.managed.request(input, phase);
    if (phase === "wait") return managed(value);
    return this.#personControl("send", (input) => this.#run(input, managed, undefined, true))(
      value,
    );
  }

  /** Worker and compatibility callers use the native result, independent of the person's bookkeeping. */
  nativeWorker(
    value: Record<string, unknown>,
    source: EffectSourceCheck | undefined,
  ): Promise<unknown> {
    if (!source)
      return Promise.resolve({
        accepted: false,
        requestId: value.requestId,
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.leadUnavailable,
      });
    return this.native(claudeWorkerDispatchInput(value, source));
  }

  native(value: Record<string, unknown>): Promise<unknown> {
    const route = this.#route(value);
    return route
      ? route.run(value)
      : this.#run(
          value,
          (input) => this.managed.request(input),
          (input) => this.bridge.request(input),
        );
  }

  request<Request extends SessionProviderRequest>(
    request: Request,
    source?: "worker",
  ): Promise<SessionProviderResponse<Request["operation"]>>;
  async request(
    request: SessionProviderRequest,
    source?: "worker",
  ): Promise<SessionProviderResponse> {
    const { operation } = request;
    let raw: unknown;
    if (request.operation === "create") {
      const { prompt: _prompt, ...fields } = request;
      raw = await this.create(fields);
    } else {
      const input = legacySessionFields(request);
      const fields = source === "worker" ? claudeWorkerControlInput(input) : input;
      raw = await (this.legacy(fields) ?? this.native(fields));
    }
    return {
      operation,
      result: sessionResultProjectors[operation](this.agent, raw),
    } as SessionProviderResponse;
  }

  options({ workspaceId }: { workspaceId?: unknown }) {
    return this.native({ operation: "options", workspaceId });
  }

  workspaceResources(workspaceId: string) {
    return this.native({ operation: "workspace-resources", workspaceId });
  }

  create(fields: Record<string, unknown>) {
    return this.native({ ...fields, operation: this.createOperation });
  }

  live(sessionId: string, experimentalEnabled: boolean) {
    return this.native({ operation: "live", sessionId, experimentalEnabled });
  }

  query(value: SessionQuery) {
    return this.native({ ...value });
  }

  settingsState(value: Record<string, unknown>) {
    return this.native(value);
  }

  prepareSettings(value: Record<string, unknown>) {
    return this.native(value);
  }

  updateSettings(value: Record<string, unknown>) {
    return this.native(value);
  }

  control(value: Record<string, unknown>) {
    return this.native(value);
  }

  #terminalOwnsSession(sessionId: string): boolean {
    return this.executionSource(sessionId) === "terminal";
  }

  async quitCandidate(sessionId: string, note?: NoteQuitWorkReason) {
    if (!this.#terminalOwnsSession(sessionId)) return this.managed.quitCandidate(sessionId, note);
  }

  async interruptForQuit(sessionId: string, turnId: string) {
    if (!this.#terminalOwnsSession(sessionId))
      return this.managed.interruptForQuit(sessionId, turnId);
  }

  async checkAfterQuit(
    sessionId: string,
    evidence: Record<string, unknown>,
    note?: NoteQuitWorkReason,
  ) {
    if (this.#terminalOwnsSession(sessionId)) {
      claudeQuitValidation("manual-check")("terminal-bridge");
      return quitWorkBlocked(false, note, REMOTE_ERROR_CODES.claudeOwnerBusy);
    }
    return this.managed.checkAfterQuit(sessionId, evidence, note);
  }

  async resumeAfterQuit(
    sessionId: string,
    evidence: Record<string, unknown>,
    requestId: string,
    text: string,
    _upgrade?: boolean,
    note?: NoteQuitWorkReason,
  ) {
    if (this.#terminalOwnsSession(sessionId)) {
      claudeQuitValidation("preflight", requestId)("terminal-bridge");
      return quitWorkBlocked("skipped" as const, note, REMOTE_ERROR_CODES.claudeOwnerBusy);
    }
    return this.managed.resumeAfterQuit(sessionId, evidence, requestId, text, note);
  }

  restoreQuitQueue(
    sessionId: string,
    evidence: Record<string, unknown>,
    note?: NoteQuitWorkReason,
  ): void {
    if (!this.#terminalOwnsSession(sessionId))
      this.managed.restoreQuitQueue(sessionId, evidence, note);
    else if (evidence.resumeQueue === true) note?.(REMOTE_ERROR_CODES.claudeOwnerBusy);
  }

  restartWorker(
    request: WorkerRestartRequest,
    beforeDispatch: () => void,
    source: EffectSourceCheck,
  ): Promise<WorkerRestartResult> {
    const { sessionId, requestId } = request;
    if (this.#terminalOwnsSession(sessionId))
      return Promise.resolve({
        accepted: false,
        controlOutcome: "not-dispatched",
        requestId,
        reason: "worker-restart-user-only",
      });
    return this.managed.restartWorker(request, beforeDispatch, source);
  }

  contextUsage(sessionId: string) {
    return this.native({ operation: "usage", sessionId });
  }

  queue(value: Extract<SessionProviderRequest, { operation: "queue-list" }>) {
    return this.native({ ...value });
  }
}
