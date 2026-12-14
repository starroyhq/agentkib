import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AcpPromptAttachmentSupport } from "../../acp-prompt-attachments";
import { canonicalize } from "../../paths";
import { canConfigureUnboundSharedSession } from "../../sessions/managed-bindings";
import { prepareAntigravityLaunch } from "../acp/native-launch";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import {
  AcpUndispatchedError,
  AntigravityAcp,
  initializeAcpProbe,
  MAX_ACP_PROMPT_BYTES,
  verifyAcpControlIdentity,
} from "./antigravity-acp";
import { antigravityChoices, antigravityOptionChoices } from "./antigravity-config-options";
import {
  AntigravityManagedRunner,
  type AntigravityAttachOptions,
} from "./antigravity-managed-runner";
import { isRecord } from "./antigravity-frame-value";
import { antigravityAcpArgs } from "./antigravity-sessions";
import type { AntigravityRunnerRecord } from "./session-target";

const OPTION_CACHE_MS = 10 * 60_000;
const MODEL_PROBE_BUDGET_MS = 5_000;
const ATTACHMENT_PROBE_CACHE_MS = 60_000;
const ATTACHMENT_PROBE_TIMEOUT_MS = 3_000;

export function antigravitySettingsState(
  record: AntigravityRunnerRecord,
  sessionId: string,
  runtimeBootId: string,
): Record<string, unknown> {
  return {
    ...projectAntigravitySettings(record.runner),
    sessionId,
    workspaceId: record.workspaceId,
    runtimeBootId,
    settingsRevisionFloor: record.runner.settingsRevisionFloor,
    settingsScope: record.settingsScope,
  };
}

export function projectAntigravitySettings(
  runner: AntigravityManagedRunner,
): Record<string, unknown> {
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

export class AntigravityOptions {
  #options:
    | {
        at: number;
        executable: string;
        revision: number | undefined;
        choices: Promise<Record<string, unknown>>;
      }
    | undefined;
  #attachmentProbe?: {
    executable: string;
    at: number;
    client?: AntigravityAcp;
    support: Promise<AcpPromptAttachmentSupport | undefined>;
  };
  constructor(
    private readonly host: {
      dataDir: string;
      environment: NodeJS.ProcessEnv;
      launchRevision?(): number | undefined;
      enabled(): boolean;
      executable(): string;
      writerRefusal(): Promise<string | null>;
      checkWritable(): Promise<void>;
      shared(executable: string): AntigravityAttachOptions["shared"];
    },
  ) {}

  close() {
    this.#options = undefined;
    this.#attachmentProbe?.client?.shutdown();
    this.#attachmentProbe = undefined;
  }

  async options(): Promise<Record<string, unknown>> {
    if (!this.host.enabled()) return { available: false, reason: ANTIGRAVITY_ACP_DISABLED };
    const refusal = await this.host.writerRefusal();
    if (refusal) return { available: false, reason: refusal };
    let executable: string;
    try {
      executable = this.host.executable();
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : "antigravity-cli-unavailable",
      };
    }
    const revision = this.host.launchRevision?.();
    if (
      !this.#options ||
      this.#options.executable !== executable ||
      this.#options.revision !== revision ||
      Date.now() - this.#options.at > OPTION_CACHE_MS
    ) {
      const choices = (async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), "agentkib-antigravity-"));
        let runner: AntigravityManagedRunner | undefined;
        let shared: AntigravityAttachOptions["shared"];
        try {
          const verify = () => {
            if (!this.host.enabled() || this.host.launchRevision?.() !== revision)
              throw new AcpUndispatchedError("stale-or-disabled-control");
          };
          shared = this.host.shared(executable);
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
              shared,
              launchRevision: this.host.launchRevision,
              beforeAttach: () => this.host.checkWritable(),
              verifyManagedWrite: verify,
            },
          );
          return await this.#creationChoices(runner, verify);
        } finally {
          try {
            if (runner?.sharedLease) await runner.closeShared();
            else runner?.close();
          } finally {
            shared?.owner.retireIfUnused();
            await rm(directory, { recursive: true, force: true });
          }
        }
      })();
      this.#options = { at: Date.now(), executable, revision, choices };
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

  async #creationChoices(runner: AntigravityManagedRunner, verify: () => void) {
    // Only the selected model owns thought_level. Keep the initial defaults and modes,
    // then switch models on this disposable, prompt-free session, never on a user's session.
    const verifyProbe = () => {
      verify();
      const lease = runner.sharedLease;
      if (
        lease &&
        !canConfigureUnboundSharedSession(this.host.dataDir, lease, "antigravity", runner.sessionId)
      )
        throw new AcpUndispatchedError("session-unavailable");
    };
    const defaults = {
      model: runner.option("model") ?? null,
      effort: runner.option("thought_level") ?? null,
      permissionMode: runner.option("mode") ?? null,
    };
    const choices = antigravityChoices(runner.configOptions);
    const models: typeof choices.models = [];
    const deadline = performance.now() + MODEL_PROBE_BUDGET_MS;
    for (const model of choices.models) {
      if (model.id === defaults.model) {
        models.push(model);
        continue;
      }
      if (performance.now() >= deadline) {
        models.push({ ...model, efforts: [] });
        continue;
      }
      await this.host.checkWritable();
      try {
        await runner.setOptions(
          { model: model.id },
          Number(runner.snapshot().revision),
          verifyProbe,
        );
      } catch (error) {
        // A model can disappear between the initial list and its selection.
        if (isRecord(error) && error.code === -32602n) continue;
        throw error;
      }
      const efforts = antigravityOptionChoices(runner.configOptions, "thought_level").map(
        ({ id }) => id,
      );
      models.push({ ...model, efforts });
    }
    verifyProbe();
    return { ...choices, models, defaults };
  }

  probeAttachments(
    executable: string,
    sharedSession = false,
  ): Promise<AcpPromptAttachmentSupport | undefined> {
    if (sharedSession)
      return Promise.resolve(this.host.shared(executable)?.owner.promptAttachmentSupport);
    const cached = this.#attachmentProbe;
    if (cached?.executable === executable && Date.now() - cached.at < ATTACHMENT_PROBE_CACHE_MS)
      return cached.support;
    cached?.client?.shutdown();
    const support = this.host
      .checkWritable()
      .then(() =>
        prepareAntigravityLaunch(
          executable,
          this.host.launchRevision,
          false,
          this.host.environment,
        ),
      )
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
          return client.promptAttachmentSupport;
        } finally {
          client.shutdown();
        }
      })
      .catch(() => undefined);
    this.#attachmentProbe = { executable, at: Date.now(), support };
    return support;
  }
}
