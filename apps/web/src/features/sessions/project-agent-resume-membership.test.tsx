// @vitest-environment node
import "@testing-library/jest-dom/vitest";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Access, ProjectAgentStatus } from "@agentkib/web-client";
import { WebClient } from "@agentkib/web-client";
import { RUNTIME_METHODS } from "../../../../../packages/runtime-protocol/src/index";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { WorkerAdmissionObservation } from "../../../../../packages/backend/src/orchestration/worker-admission-observation";
import { BackendStore } from "../../../../../packages/backend/src/store";
import { WebAccessService } from "../../../../desktop/electron/main/web/service";
import { createProtectedLeadFixture } from "../../../../desktop/test/fixtures/protected-lead-resume";

// Use the genuine Node host and install DOM globals before importing its renderer.
const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
const { act, cleanup, fireEvent, within } = await import("@testing-library/react");
const { ProjectAgentPanel } = await import("@agentkib/session-ui");
const { render } = await import("@/features/conversation/web-reader-test-utils");

afterAll(() => dom.teardown(globalThis));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function completion() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type LeadFixture = Awaited<ReturnType<typeof createProtectedLeadFixture>>;
type Scenario =
  | "stable"
  | "gained while running"
  | "gained after re-pause"
  | "removed before transaction"
  | "Lead affiliation changed and returned before transaction"
  | "hidden workspace";

async function pairedLead(host: LeadFixture, scenario: Scenario) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback port");
  await new Promise<void>((done) => server.close(() => done()));
  const origin = `http://127.0.0.1:${address.port}`;
  const service = new WebAccessService({
    dataDir: join(host.directory, "web"),
    staticDir: host.directory,
    scopeRuntime: () => host.handshake,
    runtimeRequest: (params) => host.rpc(RUNTIME_METHODS.webRequest, params),
    sessionRequest: async (params) => {
      if (params.host.request.operation === "lead-resume-if-paused") {
        if (scenario === "removed before transaction")
          await host.leadRequest({ operation: "lead-worker-remove", worker: "worker-B" });
        if (scenario === "Lead affiliation changed and returned before transaction") {
          const store = new BackendStore(join(host.data, "agentkib.db"));
          try {
            for (const workspaceId of ["workspace-B", host.workspaceId]) {
              store.sessions.sync(
                workspaceId,
                "claude-code",
                [
                  {
                    native_ref: host.nativeId,
                    agent: "claude-code",
                    title: "Protected Lead",
                    created_at: null,
                    updated_at: null,
                    message_count: 1,
                    git_branch: null,
                    archived: false,
                    sidechain: false,
                    availability: "readable",
                    origin: "interactive",
                  },
                ],
                false,
              );
              expect(store.sessions.get(host.sessionId)?.workspace_id).toBe(workspaceId);
            }
          } finally {
            store.close();
          }
        }
      }
      return host.rpc(RUNTIME_METHODS.sessionRequest, params);
    },
    workspaceRequest: async () =>
      [...host.workspaces]
        .filter(([id]) => scenario !== "hidden workspace" || id === host.workspaceId)
        .map(([id, path]) => ({ id, name: id, path })),
    verifiedClaudeManaged: true,
  });
  onTestFinished(() => service.dispose());
  await service.initialize();
  await service.request({
    operation: "configure",
    enabled: true,
    port: address.port,
    externalOrigin: "",
    experimentalEnabled: true,
    allowedWorkspaceIds:
      scenario === "hidden workspace" ? [host.workspaceId] : [...host.workspaces.keys()],
  });
  const api = `${origin}/api/web/v1`;
  const initial = await fetch(`${api}/access`);
  const cookie = initial.headers.getSetCookie()[0]!.split(";")[0]!;
  const { csrfToken } = await initial.json();
  const pairing = await service.request({ operation: "generate-code", access: "full" });
  const paired = await fetch(`${api}/pair`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
      "X-AgentKib-Protocol": "2",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ code: pairing.code!.value, name: "Fixture browser" }),
  });
  expect(await paired.json()).toMatchObject({ status: "approved", device: { accessMode: "full" } });
  const reads: ProjectAgentStatus[] = [];
  const commands: Response[] = [];
  const firstDisplay = completion();
  const wrote = completion();
  const client = new WebClient(async (input, options) => {
    if (typeof input !== "string") throw new Error("Expected a route string");
    const headers = new Headers(options?.headers);
    headers.set("Cookie", cookie);
    headers.set("Origin", origin);
    const response = await fetch(new URL(input, origin), { ...options, headers });
    if (input.startsWith("/api/web/v1/managed/project-agent")) {
      if (options?.method === "POST") {
        commands.push(response.clone());
        wrote.resolve();
      } else if (response.ok) {
        reads.push(await response.clone().json());
        firstDisplay.resolve();
      }
    }
    return response;
  });
  const access: Access = await client.access();
  return { client, access, reads, firstDisplay, wrote, commands };
}

