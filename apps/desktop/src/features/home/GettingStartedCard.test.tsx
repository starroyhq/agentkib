// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/core/api";
import { changeLocale, initializeI18n, localizeMessage, tr } from "@/core/i18n";
import type {
  AgentInstallation,
  ConversationSessionSummary,
  OnboardingState,
  RuntimeInfo,
  WorkspaceSummary,
} from "@/core/types";
import { useAppStore } from "@/stores/app-store";
import { GettingStartedCard } from "./GettingStartedCard";
import {
  clearOnboardingDismissal,
  resetOnboardingPreferenceForTest,
} from "./onboarding-preference";

vi.mock("@/core/api", () => ({ api: { updateOnboarding: vi.fn() } }));

const baseOnboarding: OnboardingState = {
  version: 1,
  acknowledged_version: 0,
  doctor_completed: false,
  repairable_count: 0,
  repair_applied: false,
};
const workspace = { id: "workspace-1", name: "northstar-api" } as WorkspaceSummary;
const otherWorkspace = { id: "workspace-2", name: "design-system" } as WorkspaceSummary;
const access = {
  status: "approved",
  protocolVersion: 2,
  experimentalEnabled: true,
  bootId: "boot",
  csrfToken: "",
  device: { id: "local", name: "Desktop", send: true, approve: true, manage: true },
} as const;

function makeSession(
  id: string,
  title: string,
  updatedAt: string,
  agent: ConversationSessionSummary["agent"] = "claude-code",
  workspaceId = workspace.id,
): ConversationSessionSummary {
  return {
    id,
    workspace_id: workspaceId,
    agent,
    title,
    availability: "readable",
    archived: false,
    sidechain: false,
    updated_at: updatedAt,
  };
}

function renderCard(props: Partial<React.ComponentProps<typeof GettingStartedCard>> = {}) {
  return render(
    <GettingStartedCard
      onboarding={baseOnboarding}
      workspaces={[]}
      access={access}
      platform="macos"
      onRuntimeChanged={vi.fn()}
      onAddWorkspace={vi.fn().mockResolvedValue(undefined)}
      onAddRoot={vi.fn().mockResolvedValue(undefined)}
      {...props}
    />,
  );
}

