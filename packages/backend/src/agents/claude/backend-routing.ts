import type { CodexSessionProvider } from "../codex/session-provider";
import { ClaudeHostControlPreflightError } from "./claude-managed-read";
import { projectAgentRpcRefusal } from "../../project-agent-refusal";
import { PROJECT_AGENT_LOCAL_OWNER } from "../../orchestration-request";
import { parseDelegationAuthorizationSource } from "../../local-runtime-trace";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { usageLimitAutoContinue } from "../../usage-limit";
import { writePreference } from "../../preferences";
import type { BackendRoutingDependencies } from "../../sessions/backend-routing-dependencies";

export class ClaudeBackendRouting {
  constructor(private readonly deps: BackendRoutingDependencies) {}

  requestClaudeManaged(params: Record<string, unknown>) {
    return this.deps.claudeSessionProvider!.legacy(params) ?? this.#requestClaudeHost(params);
  }

  /** Compatibility operations the desktop historically carries on claude.managed. */
  async #requestClaudeHost(params: Record<string, unknown>) {
    try {
      const operation = String(params.operation);
      if (operation === "schedule-list") {
        let skipped = false;
        const serial = this.deps.sessionRouting.withWebRead(async (owner) => [
          ...(await owner.serialScheduleList(() => (skipped = true))),
          ...(owner.codexSessionProvider() as CodexSessionProvider).ownerWaitScheduleList(),
        ]);
        if (params.serialOnly === true) return { sessions: await serial, skipped };
        const [claude, queued] = await Promise.all([
          this.deps.claudeManaged!.request(params) as Promise<{ sessions?: unknown[] }>,
          serial.catch(() => null),
        ]);
        return {
          ...claude,
          sessions: [...(claude.sessions ?? []), ...(queued ?? [])],
          ...(queued === null ? { serialQueueUnavailable: true } : skipped ? { skipped } : {}),
        };
      }
      if (operation.startsWith("schedule-") && typeof params.sessionId === "string") {
        if (params.agent === "codex")
          return this.deps.sessionRouting.withWebRead((owner) =>
            (owner.codexSessionProvider() as CodexSessionProvider).ownerWaitSchedule(params),
          );
        const agent = this.deps.store?.sessions.get(params.sessionId)?.agent;
        if (agent === "devin" || agent === "antigravity")
          return this.deps.sessionRouting.withWebRead((owner) => owner.serialSchedule(params));
      }
      if (params.operation === "schedule-invalidate") {
        const deviceId = typeof params.deviceId === "string" ? params.deviceId : undefined;
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        // Old schedulers sent this for any dispatch failure. Neither synthetic local
        // identity is paired, so a Web host cannot change its device authorization.
        if (deviceId === PROJECT_AGENT_LOCAL_OWNER || deviceId === "desktop-local")
          return { ok: true };
        const authorizationSource =
          params.authorizationSource === undefined
            ? "legacy-device-invalidation"
            : parseDelegationAuthorizationSource(params.authorizationSource);
        if (!authorizationSource) throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
        // Recheck an in-flight Claude settings commit before awaiting other providers.
        this.deps.claudeManaged?.invalidateSchedulePermits(sessionId, deviceId);
        this.deps.claudeBridge?.invalidate(deviceId, sessionId);
        this.deps.dshBridge?.invalidate(deviceId, sessionId);
        // Quitting changes no device's access. Keep the paired lead's authorization.
        if (deviceId && params.quitting !== true) {
          this.deps.orchestration?.invalidateDevice(deviceId, authorizationSource);
          // Nor does AgentKib continue a Codex session in its name after a usage limit.
          await this.deps.sessionRouting
            .withWebRead(async (owner) => owner.invalidateUsageLimitDevice(deviceId))
            .catch(() => undefined);
        }
        if (deviceId)
          await this.deps.sessionRouting
            .withWebRead((owner) => {
              if (params.quitting === true)
                (owner.codexSessionProvider() as CodexSessionProvider).suspendOwnerWaitDevice(
                  deviceId,
                );
              return owner.invalidateSerialSchedule(deviceId, params.quitting === true);
            })
            .catch(() => undefined);
      }
      if (typeof params.operation === "string" && params.operation.startsWith("lead-"))
        return await this.deps.leadHost.requestLead(params).catch((error) => {
          throw projectAgentRpcRefusal(error, String(params.operation));
        });
      // The desktop's local management channel also reports the DeepSeek Harness connection.
      if (params.operation === "dsh-bridge-status") {
        if (!this.deps.dshBridge) throw new Error("dsh-bridge-unavailable");
        return this.deps.dshBridge.management(params);
      }
      // Whether sessions continue after a usage limit resets, for this computer (on by default).
      if (params.operation === "usage-limit-auto-continue") {
        if (!this.deps.dataDir) throw new Error("claude-managed-unavailable");
        if (typeof params.enabled === "boolean")
          writePreference(this.deps.dataDir, "usage_limit_auto_continue", params.enabled);
        return { autoContinue: usageLimitAutoContinue(this.deps.dataDir) };
      }
      // Whether managed Claude sessions keep background tasks, for this computer.
      if (params.operation === "background-tasks") {
        if (!this.deps.claudeManaged || !this.deps.dataDir)
          throw new Error("claude-managed-unavailable");
        if (typeof params.enabled === "boolean")
          writePreference(this.deps.dataDir, "claude_background_tasks", params.enabled);
        return { backgroundTasks: await this.deps.claudeManaged.backgroundTasksStatus() };
      }
      if (
        [
          "bridge-status",
          "bridge-challenge",
          "bridge-disconnect",
          "bridge-auto-connect",
          "bridge-plugin-retry",
          "bridge-plugin-status",
          "bridge-plugin-auto-update",
        ].includes(operation)
      )
        return this.deps.claudeBridge!.management(params);
      return this.deps.claudeSessionProvider!.native(params);
    } catch (error) {
      if (error instanceof ClaudeHostControlPreflightError) return error.result;
      throw error;
    }
  }

  async readIndexedClaudeEvents(params: Record<string, unknown>, sessionId: string) {
    const store = this.deps.store;
    const index = this.deps.sessionIndex;
    const claude = this.deps.claudeManaged;
    const before = store?.sessions.get(sessionId);
    if (!store || !index || !claude || before?.agent !== "claude-code" || !index.enabled())
      throw new Error("session-unavailable");
    const generation = index.generation();
    const result = await claude.request(params);
    const after = store.sessions.get(sessionId);
    // Catalog activity can advance while reading the verified transcript.
    if (
      this.deps.store !== store ||
      this.deps.sessionIndex !== index ||
      index.generation() !== generation ||
      !index.enabled() ||
      after?.agent !== "claude-code" ||
      after.sidechain ||
      after.workspace_id !== before.workspace_id ||
      after.created_at !== before.created_at
    )
      throw new Error("session-unavailable");
    return result;
  }
}
