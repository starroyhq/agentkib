import {
  antigravityPermissionRequiresFullAccess,
  isAntigravityPermissionMode,
  REMOTE_ERROR_CODES,
} from "@agentkib/runtime-protocol";
import { antigravityChoices, antigravityOptionChoices } from "./antigravity-config-options";
import {
  AntigravityLocalStore,
  type AntigravityTrajectoryVersion,
} from "./antigravity-local-store";
import { prepareAntigravityLaunch } from "../acp/native-launch";
import { withPersonStop } from "../../sessions/person-stop";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { acpPromptInput, type AcpPromptAttachmentSupport } from "../../acp-prompt-attachments";
import type { ContextUsage } from "../../context-usage";
import { within } from "../../files";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import { observeRoleChanges } from "../../orchestration/role-changes";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  managedSessionHasUnknownCommands,
  replayManagedCommand,
} from "../../managed-ledger";
import { canonicalize, pathIdentity } from "../../paths";
import { activityBlocks, assertActivityAllows } from "../../session-activity";
import {
  sessionResultProjectors,
  type SessionProviderRequest,
  type SessionProviderResponse,
  type SessionProviders,
  type SessionQuery,
  type TypedSessionProvider,
} from "../../session-provider";
import type { SessionReaders } from "../../session-readers";
import {
  stableJson,
  type antigravityManagedControlSchema,
  type ApplyManagedControl,
} from "../../sessions/control-admission";
import { controlReceiptFingerprint } from "../../sessions/control-receipts";
import { legacySessionFields } from "../../sessions/routing";
import {
  validateAntigravityControl,
  validateAntigravitySettings,
} from "../../sessions/validate/antigravity";
import type { BackendStore } from "../../store";
import { anchorWorkerReportMessage } from "../../worker-report-ledger";
import { ANTIGRAVITY_ACP_DISABLED, antigravityAcpEnabled } from "./acp-enabled";
import {
  AcpUndispatchedError,
  AntigravityAcp,
  MAX_ACP_PROMPT_BYTES,
  initializeAcpProbe,
  verifyAcpControlIdentity,
} from "./antigravity-acp";
import { AntigravityManagedRunner } from "./antigravity-managed-runner";
import { antigravityAcpArgs } from "./antigravity-sessions";
import { projectAntigravityQuery } from "./control-capabilities";
import { AntigravityListRecovery } from "./list-recovery";

type AntigravityExecutor = SessionProviders["antigravity"];

type AntigravitySessionHost = {
  projectAgentPlatform?: NodeJS.Platform;
  store: BackendStore;
  sessions: SessionReaders;
  dataDir: string;
  environment: NodeJS.ProcessEnv;
  runtimeBootId: string;
  publishConversationEvent?: (
    sessionId: string,
    type: "snapshot" | "state" | "text-delta" | "item-upsert" | "invalidate",
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
  ) => void;
  launchRevision?(): number | undefined;
  observeTurn(
    sessionId: string,
  ): NonNullable<Parameters<typeof AntigravityManagedRunner.connect>[7]>;
  admitControl(
    value: Record<string, unknown>,
    execute: ApplyManagedControl<AntigravityControl>,
  ): Promise<unknown>;
  queue: NonNullable<AntigravityExecutor["queue"]>;
  readSession(value: Record<string, unknown>): Promise<unknown>;
  querySession(value: SessionQuery): Promise<unknown>;
  settingsState(value: Record<string, unknown>): Promise<unknown>;
  controlSession(value: Record<string, unknown>): Promise<unknown>;
  personControlled?(sessionId: string, operation: string, nativeDispatched?: boolean): void;
  normalizeContextUsage(snapshot: { usage?: unknown; reason?: unknown }): ContextUsage;
  compactingRejection(
    request: { requestId: string; sessionId?: string },
    runtimeBootId: string,
  ): Record<string, unknown>;
};

type AntigravityControl = z.infer<typeof antigravityManagedControlSchema>;
const OPTION_CACHE_MS = 10 * 60_000;
const ATTACHMENT_PROBE_CACHE_MS = 60_000;
const ATTACHMENT_PROBE_TIMEOUT_MS = 3_000;

const antigravityCreateSchema = z
  .object({
    operation: z.literal("antigravity-create"),
    requestId: z.string().uuid(),
    deviceId: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9_:-]+$/),
    workspaceId: z.string().min(1).max(256),
    prompt: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_ACP_PROMPT_BYTES),
    model: z
      .string()
      .regex(/^[A-Za-z0-9._:@/+-]{1,128}$/)
      .optional(),
    effort: z.string().min(1).max(64).optional(),
    permissionMode: z.string().refine(isAntigravityPermissionMode).optional(),
    requireInteractivePermission: z.literal(true).optional(),
  })
  .strict();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireInteractiveMode(runner: AntigravityManagedRunner): void {
  if (antigravityPermissionRequiresFullAccess(runner.option("mode")))
    throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
}

type AntigravityTarget = { nativeId: string; workspaceId: string; workspace: string };

function sameTarget(a: AntigravityTarget, b: AntigravityTarget): boolean {
  return (
    a.nativeId === b.nativeId &&
    a.workspaceId === b.workspaceId &&
    pathIdentity(a.workspace) === pathIdentity(b.workspace)
  );
}