it.each([
  "stable",
  "gained while running",
  "gained after re-pause",
  "removed before transaction",
  "Lead affiliation changed and returned before transaction",
  "hidden workspace",
] as const)(
  "binds the paired panel to exactly its displayed Worker membership when %s",
  async (scenario) => {
    const gainedDuringRead =
      scenario === "gained while running" || scenario === "gained after re-pause";
    const secondAlreadyAssigned =
      scenario === "removed before transaction" || scenario === "hidden workspace";
    const host = await createProtectedLeadFixture({
      deviceId: "agentkib-local-owner",
      indexedSession: scenario === "Lead affiliation changed and returned before transaction",
      additionalWorkers: [
        { sessionId: "worker-A", workspaceId: "workspace" },
        {
          sessionId: "worker-B",
          workspaceId: scenario === "removed before transaction" ? "workspace" : "workspace-B",
        },
      ],
    });
    await host.leadRequest({ operation: "lead-resume" });
    await host.leadRequest({
      operation: "lead-assign-workers",
      workers: secondAlreadyAssigned ? ["worker-A", "worker-B"] : ["worker-A"],
    });
    if (scenario !== "gained while running") await host.leadRequest({ operation: "lead-pause" });
    const web = await pairedLead(host, scenario);
    const entered = completion();
    const release = completion();
    onTestFinished(release.resolve);
    if (gainedDuringRead) {
      const overview = WorkerAdmissionObservation.prototype.overview;
      let waiting = true;
      vi.spyOn(WorkerAdmissionObservation.prototype, "overview").mockImplementation(async function (
        this: WorkerAdmissionObservation,
        ...args
      ) {
        const observed = await overview.apply(this, args);
        if (waiting && args[1].sessionId === "worker-A" && args[2]) {
          waiting = false;
          entered.resolve();
          await release.promise;
        }
        return observed;
      });
    }
    const panel = () => (
      <ProjectAgentPanel
        locale="en-US"
        selected={host.sessionId}
        choose={() => undefined}
        formatCatalogTime={(value) => value}
        client={web.client}
        device={web.access.device}
        resumeGuardVersion={web.access.projectAgentResumeGuardVersion}
      />
    );
    const opened = render(panel());
    if (gainedDuringRead) {
      await act(async () => {
        await entered.promise;
        if (scenario === "gained after re-pause")
          await host.leadRequest({ operation: "lead-resume" });
        await host.leadRequest({ operation: "lead-assign-workers", workers: ["worker-B"] });
        await host.leadRequest({ operation: "lead-pause" });
        release.resolve();
        await web.firstDisplay.promise;
      });
    }
    const screen = within(document.body);
    expect(await screen.findByRole("button", { name: "worker-1" })).toHaveAttribute(
      "data-worker-row",
      "worker-A",
    );
    const shown = web.reads[0]!.lead!;
    expect(shown.workers.map(({ sessionId }) => sessionId)).toEqual(
      scenario === "removed before transaction" ? ["worker-A", "worker-B"] : ["worker-A"],
    );

    const resume = screen.queryByRole<HTMLButtonElement>("button", { name: "Resume delegation" });
    if (resume && !resume.disabled) {
      await act(async () => {
        fireEvent.click(resume);
        await web.wrote.promise;
      });
    }
    const finalState = await host.leadRequest<ProjectAgentStatus>({ operation: "lead-status" });
    expect(finalState.lead?.paused).toBe(scenario !== "stable");
    if (
      scenario === "stable" ||
      scenario === "removed before transaction" ||
      scenario === "Lead affiliation changed and returned before transaction"
    ) {
      expect(shown.resumeGuard).toBeDefined();
      expect(web.commands.map(({ status }) => status)).toEqual([scenario === "stable" ? 200 : 409]);
      return;
    }
    expect(shown.resumeGuard).toBeUndefined();
    expect(web.commands).toHaveLength(0);
    if (!gainedDuringRead) return;
    opened.unmount();
    render(panel());
    expect(await screen.findByRole("button", { name: "worker-2" })).toHaveAttribute(
      "data-worker-row",
      "worker-B",
    );
    const freshResume = screen.getByRole("button", { name: "Resume delegation" });
    expect(freshResume).toBeEnabled();
    await act(async () => {
      fireEvent.click(freshResume);
      await web.wrote.promise;
    });
    expect(web.commands.map(({ status }) => status)).toEqual([200]);
    expect(await host.leadRequest({ operation: "lead-status" })).toMatchObject({
      lead: { paused: false },
    });
  },
);
