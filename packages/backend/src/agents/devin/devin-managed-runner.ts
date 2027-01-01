import type { DelegatedAcpRestart } from "../../managed/effect-handoff";
import { combineEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import { scheduledControlAuthority } from "../../sessions/control-claim-observation";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { SessionPlanProgress } from "@agentkib/runtime-protocol";
import { acpObject } from "../../acp-json";
import { isAcpPromptStopReason } from "../acp/prompt-result";
import { acpPlanUpdate } from "../../acp-plan-progress";
import {
  observeAcpWorkerTaskStart,
  trackAcpWorkerReportPrompt,
} from "../../acp-worker-report-prompt";
import {
  type AcpPromptAttachmentSupport,
  type AcpPromptBlock,
  type QueuedAcpDispatch,
} from "../../acp-prompt-attachments";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import { sanitizeHandoffExport } from "../../session-handoff";
import { reportSessionLockEvidence } from "../../session-lock-evidence";
import {
  AcpUndispatchedError,
  AntigravityAcp,
  MAX_ACP_PROMPT_BYTES,
  initializeAcpProbe,
  type AcpId,
  type AcpMcpServer,
  type AcpPermission,
} from "../antigravity/antigravity-acp";
import { unambiguousAcpPermissionOption } from "../acp/permission-request";
import { devinUsageLimitHit, type UsageLimitHit, type UsageLimitView } from "../../usage-limit";
import { anchorWorkerReportMessage } from "../../worker-report-ledger";
import { selectWorkerTurnReply } from "../../worker-turn-reply";
import {
  devinWriterPid,
  registerDevinAcpProcess,
  shutdownDevinAcp,
  type DevinProcess,
} from "./devin-acp-processes";
import { devinPermissionEvidence } from "./devin-permission";
import { DevinRoleLogin } from "./devin-role-login";
import { DEVIN_NATIVE_ID, devinSessionLock } from "./devin-session-lock";
import type { DevinWorkspaceTrust } from "./devin-workspace-trust";

import { devinConfigOptions, type DevinConfig, type DevinOptionId } from "./devin-config-evidence";
import {
  DEVIN_MODEL_EFFORTS,
  DEVIN_MODEL_SPEEDS,
  emptyDevinModelCatalog,
  parseDevinModelCatalog,
  type DevinModelCatalog,
  type DevinModelEffort,
  type DevinModelSpeed,
} from "./devin-model-catalog";
import {
  devinModelEntry,
  devinModelAdjustment,
  devinModelControlPlan,
  devinModelControls,
  type DevinModelControls,
} from "./devin-model-selection";

export {
  DEVIN_MODEL_EFFORTS,
  DEVIN_MODEL_SPEEDS,
  devinModelVariant,
  emptyDevinModelCatalog,
  resolveDevinModel,
  type DevinModelCatalog,
  type DevinModelEffort,
  type DevinModelSpeed,
  type DevinModelVariant,
} from "./devin-model-catalog";

export { devinChildEnvironment } from "./devin-role-login";

export async function withDevinAcpProbe<T>(
  ticket: Parameters<typeof AntigravityAcp.spawn>[0],
  args: string[],
  workspace: string,
  environment: NodeJS.ProcessEnv,
  timeout: number,
  run: (client: AntigravityAcp, writer: DevinProcess | undefined) => Promise<T>,
): Promise<T> {
  let writer: DevinProcess | undefined;
  const client = AntigravityAcp.spawn(ticket, args, workspace, environment, {
    timeout,
    onSpawn: (acp, child) => {
      writer = registerDevinAcpProcess(acp, child);
    },
  });
  try {
    await initializeAcpProbe(client, timeout);
    return await run(client, writer);
  } finally {
    await shutdownDevinAcp(client);
  }
}

export function devinWorkerPromptObserver(
  host: {
    dataDir: string;
    taskStarted?(
      sessionId: string,
      requestId: string,
      turnId?: string,
      continuation?: boolean,
    ): void;
  },
  { sessionId, requestId }: { sessionId: string; requestId: string },
  continuation?: boolean,
) {
  return {
    onNativeUserMessage: (messageId: string) =>
      anchorWorkerReportMessage(host.dataDir, sessionId, requestId, {
        type: "native-message",
        // Same identity as the native history projection of chat_message.message_id.
        id: `devin-${messageId}`,
      }),
    onTaskStarted: (turnId: string) =>
      host.taskStarted?.(sessionId, requestId, turnId, ...(continuation ? [true] : [])),
  };
}

/**
 * AgentKib runs each Devin turn through Devin CLI's ACP server (`devin acp`), which uses the
 * login `devin auth login` stored; AgentKib never reads it. Older CLIs (3000.12) refused that
 * login in ACP mode and wanted the host's API key; they are told to update. The value stays
 * `devin-print` because clients and stored receipts already name "AgentKib runs this Devin
 * session" with it.
 */
export const DEVIN_EXECUTION_MODE = "devin-print";
/** Devin's own permission modes, applied to a whole turn. */
export const DEVIN_PERMISSION_MODES = ["auto", "accept-edits", "smart", "dangerous"] as const;
export type DevinPermissionMode = (typeof DEVIN_PERMISSION_MODES)[number];
export const DEVIN_MAX_PROMPT_BYTES = MAX_ACP_PROMPT_BYTES;

const POLL_MS = 1_000;
/** After `session/cancel`, the ACP process is ended if the turn has not ended by then. */
const STOP_KILL_MS = 5_000;
/** Each ACP setup step (initialize, load or new session, an option) must answer by then. */
const ACP_STEP_MS = 60_000;
const ACP_PROMPT_PROBE_MS = 3_000;
const ACP_PROMPT_CAPABILITIES_MS = 60_000;
const ACP_EVENT_MS = 1_000;
/** How AgentKib's permission modes map onto Devin's ACP session modes. */
const DEVIN_ACP_MODES: Record<DevinPermissionMode, string> = {
  auto: "ask",
  "accept-edits": "accept-edits",
  smart: "smart",
  dangerous: "bypass",
};

export interface DevinTurnSettings {
  model?: string;
  effort?: DevinModelEffort | null;
  serviceTier?: DevinModelSpeed | null;
  permissionMode?: DevinPermissionMode;
}

/** How a turn of a session Devin stored ended, told before the runner shows itself idle. */
export interface DevinTurnEnd {
  nativeId: string;
  /** AgentKib's ID of the turn, as the live state named it. */
  turnId: string;
  startedAt: string;
  endedAt: string;
  /** Answered, failed (also on a usage limit), or stopped by the person. */
  outcome: "completed" | "failed" | "cancelled";
  /** The turn's prompt and answer in the session's history, when Devin stored them. */
  historyTurnId: string | null;
  answerItemId: string | null;
  /** Only when the observed prompt or answer can be tied to this run. */
  observedHistoryTurnId?: string;
  observedAnswerItemId?: string;
  observedReplyText?: string;
  usageLimit: UsageLimitHit | null;
}

export interface DevinRunnerHost {
  launchRevision?(): number | undefined;
  readiness?: DevinRoleLogin;
  trust?: DevinWorkspaceTrust;
  executable(): string | null;
  environment: NodeJS.ProcessEnv;
  /** Associates old CLI model variants with families for ACP settings selection. */
  modelCatalog?(): Promise<DevinModelCatalog>;
  /** The newest page of a session's history, as the session readers build it. */
  latestItems(nativeId: string): Promise<Array<Record<string, unknown>>>;
  /** Devin sessions in the runner's workspace, with when each was created (ms). */
  listSessions(): Promise<Array<{ nativeId: string; createdAt: number }>>;
  /** The text of a session's first user message, to tell sessions started together apart. */
  firstUserText(nativeId: string): Promise<string | null>;
  turnEnded?(end: DevinTurnEnd): void;
  /** A turn began waiting for the person to answer a permission request. */
  waiting?(turnId: string): void;
  /**
   * This session's Project Agent worker tools. Read for every turn so it sees changes to the
   * lead's delegation.
   */
  leadTools?(): Promise<LeadToolRegistration | null>;
  /** A `state` event's payload is the live state itself; a `snapshot` carries it as `live`. */
  publish(
    type: "state" | "snapshot",
    payload: Record<string, unknown>,
    live: Record<string, unknown>,
  ): void;
}

/** Maps what Devin said about a failed turn to a reason the UI explains; it is not kept. */
export function devinRunFailure(output: string, code: number | null): string {
  if (/not logged in|devin auth login/i.test(output)) return "devin-login-required";
  if (/workspace[- ]trust|not trusted|untrusted/i.test(output)) return "devin-workspace-untrusted";
  if (/session[^\n]{0,40}(locked|in use|already (open|running))/i.test(output))
    return "session-open-elsewhere";
  return code === null ? "devin-run-stopped" : "devin-run-failed";
}

/** Query the CLI catalog. An unavailable catalog leaves Devin's default model in effect. */
export function devinModelCatalog(
  executable: string,
  environment: NodeJS.ProcessEnv,
): Promise<DevinModelCatalog & { unavailable?: true }> {
  return new Promise((resolve) =>
    execFile(
      executable,
      ["models", "list", "--format", "json"],
      { env: environment, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (!error) {
          try {
            const catalog = parseDevinModelCatalog(JSON.parse(String(stdout)));
            if (catalog) return resolve(catalog);
          } catch {
            // An incomplete or invalid listing can be retried like a failed command.
          }
        }
        resolve({ ...emptyDevinModelCatalog(), incomplete: true, unavailable: true });
      },
    ),
  );
}
export function devinItemInTurn(timestamp: unknown, startedAt: number, endedAt: number) {
  const time = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return time >= startedAt && time <= endedAt;
}

type DevinApproval = {
  id: AcpId;
  requestId: string;
  turnId: string;
  method: "session/request_permission";
  presentation: "tool" | "mcp";
  toolCall: Record<string, unknown>;
  agentDescription?: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  availableDecisions: string[];
  supported: true;
};

type DevinAcpOutcome = { stopReason: string } | { error: string; code?: AcpId };

/** Reasons AgentKib names itself; anything else is what Devin said, mapped below. */
const OWN_REASONS = new Set([
  "create-permission-unconfirmed",
  "stale-or-disabled-control",
  "session-runner-unavailable",
  "devin-session-not-found",
  "devin-acp-timeout",
  "devin-run-stopped",
  "unsupported-model",
  "unsupported-effort",
  "unsupported-service-tier",
  "unsupported_permission_mode",
]);

/** Why a turn could not run or failed, in the reason codes clients explain. */
export function devinAcpFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (OWN_REASONS.has(message)) return message;
  // 3000.12 and older refuse the CLI's own login in ACP mode.
  if (/host has not authenticated|host-provided credentials/i.test(message))
    return "devin-cli-update-required";
  return devinRunFailure(message, 1);
}

