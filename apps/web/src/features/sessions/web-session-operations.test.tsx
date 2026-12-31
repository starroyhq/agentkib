// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionOperations } from "@agentkib/session-ui";
import { sessionProviderDeclaration } from "@agentkib/web-client";
import { render } from "@/features/conversation/web-reader-test-utils";
import { dictionaries } from "@/features/conversation/i18n";
import type { useSession } from "@/features/conversation/web-session-context";

afterEach(cleanup);

function makeSession(overrides: Partial<ReturnType<typeof useSession>> = {}) {
  return {
    selected: "session-agy",
    current: {
      id: "session-agy",
      agent: "antigravity",
      projectAgent: { lead: false, worker: false },
    },
    locale: "en-US",
    online: true,
    busy: false,
    access: {
      status: "approved",
      bootId: "boot",
      device: {
        id: "device",
        name: "Phone",
        accessMode: "full",
        send: true,
        approve: true,
        manage: true,
        advancedControl: true,
      },
    },
    capabilities: {
      sessionId: "session-agy",
      features: {},
      provider: {
        ...sessionProviderDeclaration("antigravity")!,
        projectAgent: { lead: false, worker: false },
      },
    },
    choose: vi.fn(),
    formatCatalogTime: vi.fn(),
    setModal: vi.fn(),
    refresh: vi.fn(),
    ...overrides,
  } as unknown as ReturnType<typeof useSession>;
}

