import {
  REMOTE_ERROR_CODES as codes,
  projectAgentRoleReason,
  sessionProviderDeclaration,
  type ProjectAgentExecutionSide,
  type ProjectAgentRoleReason,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import type { LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "../orchestration-service";
import { parameters } from "../rpc";
import type { WebReadRequests } from "../web-read";
import type { AntigravitySessionProvider } from "./antigravity/session-provider";
import type { ClaudeBridge } from "./claude/claude-bridge";
import { claudeExecutionSource, projectClaudeWorkerTerminalLive } from "./claude/claude-execution";
import type { ClaudeManagedReadOwner } from "./claude/claude-managed-read";
import type { ClaudeSessionProvider } from "./claude/session-provider";
import type { DevinSessionProvider } from "./devin/session-provider";
import type { DshBridge } from "./dsh/dsh-bridge";
import type { AntigravityWorkerQualificationFacts } from "./antigravity/worker-qualification";

export type ProviderRolePurpose = "assign" | "dispatch" | "observe";

export interface ProviderRoleFacts {
  executionSide: ProjectAgentExecutionSide;
  reason?: ProjectAgentRoleReason;
  toolsReady?: boolean | null;
  /** Independent evidence for stopping an existing turn despite refusal of new work. */
  canStopCurrentTurn?: boolean;
  /** Local evidence only. Recheck synchronously after any lead preparation. */
  verifyAssignment?: () => void;
  refreshAssignment?: () => Promise<AntigravityWorkerQualificationFacts | undefined>;
  bindAssignment?: (
    deviceId: string,
    laneId: string,
  ) => AntigravityWorkerQualificationFacts | undefined;
  identityFacts?: AntigravityWorkerQualificationFacts;
  /** Field-level, redacted reasons for a failed AGY qualification probe. */
  failureFields?: string[];
  /** The production live probe completed. This is distinct from an ACP declaration. */
  liveProbeVerified?: boolean;
}

const openedWorker = z.strictObject({
  operation: z.literal("observe-worker"),
  sessionId: z.string().min(1).max(256).nullable(),
});

export function observeOpenedWorker(
  request: Record<string, unknown>,
  registry: LeadRegistry | undefined,
  provider: ClaudeSessionProvider | undefined,
) {
  const { sessionId } = parameters(openedWorker, request);
  if (!provider) return false;
  const assigned = sessionId && registry?.leadOfLane(sessionId)?.lane;
  if (!sessionId || !assigned) return provider.closeOpenedWorker();
  return provider.adoptOpenedWorker(sessionId, assigned.workspaceId, () => {
    const current = registry?.leadOfLane(sessionId)?.lane;
    return current?.id === assigned.id && current.workspaceId === assigned.workspaceId;
  });
}

type RoleProviders = {
  session: LaneHost["session"];
  claude?: Pick<
    ClaudeManagedReadOwner,
    | "managedWorkspace"
    | "hasRunningNativeTerminal"
    | "projectAgentToolsReady"
    | "projectAgentControlRefusal"
    | "idleSendRefusal"
    | "externalTurn"
  >;
  bridge?: () => ClaudeBridge | undefined;
  dsh?: DshBridge;
  web: <T>(read: (owner: WebReadRequests) => T) => Promise<Awaited<T>>;
  antigravityEnabled: boolean;
};

export function projectAgentRoleAdapters(sources: RoleProviders) {
  return async (
    id: string,
    role: "lead" | "worker",
    live?: Record<string, unknown> | null,
    purpose: ProviderRolePurpose = "assign",
  ): Promise<ProviderRoleFacts> => {
    const lead = role === "lead";
    const agent = sources.session(id)?.agent;
    const refused = (reason: ProjectAgentRoleReason): ProviderRoleFacts => ({
      executionSide: null,
      reason,
    });
    if (agent === "antigravity" && !sources.antigravityEnabled)
      return refused(codes.antigravityAcpDisabled);
    if (!sessionProviderDeclaration(agent)?.projectAgent?.[role])
      return refused(lead ? codes.leadNotControllable : codes.workerAgentUnsupported);
    switch (agent) {
      case "claude-code": {
        const bridge = sources.bridge?.();
        const managed = sources.claude;
        const executionSide = claudeExecutionSource(id, managed, bridge);
        if (bridge && executionSide === "terminal") {
          const bridgeLive =
            live?.executionMode === "claude-follower" ? live : bridge.live(id, true);
          const snapshot = lead
            ? bridgeLive
            : projectClaudeWorkerTerminalLive(bridge, id, bridgeLive);
          const reason =
            snapshot.status === "outcome-unknown"
              ? codes.controlOutcomeUnconfirmed
              : snapshot.executionLocation !== "terminal"
                ? lead
                  ? codes.leadClaudeTerminalDisconnected
                  : codes.workerTerminalDisconnected
                : lead
                  ? bridge.leadCapable(id)
                    ? undefined
                    : codes.leadToolsUnavailable
                  : snapshot.terminalSend === true && snapshot.status !== "unsupported"
                    ? undefined
                    : codes.workerNotControllable;
          return {
            executionSide: "terminal",
            reason,
            toolsReady: lead ? bridge.leadToolsReady(id) : null,
          };
        }
        if (managed && executionSide === "agentkib") {
          const refusal = await managed.projectAgentControlRefusal(id);
          const external =
            live?.executionLocation === "external" || (!live && managed.externalTurn(id));
          return {
            executionSide: external ? "external" : executionSide,
            reason:
              refusal ??
              (external ||
              (live?.executionMode === "claude-managed" && live.status === "unsupported")
                ? lead
                  ? codes.leadNotControllable
                  : codes.workerNotControllable
                : undefined),
            toolsReady: managed.projectAgentToolsReady(id),
          };
        }
        if (!lead && managed) {
          const reason = live
            ? live.sendEnabled === true
              ? null
              : (live.reason ?? codes.workerNotControllable)
            : await managed.idleSendRefusal(id);
          return reason === null
            ? { executionSide: null }
            : refused(projectAgentRoleReason(reason) ?? codes.workerNotControllable);
        }
        if (bridge?.handles(id))
          return refused(
            (await managed?.projectAgentControlRefusal(id)) ?? codes.leadClaudeTerminalDisconnected,
          );
        if (await managed?.hasRunningNativeTerminal(id))
          return { executionSide: "terminal", reason: codes.leadClaudeTerminalDisconnected };
        return refused(lead ? codes.leadNotControllable : codes.workerNotControllable);
      }
      case "deepseek-harness": {
        const dsh = sources.dsh;
        if (!dsh?.handles(id)) return refused(codes.dshRuntimeOffline);
        const snapshot = live ?? dsh.live(id, true);
        return {
          executionSide: snapshot.executionLocation === "external" ? "external" : "agentkib",
          reason:
            snapshot.status === "outcome-unknown"
              ? codes.controlOutcomeUnconfirmed
              : dsh.projectAgentRoles(id)[role],
          toolsReady: null,
        };
      }
      case "devin": {
        const reason = await sources.web((owner) =>
          (owner.devinSessionProvider() as DevinSessionProvider).projectAgentRefusal(id, purpose),
        );
        return {
          executionSide: reason === codes.sessionOpenElsewhere ? "external" : "agentkib",
          reason,
          toolsReady: null,
        };
      }
      case "codex":
        return sources.web(async (owner) => {
          if (lead) {
            const readiness = await owner.codexLeadReadiness(id);
            return {
              executionSide: readiness?.requiresAdoption ? "external" : "agentkib",
              reason: readiness?.canDesignate
                ? undefined
                : (readiness?.reason ?? codes.leadNotControllable),
              toolsReady: readiness?.requiresAdoption ? false : owner.runnerHasLeadTools(id),
            };
          }
          const managed = owner.codexLeadCapable(id);
          const resumeRefusal =
            managed || live ? undefined : await owner.codexWorkspaceResumeRefusal(id);
          return {
            executionSide:
              live?.executionLocation === "external"
                ? "external"
                : managed
                  ? "agentkib"
                  : "external",
            reason:
              live?.status === "outcome-unknown"
                ? codes.controlOutcomeUnconfirmed
                : projectAgentRoleReason(resumeRefusal),
            toolsReady: managed ? owner.runnerHasLeadTools(id) : false,
          };
        });
      case "antigravity":
        return sources.web(async (owner) => {
          const provider = owner.antigravitySessionProvider() as AntigravitySessionProvider;
          if (provider.supportTier === "shallow") return refused(codes.workerAgentUnsupported);
          if (lead)
            return {
              executionSide: "agentkib",
              reason: owner.antigravityLeadCapable(id) ? undefined : codes.leadNotControllable,
            };
          const observedRefusal =
            purpose === "observe" ? provider.observedWorkerRefusal(id, live) : undefined;
          const {
            reason,
            verifyAssignment,
            refreshAssignment,
            bindAssignment,
            identityFacts,
            failureFields,
          } =
            purpose === "assign"
              ? await provider.workerAssignment(id)
              : { reason: observedRefusal ?? (await owner.antigravityWorkerRefusal(id, live)) };
          return {
            executionSide: reason === codes.sessionOpenElsewhere ? "external" : "agentkib",
            verifyAssignment,
            refreshAssignment,
            bindAssignment,
            identityFacts,
            failureFields,
            liveProbeVerified: purpose === "assign" && !!identityFacts,
            canStopCurrentTurn:
              purpose !== "assign" &&
              reason === codes.antigravityAcpDisabled &&
              !!live &&
              provider.canStopUnboundTurn(id, live),
            reason: reason
              ? (projectAgentRoleReason(reason) ?? codes.workerNotControllable)
              : undefined,
          };
        });
      default:
        return refused(lead ? codes.leadNotControllable : codes.workerAgentUnsupported);
    }
  };
}
