// @vitest-environment node
import "@testing-library/jest-dom/vitest";
import { join } from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import type { ConversationSessionSummary, ProjectAgentStatus } from "@agentkib/web-client";
import { AttachmentStore } from "../electron/main/web/attachments";
import { localClaudeRequest } from "../electron/main/web/local-claude";
import { createProtectedLeadFixture } from "./fixtures/protected-lead-resume";

// The runtime needs its Node module graph. Load the renderer after installing DOM globals.
const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
await import("../src/test/test-setup");
const { initializeI18n } = await import("../src/core/i18n");
await initializeI18n("en-US");
const { act, cleanup, fireEvent, within } = await import("@testing-library/react");
const { ProjectAgentPanel } = await import("@agentkib/session-ui");
const { AppDialogProvider } = await import("../src/components/AppDialogProvider");
const { SessionWorkerAssignmentDialog } =
  await import("../src/features/sessions/SessionWorkerAssignmentDialog");
const { desktopProjectAgentClient } =
  await import("../src/features/sessions/conversation/features/sessions/project-agent-adapter");
const { render } = await import("../src/features/sessions/conversation/desktop-reader-test-utils");
const bridge = window.agentkibDesktop;

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "agentkibDesktop", { configurable: true, value: bridge });
  vi.restoreAllMocks();
});
afterAll(() => dom.teardown(globalThis));

it.each([
  ["wide panel", "same pause"],
  ["wide panel", "same reason replaced"],
  ["wide panel", "before click"],
  ["narrow panel", "authorization replaced"],
  ["narrow panel", "reauthorize"],
  ["assignment", "same pause"],
  ["assignment", "same reason replaced"],
  ["assignment", "before click"],
] as const)(
  "binds a real %s to the SQLite pause through desktop IPC after %s",
  async (surface, change) => {
    const host = await createProtectedLeadFixture();
    const { sessionId, workspaceId } = host;
    const session = {
      id: sessionId,
      agent: "claude-code",
      title: "Fixture Project Agent",
      workspace_id: workspaceId,
      availability: "readable",
      archived: false,
      sidechain: false,
      orchestration: { role: "lead", workers: 0, paused: true, reason: "user-paused" },
    } as ConversationSessionSummary;
    if (change === "reauthorize") await host.leadRequest({ operation: "schedule-invalidate" });
    const writes = vi.fn();
    const reply = vi.fn();
    const shown = vi.fn();
    let finishCommand!: () => void;
    const commandSettled = new Promise<void>((resolve) => {
      finishCommand = resolve;
    });
    const request = (input: Record<string, unknown>) =>
      localClaudeRequest(
        {
          managed: async (params) => {
            const { operation } = params as { operation: string };
            if (
              operation === "lead-resume" ||
              operation === "lead-resume-if-paused" ||
              operation === "lead-reauthorize-if-paused"
            ) {
              writes(params);
              if (change === "same reason replaced") {
                await host.leadRequest({
                  operation: "lead-resume",
                  authorizedWorkspaceIds: [workspaceId],
                });
                await host.leadRequest({ operation: "lead-pause" });
              } else if (change === "authorization replaced") {
                await host.leadRequest({ operation: "schedule-invalidate" });
              }
            }
            const result = await host.rpc(RUNTIME_METHODS.sessionRequest, {
              host: { target: "claude-code", request: params },
            });
            if (operation === "lead-status") shown(result);
            return result;
          },
          runtime: (params) => host.rpc("web.request", params),
          receipt: async () => ({ found: false }),
          attachments: new AttachmentStore(join(host.directory, "attachments")),
        },
        input,
      ).then((result) => {
        if (
          input.operation === "lead-resume-if-paused" ||
          input.operation === "lead-reauthorize-if-paused"
        ) {
          reply(result);
          finishCommand();
        }
        return result;
      });
    Object.defineProperty(window, "agentkibDesktop", {
      configurable: true,
      value: { ...bridge, claude: { request } },
    });

    render(
      surface === "assignment" ? (
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={session}
            sessions={[session]}
            onClose={() => undefined}
          />
        </AppDialogProvider>
      ) : (
        <ProjectAgentPanel
          locale="en-US"
          selected={sessionId}
          choose={() => undefined}
          formatCatalogTime={(value) => value}
          client={desktopProjectAgentClient}
          compactDrawerMode={surface === "narrow panel"}
        />
      ),
    );
    const screen = within(document.body);
    const button = await screen.findByRole("button", {
      name: change === "reauthorize" ? "Reauthorize delegation" : "Resume delegation",
    });
    const guard = (shown.mock.lastCall?.[0] as ProjectAgentStatus | undefined)?.lead?.resumeGuard;
    expect(guard).toBeDefined();
    if (change === "before click") {
      await host.leadRequest({ operation: "lead-resume", authorizedWorkspaceIds: [workspaceId] });
      await host.leadRequest({ operation: "lead-pause" });
      fireEvent.click(button);
      expect(await screen.findByText(/Delegation state changed/)).toBeVisible();
      expect(writes).not.toHaveBeenCalled();
      expect(await host.leadRequest({ operation: "lead-status" })).toMatchObject({
        lead: { paused: true, reason: "user-paused" },
      });
      return;
    }
    await act(async () => {
      fireEvent.click(button);
      await commandSettled;
    });
    expect(writes).toHaveBeenCalledExactlyOnceWith({
      operation: change === "reauthorize" ? "lead-reauthorize-if-paused" : "lead-resume-if-paused",
      sessionId,
      deviceId: "agentkib-local-owner",
      expectedPauseId: guard?.pauseId,
      expectedContext: guard?.context,
    });
    const final = await host.leadRequest<ProjectAgentStatus>({ operation: "lead-status" });
    if (change.endsWith("replaced")) {
      expect(final.lead).toMatchObject({
        paused: true,
        reason: change === "authorization replaced" ? "authorization-changed" : "user-paused",
      });
      expect(reply).toHaveBeenCalledExactlyOnceWith({ error: "stale_state" });
      expect(await screen.findByText(/Delegation state changed/)).toBeVisible();
    } else {
      expect(final.lead).toMatchObject({ paused: false, reason: null });
      expect(reply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ resumeOutcome: "applied" }),
      );
    }
  },
);