const devinSettingRefusal: Record<DevinOptionId, string> = {
  model: "unsupported-model",
  thought_level: "unsupported-effort",
  speed: "unsupported-service-tier",
  mode: "unsupported_permission_mode",
};
type AppliedDevinSettings = {
  settings: DevinTurnSettings;
  controls: DevinModelControls | undefined;
};

function confirmedSettings(config: DevinConfig): DevinTurnSettings {
  const model = config.model?.current;
  const effort = DEVIN_MODEL_EFFORTS.find((value) => value === config.thought_level?.current);
  const speed = config.speed?.current;
  const serviceTier = speed === "standard" ? null : DEVIN_MODEL_SPEEDS.find((id) => id === speed);
  const permissionMode = DEVIN_PERMISSION_MODES.find(
    (id) => DEVIN_ACP_MODES[id] === config.mode?.current,
  );
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

/**
 * One Devin session run by AgentKib. A turn is one `devin acp` process: AgentKib loads the
 * session (or starts it with the first message), sets the model and permission mode the turn
 * runs with, sends the prompt and passes Devin's permission requests to the person; the process
 * ends with the turn, so that Devin Desktop or a terminal can open the session in between.
 * Progress is read back from Devin's session store while the turn runs.
 */
export class DevinManagedRunner {
  #nativeId: string | null;
  #status: "idle" | "running" | "stopping" | "failed" = "idle";
  #trustResult?: (success: boolean) => Promise<void>;
  #readiness: DevinRoleLogin;
  #revision = 0;
  #turnId: string | null = null;
  #completedTurnId: string | null = null;
  #planProgress: SessionPlanProgress | null = null;
  #reason: string | null = null;
  /** The usage limit the last turn met, until the next turn starts. */
  #usageLimit: UsageLimitView | null = null;
  #acp: AntigravityAcp | null = null;
  #acpLaunchRevision?: number;
  #acpSession: string | null = null;
  #promptAttachments?: { support: AcpPromptAttachmentSupport | undefined; expiresAt: number };
  #promptProbe?: {
    client: AntigravityAcp;
    result: Promise<AcpPromptAttachmentSupport | undefined>;
  };
  #approvals = new Map<string, DevinApproval>();
  #runningSettings: DevinTurnSettings | undefined;
  #lastSettings: DevinTurnSettings | undefined;
  #modelControls: DevinModelControls | undefined;
  #modelEvidence?: { nativeId: string; config?: DevinConfig; current: () => void };
  #timer: NodeJS.Timeout | undefined;
  #published = "";
  /** The history items last read, which tell the turn's answer once it ends. */
  #items: Array<Record<string, unknown>> = [];
  #closed = false;
  #found: Array<(nativeId: string) => void> = [];
  #ended: Array<(reason: string) => void> = [];

  constructor(
    readonly workspace: string,
    nativeId: string | null,
    readonly host: DevinRunnerHost,
  ) {
    this.#readiness = host.readiness ?? new DevinRoleLogin();
    this.#nativeId = nativeId;
  }

  get nativeId() {
    return this.#nativeId;
  }

  get canStageSettings() {
    return !this.#closed && this.#nativeId !== null;
  }

  get runningSettings(): Readonly<DevinTurnSettings> | undefined {
    return this.#runningSettings;
  }

  get lastSettings(): Readonly<DevinTurnSettings> | undefined {
    return this.#lastSettings;
  }

  get modelControls(): Readonly<DevinModelControls> | undefined {
    return this.#modelControls;
  }

  get modelEvidence(): DevinConfig | undefined {
    const evidence = this.#modelEvidence;
    if (this.#closed || !evidence || evidence.nativeId !== this.#nativeId) return;
    try {
      evidence.current();
      return evidence.config;
    } catch {
      return;
    }
  }

  #currentPromptProbe(): Promise<AcpPromptAttachmentSupport | undefined> | undefined {
    return this.#promptProbe?.result;
  }

  async promptAttachmentSupport(turnId: unknown): Promise<AcpPromptAttachmentSupport | undefined> {
    if (this.#closed || turnId !== this.#turnId) return undefined;
    // Drafts during a turn use only that turn's open connection, never a separate probe.
    if (this.#acp)
      return this.#status === "running" &&
        this.#acp.transportOpen &&
        this.#acpLaunchRevision === this.host.launchRevision?.()
        ? this.#acp.promptAttachmentSupport
        : undefined;
    // Devin does not run an idle ACP process. Probe initialize without opening a native session.
    const previous = this.#promptAttachments;
    if (previous && Date.now() < previous.expiresAt) return previous.support;
    if (this.#promptProbe) return this.#promptProbe.result;
    const ready = await this.#readiness.readiness(
      this.host.executable(),
      this.host.environment,
      this.host.launchRevision,
    );
    if (ready.reason || this.#closed || turnId !== this.#turnId) return undefined;
    const pending = this.#currentPromptProbe();
    if (pending) return pending;

    let client: AntigravityAcp;
    try {
      client = AntigravityAcp.spawn(
        ready.launch.binding.ticket(),
        ready.launch.args,
        this.workspace,
        this.host.environment,
        {
          timeout: ACP_PROMPT_PROBE_MS,
          onSpawn: registerDevinAcpProcess,
        },
      );
    } catch {
      return undefined;
    }
    const result = initializeAcpProbe(client, ACP_PROMPT_PROBE_MS)
      .then(
        () => client.compatibility?.promptAttachments,
        () => undefined,
      )
      .then((support) => {
        if (this.#closed) return undefined;
        // A turn may have negotiated fresher capabilities while the probe was running.
        if (this.#promptAttachments === previous)
          this.#rememberPromptAttachments(support, client.compatibility !== null);
        return this.#promptAttachments?.support;
      })
      .finally(() => {
        client.shutdown();
        this.#promptProbe = undefined;
      });
    this.#promptProbe = { client, result };
    return result;
  }

  #rememberPromptAttachments(
    support: AcpPromptAttachmentSupport | undefined,
    initialized = true,
  ): void {
    this.#promptAttachments = {
      support,
      expiresAt: Date.now() + (initialized ? ACP_PROMPT_CAPABILITIES_MS : ACP_PROMPT_PROBE_MS),
    };
  }

  get policyActiveTurn(): string | null {
    return this.#turnId;
  }

  get running(): boolean {
    return !this.#closed && this.#status === "running" && this.#approvals.size === 0;
  }

  get hasWriter(): boolean {
    return this.#acp !== null;
  }
  get writerPid(): number | undefined {
    return devinWriterPid(this.#acp);
  }

  snapshot(): Record<string, unknown> {
    const running = this.#status === "running" || this.#status === "stopping";
    const waiting = this.#status === "running" && this.#approvals.size > 0;
    return {
      executionMode: DEVIN_EXECUTION_MODE,
      status: this.#status === "failed" ? "idle" : waiting ? "waiting-approval" : this.#status,
      revision: this.#revision,
      turnId: this.#turnId,
      completedTurnId: this.#completedTurnId,
      planProgress: this.#planProgress,
      sendEnabled: !running && !this.#closed,
      stopEnabled: this.#status === "running",
      cancelling: this.#status === "stopping",
      approvals: [...this.#approvals.values()].map(({ id: _id, ...approval }) => approval),
      questions: [],
      reason: this.#reason,
      usageLimit: this.#usageLimit,
      usage: { available: false },
    };
  }

  /** Resolves with the new session's ID once Devin has created it, for a runner without one. */
  session(): Promise<string> {
    if (this.#nativeId) return Promise.resolve(this.#nativeId);
    return new Promise((resolve, reject) => {
      this.#found.push(resolve);
      this.#ended.push((reason) => reject(new Error(reason)));
    });
  }

  async send(
    text: string,
    expectedRevision: number,
    beforeDispatch: () => void,
    settings: DevinTurnSettings = {},
    prepareInput?: (support: AcpPromptAttachmentSupport | undefined) => Promise<AcpPromptBlock[]>,
    options: {
      confirmPermission?: boolean;
      requestId?: string;
      queued?: QueuedAcpDispatch;
      source?: EffectSourceCheck;
      onNativeUserMessage?: (id: string) => boolean;
      onTaskStarted?: (turnId: string) => void;
    } = {},
  ): Promise<void> {
    if (this.#closed) throw new Error("session-runner-unavailable");
    if (expectedRevision !== this.#revision) throw new Error("stale-or-disabled-control");
    if (this.#status === "running" || this.#status === "stopping") throw new Error("session-busy");
    if ((!text.trim() && !prepareInput) || Buffer.byteLength(text, "utf8") > DEVIN_MAX_PROMPT_BYTES)
      throw new Error("invalid-text");
    if (this.#nativeId) {
      const lock = await devinSessionLock(
        this.host.environment,
        this.#nativeId,
        undefined,
        "pre-send",
      );
      if (lock === "external") throw new Error("session-open-elsewhere");
      if (lock === "unverified") throw new Error("session-unavailable");
    }
    const ready = await this.#readiness.readiness(
      this.host.executable(),
      this.host.environment,
      this.host.launchRevision,
      true,
    );
    if (ready.reason) throw new Error(ready.reason);
    const { binding, args } = ready.launch;
    const launchRevision = this.host.launchRevision?.();
    const trustResult = await this.host.trust?.observe(
      this.workspace,
      binding.identity,
      this.host.environment,
    );
    const lead = await this.host.leadTools?.().catch(() => null);
    const mcpServers: AcpMcpServer[] = [];
    if (lead) mcpServers.push({ type: "http", name: lead.serverName, url: lead.url, headers: [] });
    const authorize = options.requestId ? scheduledControlAuthority(options.requestId) : undefined;
    authorize?.();
    let acp: AntigravityAcp;
    try {
      acp = AntigravityAcp.spawn(binding.ticket(), args, this.workspace, this.host.environment, {
        timeout: ACP_STEP_MS,
        allowLargeReplayImages: true,
        isolateReplayUpdates: true,
        onSpawn: registerDevinAcpProcess,
      });
    } catch {
      throw new Error("devin-cli-unavailable");
    }
    let session: string;
    const turnId = randomUUID();
    let promptId: AcpId;
    let applied: AppliedDevinSettings;
    let startedAt = 0;
    let inputRejected = false;
    try {
      await this.#step(acp, acp.initialize(authorize));
      const support = acp.compatibility?.promptAttachments;
      this.#rememberPromptAttachments(support);
      // Direct sends retain their pre-load rejection. A queued file may change during load.
      const prepare = () =>
        prepareInput?.(support).catch((error: unknown) => {
          inputRejected = true;
          throw error;
        }) ?? text;
      const input = !prepareInput ? text : options.queued && support ? undefined : await prepare();
      const attached = this.#nativeId
        ? await this.#step(
            acp,
            acp.loadSession(this.#nativeId, this.workspace, mcpServers, authorize),
          )
        : await this.#step(acp, acp.newSession(this.workspace, mcpServers, authorize));
      session = this.#nativeId ?? String(attached.sessionId ?? "");
      if (!DEVIN_NATIVE_ID.test(session)) throw new Error("devin-session-not-found");
      applied = await this.#applySettings(
        acp,
        session,
        attached,
        settings,
        (config) => {
          this.#modelEvidence = { nativeId: session, config, current: binding.assertCurrent };
        },
        options.confirmPermission,
        authorize,
      );
      const prompt = input ?? (await prepare());
      if (this.#closed || expectedRevision !== this.#revision)
        throw new Error("stale-or-disabled-control");
      promptId = await acp.prompt(
        session,
        prompt,
        () => {
          binding.assertCurrent();
          try {
            beforeDispatch();
            options.queued?.started(turnId);
          } catch (error) {
            // Preserve the host's refusal before ACP writes the prompt.
            if (error instanceof AcpUndispatchedError) throw error;
            throw new AcpUndispatchedError(
              error instanceof Error ? error.message : "control-preflight-rejected",
            );
          }
          startedAt = Date.now();
        },
        options.source,
      );
    } catch (error) {
      await shutdownDevinAcp(acp);
      // Once the prompt went out, what happened to it is not known.
      if (startedAt || inputRejected || error instanceof AcpUndispatchedError) throw error;
      const reason = devinAcpFailure(error);
      if (reason === "session-open-elsewhere") reportSessionLockEvidence({ stage: "native" });
      if (reason === "devin-workspace-untrusted") await trustResult?.(false);
      throw new Error(reason, { cause: error });
    }
    this.#acp = acp;
    this.#acpLaunchRevision = launchRevision;
    this.#trustResult = trustResult;
    this.#acpSession = session;
    if (!this.#nativeId) {
      this.#nativeId = session;
      for (const found of this.#found.splice(0)) found(session);
      this.#ended = [];
    }
    this.#runningSettings = applied.settings;
    this.#lastSettings = applied.settings;
    this.#modelControls = applied.controls;
    this.#status = "running";
    this.#reason = null;
    this.#usageLimit = null;
    this.#approvals.clear();
    this.#turnId = turnId;
    this.#planProgress = null;
    this.#revision++;
    this.#publishState();
    const previousItems = this.#items;
    const reportPrompt =
      options.onNativeUserMessage && !prepareInput
        ? {
            matcher: trackAcpWorkerReportPrompt(text, (id) =>
              previousItems.some((item) => item.id === `devin-${id}`),
            ),
            anchor: options.onNativeUserMessage,
          }
        : undefined;
    this.#timer = setInterval(() => void this.#publishItems().catch(() => undefined), POLL_MS);
    void this.#consume(
      acp,
      promptId,
      startedAt,
      lead ?? null,
      reportPrompt,
      observeAcpWorkerTaskStart(() => options.onTaskStarted?.(turnId)),
      options.queued && (() => options.queued?.ended(turnId)),
    );
  }

  async stop(
    turnId: string,
    expectedRevision: number,
    beforeDispatch: () => void,
    source?: EffectSourceCheck,
  ) {
    const acp = this.#acp;
    const session = this.#acpSession;
    const originalTurn = () => {
      if (expectedRevision !== this.#revision) throw new Error("stale-or-disabled-control");
      if (this.#status !== "running" || this.#acp !== acp || this.#turnId !== turnId)
        throw new Error("session-not-running");
    };
    originalTurn();
    if (!acp || !session) throw new Error("session-not-running");
    const markStopping = () => {
      this.#status = "stopping";
      this.#approvals.clear();
      this.#revision++;
      this.#publishState();
    };
    const armStopDeadline = () => {
      setTimeout(() => this.#acp === acp && acp.shutdown(), STOP_KILL_MS).unref();
    };
    if (!source) {
      beforeDispatch();
      markStopping();
      void acp.cancel(session).catch(() => acp.shutdown());
      armStopDeadline();
      return;
    }
    let entered = false;
    try {
      await acp.cancel(session, beforeDispatch, {
        source: combineEffectSources(source, originalTurn),
        entered: () => {
          entered = true;
          armStopDeadline();
          markStopping();
        },
      });
    } catch (error) {
      if (entered) void acp.shutdown();
      throw error;
    }
  }

  async restartForWorker(
    turnId: string,
    revision: number,
    beforeDispatch: () => void,
    grant: DelegatedAcpRestart,
  ) {
    const acp = this.#acp;
    const session = this.#acpSession;
    if (!acp || !session) throw new Error("session-not-running");
    const originalTurn = () => {
      if (revision !== this.#revision) throw new Error("stale-or-disabled-control");
      if (
        this.#acp !== acp ||
        this.#acpSession !== session ||
        this.#status !== "running" ||
        this.#turnId !== turnId
      )
        throw new Error("session-not-running");
    };
    originalTurn();
    let entered = false;
    try {
      await acp.cancelForRestart(session, grant, beforeDispatch, originalTurn, () => {
        entered = true;
        setTimeout(() => this.#acp === acp && acp.shutdown(), STOP_KILL_MS).unref();
        this.#status = "stopping";
        this.#approvals.clear();
        this.#revision++;
        this.#publishState();
      });
    } catch (error) {
      if (entered) void acp.shutdown();
      throw error;
    }
  }

  /** Answers a permission request Devin made in this turn with one of the offered options. */
  async approve(
    requestId: string,
    turnId: string,
    optionId: string,
    expectedRevision: number,
    beforeDispatch?: () => void,
    source?: EffectSourceCheck,
  ) {
    if (expectedRevision !== this.#revision) throw new Error("stale-or-disabled-control");
    const approval = this.#approvals.get(requestId);
    const acp = this.#acp;
    if (!approval || !acp || approval.turnId !== turnId || turnId !== this.#turnId)
      throw new Error("approval-unavailable");
    if (!approval.availableDecisions.includes(optionId))
      throw new Error("approval-option-unavailable");
    const originalApproval = () => {
      if (
        this.#acp !== acp ||
        this.#turnId !== turnId ||
        this.#revision !== expectedRevision ||
        this.#approvals.get(requestId) !== approval
      )
        throw new AcpUndispatchedError("approval-not-waiting");
    };
    await acp.respondPermission(
      approval.id,
      optionId,
      beforeDispatch,
      this.#acpSession ?? undefined,
      undefined,
      source && combineEffectSources(source, originalApproval),
    );
    this.#approvals.delete(requestId);
    this.#revision++;
    this.#publishState();
  }

  /**
   * Shows `view` as the usage limit the last turn met, as the host holds it. The revision stays:
   * what the notice says is not something a control was decided on.
   */
  showUsageLimit(view: UsageLimitView | null): boolean {
    if (this.#status === "running" || this.#status === "stopping") return false;
    if (JSON.stringify(view) === JSON.stringify(this.#usageLimit)) return false;
    this.#usageLimit = view ? { ...view } : null;
    this.#publishState();
    return true;
  }

  /** Marks a change to what the next turn runs with, so that a stale control is refused. */
  bump() {
    this.#lastSettings = undefined;
    this.#revision++;
    this.#publishState();
  }

  close() {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#acp?.shutdown();
    this.#promptProbe?.client.shutdown();
  }

  async #applySettings(
    acp: AntigravityAcp,
    session: string,
    attached: Record<string, unknown>,
    settings: DevinTurnSettings,
    observe: (config: DevinConfig | undefined) => void,
    confirmPermission = false,
    authorize?: () => void,
  ): Promise<AppliedDevinSettings> {
    const initial = devinConfigOptions(attached);
    observe(initial);
    let config = initial ?? {};
    // An option change can reset other settings. Only the latest native readback confirms mode.
    let confirmedMode = config.mode?.current;
    let catalog = emptyDevinModelCatalog();
    const selected = new Map<DevinOptionId, string>();
    if (config.model?.current) selected.set("model", config.model.current);
    const set = async (id: DevinOptionId, value: string) => {
      const verify = id === "mode" && confirmPermission;
      const changesModel = id === "model" && config.model?.current !== value;
      selected.set(id, value);
      if ((verify ? confirmedMode : config[id]?.current) === value) return;
      let result: Record<string, unknown>;
      try {
        result = await this.#step(acp, acp.setConfigOption(session, id, value, authorize));
      } catch (error) {
        if (verify) throw new Error("create-permission-unconfirmed", { cause: error });
        throw error;
      }
      const updated = devinConfigOptions(result);
      observe(updated);
      confirmedMode = updated?.mode?.current;
      if (verify && confirmedMode !== value) throw new Error("create-permission-unconfirmed");
      // An acknowledgement without a declaration does not carry controls from the old model.
      config = updated ?? (changesModel ? {} : config);
      const confirmed = updated?.[id];
      // Once native readback contradicts an established target, no later setup command
      // may run or clear the contradiction.
      for (const [field, desired] of selected) {
        const actual = updated?.[field]?.current;
        if (actual !== undefined && actual !== desired) throw new Error(devinSettingRefusal[field]);
      }
      // Some acknowledgements do not repeat options. Keep the acknowledged value in that case.
      if (!confirmed?.current)
        config = {
          ...config,
          [id]: { choices: new Set(), completeness: "missing", ...config[id], current: value },
        };
    };
    if (settings.model || settings.effort || settings.serviceTier !== undefined) {
      catalog = (await this.host.modelCatalog?.()) ?? catalog;
      // Compatibility: Devin ACP can advertise standard and priority models without a default.
      const entry = devinModelEntry(config, catalog, settings);
      if (!entry) throw new Error("unsupported-model");
      if (entry.base) await set("model", entry.base);
      // Changing models can replace the independent controls. Plan from the latest readback.
      const adjustment = devinModelAdjustment(entry, config, catalog, settings);
      if ("refusal" in adjustment) throw new Error(adjustment.refusal);
      if (adjustment.model) await set("model", adjustment.model);
      const controls = devinModelControlPlan(config, adjustment);
      if ("refusal" in controls) throw new Error(controls.refusal);
      if (controls.effort) await set("thought_level", controls.effort);
      const remaining = devinModelControlPlan(config, adjustment);
      if ("refusal" in remaining) throw new Error(remaining.refusal);
      if (remaining.speed) await set("speed", remaining.speed);
    }
    if (settings.permissionMode) await set("mode", DEVIN_ACP_MODES[settings.permissionMode]);
    return { settings: confirmedSettings(config), controls: devinModelControls(config, catalog) };
  }

  /** Sends one setup request and waits for its answer; other traffic before it is not the turn's. */
  async #step(acp: AntigravityAcp, request: Promise<AcpId>): Promise<Record<string, unknown>> {
    const id = await request;
    const deadline = Date.now() + ACP_STEP_MS;
    for (;;) {
      const event = await acp.nextEvent(Math.max(1, deadline - Date.now()));
      if (!event) throw new Error("devin-acp-timeout");
      // Loading a session replays its history as updates; AgentKib reads history from the store.
      if (event.type === "permission") await acp.respondPermission(event.id, null);
      if (event.type !== "response" || event.id !== id) continue;
      if (event.error) throw new Error(event.error.message);
      return acpObject(event.result);
    }
  }

  async #consume(
    acp: AntigravityAcp,
    promptId: AcpId,
    startedAt: number,
    lead: LeadToolRegistration | null,
    reportPrompt?: {
      matcher: ReturnType<typeof trackAcpWorkerReportPrompt>;
      anchor(id: string): boolean;
    },
    observeStart?: ReturnType<typeof observeAcpWorkerTaskStart>,
    promptEnded?: () => void,
  ) {
    let outcome: DevinAcpOutcome = { error: "devin-run-failed" };
    try {
      for (;;) {
        const event = await acp.nextEvent(ACP_EVENT_MS);
        if (!event) continue;
        if (event.type === "permission") {
          await this.#permission(acp, event.id, event.request, lead);
          continue;
        }
        if (event.type === "permission-cancelled") continue;
        if (
          event.type === "session-update" &&
          event.sessionId === this.#acpSession &&
          this.#status === "running" &&
          this.#turnId
        ) {
          reportPrompt?.matcher.observe(event.update);
          observeStart?.(reportPrompt?.matcher.match());
          const plan = acpPlanUpdate(event.update, this.#turnId, this.#planProgress);
          if (plan) {
            this.#planProgress = plan;
            this.#revision++;
            this.#publishState();
          }
        }
        if (event.type === "response" && event.id === promptId) {
          const stopReason = event.error ? undefined : acpObject(event.result).stopReason;
          // A transport failure or an unrecognised reply cannot release a live resource link.
          if (event.error || isAcpPromptStopReason(stopReason)) promptEnded?.();
          if (!event.error) observeStart?.(undefined, stopReason);
          const messageId = reportPrompt?.matcher.match();
          if (messageId && reportPrompt?.anchor(messageId)) this.#published = "";
          outcome = event.error
            ? { error: event.error.message, code: event.error.code }
            : { stopReason: String(stopReason ?? "end_turn") };
          break;
        }
      }
    } catch {
      // Devin's process ended without answering the prompt.
      outcome = { error: "devin-run-stopped" };
    }
    const endedAt = Date.now();
    await shutdownDevinAcp(acp);
    await this.#finish(outcome, startedAt, endedAt);
  }

  async #permission(
    acp: AntigravityAcp,
    id: AcpId,
    request: AcpPermission,
    lead: LeadToolRegistration | null,
  ) {
    const { toolCall } = request;
    const { presented, known, projectTool, presentation } = devinPermissionEvidence(toolCall, lead);
    const once = known ? unambiguousAcpPermissionOption(request, "allow_once") : undefined;
    const reject = unambiguousAcpPermissionOption(request, "reject_once");
    if (once && projectTool) {
      await acp.respondPermission(id, once.optionId);
      return;
    }
    // Only answers for this one call are offered: Devin's "always" choices change its config.
    const choices = [once, reject].filter((option) => option !== undefined);
    const turnId = this.#turnId;
    if (!choices.length || turnId === null || this.#status !== "running") {
      await acp.respondPermission(id, null);
      return;
    }
    const requestId = typeof id === "bigint" ? id.toString() : id;
    this.#approvals.set(requestId, {
      id,
      requestId,
      turnId,
      method: "session/request_permission",
      presentation,
      toolCall: presented,
      // Legacy title can fall back to a permission rule or redact parts of the native text.
      ...(typeof toolCall.title === "string" && presented.title === toolCall.title
        ? { agentDescription: toolCall.title }
        : {}),
      options: choices.map(({ optionId, name, kind }) => ({
        optionId,
        name: sanitizeHandoffExport(name, "markdown").slice(0, 512),
        kind,
      })),
      availableDecisions: choices.map((option) => option.optionId),
      supported: true,
    });
    this.#revision++;
    this.#publishState();
    try {
      this.host.waiting?.(turnId);
    } catch {
      // The host's bookkeeping never changes the turn.
    }
  }

  async #finish(outcome: DevinAcpOutcome, startedAt: number, endedAt: number) {
    clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#publishItems().catch(() => undefined);
    const stopped =
      this.#status === "stopping" ||
      ("stopReason" in outcome && outcome.stopReason === "cancelled");
    const error = "error" in outcome ? outcome.error : null;
    const code = "error" in outcome && outcome.code !== undefined ? `${outcome.code} ` : "";
    // Devin's words name the limit; only the error code may say it when they do not.
    const limit =
      stopped || error === null
        ? null
        : (devinUsageLimitHit(error) ?? (code ? devinUsageLimitHit(`${code}${error}`) : null));
    const refused = "stopReason" in outcome && outcome.stopReason === "refusal";
    const trustResult = this.#trustResult;
    this.#trustResult = undefined;
    if (trustResult && error !== null && devinAcpFailure(error) === "devin-workspace-untrusted")
      await trustResult(false);
    else if (trustResult && !stopped && !refused && error === null) await trustResult(true);
    const failed = !stopped && !limit && (error !== null || refused);
    this.#acp = null;
    this.#acpLaunchRevision = undefined;
    this.#acpSession = null;
    this.#approvals.clear();
    this.#runningSettings = undefined;
    this.#status = failed ? "failed" : "idle";
    this.#reason = failed ? (error !== null ? devinAcpFailure(error) : "devin-run-failed") : null;
    if (this.#reason === "session-open-elsewhere") reportSessionLockEvidence({ stage: "native" });
    // Devin says no reset time: the notice says so until the host learns more
    // (docs/agents/usage-limits.md).
    this.#usageLimit = limit
      ? { ...limit, agent: "devin", continueAt: null, manual: "reset-unknown", autoContinues: 0 }
      : null;
    const turnId = this.#turnId;
    this.#completedTurnId = turnId;
    this.#turnId = null;
    this.#revision++;
    const reportedOutcome = stopped ? "cancelled" : failed || limit ? "failed" : "completed";
    // Told before the idle state goes out, so that what follows it already knows the outcome.
    if (this.#nativeId && turnId)
      try {
        this.host.turnEnded?.({
          nativeId: this.#nativeId,
          turnId,
          startedAt: new Date(startedAt).toISOString(),
          endedAt: new Date(endedAt).toISOString(),
          outcome: reportedOutcome,
          ...this.#answer(reportedOutcome, startedAt, endedAt),
          usageLimit: limit,
        });
      } catch {
        // The host's bookkeeping never changes how the turn ended.
      }
    this.#publishState();
    // The session view reads the store itself when this last read fails.
    await this.#publishItems().catch(() => undefined);
  }

  /**
   * A continued turn can still answer under the prompt it continues. Its
   * timestamp must tie the reported text to this run.
   */
  #answer(
    outcome: DevinTurnEnd["outcome"],
    startedAt: number,
    endedAt: number,
  ): Pick<
    DevinTurnEnd,
    | "historyTurnId"
    | "answerItemId"
    | "observedHistoryTurnId"
    | "observedAnswerItemId"
    | "observedReplyText"
  > {
    const text = (value: unknown) => (typeof value === "string" && value ? value : null);
    const newestFirst = [...this.#items].reverse();
    const prompt = newestFirst.find((item) => item.kind === "user-message");
    const historyTurnId = text(prompt?.turn_id) ?? text(prompt?.id);
    // Keep the existing native read-state anchor separate from the report.
    const answer = historyTurnId
      ? newestFirst.find(
          (item) =>
            item.kind === "agent-message" &&
            item.turn_id === historyTurnId &&
            item.message_phase !== "commentary",
        )
      : undefined;
    // An early stop can leave only the previous prompt and its answer.
    const reply = historyTurnId
      ? selectWorkerTurnReply(
          this.#items,
          outcome,
          (item) =>
            item.turn_id === historyTurnId && devinItemInTurn(item.timestamp, startedAt, endedAt),
        )
      : undefined;
    const fresh =
      reply !== undefined ||
      [prompt, answer].some((item) => devinItemInTurn(item?.timestamp, startedAt, endedAt));
    const freshAnswer = devinItemInTurn(answer?.timestamp, startedAt, endedAt);
    const answerItemId = text(answer?.id);
    return {
      historyTurnId,
      answerItemId,
      ...(historyTurnId && fresh ? { observedHistoryTurnId: historyTurnId } : {}),
      ...(answerItemId && answer?.message_phase === "final_answer" && freshAnswer
        ? { observedAnswerItemId: answerItemId }
        : {}),
      ...(reply === undefined ? {} : { observedReplyText: reply }),
    };
  }

  async #publishItems() {
    if (!this.#nativeId) return;
    const items = await this.host.latestItems(this.#nativeId);
    this.#items = items;
    const digest = createHash("sha256").update(JSON.stringify(items)).digest("hex");
    if (digest === this.#published) return;
    this.#published = digest;
    const live = this.snapshot();
    this.host.publish(
      "snapshot",
      {
        live,
        items,
        replaceItems: true,
        preserveItemsOutsideCoverage: true,
        completeItems: false,
      },
      live,
    );
  }

  #publishState() {
    const live = this.snapshot();
    // Clients merge a state event's payload into the live state they hold.
    this.host.publish("state", live, live);
  }
}
