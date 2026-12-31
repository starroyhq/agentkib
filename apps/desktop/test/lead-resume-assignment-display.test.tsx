// @vitest-environment node
import "@testing-library/jest-dom/vitest";
import { join } from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import type { ConversationSessionSummary, ProjectAgentStatus } from "@agentkib/web-client";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { WebAccessService } from "../electron/main/web/service";
import { createProtectedLeadFixture } from "./fixtures/protected-lead-resume";

const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
await import("../src/test/test-setup");
const { initializeI18n } = await import("../src/core/i18n");
const { render } = await import("../src/features/sessions/conversation/desktop-reader-test-utils");
const { AppDialogProvider } = await import("../src/components/AppDialogProvider");
const { SessionWorkerAssignmentDialog } =
  await import("../src/features/sessions/SessionWorkerAssignmentDialog");
const { completeDelegationDisplay } = await import("@agentkib/session-ui");
const { act, cleanup, fireEvent, within } = await import("@testing-library/react");
const desktop = window.agentkibDesktop;
await initializeI18n("en-US");

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "agentkibDesktop", { configurable: true, value: desktop });
  vi.restoreAllMocks();
});
afterAll(() => dom.teardown(globalThis));

it.each([
  [[], [], true],
  [["worker-A", "worker-B"], ["worker-B", "worker-A"], true],
  [["worker-A", "worker-B"], ["worker-A"], false],
  [["worker-A"], ["worker-A", "worker-B"], false],
  [["worker-A"], ["worker-B"], false],
  [["worker-A", "worker-B"], ["worker-A", "worker-A"], false],
] as const)(
  "checks authoritative members %j against displayed identities %j",
  (members, shown, expected) => {
    const display = {
      members: members.map((id) => ({ sessionId: id, label: id })),
      workspaceIds: ["workspace"],
      approvals: [],
      answers: false,
    };
    expect(completeDelegationDisplay(display, shown, new Set(["workspace"]))).toBe(expected);
    expect(completeDelegationDisplay(display, shown, new Set(["elsewhere"]))).toBe(false);
  },
);

it.each([
  "empty",
  "expanded",
  "hidden",
  "replaced",
  "ambiguous alias",
  "complete",
  "changed on click",
] as const)(
  "binds actual desktop assignment rows and scope before recovery: %s",
  async (mode) => {
    const owner = "agentkib-local-owner";
    const host = await createProtectedLeadFixture({
      deviceId: owner,
      additionalWorkers: [
        { sessionId: "worker-A", workspaceId: "workspace" },
        { sessionId: "worker-B", workspaceId: "workspace-B" },
      ],
    });
    const { sessionId, workspaceId } = host;
    const call = (operation: string, params: Record<string, unknown> = {}) =>
      host.rpc<ProjectAgentStatus>(RUNTIME_METHODS.sessionRequest, {
        host: {
          target: "claude-code",
          request: { operation, sessionId, deviceId: owner, ...params },
        },
      });
    async function assignNext(next: "worker-A" | "worker-B", previous?: "worker-A") {
      const guard = (await call("lead-status")).lead?.resumeGuard;
      if (!guard) throw new Error("Expected a protected pause before changing the assignments");
      expect(
        await call("lead-resume-if-paused", {
          expectedPauseId: guard.pauseId,
          expectedContext: guard.context,
        }),
      ).toMatchObject({ resumeOutcome: "applied" });
      if (previous) await call("lead-worker-remove", { worker: previous });
      await call("lead-assign-workers", { workers: [next] });
      await call("lead-pause");
      expect((await call("lead-status")).lead?.workers.map(({ sessionId }) => sessionId)).toEqual([
        next,
      ]);
    }
    if (mode === "replaced") await assignNext("worker-A");
    if (mode === "complete" || mode === "hidden" || mode === "ambiguous alias")
      await assignNext("worker-B");

    const session: ConversationSessionSummary = {
      id: sessionId,
      agent: "claude-code",
      workspace_id: workspaceId,
      title: "Project Agent",
      availability: "readable",
      archived: false,
      sidechain: false,
      orchestration: {
        role: "lead",
        workers: mode === "empty" || mode === "expanded" || mode === "changed on click" ? 0 : 1,
        paused: true,
        reason: "user-paused",
      },
    };
    const workerA = { ...session, id: "worker-A", title: "Worker A", orchestration: undefined };
    const workerB = { ...workerA, id: "worker-B", title: "Worker B", workspace_id: "workspace-B" };
    const sessions =
      mode === "hidden"
        ? [session]
        : [
            session,
            mode === "ambiguous alias" ? { ...workerA, indexedSessionIds: [workerB.id] } : workerA,
            workerB,
          ];
    const shown = Promise.withResolvers<void>();
    const writes = vi.fn();
    let changed = false;
    const service = new WebAccessService({
      dataDir: join(host.directory, "web"),
      staticDir: host.directory,
      scopeRuntime: () => host.handshake,
      verifiedClaudeManaged: true,
      receiptRequest: async () => ({ found: false }),
      sessionRequest: async (envelope) => {
        const request = envelope.host.request;
        if (request.operation === "lead-resume-if-paused") writes(request);
        const status = await host.rpc(RUNTIME_METHODS.sessionRequest, envelope);
        if (request.operation === "lead-assignment-options" && !changed) {
          changed = true;
          if (mode === "expanded" || mode === "replaced")
            await assignNext("worker-B", mode === "replaced" ? "worker-A" : undefined);
        }
        return status;
      },
    });
    onTestFinished(() => service.dispose());
    await service.initialize();
    Object.defineProperty(window, "agentkibDesktop", {
      configurable: true,
      value: {
        ...desktop,
        claude: {
          request: async (input: Record<string, unknown>) => {
            const result = await service.localClaude(input);
            if (input.operation === "lead-status") shown.resolve();
            return result;
          },
        },
      },
    });
    const openPanel = vi.fn();
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={session}
          sessions={sessions}
          onClose={() => undefined}
          onOpenLeadPanel={openPanel}
        />
      </AppDialogProvider>,
    );
    const view = within(document.body);
    await act(async () => {
      await shown.promise;
    });
    const resume = view.queryByRole("button", { name: "Resume delegation" });
    const succeeds = mode === "empty" || mode === "complete";
    if (succeeds || mode === "changed on click") expect(resume).toBeEnabled();
    if (mode === "complete") {
      expect(view.getByRole("button", { name: "Worker B" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(view.getByRole("list", { name: "Workspace" })).toHaveTextContent("workspace-B");
    }
    if (mode === "changed on click") await assignNext("worker-B");
    if (resume)
      await act(async () => {
        fireEvent.click(resume);
      });
    expect((await call("lead-status")).lead?.paused).toBe(!succeeds);
    if (!succeeds) {
      if (mode === "changed on click") {
        expect(await view.findByRole("alert")).toHaveTextContent("Delegation state changed");
      } else {
        expect(resume).toBeNull();
        const panelButton = await view.findByRole("button", { name: "Project Agent panel" });
        fireEvent.click(panelButton);
        expect(openPanel).toHaveBeenCalledExactlyOnceWith(session.id);
      }
      expect(writes).not.toHaveBeenCalled();
    } else expect(writes).toHaveBeenCalledTimes(1);
  },
  15_000,
);
