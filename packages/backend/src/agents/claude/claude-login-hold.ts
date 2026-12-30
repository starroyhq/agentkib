import { createHmac } from "node:crypto";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { Commands } from "../../commands";
import { userHome } from "../../mcp-config-read";
import { launchClaudeLoginTerminal } from "../../session-handoff-launch";
export type AccountLoginIntent = import("../../sessions/account-blocking").AccountLoginIntent;
import { isClaudeConfigDirSet } from "./claude-config";
import type { ClaudeHostState, ClaudeHostStateStore } from "./claude-host-state";
import { claudeLoginContinuationId, isClaudeLoginContinuation } from "./claude-login-work";
import type { ClaudeTurnAuthFailure } from "./claude-runner-auth-evidence";
import {
  claudeAuthPause,
  readClaudeLoginStatus,
  requireClaudeDispatchAuth,
} from "./claude-dispatch-auth";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import { claudeWorkerLiveControls } from "./claude-schedule-recovery";

export type ClaudeLoginTarget = {
  id: string;
  workspaceId: string;
  workspace: string;
  home: string;
};

export type ClaudeLoginInterruptedTurn = { turnId: string; deviceId: string };

export type ClaudeLoginHold = {
  generation: string;
  state: "held" | "resuming";
  accountKey?: string;
  sessions: readonly {
    sessionId: string;
    workspaceId: string;
    interrupted?: ClaudeLoginInterruptedTurn;
  }[];
};

export type ObservedClaudeLogin = {
  agent: "claude-code";
  scope: string;
  bootId: string;
  probeGeneration: number;
  holdGeneration: string | null;
  sessionId: string;
  workspaceId: string;
} & (
  | { state: "signed-in"; accountKey?: string }
  | { state: "signed-out" | "unknown" }
  | {
      state: "authentication-failed";
      turn: ClaudeLoginInterruptedTurn;
      phase: ClaudeTurnAuthFailure;
      partialReplyItemId?: string;
    }
  | { state: "continuation-finished"; turnId: string; success: boolean }
);

/** The coordinator owns persisted generations, membership, accounts, notices and todos. */
export type ClaudeLoginCoordinator = {
  loginHold(scope: string): ClaudeLoginHold | null;
  observeLogin(observation: ObservedClaudeLogin): void;
};

const recoveryDelays = [1_000, 3_000, 10_000, 30_000] as const;

export class ClaudeLoginGate {
  #probeGeneration = 0;
  #seen = new Map<string, number>();
  #lastAuthFailure = new Map<string, number>();
  #external = new Set<string>();
  #recoveries = new Map<string, { generation: string; turnId: string; requestId: string }>();
  #probe?: { scope: string; generation: string; attempt: number; nextAt: number };

  constructor(
    private readonly runtime: {
      commands: Commands;
      environment: NodeJS.ProcessEnv;
      bootId: string;
    },
    private readonly host: ClaudeHostStateStore,
    private readonly coordinator: ClaudeLoginCoordinator | undefined,
    private readonly salt: () => string,
  ) {}

  get enabled() {
    return this.coordinator !== undefined;
  }

  scope(home: string): string {
    const configMode = isClaudeConfigDirSet(this.runtime.environment) ? "explicit" : "default";
    return createHmac("sha256", this.salt())
      .update(JSON.stringify(["provider-login-scope-v1", "claude-code", configMode, home]))
      .digest("hex");
  }

  current(scope: string): ClaudeLoginHold | null {
    return this.coordinator?.loginHold(scope) ?? null;
  }

  blocked(target: ClaudeLoginTarget, itemId?: string): boolean {
    if (!this.enabled) return false;
    const hold = this.current(this.scope(target.home));
    if (!hold) return false;
    const member = hold.sessions.find(
      ({ sessionId, workspaceId }) => sessionId === target.id && workspaceId === target.workspaceId,
    );
    return (
      hold.state === "held" ||
      !member ||
      (!!member.interrupted && itemId !== claudeLoginContinuationId(member.interrupted.turnId))
    );
  }

  holdsPersonalSend(target: ClaudeLoginTarget): boolean {
    if (!this.enabled) return false;
    const host = this.host.peek(target.id);
    return this.blocked(target) || (host?.paused === true && host.reason === claudeAuthPause);
  }

  applyResumeAvailability(
    target: ClaudeLoginTarget | null,
    features: Record<string, { available: boolean; reason?: unknown }>,
  ): void {
    if (!target || !this.blocked(target)) return;
    for (const operation of ["queue-resume", "goal-resume"])
      if (features[operation]?.available)
        features[operation] = { available: false, reason: claudeAuthPause };
  }