type AntigravityRunnerRecord = AntigravityTarget & {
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

type ControlAttachment = {
  target: AntigravityTarget;
  expectedRevision: number;
  scopedSettings: boolean;
  opened?: AntigravityRunnerRecord;
};

export class AntigravitySessionProvider implements AntigravityExecutor, TypedSessionProvider {
  readonly agent = "antigravity" as const;
  readonly createOperation = "antigravity-create";
  readonly validateControl: typeof validateAntigravityControl = (request, context) =>
    this.acpEnabled ? validateAntigravityControl(request, context) : { available: false };
  readonly typed = this;
  readonly #acpEnabled: boolean;
  readonly #initialRevision: number;
  readonly #store: AntigravityLocalStore;
  readonly #listRecovery: AntigravityListRecovery;
  get acpEnabled(): boolean {
    return (
      this.#acpEnabled && (!this.host.launchRevision || this.host.launchRevision() !== undefined)
    );
  }
  #runners = new Map<string, AntigravityRunnerRecord>();
  #unobserveRoles: () => void;
  #retiredRevisions = new Map<string, number>();
  #runnerFlights = new Map<string, Promise<AntigravityRunnerRecord>>();
  #controlFlights = new Map<string, { fingerprint: string; result: Promise<unknown> }>();
  #options: { at: number; choices: Promise<Record<string, unknown>> } | undefined;
  #attachmentProbe?: {
    executable: string;
    at: number;
    client?: AntigravityAcp;
    support: Promise<AcpPromptAttachmentSupport | undefined>;
  };
  #leadEndpoint: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined;

  /** Where a Project Agent's worker tools are served (`OrchestrationService.leadTools`). */
  leadEndpoints(
    source: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined,
  ): void {
    this.#leadEndpoint = source;
  }

  // The CLI write phase admits Workers. Lead MCP tools need separate permission evidence.
  leadCapable(_sessionId: string): boolean {
    return false;
  }

  async prepareLead(sessionId: string): Promise<boolean> {
    return this.leadCapable(sessionId);
  }

  #readSettings(): Record<string, unknown> {
    try {
      const stored: unknown = JSON.parse(readFileSync(this.#settingsFile(), "utf8"));
      if (isObject(stored)) return stored;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    }
    throw new AcpUndispatchedError("session-unavailable");
  }

  #savedSettings(nativeId: string, all = this.#readSettings()): Record<string, string> {
    if (!Object.hasOwn(all, nativeId)) return {};
    const saved = all[nativeId];
    if (!isObject(saved)) throw new AcpUndispatchedError("session-unavailable");
    const settings: Record<string, string> = {};
    for (const id of ["model", "thought_level", "mode"]) {
      if (!Object.hasOwn(saved, id)) continue;
      const value = saved[id];
      if (typeof value !== "string" || !value)
        throw new AcpUndispatchedError("session-unavailable");
      settings[id] = value;
    }
    return settings;
  }

  #saveSettings(nativeId: string, values: Readonly<Record<string, string>>) {
    const all = this.#readSettings();
    const saved = this.#savedSettings(nativeId, all);
    if (Object.entries(values).every(([id, value]) => saved[id] === value)) return;
    const stored = all[nativeId];
    all[nativeId] = { ...(isObject(stored) ? stored : {}), ...values };
    const file = this.#settingsFile();
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }

  #saveNativeMode(record: AntigravityRunnerRecord | undefined, mode: string) {
    if (!record?.runner.connected) return;
    try {
      this.#saveSettings(record.nativeId, { mode });
    } catch {
      console.warn("Could not save the Antigravity native permission mode");
    }
  }

  #settingsFile() {
    return path.join(this.host.dataDir, "antigravity-session-settings.json");
  }
  constructor(private readonly host: AntigravitySessionHost) {
    this.#acpEnabled = antigravityAcpEnabled(host.environment);
    // Keep restart epochs apart and leave room for increments within a safe integer.
    this.#initialRevision =
      2 ** 52 + createHash("sha256").update(host.runtimeBootId).digest().readUIntBE(0, 6);
    this.#store = new AntigravityLocalStore(host.environment);
    this.#listRecovery = new AntigravityListRecovery(
      host.store,
      host.sessions,
      () => (this.acpEnabled ? (host.launchRevision ? host.launchRevision() : 0) : undefined),
      (id) =>
        host.publishConversationEvent?.(id, "invalidate", {
          domains: ["capabilities", "settings"],
        }),
    );
    this.#unobserveRoles = observeRoleChanges(host.dataDir, (id) =>
      this.#runners.get(id)?.runner.invalidateSettingsScope(),
    );
  }
  close(): void {
    this.#listRecovery.close();
    this.#unobserveRoles();
    this.#attachmentProbe?.client?.shutdown();
    this.#attachmentProbe = undefined;
    for (const record of this.#runners.values()) record.runner.close();
    this.#runners.clear();
    this.#retiredRevisions.clear();
  }

  *runningSessionIds(inspect?: (id: string, turnId: string) => void): Iterable<string> {
    for (const [id, { runner }] of this.#runners) {
      if (inspect && runner.policyActiveTurn) inspect(id, runner.policyActiveTurn);
      if (runner.running) yield id;
    }
  }

  async contextUsage(sessionId: string) {
    return this.host.normalizeContextUsage(await this.live(sessionId));
  }

  queue(request: Parameters<NonNullable<AntigravityExecutor["queue"]>>[0]) {
    return this.host.queue(request);
  }

  async control(
    value: Record<string, unknown>,
    beforeNativeDispatch?: () => void,
    restrictNativePolicy = false,
  ) {
    const admit = () =>
      this.host.admitControl(value, (request, fingerprint) =>
        this.#executeControl(request, fingerprint, beforeNativeDispatch, restrictNativePolicy),
      );
    const { requestId } = value;
    if (typeof requestId !== "string") return admit();
    const fingerprint = controlReceiptFingerprint(stableJson(value));
    const existing = this.#controlFlights.get(requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error("request-id-reused-with-different-input");
      return existing.result;
    }

    // Reserve before reading the durable receipt. The first call can still be attaching or
    // have an issued receipt that cannot yet tell a replay the result of this native write.
    const result = Promise.resolve().then(admit);
    this.#controlFlights.set(requestId, { fingerprint, result });
    try {
      return await result;
    } finally {
      this.#controlFlights.delete(requestId);
    }
  }

  updateSettings(value: Record<string, unknown>) {
    return this.control(value);
  }

  /**
   * A session's effective ACP options. AgentKib keeps the confirmed choices for the next load.
   */
  async settingsState(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = typeof value.sessionId === "string" ? value.sessionId : "";
    let record: AntigravityRunnerRecord;
    try {
      record = await this.#withReadTarget(sessionId, false, (target) => {
        const resident = target.residentRead;
        if (resident) {
          if (
            !resident.runner.snapshot().sendEnabled ||
            this.#trajectoryVersion(target.nativeId).cliDatabaseIdentity ===
              resident.idleCliVersion.cliDatabaseIdentity
          )
            return resident;
          // A new database needs a fresh native lookup before attaching another runner.
          return this.#runner(sessionId, "settings");
        }
        return this.#runner(sessionId, "settings", undefined, target);
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "session-unavailable";
      this.#listRecovery.observe(sessionId, reason);
      return {
        available: false,
        executionMode: "acp-managed",
        revision: 0,
        reason,
      };
    }
    return {
      ...this.#projectSettings(record.runner),
      sessionId,
      workspaceId: record.workspaceId,
      runtimeBootId: this.host.runtimeBootId,
      settingsRevisionFloor: record.runner.settingsRevisionFloor,
      settingsScope: record.settingsScope,
    };
  }

  /** Project Agent summaries may observe a connection, but should never open one. */
  workerSettingsObservation(sessionId: string): Promise<Record<string, unknown>> {
    return this.#withReadTarget(sessionId, false, (target) => {
      const runner = this.#readableRunner(
        target.residentRead ?? this.#runners.get(sessionId),
        target,
      );
      if (runner) return this.#projectSettings(runner);
      const saved = this.#savedSettings(target.nativeId);
      return { available: false, selected: { model: saved.model, effort: saved.thought_level } };
    });
  }

  #projectSettings(runner: AntigravityManagedRunner): Record<string, unknown> {
    const live = runner.snapshot();
    const choices = antigravityChoices(runner.configOptions);
    const settings = {
      model: runner.option("model") ?? null,
      effort: runner.option("thought_level") ?? null,
      permissionMode: runner.option("mode") ?? null,
    };
    const idle = live.sendEnabled === true;
    return {
      available: true,
      executionMode: "acp-managed",
      revision: live.revision,
      current: settings,
      selected: settings,
      settings,
      defaults: { model: null, effort: null, permissionMode: null },
      applicationStatus: "confirmed",
      ...choices,
      writable: {
        model: { available: idle && choices.models.length > 0 },
        effort: { available: idle && choices.models.some((model) => model.efforts.length > 0) },
        serviceTier: { available: false },
        permissionMode: { available: idle && choices.permissionModes.length > 0 },
        restoreDefaults: { available: false },
      },
    };
  }

  /**
   * What a new Antigravity session can start with, read from a session the CLI opens and never
   * stores (it has no message), in a private temporary directory.
   */
  async options(): Promise<Record<string, unknown>> {
    if (!this.acpEnabled) return { available: false, reason: ANTIGRAVITY_ACP_DISABLED };
    const refusal = await this.host.sessions.antigravityWriter.refusal(true);
    if (refusal) return { available: false, reason: refusal };
    let executable: string;
    try {
      executable = this.host.sessions.antigravityControlExecutable();
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : "antigravity-cli-unavailable",
      };
    }
    if (!this.#options || Date.now() - this.#options.at > OPTION_CACHE_MS) {
      const choices = (async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), "agentkib-antigravity-"));
        let runner: AntigravityManagedRunner | undefined;
        try {
          runner = await AntigravityManagedRunner.connect(
            executable,
            directory,
            "",
            { ...process.env, ...this.host.environment },
            undefined,
            undefined,
            0,
            undefined,
            {
              create: true,
              launchRevision: this.host.launchRevision,
              beforeAttach: () => this.#checkWritable(true),
            },
          );
          return {
            ...antigravityChoices(runner.configOptions),
            defaults: {
              model: runner.option("model") ?? null,
              effort: runner.option("thought_level") ?? null,
              permissionMode: runner.option("mode") ?? null,
            },
          };
        } finally {
          runner?.close();
          await rm(directory, { recursive: true, force: true });
        }
      })();
      this.#options = { at: Date.now(), choices };
      choices.catch(() => {
        if (this.#options?.choices === choices) this.#options = undefined;
      });
    }
    try {
      return {
        available: true,
        messageTextLimitBytes: MAX_ACP_PROMPT_BYTES,
        ...(await this.#options.choices),
      };
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : "antigravity-options-unavailable",
      };
    }
  }

  /**
   * Starts an Antigravity session with its first message through the CLI's `agy acp`, with the
   * chosen model, thought level and mode, and answers once Antigravity stores it.
   */
  async create(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const request = antigravityCreateSchema.parse(value);
    const fingerprint = createHash("sha256").update(stableJson(value)).digest("hex");
    const replay = replayManagedCommand(this.host.dataDir, request.requestId, fingerprint);
    if (replay) return replay;
    const result = (outcome: "accepted" | "not-dispatched" | "unknown", extra = {}) => ({
      accepted: outcome === "accepted",
      completed: outcome === "accepted",
      requestId: request.requestId,
      runtimeBootId: this.host.runtimeBootId,
      executionMode: "acp-managed",
      controlOutcome: outcome,
      ...extra,
    });
    if (!this.acpEnabled) return result("not-dispatched", { reason: ANTIGRAVITY_ACP_DISABLED });
    if (
      request.requireInteractivePermission &&
      antigravityPermissionRequiresFullAccess(request.permissionMode)
    )
      return result("not-dispatched", { reason: REMOTE_ERROR_CODES.permissionDenied });

    const refusal = await this.host.sessions.antigravityWriter.refusal(true);
    if (refusal) return result("not-dispatched", { reason: refusal });
    let workspace: string;
    let executable: string;
    try {
      workspace = canonicalize(this.host.store.workspacePath(request.workspaceId));
      executable = this.host.sessions.antigravityControlExecutable();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workspace-unavailable";
      return result("not-dispatched", {
        reason: reason === "antigravity-cli-unavailable" ? reason : "workspace-unavailable",
      });
    }
    const prior = claimManagedCommand(
      this.host.dataDir,
      request.requestId,
      `antigravity-create:${request.requestId}`,
      fingerprint,
      request.deviceId,
      {
        operation: "create",
        workspaceId: request.workspaceId,
        runtimeBootId: this.host.runtimeBootId,
        executionMode: "antigravity-acp-managed",
        claimedAt: Date.now(),
      },
    );
    if (prior) return prior;
    let created: string | null = null;
    let runner: AntigravityManagedRunner | undefined;
    let record: AntigravityRunnerRecord | undefined;
    let dispatched = false;
    const launchRevision = this.host.launchRevision?.();
    const config = {
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { thought_level: request.effort } : {}),
      ...(request.permissionMode ? { mode: request.permissionMode } : {}),
    };
    try {
      this.#readSettings();
      runner = await AntigravityManagedRunner.connect(
        executable,
        workspace,
        "",
        { ...process.env, ...this.host.environment },
        (type, payload, live) => {
          if (!created) return;
          const current = {
            ...live,
            sessionId: created,
            runtimeBootId: this.host.runtimeBootId,
            workspaceId: request.workspaceId,
          };
          const eventPayload = isObject(payload.live) ? { ...payload, live: current } : payload;
          this.host.publishConversationEvent?.(created, type, eventPayload, current);
        },
        undefined,
        this.#initialRevision,
        undefined,
        {
          create: true,
          config,
          confirmSettings: true,
          onNativeMode: (mode) => this.#saveNativeMode(record, mode),
          onIdle: () => {
            if (record) this.#rememberIdleVersion(record);
          },
          launchRevision: this.host.launchRevision,
          beforeAttach: () => this.#checkWritable(true),
          beforeConfigure: async (id) => {
            await this.#checkWritable(true);
            this.#trajectoryVersion(id, true);
          },
        },
      );
      if (request.requireInteractivePermission) requireInteractiveMode(runner);
      const nativeId = runner.sessionId;
      const { version, verify } = await this.#promptAdmission(nativeId, true);
      record = {
        runner,
        nativeId,
        workspaceId: request.workspaceId,
        workspace,
        leadUrl: null,
        idleCliVersion: version,
        settingsScope: randomUUID(),
        launchRevision,
      };
      this.#saveSettings(nativeId, runner.confirmedSettings);
      await runner.send(request.prompt, Number(runner.snapshot().revision), () => {
        verify();
        this.#savedSettings(nativeId);
        if (request.requireInteractivePermission) requireInteractiveMode(runner!);
        if (!this.acpEnabled) throw new AcpUndispatchedError("session-unavailable");
        dispatchManagedCommand(this.host.dataDir, request.requestId);
        dispatched = true;
      });
      void this.#observeDispatch(record);
      // Antigravity lists a session once it has a message; index it so that its ID resolves.
      for (let attempt = 0; attempt < 60 && !created; attempt++) {
        const listed = await this.host.sessions.list("antigravity", workspace);
        if (listed.sessions.some((session) => session.native_ref === nativeId)) {
          this.host.store.sessions.sync(request.workspaceId, "antigravity", listed.sessions, true);
          created = this.host.store.sessions.id("antigravity", nativeId);
        } else await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!created) throw new Error("antigravity-session-unconfirmed");
      this.#runners.set(created, record);
      const outcome = result("accepted", { sessionId: created });
      finishManagedCommand(this.host.dataDir, request.requestId, outcome);
      return outcome;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "control-preflight-rejected";
      if (!dispatched) {
        runner?.close();
        const outcome = result("not-dispatched", { reason });
        finishManagedCommand(this.host.dataDir, request.requestId, outcome);
        return outcome;
      }
      return result("unknown", { reason: "control-outcome-unconfirmed" });
    }
  }

  request<Request extends SessionProviderRequest>(
    request: Request,
  ): Promise<SessionProviderResponse<Request["operation"]>>;
  async request(request: SessionProviderRequest): Promise<SessionProviderResponse> {
    const { operation } = request;
    const raw = await this.#request(request);
    return {
      operation,
      result: sessionResultProjectors[operation](this.agent, raw, this.host.projectAgentPlatform),
    } as SessionProviderResponse;
  }

  async #request(request: SessionProviderRequest): Promise<unknown> {
    switch (request.operation) {
      case "create":
        return this.create({ ...request, operation: this.createOperation });
      case "settings-prepare":
        throw new Error("unsupported-session-provider-operation");
      case "live":
      case "usage":
      case "queue-start":
      case "queue-steer":
        return this.host.readSession(legacySessionFields(request));
      case "inspect":
      case "capabilities":
        // Common capability reads include the PA-2 queue affordances and operation fencing.
        return this.host.querySession(request);
      case "queue-list": {
        const { operation, sessionId, limit } = request;
        return this.queue({ operation, sessionId, limit });
      }
      case "settings-state":
        return this.host.settingsState(request);
      default: {
        const { controlSession, personControlled } = this.host;
        const result = await withPersonStop(request, controlSession, personControlled);
        if (isObject(result) && result.accepted === true)
          this.host.personControlled?.(request.sessionId, request.operation);
        return result;
      }
    }
  }

  async query(request: SessionQuery) {
    const experimental = request.experimentalEnabled === true;
    const live = await this.#live(
      request.sessionId,
      false,
      request.operation === "capabilities" && experimental,
    );
    return projectAntigravityQuery(request, live, this.acpEnabled, this.host.runtimeBootId);
  }

  live(sessionId: string): Promise<Record<string, unknown>> {
    return this.#live(sessionId, false);
  }

  workerLive(sessionId: string): Promise<Record<string, unknown>> {
    return this.#live(sessionId, true);
  }

  async #live(
    sessionId: string,
    supervision: boolean,
    attachments = false,
  ): Promise<Record<string, unknown> & { promptAttachments?: AcpPromptAttachmentSupport }> {
    try {
      return await this.#withReadTarget(sessionId, true, async (target) => {
        const executable = this.host.sessions.antigravityControlExecutable();
        const cached = target.residentRead ?? this.#runners.get(sessionId);
        const unknown =
          cached?.runner.snapshot().status === "outcome-unknown" ||
          managedSessionHasUnknownCommands(this.host.dataDir, sessionId);
        const current = this.#readableRunner(cached, target);
        const snapshot = current?.snapshot() ?? {
          executionMode: "acp-managed",
          status: "idle",
          revision: this.#inactiveRevision(sessionId, cached),
          turnId: null,
          sendEnabled: true,
          stopEnabled: false,
          approvals: [],
          reason: null,
        };
        const promptAttachments =
          attachments && !unknown && snapshot.status === "idle" && snapshot.sendEnabled === true
            ? current
              ? current.client.compatibility?.promptAttachments
              : await this.#probeAttachments(executable)
            : undefined;
        return {
          ...snapshot,
          ...(promptAttachments && { promptAttachments }),
          ...(supervision && !unknown ? current?.workerObservation() : undefined),
          ...(unknown
            ? {
                status: "outcome-unknown",
                sendEnabled: false,
                stopEnabled: false,
                reason: "control-outcome-unconfirmed",
              }
            : {}),
          sessionId,
          runtimeBootId: this.host.runtimeBootId,
          // Restricted devices may control sessions in their workspaces only.
          workspaceId: target.workspaceId,
        };
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "open-in-original-client";
      this.#listRecovery.observe(sessionId, reason);
      return {
        sessionId,
        executionMode: "acp-managed",
        runtimeBootId: this.host.runtimeBootId,
        workspaceId: this.host.store.sessions.get(sessionId)?.workspace_id ?? null,
        status: "unsupported",
        revision: 0,
        turnId: null,
        sendEnabled: false,
        stopEnabled: false,
        approvals: [],
        reason,
      };
    }
  }

  #probeAttachments(executable: string): Promise<AcpPromptAttachmentSupport | undefined> {
    const cached = this.#attachmentProbe;
    if (cached?.executable === executable && Date.now() - cached.at < ATTACHMENT_PROBE_CACHE_MS)
      return cached.support;
    cached?.client?.shutdown();
    const support = this.#checkWritable(true)
      .then(() => prepareAntigravityLaunch(executable, this.host.launchRevision))
      .then(async (ticket) => {
        const probe = this.#attachmentProbe;
        if (probe?.support !== support) return undefined;
        const client = AntigravityAcp.spawn(
          ticket,
          antigravityAcpArgs(executable),
          canonicalize(this.host.dataDir),
          this.host.environment,
          { timeout: ATTACHMENT_PROBE_TIMEOUT_MS, version: "0.15.1" },
        );
        probe.client = client;
        try {
          const initialized = await initializeAcpProbe(client, ATTACHMENT_PROBE_TIMEOUT_MS);
          verifyAcpControlIdentity(initialized);
          return client.compatibility?.promptAttachments;
        } finally {
          client.shutdown();
        }
      })
      .catch(() => undefined);
    this.#attachmentProbe = { executable, at: Date.now(), support };
    return support;
  }

  async #checkWritable(fresh: boolean) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    const refusal = await this.host.sessions.antigravityWriter.refusal(fresh);
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (refusal) throw new Error(refusal);
  }

  #trajectoryVersion(nativeId: string, creating = false) {
    let version;
    try {
      version = this.#store.trajectoryVersion(nativeId);
    } catch {
      throw new AcpUndispatchedError("session-unavailable");
    }
    if (version.appIde !== null) throw new AcpUndispatchedError("session-read-only");
    if (version.cli === null && !creating) throw new AcpUndispatchedError("session-unavailable");
    return version;
  }

  async #promptAdmission(nativeId: string, creating = false) {
    await this.#checkWritable(true);
    const version = this.#trajectoryVersion(nativeId, creating);
    return {
      version,
      verify: () => {
        if (this.#trajectoryVersion(nativeId, creating).cli !== version.cli)
          throw new AcpUndispatchedError("session-open-elsewhere");
      },
    };
  }

  #rememberIdleVersion(record: AntigravityRunnerRecord) {
    try {
      const version = this.#trajectoryVersion(record.nativeId);
      const attachedDatabase = record.idleCliVersion.cliDatabaseIdentity;
      if (attachedDatabase !== null && attachedDatabase !== version.cliDatabaseIdentity)
        record.reloadBeforeNextTurn = true;
      else record.idleCliVersion = version;
    } catch {
      record.reloadBeforeNextTurn = true;
    }
  }

  async #observeDispatch(record: AntigravityRunnerRecord) {
    try {
      await this.#checkWritable(true);
      if (this.#store.trajectoryVersion(record.nativeId, false).appIde !== null)
        record.reloadBeforeNextTurn = true;
    } catch {
      // Input already went out. Keep its receipt and reload native history before another turn.
      record.reloadBeforeNextTurn = true;
    }
  }

  async #target(sessionId: string, allowActiveRunner = false, read = false): Promise<LookupTarget> {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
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
    const resident = this.#runners.get(sessionId);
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
    await this.#checkWritable(false);
    if (hint) this.#trajectoryVersion(hint);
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
    if (nativeId !== hint) this.#trajectoryVersion(nativeId);
    return { nativeId, workspaceId, workspace };
  }

  async #withReadTarget<T>(
    sessionId: string,
    allowActiveRunner: boolean,
    use: (target: LookupTarget) => T | Promise<T>,
  ): Promise<T> {
    let target = await this.#target(sessionId, allowActiveRunner, true);
    const resident = target.residentRead;
    if (resident) {
      const current = this.host.store.sessions.get(sessionId);
      if (
        this.#runners.get(sessionId) !== resident ||
        !this.#readableRunner(resident, target) ||
        !this.acpEnabled ||
        current?.workspace_id !== target.workspaceId ||
        current.availability !== "readable" ||
        (target.activeRead
          ? !resident.runner.running
          : resident.launchRevision !== this.host.launchRevision?.() ||
            this.host.store.sessions.nativeRefHint(sessionId) !== target.nativeId) ||
        !within(target.workspace, canonicalize(this.host.store.workspacePath(target.workspaceId)))
      )
        target = await this.#target(sessionId);
    }
    return use(target);
  }

  async workerRefusal(sessionId: string, snapshot?: Record<string, unknown>) {
    if (!this.acpEnabled) return ANTIGRAVITY_ACP_DISABLED;
    const refusal = await this.host.sessions.antigravityWriter.refusal();
    if (refusal || !this.acpEnabled) return refusal ?? ANTIGRAVITY_ACP_DISABLED;
    const live = snapshot ?? (await this.live(sessionId));
    if (["idle", "running", "waiting-approval"].includes(String(live.status))) return null;
    return typeof live.reason === "string" ? live.reason : "worker-not-controllable";
  }

  /** Read visible replies not yet persisted by ACP without starting a second transport. */
  async workerEvents(sessionId: string, limit: number): Promise<Record<string, unknown>[] | null> {
    try {
      return await this.#withReadTarget(sessionId, true, (target) => {
        const runner = this.#readableRunner(
          target.residentRead ?? this.#runners.get(sessionId),
          target,
        );
        const replies = runner?.recentWorkerReplies(limit);
        return replies?.length ? replies : null;
      });
    } catch {
      // An unavailable native projection can still have readable history.
      return null;
    }
  }

  #currentRunner(cached: AntigravityRunnerRecord | undefined, target: AntigravityTarget) {
    return cached?.runner.connected &&
      cached.runner.snapshot().status !== "failed" &&
      sameTarget(cached, target)
      ? cached.runner
      : undefined;
  }

  #readableRunner(cached: AntigravityRunnerRecord | undefined, target: AntigravityTarget) {
    return cached?.runner.client.transportOpen ? this.#currentRunner(cached, target) : undefined;
  }

  async #runner(
    sessionId: string,
    operation: AntigravityControl["operation"],
    attachment?: ControlAttachment,
    settingsReadTarget?: AntigravityTarget,
  ): Promise<AntigravityRunnerRecord> {
    const target =
      settingsReadTarget ??
      (await this.#target(sessionId, operation === "stop" || operation === "approve"));
    const { nativeId, workspaceId, workspace } = target;
    // A change of Project Agent tools takes effect by reconnecting between turns.
    const leadTools = this.leadCapable(sessionId)
      ? ((await this.#leadEndpoint?.(sessionId).catch(() => null)) ?? null)
      : null;
    const leadUrl = leadTools?.url ?? null;
    const cached = this.#runners.get(sessionId);
    const runner = settingsReadTarget
      ? this.#readableRunner(cached, target)
      : this.#currentRunner(cached, target);
    const current = runner?.snapshot();
    if (
      attachment &&
      (!sameTarget(attachment.target, target) ||
        (attachment.scopedSettings && runner
          ? !runner.acceptsSettingsRevision(attachment.expectedRevision)
          : (current?.revision ?? this.#inactiveRevision(sessionId, cached)) !==
            attachment.expectedRevision))
    )
      throw new Error("stale-or-disabled-control");
    if (cached && current) {
      const latest = current.sendEnabled
        ? this.#trajectoryVersion(nativeId)
        : cached.idleCliVersion;
      const sameDatabase = latest.cliDatabaseIdentity === cached.idleCliVersion.cliDatabaseIdentity;
      if (cached.idleCliVersion.cli !== latest.cli) cached.reloadBeforeNextTurn = true;
      // Ordinary WAL/DB updates need a history reload before a turn, not before settings.
      const reloadForTurn =
        operation !== "settings" && (cached.leadUrl !== leadUrl || cached.reloadBeforeNextTurn);
      if (current.status !== "idle" || (sameDatabase && !reloadForTurn)) return cached;
    }
    const pending = this.#runnerFlights.get(sessionId);
    if (pending) return pending;
    const initialRevision = this.#inactiveRevision(sessionId, cached);
    if (cached) {
      this.#retiredRevisions.set(sessionId, initialRevision - 1);
      this.#runners.delete(sessionId);
      cached.runner.close();
    }
    const flight = this.#connectRunner(
      sessionId,
      workspaceId,
      workspace,
      nativeId,
      initialRevision,
      leadTools,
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
  #inactiveRevision(sessionId: string, cached?: AntigravityRunnerRecord): number {
    const last = cached?.runner.snapshot().revision ?? this.#retiredRevisions.get(sessionId);
    return Number.isSafeInteger(last) ? Number(last) + 1 : this.#initialRevision;
  }
  async #connectRunner(
    sessionId: string,
    workspaceId: string,
    workspace: string,
    nativeId: string,
    initialRevision: number,
    leadTools: LeadToolRegistration | null,
  ): Promise<AntigravityRunnerRecord> {
    const { verify } = await this.#promptAdmission(nativeId);
    const launchRevision = this.host.launchRevision?.();
    let record: AntigravityRunnerRecord | undefined;
    const runner = await AntigravityManagedRunner.connect(
      this.host.sessions.antigravityControlExecutable(),
      workspace,
      nativeId,
      { ...process.env, ...this.host.environment },
      (type, payload, live) => {
        const current = { ...live, sessionId, runtimeBootId: this.host.runtimeBootId, workspaceId };
        const eventPayload = isObject(payload.live) ? { ...payload, live: current } : payload;
        this.host.publishConversationEvent?.(sessionId, type, eventPayload, current);
      },
      async () => {
        const replay = await this.host.sessions.antigravityReadHandoff(nativeId).catch((error) => {
          // If the App appeared mid-turn, the resident reply is still usable.
          if (error instanceof Error && error.message === "session-open-elsewhere") return;
          throw error;
        });
        if (!replay) return;
        const events = replay.messages;
        if (events.length > 100_000) throw new Error("Antigravity history recovery limit exceeded");
        let bytes = 0;
        const items = events.map((event) => {
          const item = {
            ...event,
            turn_id: event.turn_id ?? event.id,
            ephemeral: false,
          };
          bytes += Buffer.byteLength(JSON.stringify(item));
          return item;
        });
        if (bytes > 16 * 1024 * 1024)
          throw new Error("Antigravity history recovery limit exceeded");
        return items;
      },
      initialRevision,
      this.host.observeTurn(sessionId),
      {
        launchRevision: this.host.launchRevision,
        leadTools: leadTools ?? undefined,
        config: this.#savedSettings(nativeId),
        confirmSettings: true,
        onNativeMode: (mode) => this.#saveNativeMode(record, mode),
        onIdle: () => {
          if (record) this.#rememberIdleVersion(record);
        },
        beforeAttach: async () => {
          await this.#checkWritable(true);
          verify();
        },
        beforeConfigure: async () => {
          await this.#checkWritable(true);
          this.#trajectoryVersion(nativeId);
        },
      },
    );
    try {
      const latest = await this.host.sessions.resolve(sessionId);
      const latestRoot = canonicalize(this.host.store.workspacePath(workspaceId));
      if (
        latest.native.agent !== "antigravity" ||
        latest.native.sidechain ||
        latest.native.native_ref !== nativeId ||
        latest.summary.workspace_id !== workspaceId ||
        pathIdentity(canonicalize(latest.workspace)) !== pathIdentity(workspace) ||
        !within(canonicalize(latest.workspace), latestRoot)
      )
        throw new Error("session-unavailable");
      await this.#checkWritable(true);
      record = {
        runner,
        nativeId,
        workspaceId,
        workspace,
        leadUrl: leadTools?.url ?? null,
        idleCliVersion: this.#trajectoryVersion(nativeId),
        settingsScope: randomUUID(),
        launchRevision,
      };
      this.#saveSettings(nativeId, runner.confirmedSettings);
      this.#runners.set(sessionId, record);
      return record;
    } catch (error) {
      runner.close();
      throw error;
    }
  }

  async #prepareControl(request: AntigravityControl) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (request.effort === null || request.serviceTier === null)
      throw new Error("unsupported-setting-clear");
    if (!request.experimentalEnabled || request.runtimeBootId !== this.host.runtimeBootId)
      throw new Error("stale-or-disabled-control");
    if (managedSessionHasUnknownCommands(this.host.dataDir, request.sessionId))
      throw new Error("control-outcome-unconfirmed");
    const target = await this.#target(request.sessionId, true);
    this.host.sessions.antigravityControlExecutable();
    const cached = this.#runners.get(request.sessionId);
    const runner = this.#currentRunner(cached, target);
    const before = runner?.snapshot();
    const settings = request.operation === "settings";
    const scopedSettings = settings && request.expectedSettingsScope !== undefined;
    if (scopedSettings && (!runner || cached?.settingsScope !== request.expectedSettingsScope))
      throw new Error("stale-or-disabled-control");
    if (
      scopedSettings && runner
        ? !runner.acceptsSettingsRevision(request.expectedRevision)
        : (before?.revision ?? this.#inactiveRevision(request.sessionId, cached)) !==
          request.expectedRevision
    )
      throw new Error("stale-or-disabled-control");
    const writesIdleSession = request.operation === "send" || request.operation === "settings";
    if (!before) {
      if (!writesIdleSession) throw new Error("session-not-running");
      if (
        request.operation === "send" &&
        typeof request.text !== "string" &&
        !request.input?.length
      )
        throw new Error("missing-text");
    }
    const attachment: ControlAttachment = {
      target,
      expectedRevision: request.expectedRevision,
      scopedSettings,
    };
    const record = await this.#runner(request.sessionId, request.operation, attachment);
    const live = record.runner.snapshot();
    // Only the caller that opened this idle transport can adopt its startup revisions.
    const opened =
      writesIdleSession &&
      (!settings || !before) &&
      attachment.opened === record &&
      live.status === "idle";
    if (
      !sameTarget(target, record) ||
      this.#runners.get(request.sessionId) !== record ||
      (scopedSettings && request.expectedSettingsScope !== record.settingsScope) ||
      typeof live.revision !== "number" ||
      (!opened &&
        (scopedSettings
          ? !record.runner.acceptsSettingsRevision(request.expectedRevision)
          : request.expectedRevision !== live.revision))
    )
      throw new Error("stale-or-disabled-control");
    return { record, live, opened, revision: live.revision };
  }

  // Keep user controls on this path so a new attachment can distinguish another control's
  // revision from the revisions produced by startup alone.
  async #executeControl(
    request: AntigravityControl,
    fingerprint: string,
    beforeNativeDispatch: (() => void) | undefined,
    restrictNativePolicy: boolean,
  ) {
    const runtimeBootId = this.host.runtimeBootId;
    let prepared;
    try {
      prepared = await this.#prepareControl(request);
    } catch (error) {
      return {
        accepted: false,
        completed: false,
        sessionId: request.sessionId,
        controlOutcome: "not-dispatched",
        reason: error instanceof Error ? error.message : "control-preflight-rejected",
        requestId: request.requestId,
        runtimeBootId,
      };
    }
    const { record, live, opened, revision } = prepared;
    if (activityBlocks(live, request.operation))
      return this.host.compactingRejection(request, runtimeBootId);
    const claimed = claimManagedCommand(
      this.host.dataDir,
      request.requestId,
      request.sessionId,
      fingerprint,
      request.deviceId ?? null,
      {
        operation: request.operation,
        workspaceId: this.host.store.sessions.get(request.sessionId)?.workspace_id ?? null,
        runtimeBootId,
        expectedRevision: request.expectedRevision,
        turnId: request.turnId ?? null,
        nativeRequestId: request.approvalId ?? null,
        executionMode: "antigravity-acp-managed",
        ...(request.historyInputHash ? { historyInputHash: request.historyInputHash } : {}),
      },
    );
    if (claimed) return claimed;
    let finishReport!: (accepted: boolean) => void;
    const sendAccepted = new Promise<boolean>((resolve) => {
      finishReport = resolve;
    });
    let dispatched = false;
    let settingsReadbackFailed = false;
    const writeRevision = () => {
      const now = record.runner.snapshot();
      const settings = request.operation === "settings";
      if (
        this.#runners.get(request.sessionId) !== record ||
        !record.runner.connected ||
        typeof now.revision !== "number" ||
        (opened &&
          (record.controlStarted ||
            now.status !== "idle" ||
            (settings && !record.runner.acceptsSettingsRevision(revision)))) ||
        (settings &&
          !opened &&
          (request.expectedSettingsScope !== undefined
            ? !record.runner.acceptsSettingsRevision(request.expectedRevision)
            : request.expectedRevision !== now.revision))
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
      record.controlStarted = true;
      return opened || settings ? now.revision : revision;
    };
    const beforeDispatch = () => {
      assertActivityAllows(record.runner.snapshot(), request.operation);
      try {
        if (!this.acpEnabled) throw new Error("session-unavailable");
        if (this.#runners.get(request.sessionId) !== record)
          throw new Error("stale-or-disabled-control");
        if (request.operation === "send" || request.operation === "settings")
          this.#savedSettings(record.nativeId);
        beforeNativeDispatch?.();
      } catch (error) {
        throw new AcpUndispatchedError(
          error instanceof Error ? error.message : "control-preflight-rejected",
        );
      }
      record.controlStarted = true;
      if (!dispatched) dispatchManagedCommand(this.host.dataDir, request.requestId);
      dispatched = true;
    };
    try {
      if (request.operation === "send") {
        if (restrictNativePolicy) requireInteractiveMode(record.runner);
        const prompt = request.input?.length
          ? await acpPromptInput(
              this.host.dataDir,
              request.text,
              request.input,
              record.runner.client.compatibility?.promptAttachments,
              this.host.environment,
            )
          : request.text;
        if (prompt === undefined) throw new Error("missing-text");
        const { version, verify } = await this.#promptAdmission(record.nativeId);
        if (record.idleCliVersion.cli !== version.cli)
          throw new AcpUndispatchedError("session-open-elsewhere");
        await record.runner.send(
          prompt,
          writeRevision(),
          () => {
            verify();
            if (restrictNativePolicy) requireInteractiveMode(record.runner);
            beforeDispatch();
          },
          {
            requestId: request.requestId,
            accepted: sendAccepted,
            onNativeUserMessage: (id) =>
              anchorWorkerReportMessage(this.host.dataDir, request.sessionId, request.requestId, {
                type: "native-message",
                id,
              }),
          },
        );
        void this.#observeDispatch(record);
      } else if (request.operation === "stop") {
        if (typeof request.turnId !== "string") throw new Error("missing-turn");
        await record.runner.stop(request.turnId, request.expectedRevision, beforeDispatch);
      } else if (request.operation === "approve") {
        if (
          request.approvalId === undefined ||
          typeof request.turnId !== "string" ||
          typeof request.decision !== "string"
        )
          throw new Error("missing-approval-decision");
        await this.#checkWritable(true);
        await record.runner.approve(
          String(request.approvalId),
          request.turnId,
          request.decision,
          request.expectedRevision,
          beforeDispatch,
        );
      } else if (request.operation === "settings") {
        const { version, verify } = await this.#promptAdmission(record.nativeId);
        if (record.idleCliVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity)
          throw new AcpUndispatchedError("session-open-elsewhere");
        if (record.idleCliVersion.cli !== version.cli) record.reloadBeforeNextTurn = true;
        const revision = writeRevision();
        if (request.expectedSettingsScope !== undefined) {
          if (!this.acpEnabled) throw new AcpUndispatchedError(ANTIGRAVITY_ACP_DISABLED);
          validateAntigravitySettings(
            { ...request, expectedRevision: revision },
            this.#projectSettings(record.runner),
            () => {
              if (restrictNativePolicy)
                throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
            },
          );
        } else if (
          request.permissionMode &&
          !antigravityChoices(record.runner.configOptions).permissionModes.some(
            ({ id }) => id === request.permissionMode,
          )
        )
          throw new Error(REMOTE_ERROR_CODES.unsupportedPermissionMode);
        const changes = {
          ...(typeof request.model === "string" ? { model: request.model } : {}),
          ...(typeof request.effort === "string" ? { thought_level: request.effort } : {}),
          ...(typeof request.permissionMode === "string" ? { mode: request.permissionMode } : {}),
        };
        try {
          await record.runner.setOptions(
            changes,
            revision,
            (id, value) => {
              verify();
              const summary = this.host.store.sessions.get(request.sessionId);
              const nativeRef = this.host.store.sessions.nativeRefHint(request.sessionId);
              if (
                summary?.workspace_id !== record.workspaceId ||
                (nativeRef && nativeRef !== record.nativeId)
              )
                throw new AcpUndispatchedError("stale-or-disabled-control");
              if (
                id === "mode" &&
                restrictNativePolicy &&
                antigravityPermissionRequiresFullAccess(value)
              )
                throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
              if (
                request.expectedSettingsScope !== undefined &&
                !antigravityOptionChoices(record.runner.configOptions, id).some(
                  (option) => option.id === value,
                )
              )
                throw new AcpUndispatchedError(
                  id === "mode"
                    ? REMOTE_ERROR_CODES.unsupportedPermissionMode
                    : id === "model"
                      ? REMOTE_ERROR_CODES.unsupportedModel
                      : REMOTE_ERROR_CODES.unsupportedEffort,
                );
              beforeDispatch();
            },
            opened || request.expectedSettingsScope !== undefined,
          );
        } catch (error) {
          if (dispatched && error instanceof AcpUndispatchedError) {
            settingsReadbackFailed = true;
            record.runner.close();
          }
          throw error;
        }
        this.#saveSettings(record.nativeId, record.runner.confirmedSettings);
        this.#rememberIdleVersion(record);
      } else {
        throw new Error("control-unavailable");
      }
      const result = {
        accepted: true,
        // Antigravity confirms a setting when it is set; the next turn runs with it.
        completed: request.operation === "settings",
        ...(request.operation === "settings" ? { appliesTo: "next-turn" } : {}),
        sessionId: request.sessionId,
        requestId: request.requestId,
        runtimeBootId,
      };
      finishManagedCommand(this.host.dataDir, request.requestId, result);
      finishReport(true);
      return result;
    } catch (error) {
      finishReport(false);
      const outcomeUnknown =
        dispatched ||
        (!(error instanceof AcpUndispatchedError) &&
          record.runner.snapshot().status === "outcome-unknown");
      const result = {
        accepted: false,
        completed: false,
        sessionId: request.sessionId,
        controlOutcome: outcomeUnknown ? "unknown" : "not-dispatched",
        reason: error instanceof Error ? error.message : "control-preflight-rejected",
        requestId: request.requestId,
        runtimeBootId,
      };
      // A failed readback can follow native writes. Keep that receipt unknown, but the
      // next operation must reconnect and restore the last verified settings before it writes.
      if (!outcomeUnknown || settingsReadbackFailed)
        finishManagedCommand(this.host.dataDir, request.requestId, result);
      return result;
    }
  }

  /**
   * An Antigravity row of the catalog while AgentKib holds the session's ACP runner, as for
   * Devin: its turns run in the `antigravity` process AgentKib started, which quitting ends. A
   * turn waiting for a permission waits for the person, as a Codex approval does.
   */
  continuation<T extends { id: string }>(session: T): T {
    const live = this.#runners.get(session.id)?.runner.snapshot();
    if (!live) return session;
    const status =
      live.status === "running"
        ? "running"
        : live.status === "waiting-approval"
          ? "awaiting-approval"
          : live.status === "outcome-unknown"
            ? "outcome-unknown"
            : "idle";
    return {
      ...session,
      continuation: {
        status,
        executionLocation: "agentkib",
        ownershipReason: null,
        reason:
          status === "outcome-unknown"
            ? "control-outcome-unconfirmed"
            : typeof live.reason === "string"
              ? live.reason
              : null,
      },
    };
  }
}