describe("Web SessionOperations Project Agent release entry", () => {
  it("hides Project Agent for regular unsupported sessions and keeps a single release-only entry for an existing Lead on Paired Web", async () => {
    const projectAgentClient = {
      projectAgent: vi.fn(async () => ({
        lead: {
          sessionId: "session-agy",
          paused: true,
          reason: "platform-unsupported",
          scope: { workspaceIds: ["w1"], policies: [], maxLanes: 4, maxAutoTurns: 25 },
          workers: [
            {
              name: "w1",
              sessionId: "worker-1",
              status: "unavailable" as const,
              title: "Worker One",
              lastReportAt: null,
            },
          ],
          pendingReports: 1,
        },
      })),
      manageProjectAgent: vi.fn(async () => ({ lead: null })),
    };

    // Regular session with host projectAgent.lead === false: hidden on Web.
    const regularView = render(
      <SessionOperations
        open
        onOpenChange={vi.fn()}
        session={{ ...makeSession(), t: dictionaries["en-US"] }}
        projectAgentClient={projectAgentClient}
        ExecutionControls={({ shortcuts }) => <section>{shortcuts}</section>}
      />,
    );
    expect(screen.queryByRole("heading", { name: "Project Agent" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop being a Project Agent" }),
    ).not.toBeInTheDocument();
    expect(projectAgentClient.projectAgent).not.toHaveBeenCalled();
    regularView.unmount();

    // Existing Lead on unsupported platform without manage permission: hidden on Web.
    const readOnlyView = render(
      <SessionOperations
        open
        onOpenChange={vi.fn()}
        session={{
          ...makeSession({
            current: {
              id: "session-agy",
              agent: "antigravity",
              projectAgent: { lead: false, worker: false },
              orchestration: { role: "lead", workers: 1, paused: true },
            } as ReturnType<typeof useSession>["current"],
            access: {
              status: "approved",
              bootId: "boot",
              device: { id: "device", name: "Phone", send: true, approve: true, manage: false },
            } as ReturnType<typeof useSession>["access"],
          }),
          t: dictionaries["en-US"],
        }}
        projectAgentClient={projectAgentClient}
        ExecutionControls={({ shortcuts }) => <section>{shortcuts}</section>}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Stop being a Project Agent" }),
    ).not.toBeInTheDocument();
    readOnlyView.unmount();

    // Existing Lead on unsupported platform with manage permission: keeps release-only entry on Web.
    render(
      <SessionOperations
        open
        onOpenChange={vi.fn()}
        session={{
          ...makeSession({
            current: {
              id: "session-agy",
              agent: "antigravity",
              projectAgent: { lead: false, worker: false },
              orchestration: { role: "lead", workers: 1, paused: true },
            } as ReturnType<typeof useSession>["current"],
          }),
          t: dictionaries["en-US"],
        }}
        projectAgentClient={projectAgentClient}
        ExecutionControls={({ shortcuts }) => <section>{shortcuts}</section>}
      />,
    );
    const releaseBtn = await screen.findByRole("button", { name: "Stop being a Project Agent" });
    expect(releaseBtn).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause delegation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change settings…" })).not.toBeInTheDocument();
    expect(screen.queryByText("Worker One")).not.toBeInTheDocument();

    fireEvent.click(releaseBtn);
    fireEvent.click(screen.getByRole("button", { name: "Stop being a Project Agent" }));
    await waitFor(() =>
      expect(projectAgentClient.manageProjectAgent).toHaveBeenCalledWith({
        sessionId: "session-agy",
        operation: "release",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Project Agent" })).not.toBeInTheDocument(),
    );
  });
});

describe("Web SessionOperations quota delegation", () => {
  it.each([
    {
      label: "a verified Devin quota hold",
      agent: "devin",
      mode: "devin-print",
      reason: "usage-limit",
      currentLive: true,
      resumes: false,
      advertised: true,
    },
    {
      label: "a DSH quota hold",
      agent: "deepseek-harness",
      mode: "dsh-follower",
      reason: "usage-limit",
      currentLive: true,
      resumes: false,
      advertised: true,
    },
    {
      label: "an explicit Devin pause",
      agent: "devin",
      mode: "devin-print",
      reason: "user-paused",
      currentLive: true,
      resumes: true,
      advertised: true,
    },
    {
      label: "an explicit pause without access negotiation",
      agent: "devin",
      mode: "devin-print",
      reason: "user-paused",
      currentLive: true,
      resumes: false,
      advertised: false,
    },
    {
      label: "a Devin live frame for a different session",
      agent: "devin",
      mode: "devin-print",
      reason: "usage-limit",
      currentLive: false,
      resumes: false,
      advertised: true,
    },
  ] as const)(
    "shows the permitted recovery for $label",
    async ({ agent, mode, reason, currentLive, resumes, advertised }) => {
      const selected = "lead";
      const resumeGuard = {
        version: 1,
        pauseId: "d8eabc7e-e63c-4966-8a4c-91cdd9db13cc",
        context: "a".repeat(64),
      };
      const projectAgentClient = {
        projectAgent: vi.fn(async () => ({
          resumeGuardVersion: 1,
          lead: {
            sessionId: selected,
            paused: true,
            reason,
            scope: { workspaceIds: ["w1"], policies: [], maxLanes: 4, maxAutoTurns: 25 },
            workers: [],
            ...(reason === "user-paused" && { resumeGuard }),
          },
        })),
        manageProjectAgent: vi.fn(async () => ({ resumeOutcome: "applied" })),
      };
      const session = makeSession({
        selected,
        access: {
          ...makeSession().access!,
          projectAgentResumeGuardVersion: advertised ? 1 : undefined,
        },
        current: {
          id: selected,
          agent,
          projectAgent: { lead: true, worker: true },
          orchestration: { role: "lead", workers: 0, paused: true, reason },
        } as ReturnType<typeof useSession>["current"],
        live: {
          sessionId: currentLive ? selected : "previous-lead",
          executionMode: mode,
          status: "idle",
          revision: 2,
          sendEnabled: true,
          approvals: [],
        },
        capabilities: undefined,
      });
      render(
        <SessionOperations
          open
          onOpenChange={vi.fn()}
          session={{ ...session, t: dictionaries["en-US"] }}
          projectAgentClient={projectAgentClient}
          ExecutionControls={({ shortcuts }) => <section>{shortcuts}</section>}
        />,
      );
      expect((await screen.findAllByText("0 workers · Delegation paused"))[0]).toBeVisible();
      const button = screen.queryByRole("button", { name: "Resume delegation" });
      if (!resumes) {
        expect(button).not.toBeInTheDocument();
        expect(
          screen.getAllByText(
            advertised
              ? /Project Agent hit its usage limit/
              : "Update AgentKib on the host to resume delegation here.",
          )[0],
        ).toBeVisible();
        expect(projectAgentClient.manageProjectAgent).not.toHaveBeenCalled();
      } else {
        expect(button).toBeEnabled();
        await act(async () => fireEvent.click(button!));
        expect(projectAgentClient.manageProjectAgent).toHaveBeenCalledExactlyOnceWith({
          sessionId: selected,
          operation: "resume-if-paused",
          expectedPauseId: resumeGuard.pauseId,
          expectedContext: resumeGuard.context,
        });
      }
    },
  );
});
