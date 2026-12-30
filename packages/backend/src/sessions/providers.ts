import path from "node:path";
import { sessionProviderCapabilities, type LiveSessionAgent } from "@agentkib/runtime-protocol";
import { Commands } from "../commands";
import type {
  LocalAgentAccountLaunch,
  LocalAgentAccountRequest,
  LocalAgentAccountStatus,
} from "../local-runtime-ipc";
import { userHome } from "../mcp-config-read";
import {
  accountBlocking,
  AccountLoginBlocked,
  type AccountRuntime,
  type AccountLoginIntent,
  withAccountHandoff,
  withAccountLaunch,
} from "./account-blocking";
import { launchAccountTerminal } from "./interactive-terminal";
import type { ProviderPolicy } from "./provider-policy";
import {
  antigravityAccountStatus,
  launchAntigravityAccountLogin,
} from "../agents/antigravity/account-login";
import { isClaudeConfigDirSet, resolveClaudeConfig } from "../agents/claude/claude-config";
import { readClaudeLoginStatus } from "../agents/claude/claude-dispatch-auth";
import { readClaudeInstallation } from "../agents/claude/claude-version";
import { codexExecutable } from "../agents/codex/codex-executable";
import { readCodexAccountState } from "../agents/codex/codex-quota-reader";
import { codexSessionHome } from "../agents/codex/codex-sessions";
import { devinExecutable } from "../agents/devin/devin-executable";
import { readDevinAccountState } from "../agents/devin/devin-role-login";
import { findDshDesktopApplication } from "../agents/dsh/dsh-managed-runtime";
import type { AntigravitySessionProvider } from "../agents/antigravity/session-provider";
import type { CodexSessionProvider } from "../agents/codex/session-provider";
import type { DevinSessionProvider } from "../agents/devin/session-provider";
import { createAntigravityHistoryReader } from "../agents/antigravity/history-reader";
import { antigravityWorkerDispatchProof } from "../agents/antigravity/worker-dispatch-proof";
import {
  claudeActivityHistory,
  firstClaudeChildMessage,
} from "../agents/claude/claude-activity-history";
import { claudeHandoffProvider } from "../agents/claude/handoff-provider";
import { createClaudeHistoryReader } from "../agents/claude/history-reader";
import { claudeReadStateProvider } from "../agents/claude/read-state-provider";
import { codexCatalogReadTasks } from "../agents/codex/catalog-observation";
import { codexHandoffProvider } from "../agents/codex/handoff-provider";
import { createCodexHistoryReader } from "../agents/codex/history-reader";
import { codexReadStateProvider } from "../agents/codex/read-state-provider";
import { devinHandoffProvider } from "../agents/devin/handoff-provider";
import { createDevinHistoryReader } from "../agents/devin/history-reader";
import { devinReadStateProvider } from "../agents/devin/read-state-provider";
import { dshHandoffProvider } from "../agents/dsh/handoff-provider";
import { createDshHistoryReader } from "../agents/dsh/history-reader";
import { dshWorkerDispatchProof } from "../agents/dsh/worker-dispatch-proof";
import type { WorkerDispatchAdapter } from "../orchestration/worker-dispatch-proof";
import {
  SessionProviderRegistry,
  type SessionProvider,
  type SessionProviders,
} from "../session-provider";
import { SessionSubagents } from "../session-subagents";
import type { HandoffProvider } from "./handoff-provider";
import type { SessionHistoryContext, SessionHistoryProvider } from "./history-provider";
import type { ReadStateProvider } from "./read-state-provider";
import { validateClaudeControl } from "./validate/claude-code";

type LegacyProviders = {
  codexSessionProvider(): SessionProviders["codex"];
  claudeSessionProvider(): SessionProviders["claude-code"];
  devinSessionProvider(): SessionProviders["devin"];
  antigravitySessionProvider(): SessionProviders["antigravity"];
};

