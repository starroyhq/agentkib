// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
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