  generation(target: ClaudeLoginTarget): string | null {
    return this.enabled ? (this.current(this.scope(target.home))?.generation ?? null) : null;
  }

  assertDispatch(target: ClaudeLoginTarget, itemId?: string, generation?: string | null): void {
    if (
      (generation !== undefined && generation !== this.generation(target)) ||
      this.blocked(target, itemId)
    )
      throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.accountUnavailable);
  }

  view(target: ClaudeLoginTarget | null, host: ClaudeHostState): ClaudeHostState {
    return target && !host.paused && this.blocked(target)
      ? { ...host, paused: true, reason: claudeAuthPause }
      : host;
  }

  workerControls(
    id: string,
    load: () => ClaudeLoginTarget | null,
    runner: Parameters<typeof claudeWorkerLiveControls>[1],
  ) {
    const host = this.host.peek(id);
    return claudeWorkerLiveControls(host && this.view(this.enabled ? load() : null, host), runner);
  }

  async launch(
    home: string,
    scope: string | undefined,
    executable: () => Promise<string>,
    check?: () => void,
    loginIntent?: AccountLoginIntent,
  ) {
    if (scope !== undefined && scope !== this.scope(home))
      throw new Error(REMOTE_ERROR_CODES.accountUnavailable);
    const { commands, environment } = this.runtime;
    // The native default has its own login context, even when an explicit path names it.
    const configDirectory = isClaudeConfigDirSet(environment) ? home : null;
    const launch = await launchClaudeLoginTerminal(
      await executable(),
      configDirectory,
      userHome(environment),
      commands,
      environment,
      check,
      loginIntent,
    );
    this.recheck();
    return launch;
  }

  async maintain(
    home: () => string,
    find: (id: string) => ClaudeLoginTarget | null,
    executable: () => Promise<string>,
  ) {
    if (!this.enabled) return;
    return this.refresh(
      this.scope(home()),
      (hold) => {
        for (const { sessionId, workspaceId } of hold.sessions) {
          try {
            const target = find(sessionId);
            if (target?.workspaceId === workspaceId) return target;
          } catch {
            /* It moved outside this hold. */
          }
        }
        return null;
      },
      executable,
    );
  }

  async require(executable: string, target: ClaudeLoginTarget, itemId?: string): Promise<void> {
    if (!this.enabled)
      return requireClaudeDispatchAuth(this.runtime, executable, target, this.host);
    this.assertDispatch(target, itemId);
    const observed = await this.#read(executable, target);
    if (observed === "signed-in" || observed === "external") {
      this.assertDispatch(target, itemId);
      return;
    }
    if (observed === "signed-out") this.host.pause(target.id, claudeAuthPause);
    throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.accountUnavailable);
  }

  /** One deferred probe for the scope per maintenance tick. Explicit login brings it forward. */
  async refresh(
    scope: string,
    findTarget: (hold: ClaudeLoginHold) => ClaudeLoginTarget | null,
    executable: () => Promise<string>,
    now = Date.now(),
  ): Promise<void> {
    const hold = this.current(scope);
    if (!hold || hold.state !== "held") {
      this.#probe = undefined;
      return;
    }
    const previous =
      this.#probe?.scope === scope && this.#probe.generation === hold.generation
        ? this.#probe
        : undefined;
    if (previous && previous.nextAt > now) return;
    const attempt = previous ? Math.min(previous.attempt + 1, recoveryDelays.length - 1) : 0;
    this.#probe = {
      scope,
      generation: hold.generation,
      attempt,
      nextAt: now + recoveryDelays[attempt]!,
    };
    const target = findTarget(hold);
    if (!target || this.scope(target.home) !== scope) return;
    const command = await executable().catch(() => null);
    if (command && this.current(scope)?.generation === hold.generation)
      await this.#read(command, target);
  }

  recheck(): void {
    this.#probe = undefined;
  }

  resume(scope: string, generation: string, target: ClaudeLoginTarget): boolean {
    const hold = this.current(scope);
    if (
      hold?.generation !== generation ||
      hold.state !== "resuming" ||
      scope !== this.scope(target.home)
    )
      return false;
    const member = hold.sessions.find(
      ({ sessionId, workspaceId }) => sessionId === target.id && workspaceId === target.workspaceId,
    );
    if (!member) return false;
    this.host.resumeAfterLogin(target.id, member.interrupted);
    return true;
  }

  forget(sessionId: string): void {
    this.#external.delete(sessionId);
    this.#recoveries.delete(sessionId);
  }

  failure(
    target: ClaudeLoginTarget,
    turn: ClaudeLoginInterruptedTurn,
    phase: ClaudeTurnAuthFailure,
    partialReplyItemId?: string,
  ): boolean {
    const env = this.runtime.environment;
    if (
      !this.coordinator ||
      this.#external.has(target.id) ||
      env.ANTHROPIC_API_KEY ||
      env.CLAUDE_CODE_OAUTH_TOKEN ||
      env.ANTHROPIC_AUTH_TOKEN ||
      env.CLAUDE_CODE_USE_BEDROCK ||
      env.CLAUDE_CODE_USE_VERTEX ||
      env.CLAUDE_CODE_USE_FOUNDRY
    )
      return false;
    const scope = this.scope(target.home);
    const probeGeneration = ++this.#probeGeneration;
    this.#seen.set(scope, probeGeneration);
    this.#lastAuthFailure.set(scope, probeGeneration);
    this.coordinator.observeLogin({
      ...this.#observation(target, scope, probeGeneration),
      state: "authentication-failed",
      turn,
      phase,
      ...(partialReplyItemId && { partialReplyItemId }),
    });
    return true;
  }

  recoveryDispatched(target: ClaudeLoginTarget, item: { id: string; requestId: string }): void {
    if (!this.coordinator || !isClaudeLoginContinuation(item.id)) return;
    const scope = this.scope(target.home);
    const hold = this.current(scope);
    const member = hold?.sessions.find(
      (member) =>
        member.sessionId === target.id &&
        member.workspaceId === target.workspaceId &&
        member.interrupted &&
        item.id === claudeLoginContinuationId(member.interrupted.turnId),
    );
    if (hold?.state === "resuming" && member?.interrupted)
      this.#recoveries.set(target.id, {
        generation: hold.generation,
        turnId: member.interrupted.turnId,
        requestId: item.requestId,
      });
  }

  finished(target: ClaudeLoginTarget, requestId: string, success: boolean): void {
    const recovery = this.#recoveries.get(target.id);
    if (!this.coordinator || recovery?.requestId !== requestId) return;
    this.#recoveries.delete(target.id);
    const scope = this.scope(target.home);
    const hold = this.current(scope);
    if (hold?.generation !== recovery.generation || hold.state !== "resuming") return;
    this.coordinator.observeLogin({
      ...this.#observation(target, scope, ++this.#probeGeneration),
      state: "continuation-finished",
      turnId: recovery.turnId,
      success,
    });
  }

  #observation(target: ClaudeLoginTarget, scope: string, probeGeneration: number) {
    return {
      agent: "claude-code" as const,
      scope,
      probeGeneration,
      bootId: this.runtime.bootId,
      holdGeneration: this.current(scope)?.generation ?? null,
      sessionId: target.id,
      workspaceId: target.workspaceId,
    };
  }

  async #read(executable: string, target: ClaudeLoginTarget) {
    const scope = this.scope(target.home);
    const probeGeneration = ++this.#probeGeneration;
    this.#seen.set(scope, probeGeneration);
    const observation = this.#observation(target, scope, probeGeneration);
    const status = await readClaudeLoginStatus(this.runtime, executable, target.workspace);
    if (
      (this.#lastAuthFailure.get(scope) ?? 0) > probeGeneration ||
      (this.current(scope)?.generation ?? null) !== observation.holdGeneration
    )
      return "unknown";
    // A confirmed sign-out fences older checks even if a newer probe owns publication.
    if (status.state === "signed-out") this.#lastAuthFailure.set(scope, probeGeneration);
    const publish = this.#seen.get(scope) === probeGeneration;
    if (!publish && status.state !== "signed-in") return "unknown";
    if (status.state === "signed-in") {
      const accountKey =
        status.account &&
        `v1:${createHmac("sha256", this.salt())
          .update(
            JSON.stringify([
              "provider-login-account-v1",
              scope,
              status.account.id,
              status.account.organization,
            ]),
          )
          .digest("hex")}`;
      const hold = this.current(scope);
      if (publish) {
        this.#external.delete(target.id);
        this.coordinator!.observeLogin({
          ...observation,
          state: "signed-in",
          ...(accountKey && { accountKey }),
        });
      }
      if (hold?.state === "resuming" && hold.accountKey && accountKey !== hold.accountKey)
        return "unknown";
    } else if (status.state === "signed-out") {
      this.#external.delete(target.id);
      this.coordinator!.observeLogin({ ...observation, state: "signed-out" });
    } else {
      if (status.state === "external") this.#external.add(target.id);
      this.coordinator!.observeLogin({ ...observation, state: "unknown" });
    }
    if (status.state === "external" && observation.holdGeneration !== null) return "unknown";
    return status.state;
  }
}