export function unavailableClaudeProvider(): SessionProviders["claude-code"] {
  const reject = async () => {
    throw new Error("claude-managed-unavailable");
  };
  return {
    agent: "claude-code",
    validateControl: validateClaudeControl,
    createOperation: "create",
    live: reject,
    query: reject,
    options: reject,
    workspaceResources: reject,
    create: reject,
    settingsState: reject,
    prepareSettings: reject,
    control: reject,
    updateSettings: reject,
    contextUsage: reject,
    queue: reject,
  };
}

export function createSessionProviders(
  owner: LegacyProviders,
  dsh: SessionProviders["deepseek-harness"],
  enabled?: (agent: LiveSessionAgent) => boolean,
) {
  return new SessionProviderRegistry(
    {
      codex: owner.codexSessionProvider(),
      "claude-code": owner.claudeSessionProvider(),
      "deepseek-harness": dsh,
      devin: owner.devinSessionProvider(),
      antigravity: owner.antigravitySessionProvider(),
    },
    enabled,
  );
}

export function createSessionSubagents(salt: string): SessionSubagents {
  return new SessionSubagents(salt, {
    parentHistory: claudeActivityHistory,
    childPrompt: firstClaudeChildMessage,
  });
}

type CatalogProviders = {
  codex: Pick<CodexSessionProvider, "catalogContinuation">;
  devin: Pick<DevinSessionProvider, "continuation">;
  antigravity: Pick<AntigravitySessionProvider, "continuation">;
  codexRuntime: ReturnType<CodexSessionProvider["catalogRuntime"]>;
  codexExternalTurns: Awaited<ReturnType<CodexSessionProvider["externalTurnsBySession"]>>;
};

type SessionProviderReader = {
  catalog?<Session extends { id: string }>(session: Session, providers: CatalogProviders): Session;
  history(context: SessionHistoryContext): SessionHistoryProvider;
  readState?: ReadStateProvider;
  handoff?: HandoffProvider;
  workerDispatch?: WorkerDispatchAdapter;
};

// These readers are available to the index and handoff workers without a live executor.
const providerReaders: Readonly<Record<LiveSessionAgent, SessionProviderReader>> = {
  codex: {
    catalog: (session, { codex, codexRuntime, codexExternalTurns }) =>
      codex.catalogContinuation(session, codexRuntime, codexExternalTurns),
    history: createCodexHistoryReader,
    readState: codexReadStateProvider,
    handoff: codexHandoffProvider,
  },
  "claude-code": {
    history: createClaudeHistoryReader,
    readState: claudeReadStateProvider,
    handoff: claudeHandoffProvider,
  },
  "deepseek-harness": {
    history: createDshHistoryReader,
    handoff: dshHandoffProvider,
    workerDispatch: dshWorkerDispatchProof,
  },
  devin: {
    catalog: (session, { devin }) => devin.continuation(session),
    history: createDevinHistoryReader,
    readState: devinReadStateProvider,
    handoff: devinHandoffProvider,
  },
  antigravity: {
    catalog: (session, { antigravity }) => antigravity.continuation(session),
    history: createAntigravityHistoryReader,
    workerDispatch: antigravityWorkerDispatchProof,
  },
};

export const sessionCatalogReadTasks = {
  observeCodex: codexCatalogReadTasks.observe,
  codexIndexedRefHints: codexCatalogReadTasks.indexedRefHints,
};

export function getSessionProviderReader(agent: string): SessionProviderReader | undefined {
  return Object.hasOwn(providerReaders, agent)
    ? providerReaders[agent as LiveSessionAgent]
    : undefined;
}

export function sessionProviderReaders(): readonly SessionProviderReader[] {
  return Object.values(providerReaders);
}

type AccountContext = {
  commands: Commands;
  environment: NodeJS.ProcessEnv;
  policy: Pick<ProviderPolicy, "dataDir" | "isEnabled" | "launchRevision">;
  runtime: AccountRuntime;
  launchClaude(check: () => void, loginIntent?: AccountLoginIntent): Promise<unknown>;
  loginIntent?: AccountLoginIntent;
};
type AccountAdapter = {
  status(context: AccountContext): LocalAgentAccountStatus | Promise<LocalAgentAccountStatus>;
  login(context: AccountContext, assertEnabled: () => void): Promise<unknown>;
  launcher?: LocalAgentAccountLaunch["started"];
};