describe("GettingStartedCard", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    resetOnboardingPreferenceForTest();
    useAppStore.setState(useAppStore.getInitialState(), true);
    vi.mocked(api.updateOnboarding).mockReset();
  });
  afterEach(cleanup);

  it("translates an existing dismissal error when the locale changes", async () => {
    const failure = { key: "errors.providerUnavailable", detail: "offline" };
    vi.mocked(api.updateOnboarding).mockRejectedValue(failure);
    const user = userEvent.setup();
    renderCard();
    await user.click(screen.getByRole("button", { name: "Dismiss getting started guide" }));
    const englishError = localizeMessage(failure);
    const message = await screen.findByText(englishError);

    try {
      await act(() => changeLocale("zh-CN"));
      expect(screen.getByText(localizeMessage(failure))).toBe(message);
      expect(screen.queryByText(englishError)).toBeNull();
      expect(api.updateOnboarding).toHaveBeenCalledTimes(1);
    } finally {
      await act(() => changeLocale("en-US"));
    }
  });

  it("shows top 3 recent discovered sessions without doctor checklist and exits on resume", async () => {
    const dismissedRuntime = {
      onboarding: { ...baseOnboarding, acknowledged_version: 1 },
    } as RuntimeInfo;
    vi.mocked(api.updateOnboarding).mockResolvedValue(dismissedRuntime);
    useAppStore.setState({ runtime: { onboarding: baseOnboarding } as RuntimeInfo });

    const sessions: ConversationSessionSummary[] = [
      makeSession("s-old", "Oldest task", "2026-11-25T08:00:00Z", "codex"),
      makeSession("s-2", "Fix sidebar borders", "2026-11-28T07:00:00Z", "codex", otherWorkspace.id),
      makeSession("s-1", "Refactor auth queue", "2026-11-28T09:00:00Z", "claude-code"),
      makeSession("s-3", "Inspect batch import", "2026-11-27T09:00:00Z", "deepseek-harness"),
      {
        ...makeSession("s-archived", "Archived task", "2026-11-28T10:00:00Z"),
        archived: true,
      },
    ];
    const onResumeSession = vi.fn();
    const onRuntimeChanged = vi.fn();
    const user = userEvent.setup();

    renderCard({
      workspaces: [workspace, otherWorkspace],
      sessions,
      installations: [
        { agent: "claude-code", installed: true },
        { agent: "codex", installed: true },
      ] as AgentInstallation[],
      onResumeSession,
      onRuntimeChanged,
      onNewSession: vi.fn(),
      onOpenRemote: vi.fn(),
      onOpenProjectAgent: vi.fn(),
    });

    const foundHeading = screen.getByRole("heading", {
      name: tr("onboarding.foundSessions", { count: 4 }),
    });
    expect(foundHeading).toBeVisible();
    expect(document.querySelector("img:not(.ak-agent-image)")).toBeNull();
    expect(screen.getByText(tr("onboarding.workspaceCount", { count: 2 }))).toBeVisible();
    expect(screen.getByText("Refactor auth queue")).toBeVisible();
    expect(screen.getByText("Fix sidebar borders")).toBeVisible();
    expect(screen.getByText("Inspect batch import")).toBeVisible();
    expect(screen.queryByText("Oldest task")).not.toBeInTheDocument();
    expect(screen.queryByText("Archived task")).not.toBeInTheDocument();
    expect(screen.queryByText(tr("onboarding.checkResultsStep"))).not.toBeInTheDocument();
    expect(screen.queryByText(tr("onboarding.readScope"))).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", {
        name: `${tr("onboarding.resumeSession")}: Refactor auth queue`,
      }),
    );
    expect(onResumeSession).toHaveBeenCalledExactlyOnceWith(sessions[2]);
    expect(api.updateOnboarding).toHaveBeenCalledWith({ event: "dismissed" });
    expect(screen.queryByText("Refactor auth queue")).not.toBeInTheDocument();
  });

  it("shows workspace creation CTA when zero sessions and zero workspaces exist", () => {
    renderCard({ workspaces: [], sessions: [] });
    expect(screen.getByRole("heading", { name: tr("onboarding.title") })).toBeVisible();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: tr("onboarding.addWorkspace") })).toBeVisible();
    expect(screen.getByRole("button", { name: tr("home.addScanRoot") })).toBeVisible();
    expect(screen.queryByText(tr("onboarding.readScope"))).not.toBeInTheDocument();
  });

  it("prioritizes waiting, running and continuable sessions over newer history", () => {
    const latest = "2026-11-28T12:00:00Z";
    const earlier = "2026-11-26T09:00:00Z";
    renderCard({
      platform: "windows",
      sessions: [
        makeSession("read", "Newest Claude history", latest),
        makeSession("idle", "Continue the migration", earlier, "codex"),
        {
          ...makeSession("running", "Running task", latest, "codex"),
          continuation: { status: "running", executionLocation: "agentkib" },
        },
        {
          ...makeSession("waiting", "Waiting for approval", earlier, "codex"),
          continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
        },
      ],
      onResumeSession: vi.fn(),
    });
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Waiting for approval");
    expect(rows[1]).toHaveTextContent("Running task");
    expect(rows[2]).toHaveTextContent("Continue the migration");
    expect(
      within(rows[2]).getByRole("button", {
        name: `${tr("onboarding.resumeSession")}: Continue the migration`,
      }),
    ).toHaveClass("bg-primary");
    expect(screen.queryByText("Newest Claude history")).not.toBeInTheDocument();
  });

  it("lets Windows users browse Claude history and gives the primary action to adding a folder", async () => {
    const onResumeSession = vi.fn();
    const onAddRoot = vi.fn().mockResolvedValue(undefined);
    const session = makeSession("claude-history", "Claude history", "2026-11-28T09:00:00Z");
    renderCard({
      platform: "windows",
      workspaces: [workspace],
      sessions: [session],
      installations: [{ agent: "claude-code", installed: true }] as AgentInstallation[],
      onResumeSession,
      onNewSession: vi.fn(),
      onAddRoot,
    });
    expect(
      screen.queryByRole("button", { name: `${tr("onboarding.resumeSession")}: Claude history` }),
    ).not.toBeInTheDocument();
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("View only");
    const open = within(row).getByRole("button", { name: "Open session: Claude history" });
    expect(open).not.toHaveClass("bg-primary");
    const addFolder = screen.getByRole("button", { name: tr("onboarding.addFolder") });
    expect(addFolder).toHaveClass("bg-primary");
    await userEvent.click(addFolder);
    expect(onAddRoot).toHaveBeenCalledOnce();
    await userEvent.click(open);
    expect(onResumeSession).toHaveBeenCalledExactlyOnceWith(session);
  });

  it.each([access, undefined])(
    "offers a supported new session when only history is available (%j)",
    (hostAccess) => {
      renderCard({
        access: hostAccess,
        platform: "windows",
        workspaces: [workspace],
        sessions: [makeSession("claude-history", "Claude history", "2026-11-28T09:00:00Z")],
        installations: [{ agent: "codex", installed: true }] as AgentInstallation[],
        onResumeSession: vi.fn(),
        onNewSession: vi.fn(),
      });
      expect(screen.getByRole("button", { name: tr("sessions.newConversation") })).toHaveClass(
        "bg-primary",
      );
      expect(screen.getByRole("button", { name: tr("onboarding.addFolder") })).not.toHaveClass(
        "bg-primary",
      );
    },
  );

  it("wires connect phone and project agent entry cards", async () => {
    const onOpenRemote = vi.fn();
    const onOpenProjectAgent = vi.fn();
    const user = userEvent.setup();
    renderCard({
      workspaces: [workspace],
      sessions: [makeSession("s-1", "Refactor auth queue", "2026-11-28T09:00:00Z")],
      remoteConnected: false,
      onOpenRemote,
      onOpenProjectAgent,
    });
    expect(screen.getByText(tr("onboarding.remoteDisconnected"))).toBeVisible();
    expect(screen.getByText(tr("onboarding.assignableSessions", { count: 1 }))).toBeVisible();
    await user.click(screen.getByRole("button", { name: tr("onboarding.scanToConnect") }));
    await user.click(screen.getByRole("button", { name: tr("onboarding.buildTeam") }));
    expect(onOpenRemote).toHaveBeenCalledOnce();
    expect(onOpenProjectAgent).toHaveBeenCalledOnce();
  });

  it("persists dismissal, hides acknowledged guides, and reopens after restart", async () => {
    const runtime = { onboarding: { ...baseOnboarding, acknowledged_version: 1 } } as RuntimeInfo;
    vi.mocked(api.updateOnboarding).mockResolvedValue(runtime);
    const onRuntimeChanged = vi.fn();
    const user = userEvent.setup();
    const { rerender } = renderCard({ onRuntimeChanged });

    await user.click(screen.getByRole("button", { name: "Dismiss getting started guide" }));
    expect(api.updateOnboarding).toHaveBeenCalledWith({ event: "dismissed" });
    expect(onRuntimeChanged).toHaveBeenCalledWith(runtime);

    rerender(
      <GettingStartedCard
        onboarding={runtime.onboarding}
        workspaces={[]}
        onRuntimeChanged={onRuntimeChanged}
        onAddWorkspace={vi.fn().mockResolvedValue(undefined)}
        onAddRoot={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByText(tr("onboarding.title"))).toBeNull();

    act(() => clearOnboardingDismissal());
    rerender(
      <GettingStartedCard
        onboarding={baseOnboarding}
        workspaces={[]}
        onRuntimeChanged={onRuntimeChanged}
        onAddWorkspace={vi.fn().mockResolvedValue(undefined)}
        onAddRoot={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByRole("heading", { name: tr("onboarding.title") })).toBeVisible();
  });
});
