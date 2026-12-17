import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestrationService } from "../../../../packages/backend/src/orchestration-service";

/** A real tool registry with no Workers or native execution, for testing the transport. */
export function projectAgentFixture(sessionId: string, workspaceId: string, agent?: string) {
  const root = mkdtempSync(join(tmpdir(), "ak-project-agent-tools-"));
  const service = new OrchestrationService(
    root,
    "fixture-boot",
    {
      control: async () => {
        throw new Error("unexpected fixture worker control");
      },
      live: async () => ({}),
      events: async () => [],
      session: (id) => (agent && id === sessionId ? { agent, workspaceId, title: null } : null),
      managed: async () => false,
      workspaces: () => [{ id: workspaceId, name: "Fixture" }],
    },
    (id) => id === sessionId,
  );
  service.designate({ sessionId, deviceId: "desktop-local", workspaceId });
  return {
    service,
    async close() {
      try {
        await service.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/** Hold a real list between collection of the original members and delivery. */
export async function projectAgentListFixture(
  sessionId: string,
  agent: "claude-code" | "deepseek-harness",
) {
  const workspaceId = "workspace";
  const worker = "bridge-list-member";
  const fixture = projectAgentFixture(sessionId, workspaceId, agent);
  const { service } = fixture;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const identity = { sessionId: worker, workspaceId, runtimeBootId: "fixture-boot" };
  const live = { ...identity, status: "idle", revision: 1, sendEnabled: true };
  Object.assign(service.lanes, {
    projectAgentPlatform: "darwin",
    antigravityAcpEnabled: true,
    workerReads: {
      antigravity: () => ({ ...identity, live, replies: [], historyComplete: true }),
    },
    session: (id: string) =>
      id === worker
        ? { agent: "antigravity", workspaceId, title: "Private worker title" }
        : id === sessionId
          ? { agent, workspaceId, title: null }
          : null,
    managed: async () => true,
    live: async () => live,
    hostResources: async () => {
      entered.resolve();
      await release.promise;
      return {
        load1m: 2.5,
        cpuCores: 8,
        memoryPressure: "unknown",
        backendStalls: { count: 0, longestMs: 0 },
        runningSessions: 1,
        level: "normal",
      };
    },
  });
  try {
    await service.assignWorkers({
      sessionId,
      deviceId: "desktop-local",
      workspaceId,
      workers: [worker],
    });
    return { ...fixture, worker, entered: entered.promise, release: release.resolve };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}
