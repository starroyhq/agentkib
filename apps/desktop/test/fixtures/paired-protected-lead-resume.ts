import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import type { ProjectAgentStatus } from "@agentkib/web-client";
import { expect, onTestFinished } from "vitest";
import { WebAccessService } from "../../electron/main/web/service";
import type { createProtectedLeadFixture } from "./protected-lead-resume";

type Host = Pick<
  Awaited<ReturnType<typeof createProtectedLeadFixture>>,
  "directory" | "handshake" | "rpc" | "sessionId" | "workspaces"
>;
type Guard = NonNullable<NonNullable<ProjectAgentStatus["lead"]>["resumeGuard"]>;

export async function pairProtectedLead(
  host: Host,
  sessionRequest: NonNullable<WebAccessService["options"]["sessionRequest"]>,
) {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback address");
  await new Promise<void>((done) => listener.close(() => done()));
  const origin = `http://127.0.0.1:${address.port}`;
  const service = new WebAccessService({
    dataDir: join(host.directory, "web"),
    staticDir: host.directory,
    scopeRuntime: () => host.handshake,
    runtimeRequest: (params) => host.rpc(RUNTIME_METHODS.webRequest, params),
    supportsCatalogScope: true,
    workspaceRequest: async () =>
      [...host.workspaces].map(([id, path]) => ({ id, name: id, path })),
    verifiedClaudeManaged: true,
    sessionRequest,
  });
  onTestFinished(() => service.dispose());
  await service.initialize();
  await service.request({
    operation: "configure",
    enabled: true,
    port: address.port,
    externalOrigin: "",
    experimentalEnabled: true,
    allowedWorkspaceIds: [...host.workspaces.keys()],
  });
  const api = `${origin}/api/web/v1`;
  const access = await fetch(`${api}/access`);
  const { csrfToken } = (await access.json()) as { csrfToken: string };
  const headers = {
    Cookie: access.headers.getSetCookie()[0]!.split(";")[0]!,
    Origin: origin,
    "X-CSRF-Token": csrfToken,
    "X-AgentKib-Protocol": "2",
    "Content-Type": "application/json",
  };
  const pairing = await service.request({ operation: "generate-code", access: "full" });
  const paired = await fetch(`${api}/pair`, {
    method: "POST",
    headers,
    body: JSON.stringify({ code: pairing.code!.value, name: "Paired deadline fixture" }),
  });
  expect(await paired.json()).toMatchObject({ status: "approved" });
  expect(await (await fetch(`${api}/access`, { headers })).json()).toMatchObject({
    status: "approved",
    projectAgentResumeGuardVersion: 1,
  });
  const statusUrl = `${api}/managed/project-agent?sessionId=${encodeURIComponent(host.sessionId)}`;
  return {
    service,
    read: async () => {
      const response = await fetch(statusUrl, { headers });
      const body = (await response.json()) as ProjectAgentStatus;
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    },
    write: (operation: string, guard: Guard) =>
      fetch(`${api}/managed/project-agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          operation,
          sessionId: host.sessionId,
          expectedPauseId: guard.pauseId,
          expectedContext: guard.context,
        }),
      }),
  };
}
