import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestrationService } from "../../../../packages/backend/src/orchestration-service";
import { WORKER_DECISION_DEFAULTS } from "../../../../packages/backend/src/orchestration-worker-text";

export function expectedWorkerTask(body: string, role?: { label: string; description: string }) {
  const roleText = role
    ? [`Worker role: ${JSON.stringify(role.label)}`, JSON.stringify(role.description)].join("\n")
    : "";
  const task = /^\s*\//u.test(body) ? `Task from your Project Agent:\n${body}` : body;
  return [
    task,
    "",
    "<agentkib-worker-context>",
    WORKER_DECISION_DEFAULTS,
    ...(roleText ? ["", roleText] : []),
    "</agentkib-worker-context>",
  ].join("\n");
}

/** A real tool registry with no Workers or native execution, for testing the transport. */
export function projectAgentFixture(sessionId: string, workspaceId: string) {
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
      session: () => null,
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