const accountAdapters: Record<LocalAgentAccountRequest["agent"], AccountAdapter> = {
  codex: {
    async status({ environment, runtime }) {
      const executable = codexExecutable(environment);
      if (!path.isAbsolute(codexSessionHome(environment)))
        return { state: "unknown", loginAvailable: false };
      return {
        state: executable ? await readCodexAccountState(executable, environment) : "unknown",
        loginAvailable: executable !== null && !!runtime.accountBlock,
      };
    },
    login: ({ commands, environment, runtime, loginIntent }, assertEnabled) =>
      launchAccountTerminal(
        commands,
        environment,
        async () => {
          assertEnabled();
          const executable = codexExecutable(environment);
          const home = codexSessionHome(environment);
          if (!executable || !path.isAbsolute(home) || !runtime.accountBlock)
            throw new Error("account_unavailable");
          const blocked = await runtime.accountBlock();
          assertEnabled();
          if (blocked) throw new AccountLoginBlocked(blocked.reason);
          return {
            executable,
            arguments: ["login"],
            cwd: userHome(environment),
            environment: { CODEX_HOME: home },
          };
        },
        (handoff) => withAccountHandoff(runtime, handoff),
        loginIntent,
      ),
  },
  "claude-code": {
    async status({ commands, environment }) {
      const cwd = userHome(environment);
      const config = resolveClaudeConfig(environment, cwd);
      const cli = await readClaudeInstallation(commands, environment);
      if (config.invalid || !cli.executable || cli.reason)
        return { state: "unknown", loginAvailable: false };
      const exactEnvironment = {
        ...environment,
        CLAUDE_CONFIG_DIR: isClaudeConfigDirSet(environment) ? config.dir : undefined,
      };
      const { state } = await readClaudeLoginStatus(
        { commands, environment: exactEnvironment },
        cli.executable,
        cwd,
      );
      return { state, loginAvailable: true };
    },
    login: ({ launchClaude, loginIntent }, check) => launchClaude(check, loginIntent),
  },
  devin: {
    async status({ environment }) {
      const executable = devinExecutable(environment);
      return {
        state: executable
          ? await readDevinAccountState(executable, environment).catch(() => "unknown" as const)
          : "unknown",
        loginAvailable: executable !== null,
      };
    },
    login: ({ commands, environment, loginIntent }, assertEnabled) =>
      launchAccountTerminal(
        commands,
        environment,
        () => {
          assertEnabled();
          const executable = devinExecutable(environment);
          if (!executable) throw new Error("account_unavailable");
          return {
            executable,
            arguments: ["auth", "login"],
            cwd: userHome(environment),
            environment: { ACP_BACKEND: null },
          };
        },
        undefined,
        loginIntent,
      ),
  },
  antigravity: {
    status: ({ commands, environment, policy }) =>
      antigravityAccountStatus(commands, environment, policy.dataDir, () =>
        policy.launchRevision("antigravity"),
      ),
    login: ({ commands, environment, policy, loginIntent }, check) =>
      launchAntigravityAccountLogin(
        commands,
        environment,
        policy.dataDir,
        () => policy.launchRevision("antigravity"),
        check,
        loginIntent,
      ),
  },
  "deepseek-harness": {
    launcher: "application",
    status: ({ environment }) => ({
      state: "unsupported",
      loginAvailable: !!findDshDesktopApplication(environment),
    }),
    async login({ commands, environment }, assertEnabled) {
      assertEnabled();
      const application = findDshDesktopApplication(environment);
      if (!application) throw new Error("account_unavailable");
      await commands.run("/usr/bin/open", ["--", application], {
        env: environment,
        timeout: 3_000,
        limit: 16 * 1024,
      });
    },
  },
};

