// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { changeLocale, initializeI18n, tr } from "@/core/i18n";
import { AgentsPage } from "./AgentsPage";
import { bindAgentProviderPolicy } from "./agent-provider-policy";
import type { ComponentProps } from "react";
import type { AgentKind, ProviderStatus, WorkspaceSummary } from "@/core/types";
import { useAgentViewStore } from "./agent-view-store";

vi.mock("@/lib/usePathDisplay", () => ({
  usePathDisplay: () => (path: string) => path.replace(/^\/fixture\/home(?=\/|$)/, "~"),
}));
const workspace = (agent: AgentKind, id = agent): WorkspaceSummary => ({
  id,
  name: `${id} project`,
  path: `/fixture/home/${id}`,
  status: "healthy",
  asset_count: 0,
  warning_count: 0,
  sources: [{ agent, evidence: "session-cwd", session_count: 1 }],
});
const props = (): ComponentProps<typeof AgentsPage> => ({
  installations: [
    { agent: "codex", installed: true, configured: true, warnings: [] },
    { agent: "claude-code", installed: true, configured: true, warnings: [] },
  ],
  assets: [],
  workspaces: [],
  remoteGateways: [],
  filter: "all",
  onSelectedAgentChange: vi.fn(),
  onOpen: vi.fn().mockResolvedValue(undefined),
});
// Same failure shape returned by collectUsage when Claude's stats cache is missing.
const unavailableClaudeUsage: ProviderStatus = {
  agent: "claude-code",
  available: false,
  imported_events: 0,
  quality: "incomplete",
  error_key: "errors.providerUnavailable",
  error: "ENOENT: no such file or directory, open '/fixture/home/.claude/stats-cache.json'",
};