export async function requestProviderAccount(
  request: LocalAgentAccountRequest,
  context: AccountContext,
): Promise<LocalAgentAccountStatus | LocalAgentAccountLaunch> {
  const enabled = () => context.policy.isEnabled(request.agent);
  const runtime = context.runtime;
  const adapter = accountAdapters[request.agent];
  if (request.action === "status") {
    if (!enabled()) return { state: "unknown", loginAvailable: false };
    const status = await adapter.status(context);
    if (!enabled()) return { state: "unknown", loginAvailable: false };
    let blocking =
      status.blocking ?? accountBlocking(runtime, false, request.agent, context.policy.dataDir);
    if (!blocking && status.loginAvailable && runtime.accountBlock) {
      try {
        const native = await runtime.accountBlock();
        if (!enabled()) return { state: "unknown", loginAvailable: false };
        blocking = accountBlocking(runtime, false, request.agent, context.policy.dataDir) ?? native;
      } catch {
        return { state: enabled() ? status.state : "unknown", loginAvailable: false };
      }
    }
    return blocking ? { ...status, loginAvailable: false, blocking } : status;
  }
  await withAccountLaunch(
    runtime,
    enabled,
    (check, loginIntent) => adapter.login({ ...context, loginIntent }, check),
    request.agent,
    context.policy.dataDir,
  );
  return { started: adapter.launcher ?? "terminal" };
}

const accountCommands = new Commands();

export function requestHostProviderAccount(
  input: LocalAgentAccountRequest,
  host: {
    environment: NodeJS.ProcessEnv;
    launchClaudeLogin(
      scope: undefined,
      check: () => void,
      loginIntent?: AccountLoginIntent,
    ): Promise<unknown>;
  },
  policy: AccountContext["policy"] | undefined,
  runtime: AccountRuntime | undefined,
) {
  if (!policy) throw new Error("account_unavailable");
  if (!runtime) {
    if (input.action === "status" && !policy.isEnabled(input.agent))
      return Promise.resolve({ state: "unknown", loginAvailable: false } as const);
    throw new Error("account_unavailable");
  }
  return requestProviderAccount(input, {
    commands: accountCommands,
    environment: { ...process.env, ...host.environment },
    policy,
    runtime,
    launchClaude: (check, loginIntent) => host.launchClaudeLogin(undefined, check, loginIntent),
  });
}

export const readDispatchProof: WorkerDispatchAdapter = (event) => {
  for (const reader of sessionProviderReaders()) {
    const proof = reader.workerDispatch?.(event);
    if (proof) return proof;
  }
};

/** Keep the original options and settings shape on the legacy channels. */
export function withProviderCapabilities(
  provider: SessionProvider,
  value: unknown,
  creating = false,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid-provider-response");
  const optionsValue = value as Record<string, unknown>;
  const declared = sessionProviderCapabilities(provider.agent)!;
  const shallow = provider.supportTier === "shallow";
  const visible = shallow
    ? {
        ...declared,
        projectAgent: { lead: false, worker: false },
        projectAgentWorkerActions: [] as const,
        queue: { actions: ["list"] as const },
        composer: { ...declared.composer!, attachments: false },
        create: { ...declared.create, attachments: false },
      }
    : declared;
  if (!creating) return { ...optionsValue, provider: visible };
  const { nativePlan, nativeGoals, ...options } = optionsValue;
  const { planMode, goal, goalBudget, workspaceResources, ...create } = visible.create;
  const available = optionsValue.available === true;
  const claudePlan =
    provider.agent === "claude-code" &&
    Array.isArray(optionsValue.permissionModes) &&
    optionsValue.permissionModes.some(
      (item: unknown) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        "id" in item &&
        item.id === "plan",
    );
  return {
    ...options,
    provider: {
      ...visible,
      create: {
        ...create,
        ...(available && planMode && (nativePlan === true || claudePlan) ? { planMode } : {}),
        ...(available && workspaceResources ? { workspaceResources } : {}),
        ...(available && goal && (nativeGoals === true || claudePlan)
          ? { goal, ...(goalBudget ? { goalBudget } : {}) }
          : {}),
      },
    },
  };
}