describe("AgentsPage", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => useAgentViewStore.setState({ query: "", sort: "status", sections: {} }));
  afterEach(async () => {
    cleanup();
    await changeLocale("en-US");
  });

  it("keeps supported switches in place and limits them to Agents installed or with local data", async () => {
    const user = userEvent.setup();
    const base = props();
    const agent = {
      agent: "antigravity",
      installed: true,
      configured: true,
      version: "1.8.2",
      warnings: [],
    } as const;
    const changes = vi.fn();
    function Example() {
      const [enabled, setEnabled] = useState(true);
      return (
        <AgentsPage
          {...base}
          installations={[
            ...base.installations,
            { ...agent, warnings: [] },
            { agent: "devin", installed: false, configured: true, warnings: [] },
            { agent: "deepseek-harness", installed: false, configured: true, warnings: [] },
            { agent: "cursor", installed: false, configured: true, warnings: [] },
          ]}
          workspaces={enabled ? [workspace("antigravity")] : []}
          selectedAgent="codex"
          agentSwitchSettings={{
            antigravity: {
              enabled,
              change: async (next) => {
                changes(next);
                setEnabled(next);
              },
            },
            devin: { enabled: false },
          }}
        />
      );
    }
    render(<Example />);
    const sidebar = within(screen.getByRole("complementary", { name: tr("nav.agents") }));
    const toggle = sidebar.getByRole("switch", { name: "Enable Antigravity" });
    for (const name of ["Codex", "Claude Code", "DeepSeek Harness", "Cursor"]) {
      const readOnly = sidebar.getByRole("switch", { name: `Enable ${name}` });
      expect(readOnly.matches(":disabled")).toBe(true);
      expect(readOnly.getAttribute("aria-checked")).toBe("true");
      expect(readOnly.getAttribute("title")).toBeNull();
    }
    expect(sidebar.getByRole("switch", { name: "Enable Devin" }).matches(":disabled")).toBe(true);
    const rows = sidebar.getAllByRole("listitem");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.click(toggle);
    expect(changes).toHaveBeenCalledExactlyOnceWith(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(sidebar.getAllByRole("listitem")).toEqual(rows);
    expect(base.onSelectedAgentChange).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    const row = sidebar.getByRole("button", { name: /Antigravity Disabled/ });
    await user.click(row);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Local data kept")).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByText("1.8.2")).toBeNull();
    await user.click(screen.getAllByRole("switch", { name: "Enable Antigravity" })[1]!);
    expect(changes.mock.calls).toEqual([[false], [true]]);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks only about the supplied active objects before disabling, capped at three", async () => {
    const user = userEvent.setup();
    const confirm = vi.fn().mockResolvedValue(undefined);
    const change = vi.fn().mockResolvedValue({
      confirm,
      objects: [
        { id: "worker", title: "Review notes", kind: "worker" },
        { id: "lead", title: "Ship update", kind: "lead" },
        { id: "worker2", title: "Check build", kind: "worker" },
        { id: "running", title: "Read fixtures", kind: "running" },
      ],
    });
    const base = props();
    render(
      <AgentsPage
        {...base}
        selectedAgent="codex"
        installations={[
          ...base.installations,
          { agent: "devin", installed: false, configured: true, warnings: [] },
          { agent: "antigravity", installed: false, configured: false, warnings: [] },
        ]}
        agentSwitchSettings={{
          devin: { enabled: true, change },
          antigravity: { enabled: true, change },
        }}
      />,
    );
    expect(screen.queryByRole("switch", { name: "Enable Antigravity" })).toBeNull();
    const toggle = screen.getByRole("switch", { name: "Enable Devin" });
    await user.click(toggle);
    const dialog = within(await screen.findByRole("alertdialog", { name: "Disable Devin?" }));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(dialog.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Ship updateProject Agent",
      "Read fixturesRunning",
      "Review notesWorker",
      "1 more",
    ]);
    expect(confirm).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(toggle));
    await user.click(toggle);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disable" }),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("uses the host's forced state, revision and confirmation count", async () => {
    const user = userEvent.setup();
    const token = "fixture-confirmation";
    const rows = [
      {
        agent: "antigravity",
        enabled: false,
        savedEnabled: true,
        forcedOff: true,
        canChange: false,
        revision: 0,
      },
      {
        agent: "devin",
        enabled: true,
        savedEnabled: true,
        forcedOff: false,
        canChange: true,
        revision: 2,
      },
    ] as const;
    const change = vi
      .fn()
      .mockResolvedValueOnce({
        status: "confirmation-required",
        providers: rows,
        impact: {
          agent: "devin",
          revision: 2,
          total: 5,
          confirmationToken: token,
          objects: [
            { id: "lead", title: "Lead", kind: "lead" },
            { id: "running", title: "Running", kind: "running" },
            { id: "worker", title: "Worker", kind: "worker" },
          ],
        },
      })
      .mockResolvedValueOnce({ status: "ok", providers: rows });
    const base = props();
    render(
      <AgentsPage
        {...base}
        installations={rows.map(({ agent }) => ({
          agent,
          installed: true,
          configured: true,
          warnings: [],
        }))}
        agentSwitchSettings={bindAgentProviderPolicy([...rows], change)}
        selectedAgent="antigravity"
      />,
    );
    for (const toggle of screen.getAllByRole("switch", { name: "Enable Antigravity" })) {
      expect(toggle.matches(":disabled")).toBe(true);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(toggle.getAttribute("title")).toBeNull();
    }
    expect(screen.getByText("Local data kept")).toBeTruthy();
    const devin = screen.getByRole("switch", { name: "Enable Devin" });
    await user.click(devin);
    const dialog = within(await screen.findByRole("alertdialog", { name: "Disable Devin?" }));
    expect(dialog.getByText("2 more")).toBeTruthy();
    expect(devin.getAttribute("aria-checked")).toBe("true");
    await user.click(dialog.getByRole("button", { name: "Disable" }));
    expect(change.mock.calls).toEqual([
      [{ action: "change", agent: "devin", enabled: false, expectedRevision: 2 }],
      [
        {
          action: "change",
          agent: "devin",
          enabled: false,
          expectedRevision: 2,
          confirmationToken: token,
        },
      ],
    ]);
  });

  it("renders OpenCode without unsupported usage UI", () => {
    render(
      <AgentsPage
        installations={[
          {
            agent: "opencode",
            installed: true,
            configured: true,
            warnings: [],
          },
        ]}
        assets={[]}
        workspaces={[]}
        remoteGateways={[]}
        onOpen={vi.fn().mockResolvedValue(undefined)}
        filter="all"
        selectedAgent="opencode"
        onSelectedAgentChange={vi.fn()}
      />,
    );

    expect(screen.getAllByText("OpenCode").length).toBeGreaterThan(0);
    expect(screen.queryByRole("tab", { name: "Usage" })).toBeNull();
  });
  it("selects the first Agent with data only after initial sources settle", () => {
    const base = { ...props(), workspaces: [workspace("claude-code")] };
    const view = render(<AgentsPage {...base} loading={{ assets: true }} />);
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    view.rerender(<AgentsPage {...base} loading={{ assets: false }} />);
    expect(screen.getByRole("heading", { name: /^Claude Code / })).toBeTruthy();
    expect(base.onSelectedAgentChange).not.toHaveBeenCalled();
    expect(screen.getByText("claude-code project")).toBeTruthy();
  });

  it("chooses the first Agent with data after a failed initial source succeeds on retry", () => {
    const base = props();
    const view = render(<AgentsPage {...base} errors={{ workspaces: true }} />);
    view.rerender(
      <AgentsPage
        {...base}
        workspaces={[workspace("claude-code")]}
        errors={{ workspaces: false }}
      />,
    );
    expect(screen.getByRole("heading", { name: /^Claude Code / })).toBeTruthy();
    expect(base.onSelectedAgentChange).not.toHaveBeenCalled();
  });

  it("keeps a deliberate selection when a failed source succeeds on retry", () => {
    const base = props();
    const view = render(<AgentsPage {...base} errors={{ workspaces: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Codex / }));
    view.rerender(
      <AgentsPage
        {...base}
        workspaces={[workspace("claude-code")]}
        errors={{ workspaces: false }}
      />,
    );
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    expect(base.onSelectedAgentChange).toHaveBeenCalledExactlyOnceWith("codex");
  });

  it("keeps an explicit selection even when another Agent has data", () => {
    render(
      <AgentsPage {...props()} selectedAgent="codex" workspaces={[workspace("claude-code")]} />,
    );
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    expect(screen.queryByText("claude-code project")).toBeNull();
  });

  it("keeps the selected Agent on the right when a search filters it out of the list (U167)", () => {
    const onSelectedAgentChange = vi.fn();
    render(
      <AgentsPage
        {...props()}
        selectedAgent="codex"
        onSelectedAgentChange={onSelectedAgentChange}
      />,
    );
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    act(() => useAgentViewStore.getState().setQuery("Claude"));
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    expect(onSelectedAgentChange).not.toHaveBeenCalledWith("claude-code");
  });

  it("keeps only search above the groups and puts installed Agents with data first", () => {
    useAgentViewStore.setState({ sort: "name" });
    render(
      <AgentsPage
        {...props()}
        selectedAgent="codex"
        workspaces={[workspace("claude-code")]}
        onFilterChange={vi.fn()}
      />,
    );
    const sidebar = screen.getByRole("complementary", { name: tr("nav.agents") });
    expect(within(sidebar).getByRole("textbox", { name: tr("common.search") })).toBeTruthy();
    expect(within(sidebar).queryByRole("combobox")).toBeNull();
    const agents = within(sidebar).getAllByRole("button");
    expect(agents[0].textContent).toMatch(/^Claude Code/);
    expect(agents[1].textContent).toMatch(/^Codex/);
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
  });

  it.each(["assets", "gateways", "usage"] as const)(
    "also orders installed Agents by %s data without requiring a local workspace",
    (source) => {
      const base = props();
      render(
        <AgentsPage
          {...base}
          selectedAgent="codex"
          installations={[
            ...base.installations,
            {
              agent: "hermes",
              installed: true,
              configured: true,
              warnings: [],
            },
          ]}
          assets={
            source === "assets"
              ? [
                  {
                    id: "guide",
                    agent: "claude-code",
                    scope: "agent-home",
                    kind: "instruction",
                    name: "Guide",
                    path: "/fixture/home/.claude/CLAUDE.md",
                    summary: "",
                    size: 1,
                  },
                ]
              : []
          }
          remoteGateways={
            source === "gateways"
              ? [
                  {
                    id: "gateway",
                    name: "Test gateway",
                    kind: "hermes",
                    url: "http://127.0.0.1:9999",
                    auth_kind: "none",
                    has_credentials: false,
                    state: "connected",
                    capabilities: [],
                    session_count: 1,
                    workspaces: [
                      { id: "remote-project", name: "Remote project", session_count: 1 },
                    ],
                    assets: [],
                  },
                ]
              : []
          }
          insightsStatus={{
            running: false,
            providers:
              source === "usage"
                ? [
                    {
                      agent: "claude-code",
                      available: true,
                      imported_events: 3,
                      quality: "exact",
                    },
                  ]
                : [],
          }}
        />,
      );
      const sidebar = screen.getByRole("complementary", { name: tr("nav.agents") });
      expect(within(sidebar).getAllByRole("button")[0].textContent).toMatch(
        source === "gateways" ? /^Hermes/ : /^Claude Code/,
      );
      expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    },
  );

  it("does not override a deliberate selection when pending data arrives", () => {
    const base = props();
    const view = render(<AgentsPage {...base} loading={{ workspaces: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    view.rerender(
      <AgentsPage
        {...base}
        workspaces={[workspace("claude-code")]}
        loading={{ workspaces: false }}
      />,
    );
    expect(screen.getByRole("heading", { name: /^Codex / })).toBeTruthy();
    expect(base.onSelectedAgentChange).toHaveBeenCalledExactlyOnceWith("codex");
  });

  it("uses global configurations as data and retains the selected asset filters", () => {
    render(
      <AgentsPage
        {...props()}
        assets={[
          {
            id: "instruction",
            agent: "claude-code",
            scope: "agent-home",
            kind: "instruction",
            name: "Guide",
            path: "/fixture/home/.claude/CLAUDE.md",
            summary: "",
            size: 1,
          },
        ]}
      />,
    );
    expect(screen.getByRole("heading", { name: /^Claude Code / })).toBeTruthy();
    expect(screen.getByRole("heading", { name: tr("agents.homeAssetTypes") })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.assets") }));
    expect(screen.getByText("Guide")).toBeTruthy();
    expect(screen.getByTitle("/fixture/home/.claude/CLAUDE.md").textContent).toBe(
      "~/.claude/CLAUDE.md",
    );
  });

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "renders grouped agents and actionable empty data in %s",
    async (locale) => {
      await act(() => changeLocale(locale));
      const { container } = render(<AgentsPage {...props()} selectedAgent="codex" />);
      expect(screen.getByRole("complementary", { name: tr("nav.agents") })).toBeTruthy();
      expect(screen.getByRole("heading", { name: tr("agents.group.installed") })).toBeTruthy();
      expect(screen.getByRole("heading", { name: tr("agents.group.uninstalled") })).toBeTruthy();
      expect(screen.getByText(tr("agents.workspaceNextStep", { agent: "Codex" }))).toBeTruthy();
      expect(screen.getAllByText(tr("agents.noWorkspacesYet"))).toHaveLength(2);
      expect(screen.queryByRole("heading", { name: tr("agents.homeAssetTypes") })).toBeNull();
      expect(screen.queryByText(tr("agents.provider"))).toBeNull();
      expect(screen.queryAllByText(tr("agents.continuationCapability"))).toHaveLength(
        tr("agents.continuationCapability") === tr("agents.capability.continuation") ? 1 : 0,
      );
      expect(container.textContent).not.toMatch(/\b0\b/);
      const capabilities = screen.getByRole("region", { name: tr("agents.capabilities") });
      expect(within(capabilities).getAllByText(tr("agents.capability.unknown"))).toHaveLength(5);
    },
  );

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "keeps runtime capabilities, one configuration path, version warnings and beta notices in %s",
    async (locale) => {
      await act(() => changeLocale(locale));
      const base = props();
      render(
        <AgentsPage
          {...base}
          selectedAgent="deepseek-harness"
          installations={[
            {
              agent: "deepseek-harness",
              installed: true,
              configured: true,
              home: "/fixture/home/.deepseek",
              version: "0.1.0",
              warnings: ["DeepSeek Harness workspace storage version is not supported"],
              support: {
                workspace_discovery: true,
                session_list: true,
                history_read: true,
                continuation: false,
                control: "experimental",
              },
            },
          ]}
        />,
      );
      expect(screen.getByText(tr("agents.deepseekReadOnly"))).toBeTruthy();
      expect(screen.getByText(tr("errors.deepseekWorkspaceVersion"))).toBeTruthy();
      expect(screen.getAllByTitle("/fixture/home/.deepseek")).toHaveLength(1);
      expect(screen.getByText("~/.deepseek")).toBeTruthy();
      const capabilities = screen.getByRole("region", { name: tr("agents.capabilities") });
      expect(within(capabilities).queryByText(tr("agents.capability.supported"))).toBeNull();
      expect(within(capabilities).getByText(tr("agents.capability.unavailable"))).toBeTruthy();
      expect(
        within(capabilities).getByText(tr("agents.capability.control.experimental")),
      ).toBeTruthy();
      expect(capabilities.querySelector(".lucide-flask-conical")).toBeTruthy();
      expect(capabilities.querySelector(".lucide-lock-keyhole")).toBeNull();
    },
  );

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "separates the unsupported control status without repeating supported states in %s",
    async (locale) => {
      await act(() => changeLocale(locale));
      render(
        <AgentsPage
          {...props()}
          selectedAgent="claude-code"
          installations={[
            {
              agent: "claude-code",
              installed: true,
              configured: true,
              warnings: [],
              support: {
                workspace_discovery: true,
                session_list: true,
                history_read: true,
                continuation: true,
                control: "none",
              },
            },
          ]}
        />,
      );
      const capabilities = screen.getByRole("region", { name: tr("agents.capabilities") });
      const control = within(capabilities).getByText(tr("agents.capability.control.none"));
      expect(control.parentElement?.textContent).toContain(
        `${tr("agents.capability.control")} · ${tr("agents.capability.control.none")}`,
      );
      expect(within(capabilities).queryByText(tr("agents.capability.supported"))).toBeNull();
      expect(within(capabilities).queryByText(tr("agents.capability.unknown"))).toBeNull();
      expect(control.parentElement?.querySelector(".lucide-x")).not.toBeNull();
    },
  );

  it("does not turn source failures into empty cards or hide retry controls", () => {
    const onRetry = { assets: vi.fn(), workspaces: vi.fn(), gateways: vi.fn(), insights: vi.fn() };
    render(
      <AgentsPage
        {...props()}
        selectedAgent="codex"
        errors={{ assets: true, workspaces: true, gateways: true, insights: true }}
        onRetry={onRetry}
      />,
    );
    expect(screen.queryByText(tr("agents.workspaceNextStep", { agent: "Codex" }))).toBeNull();
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    for (const button of screen.getAllByRole("button", { name: tr("runtime.retry") }))
      fireEvent.click(button);
    for (const retry of [onRetry.assets, onRetry.workspaces, onRetry.gateways])
      expect(retry).toHaveBeenCalledOnce();
    expect(onRetry.insights).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    fireEvent.click(screen.getByRole("button", { name: tr("runtime.retry") }));
    expect(onRetry.insights).toHaveBeenCalledOnce();
  });

  it("keeps configured but uninstalled Agents discoverable with their local-data status", () => {
    render(
      <AgentsPage
        {...props()}
        filter="available"
        installations={[{ agent: "codex", installed: false, configured: true, warnings: [] }]}
      />,
    );
    expect(
      screen.getByRole("button", { name: new RegExp(`Codex.*${tr("agents.localDataFound")}`) }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Claude Code / })).toBeNull();
  });
  it("does not treat a healthy provider without imported usage as data", () => {
    render(
      <AgentsPage
        {...props()}
        workspaces={[workspace("claude-code")]}
        insightsStatus={{
          running: false,
          providers: [{ agent: "codex", available: true, imported_events: 0, quality: "exact" }],
        }}
      />,
    );
    expect(screen.getByRole("heading", { name: /^Claude Code / })).toBeTruthy();
  });
  it("omits empty provider cards while preserving the explicit usage view's no-data explanation", () => {
    render(
      <AgentsPage
        {...props()}
        selectedAgent="codex"
        insightsStatus={{
          running: false,
          providers: [{ agent: "codex", available: true, imported_events: 0, quality: "exact" }],
        }}
      />,
    );
    expect(screen.queryByText(tr("agents.provider"))).toBeNull();
    expect(screen.queryByText(tr("insights.noData"))).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    expect(screen.getByText(tr("insights.noData"))).toBeTruthy();
    expect(screen.queryByText(tr("agents.provider"))).toBeNull();
  });

  it("collects usage once on first open, displays progress, and skips a fresh reopen", async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const base = {
      ...props(),
      selectedAgent: "codex" as const,
      onRefreshUsage: refresh,
    };
    const uncollected: ProviderStatus = {
      agent: "codex",
      available: false,
      imported_events: 0,
      quality: "incomplete",
      refreshed_at: null,
    };
    const { rerender } = render(
      <AgentsPage {...base} insightsStatus={{ running: false, providers: [uncollected] }} />,
    );
    expect(refresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    expect(refresh).toHaveBeenCalledExactlyOnceWith(false);

    for (const state of ["queued", "running"] as const) {
      rerender(
        <AgentsPage
          {...base}
          insightsStatus={{ running: false, providers: [uncollected] }}
          insightsRefreshState={state}
        />,
      );
      expect(screen.getByRole("status", { name: tr("common.loading") })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    }
    const collected: ProviderStatus = {
      ...uncollected,
      available: true,
      imported_events: 4,
      coverage_from: "2026-10-20",
      coverage_to: "2026-10-22",
      refreshed_at: new Date(Date.now() - 14 * 60_000).toISOString(),
    };
    await act(async () =>
      rerender(
        <AgentsPage
          {...base}
          insightsStatus={{ running: false, providers: [collected] }}
          insightsRefreshState="succeeded"
        />,
      ),
    );
    expect(screen.getByText("2026-10-20 — 2026-10-22")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.overview") }));
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    expect(refresh).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("replaces an older usage error with loading while a separate refresh job is active", () => {
    const inputs = {
      ...props(),
      selectedAgent: "claude-code" as const,
      insightsStatus: { running: false, providers: [unavailableClaudeUsage] },
    };
    const { rerender } = render(<AgentsPage {...inputs} />);
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    expect(screen.getByRole("alert")).toBeTruthy();
    for (const state of ["queued", "running"] as const) {
      rerender(<AgentsPage {...inputs} insightsRefreshState={state} />);
      expect(screen.getByRole("status", { name: tr("common.loading") })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    }
  });

  it("uses the selected provider's timestamp and retries collection after a rejected request", async () => {
    const rejected = Promise.reject(new Error("runtime restarting"));
    const refresh = vi.fn().mockReturnValueOnce(rejected).mockResolvedValue(undefined);
    const now = new Date().toISOString();
    const provider: ProviderStatus = {
      agent: "codex",
      available: false,
      imported_events: 0,
      quality: "incomplete",
      refreshed_at: new Date(Date.now() - 16 * 60_000).toISOString(),
    };
    render(
      <AgentsPage
        {...props()}
        selectedAgent="codex"
        insightsStatus={{
          running: false,
          refreshed_at: now,
          providers: [provider, { ...provider, agent: "claude-code", refreshed_at: now }],
        }}
        onRefreshUsage={refresh}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
      await rejected.catch(() => undefined);
    });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.getByRole("alert")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: tr("runtime.retry") }));
    });
    expect(refresh.mock.calls).toEqual([[false], [true]]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(tr("insights.noData"))).toBeTruthy();
  });

  it.each([
    { name: "loading", loading: { insights: true }, errors: {} },
    { name: "query error", loading: {}, errors: { insights: true } },
    { name: "native provider error", loading: {}, errors: {}, provider: unavailableClaudeUsage },
    {
      name: "unavailable cached usage",
      loading: {},
      errors: {},
      provider: {
        ...unavailableClaudeUsage,
        imported_events: 12,
      },
    },
    {
      name: "provider error with cached events",
      loading: {},
      errors: {},
      provider: { ...unavailableClaudeUsage, available: true, imported_events: 12 },
    },
  ])("keeps $name usage content out of the overview", ({ loading, errors, provider }) => {
    render(
      <AgentsPage
        {...props()}
        selectedAgent="claude-code"
        loading={loading}
        errors={errors}
        insightsStatus={{
          running: false,
          providers: [
            provider ?? {
              ...unavailableClaudeUsage,
              available: true,
              imported_events: 12,
              error: undefined,
              error_key: undefined,
            },
          ],
        }}
      />,
    );
    expect(screen.queryByText(tr("agents.provider"))).toBeNull();
    expect(screen.queryByText(tr("insights.providerUnavailable"))).toBeNull();
    expect(screen.queryByText(tr("errors.providerUnavailable"))).toBeNull();
    expect(screen.queryByText(tr("quota.available"))).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows usage with real imported events and its coverage in the overview and usage tab", () => {
    render(
      <AgentsPage
        {...props()}
        selectedAgent="claude-code"
        insightsStatus={{
          running: false,
          providers: [
            {
              agent: "claude-code",
              available: true,
              imported_events: 4,
              quality: "exact",
              coverage_from: "2026-10-20",
              coverage_to: "2026-10-22",
            },
          ],
        }}
      />,
    );
    expect(screen.getByText("2026-10-20 — 2026-10-22")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    expect(screen.getByText("2026-10-20 — 2026-10-22")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a specific localized failure reason and its parameters in the usage tab", () => {
    render(
      <AgentsPage
        {...props()}
        selectedAgent="claude-code"
        insightsStatus={{
          running: false,
          providers: [
            {
              ...unavailableClaudeUsage,
              error_key: "errors.withDetail",
              error_params: { message: "Usage file unreadable", detail: "Permission denied" },
            },
          ],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    expect(screen.getByText("Usage file unreadable: Permission denied")).toBeTruthy();
    expect(screen.queryByText(tr("agents.usageClaudeStatsCacheMissing"))).toBeNull();
  });

  it.each([
    ["zh-CN", "暂时读不到 Claude Code 的用量", "未找到 Claude Code 的本机用量统计文件"],
    ["zh-Hant", "暫時無法讀取 Claude Code 的用量", "找不到 Claude Code 的本機用量統計檔案"],
    [
      "en-US",
      "Unable to read Claude Code usage right now",
      "Claude Code’s local usage statistics file was not found",
    ],
    [
      "ja-JP",
      "Claude Code の使用量を現在読み取れません",
      "Claude Code のローカル使用量統計ファイルが見つかりません",
    ],
  ] as const)(
    "explains a missing Claude statistics file while keeping native details and retry in %s",
    async (locale, message, reason) => {
      await act(() => changeLocale(locale));
      const retry = vi.fn();
      render(
        <AgentsPage
          {...props()}
          selectedAgent="claude-code"
          insightsStatus={{ running: false, providers: [unavailableClaudeUsage] }}
          onRetry={{ insights: retry }}
        />,
      );
      expect(screen.queryByText(message)).toBeNull();
      fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
      const messageElement = screen.getByText(message);
      const reasonElement = screen.getByText(reason);
      expect(messageElement.classList.contains("text-foreground")).toBe(true);
      expect(messageElement.classList.contains("text-muted-foreground")).toBe(false);
      expect(reasonElement.classList.contains("text-muted-foreground")).toBe(true);
      expect(reasonElement.classList.contains("text-foreground")).toBe(false);
      expect(screen.getByRole("alert").textContent).not.toContain("/fixture/home");
      expect(screen.queryByText(unavailableClaudeUsage.error!)).toBeNull();
      expect(screen.queryByText(tr("insights.providerUnavailable"))).toBeNull();
      expect(screen.queryByText(tr("errors.providerUnavailable"))).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: tr("common.details") }));
      expect(screen.getByText(unavailableClaudeUsage.error!)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: tr("runtime.retry") }));
      expect(retry).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "ENOENT: no such file or directory, open '/fixture/custom-claude/stats-cache.json'",
    "ENOENT: no such file or directory, open 'C:\\fixture\\claude\\stats-cache.json'",
  ])("recognizes a missing statistics file at a configured path: %s", (error) => {
    render(
      <AgentsPage
        {...props()}
        selectedAgent="claude-code"
        insightsStatus={{
          running: false,
          providers: [{ ...unavailableClaudeUsage, error }],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
    expect(screen.getByText(tr("agents.usageClaudeStatsCacheMissing"))).toBeTruthy();
  });

  it.each([
    {
      agent: "claude-code" as const,
      error: "EACCES: permission denied, open '/fixture/home/.claude/stats-cache.json'",
    },
    {
      agent: "claude-code" as const,
      error: "ENOENT: no such file or directory, open '/fixture/home/.claude/settings.json'",
    },
    {
      agent: "claude-code" as const,
      error: "ENOENT: no such file or directory, open '/fixture/home/.claude/stats-cache.json.bak'",
    },
    {
      agent: "codex" as const,
      error: unavailableClaudeUsage.error!,
    },
  ])(
    "does not mislabel a $agent failure as missing Claude statistics: $error",
    ({ agent, error }) => {
      const retry = vi.fn();
      render(
        <AgentsPage
          {...props()}
          selectedAgent={agent}
          insightsStatus={{
            running: false,
            providers: [{ ...unavailableClaudeUsage, agent, error }],
          }}
          onRetry={{ insights: retry }}
        />,
      );
      fireEvent.click(screen.getByRole("tab", { name: tr("agents.section.usage") }));
      expect(screen.queryByText(tr("agents.usageClaudeStatsCacheMissing"))).toBeNull();
      expect(screen.getByRole("alert").textContent).not.toContain("/fixture/home");
      fireEvent.click(screen.getByRole("button", { name: tr("common.details") }));
      expect(screen.getByText(error)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: tr("runtime.retry") }));
      expect(retry).toHaveBeenCalledOnce();
    },
  );
});
