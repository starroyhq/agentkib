// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  ProjectAgentPanel,
  ProjectAgentTeamPreviewDialog,
  SessionPlatformProvider,
  WorkerDisplayNameProvider,
  projectAgentCopy,
  projectAgentTeamCopy,
  projectTeamPreview,
  type ProjectAgentPanelClient,
  type SessionPlatform,
} from "@agentkib/session-ui";
import { REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT } from "@agentkib/runtime-protocol";
import type { ProjectAgentTeamSettings } from "@agentkib/web-client";
import { Button } from "@agentkib/ui/button";
import { Input } from "@agentkib/ui/input";
import { NativeCheckbox } from "@agentkib/ui/native-checkbox";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { cn } from "cn";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Switch } from "@/components/ui/switch";
import { Dialog as SessionDialog } from "../../components/dialog";
import { desktopProjectAgentClient } from "./project-agent-adapter";
import fixture from "../../../../../../../../packages/runtime-protocol/test/fixtures/project-agent-team-template.json";

const claudeRequest = vi.hoisted(() => vi.fn());
vi.mock("@/core/desktop", () => ({
  desktopApi: () => ({ claude: { request: claudeRequest } }),
}));

const settingsFixture = fixture.settings as ProjectAgentTeamSettings;
const freeSettingsFixture: ProjectAgentTeamSettings = {
  ...settingsFixture,
  team: fixture.freeOverview.lead.team as ProjectAgentTeamSettings["team"],
};

const agentDisplayNames: Record<string, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
  "deepseek-harness": "DeepSeek Harness",
  devin: "Devin",
};

function desktopPlatform(locale = "zh-CN"): SessionPlatform {
  return {
    kind: "desktop",
    components: {
      Button,
      Input,
      NativeCheckbox,
      SessionDialog,
      mergeClassNames: cn,
      collapsible: { Collapsible, CollapsibleTrigger, CollapsibleContent },
    },
    desktop: {
      isMacOS: true,
      components: { Switch },
    },
    historySearch: {
      agentName: (agent: string) => agentDisplayNames[agent] ?? agent,
    },
    locale,
  } as unknown as SessionPlatform;
}

const catalogSessions = [
  { id: "worker-api", title: "后端协议会话" },
  { id: "worker-review", title: "代码审查会话" },
  { id: "worker-arch", title: "架构裁定会话" },
  { id: "worker-ui", title: "前端交互会话" },
];

function wrapDesktop(
  ui: React.ReactNode,
  {
    locale = "zh-CN",
    sessions = catalogSessions,
  }: { locale?: string; sessions?: Array<{ id: string; title: string }> } = {},
) {
  return (
    <SessionPlatformProvider platform={desktopPlatform(locale)}>
      <WorkerDisplayNameProvider sessions={sessions} leadId="lead-p9" untitled="Untitled">
        {ui}
      </WorkerDisplayNameProvider>
    </SessionPlatformProvider>
  );
}

afterEach(cleanup);

describe("D1 pure 7-tier dynamic preview projection", () => {
  it("steps cleanly 2->8->2 and jumps 2->3->5->8 with stable positions, fixed cross-layer rule, and dual-duty updates", () => {
    const expectedOrder = [
      "pos-dev-1",
      "pos-review",
      "pos-arch",
      "pos-dev-fe",
      "pos-qa",
      "pos-design",
      "pos-pm",
      "pos-release",
    ];

    // Step across all 7 tiers from free-mode baseline
    for (const workers of [2, 3, 4, 5, 6, 7, 8, 7, 6, 5, 4, 3, 2, 3, 5, 8]) {
      const projection = projectTeamPreview(freeSettingsFixture, {
        templateId: "software-development",
        tier: workers,
        locale: "zh-CN",
      });

      expect(projection.mode).toBe("template");
      expect(projection.tier?.workers).toBe(workers);
      expect(projection.quickTiers).toEqual([2, 5, 8]);
      // Rule must remain pinned to cross-layer instead of jumping to a different rule by coverage.
      expect(projection.selectedRule?.ruleId).toBe("cross-layer");

      const nodes = projection.stages.flatMap((stage) =>
        stage.kind === "positions" ? stage.nodes : [],
      );
      expect(nodes).toHaveLength(workers);
      expect(new Set(nodes.map((n) => n.positionId))).toEqual(
        new Set(expectedOrder.slice(0, workers)),
      );

      // Dual-duty rules (Ruling §2.1): 2-3 backend covers frontend; 2-4 reviewer covers qa.
      const dev = nodes.find((n) => n.positionId === "pos-dev-1")!;
      const rev = nodes.find((n) => n.positionId === "pos-review")!;
      expect(dev.interimDualDuties.map((d) => d.roleId)).toEqual(workers <= 3 ? ["frontend"] : []);
      expect(rev.interimDualDuties.map((d) => d.roleId)).toEqual(workers <= 4 ? ["qa"] : []);

      // Parallel stages appear deterministically at tiers 4+ (frontend || backend) and 6+ (designer || architect).
      const parallelSets = projection.stages
        .filter((s) => s.kind === "positions" && s.parallel)
        .map((s) => (s.kind === "positions" ? s.nodes.map((n) => n.roleId).sort() : []));
      expect(parallelSets.some((roles) => roles.join(",") === "backend,frontend")).toBe(
        workers >= 4,
      );
      expect(parallelSets.some((roles) => roles.join(",") === "architect,designer")).toBe(
        workers >= 6,
      );

      // Release appends cleanly at tier 8 without disturbing prior cross-layer stages.
      const lastStage = projection.stages.at(-1);
      if (workers === 8) {
        expect(lastStage?.kind).toBe("positions");
        if (lastStage?.kind === "positions") {
          expect(lastStage.nodes.map((n) => n.positionId)).toEqual(["pos-release"]);
        }
      }
    }
  });

  it("separates suggested tier division from actual presence and never copies saved boundary into a new draft tier", () => {
    // Saved state is tier 5 (4 bound workers, pos-qa vacant, pos-dev-fe under temporaryCover).
    // Preview tier 6 (+pos-design): pos-design is added & vacant, NOT delegated yet.
    const tier6 = projectTeamPreview(settingsFixture, {
      templateId: "software-development",
      tier: 6,
      locale: "zh-CN",
    });

    expect(tier6.isDirty).toBe(true);
    const designNode = tier6.stages
      .flatMap((s) => (s.kind === "positions" ? s.nodes : []))
      .find((n) => n.positionId === "pos-design");
    expect(designNode?.change).toBe("added");
    expect(designNode?.presence.kind).toBe("vacant");

    // Planned outside-tier roles drop designer (now in tier 6), leaving product + release.
    expect(tier6.leadSummary.plannedOutsideTierRoles.map((r) => r.roleId)).toEqual([
      "product",
      "release",
    ]);
    // Actual presence still keeps designer awaiting specialist until a real worker binds.
    expect(tier6.leadSummary.actualAwaitingSpecialistRoles.map((r) => r.roleId)).toEqual([
      "frontend",
      "qa",
      "designer",
    ]);
    // Offline & quota workers without temporaryCover remain specialist-owned (U196).
    expect(tier6.leadSummary.actualDelegatedRoles.map((r) => r.roleId)).toEqual([
      "backend",
      "reviewer",
      "architect",
    ]);

    // Shrink tier 5 -> 3: pos-dev-fe (occupied by worker-ui) and pos-qa (vacant) are closing.
    const tier3 = projectTeamPreview(settingsFixture, {
      templateId: "software-development",
      tier: 3,
      locale: "zh-CN",
    });
    expect(tier3.closingPositions).toEqual([
      expect.objectContaining({
        positionId: "pos-dev-fe",
        roleId: "frontend",
        occupied: true,
        sessionId: "worker-ui",
      }),
      expect.objectContaining({
        positionId: "pos-qa",
        roleId: "qa",
        occupied: false,
        sessionId: undefined,
      }),
    ]);
    // Retained positions keep their original binding intact.
    const dev3 = tier3.stages
      .flatMap((s) => (s.kind === "positions" ? s.nodes : []))
      .find((n) => n.positionId === "pos-dev-1");
    expect(dev3?.change).toBe("retained");
    expect(dev3?.presence).toMatchObject({ kind: "occupied", sessionId: "worker-api" });
  });
});

describe("D1 shared preview dialog & ProjectAgentPanel wide/narrow integration", () => {
  it("hides team template entry on older/current hosts without team overview and makes zero read calls", async () => {
    const readTeam = vi.fn();
    const client: ProjectAgentPanelClient = {
      projectAgent: vi.fn(async () => fixture.oldHost.overview),
      manageProjectAgent: vi.fn(),
      readTeam,
    };

    render(
      wrapDesktop(
        <ProjectAgentPanel
          locale="zh-CN"
          selected="lead-p9"
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={client}
        />,
      ),
    );

    await screen.findByText("项目 Agent");
    expect(readTeam).not.toHaveBeenCalled();
    expect(screen.queryByText("团队模板")).toBeNull();
  });

  it("shares the same preview entry and open draft across wide and narrow ProjectAgentPanel modes with zero write calls", async () => {
    const readTeam = vi.fn(async () => freeSettingsFixture);
    const manageProjectAgent = vi.fn();
    const client: ProjectAgentPanelClient = {
      projectAgent: vi.fn(async () => fixture.freeOverview),
      manageProjectAgent,
      readTeam,
    };

    const view = render(
      wrapDesktop(
        <ProjectAgentPanel
          locale="zh-CN"
          selected="lead-p9"
          compactDrawerMode={true}
          onOpenWorkerDrawer={vi.fn()}
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={client}
        />,
      ),
    );

    // Narrow mode exposes the shared team template entry while preserving sidebar drawer link.
    await screen.findByText(projectAgentCopy("zh-CN").viewInSidebar);
    expect(screen.getByText("团队模板")).toBeVisible();
    expect(screen.getByText("自由模式")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    const dialog = await screen.findByRole("dialog", { name: "团队模板" });

    // Switch Free mode -> Software development and select 8-worker quick tier.
    fireEvent.click(within(dialog).getByRole("button", { name: "软件开发" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "8" }));
    const roster = within(dialog).getByRole("list", { name: "角色排班" });
    expect(within(roster).getByText("发布工程师")).toBeVisible();

    // Toggling from narrow to wide preserves the open preview draft cleanly.
    view.rerender(
      wrapDesktop(
        <ProjectAgentPanel
          locale="zh-CN"
          selected="lead-p9"
          compactDrawerMode={false}
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={client}
        />,
      ),
    );
    const wideDialog = screen.getByRole("dialog", { name: "团队模板" });
    const wideRoster = within(wideDialog).getByRole("list", { name: "角色排班" });
    expect(within(wideRoster).getByText("发布工程师")).toBeVisible();
    expect(within(wideDialog).getByRole("button", { name: "8" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Cancel discards draft and performs zero writes.
    fireEvent.click(within(wideDialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "团队模板" })).toBeNull();
    expect(manageProjectAgent).not.toHaveBeenCalled();
  });

  it("renders P30 display names, U129 actual models, U16 dimmed unavailable suggestions, and U140 hidden unregistered providers", () => {
    const workerModels = new Map([["worker-api", "Current Codex model · high"]]);
    const onClose = vi.fn();

    render(
      wrapDesktop(
        <ProjectAgentTeamPreviewDialog
          settings={settingsFixture}
          locale="zh-CN"
          leadDisplay="主控 · Claude Code"
          workerModels={workerModels}
          onClose={onClose}
        />,
      ),
    );

    const dialog = screen.getByRole("dialog", { name: "团队模板" });
    // Lead is fixed at top and clearly marked not counted in worker total.
    expect(within(dialog).getByText("项目经理")).toBeVisible();
    expect(within(dialog).getByText("不占人数")).toBeVisible();

    // P30 display name is used instead of raw worker-1, with U129 actual model preserved.
    expect(within(dialog).getByText("后端协议会话")).toBeVisible();
    expect(within(dialog).getByText("Current Codex model · high")).toBeVisible();
    expect(within(dialog).queryByText("worker-1")).toBeNull();

    // Shrink 5 -> 3 shows closing occupied position with P30 display name ("前端交互会话").
    const fewer = within(dialog).getByRole("button", { name: "减少 Worker" });
    fireEvent.click(fewer);
    fireEvent.click(fewer);
    const closingGroup = within(dialog).getByRole("region", { name: "将收起位置" });
    expect(closingGroup).toHaveTextContent("前端工程师");
    expect(closingGroup).toHaveTextContent("前端交互会话");
    expect(closingGroup).not.toHaveTextContent("worker-4");

    // Switch to custom-development to check U16 (agent-unavailable dimmed) & U140 (agent-unregistered hidden).
    fireEvent.click(within(dialog).getByRole("button", { name: "Custom development" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "5" }));
    const unavailableChip = within(dialog).getByText("Antigravity");
    expect(unavailableChip.closest("[data-suggestion-unavailable]")).toHaveAttribute(
      "data-suggestion-unavailable",
      "true",
    );
    // Unregistered provider ("future-provider") is hidden per U140.
    expect(within(dialog).queryByText("future-provider")).toBeNull();
  });

  it.each(["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const)(
    "renders localized 4-locale copy cleanly without raw English fallback in %s",
    (locale) => {
      const text = projectAgentTeamCopy(locale);
      render(
        wrapDesktop(
          <ProjectAgentTeamPreviewDialog
            settings={freeSettingsFixture}
            locale={locale}
            onClose={vi.fn()}
          />,
          { locale },
        ),
      );
      const dialog = screen.getByRole("dialog", { name: text.title });
      fireEvent.click(within(dialog).getByRole("button", { name: text.software }));
      expect(within(dialog).getByText(text.lead)).toBeVisible();
      expect(within(dialog).getByText(text.count)).toBeVisible();
      expect(within(dialog).getByRole("button", { name: "2" })).toBeVisible();
      expect(within(dialog).getByRole("button", { name: "5" })).toBeVisible();
      expect(within(dialog).getByRole("button", { name: "8" })).toBeVisible();
      if (locale !== "en-US") {
        expect(within(dialog).queryByText("Cross-layer feature")).toBeNull();
        expect(within(dialog).queryByText("Backend engineer")).toBeNull();
      }
    },
  );

  it("hides team preview in releaseOnly mode and retries read failures without writing", async () => {
    const readTeam = vi
      .fn()
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValueOnce(freeSettingsFixture);
    const manageProjectAgent = vi.fn();
    const client: ProjectAgentPanelClient = {
      projectAgent: vi.fn(async () => fixture.freeOverview),
      manageProjectAgent,
      readTeam,
    };

    const view = render(
      wrapDesktop(
        <ProjectAgentPanel
          locale="zh-CN"
          selected="lead-p9"
          releaseOnly={true}
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={client}
        />,
      ),
    );
    await screen.findByRole("button", { name: projectAgentCopy("zh-CN").release });
    expect(screen.queryByText("团队模板")).toBeNull();
    expect(readTeam).not.toHaveBeenCalled();

    view.rerender(
      wrapDesktop(
        <ProjectAgentPanel
          locale="zh-CN"
          selected="lead-p9"
          releaseOnly={false}
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={client}
        />,
      ),
    );
    fireEvent.click(await screen.findByRole("button", { name: "预览" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法读取团队模板");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("dialog", { name: "团队模板" })).toBeVisible();
    expect(manageProjectAgent).not.toHaveBeenCalled();
  });

  it("disambiguates duplicate catalog titles sharing the same role via P30 resolver without binding by title", () => {
    const sameRoleSessions = [
      { id: "worker-api-1111", title: "共用标题" },
      { id: "worker-api-2222", title: "共用标题" },
    ];
    const baseTemplate = settingsFixture.templates[0]!;
    const twoBackendTemplate = {
      ...baseTemplate,
      templateId: "custom-two-backend",
      label: "Two backends",
      builtin: undefined,
      positions: [
        { positionId: "pos-dev-1", roleId: "backend", suggestion: { agent: "codex" } },
        { positionId: "pos-dev-2", roleId: "backend", suggestion: { agent: "codex" } },
      ],
      tiers: [{ workers: 2, positions: ["pos-dev-1", "pos-dev-2"] }],
    };
    const sameRoleSettings: ProjectAgentTeamSettings = {
      ...settingsFixture,
      templates: [twoBackendTemplate],
      team: {
        revision: 1,
        teamRevision: 1,
        templateId: "custom-two-backend",
        tier: 2,
        positions: [
          {
            positionId: "pos-dev-1",
            roleId: "backend",
            status: "assigned",
            sessionId: "worker-api-1111",
            worker: "worker-1",
          },
          {
            positionId: "pos-dev-2",
            roleId: "backend",
            status: "assigned",
            sessionId: "worker-api-2222",
            worker: "worker-2",
          },
        ],
      },
    };

    render(
      wrapDesktop(
        <ProjectAgentTeamPreviewDialog
          settings={sameRoleSettings}
          locale="zh-CN"
          onClose={vi.fn()}
        />,
        { sessions: sameRoleSessions },
      ),
    );
    const dialog = screen.getByRole("dialog", { name: "团队模板" });
    expect(within(dialog).getByText("共用标题 · 1111")).toBeVisible();
    expect(within(dialog).getByText("共用标题 · 2222")).toBeVisible();
  });
});

describe("Desktop adapter readTeam wiring & host capability gating (F1)", () => {
  afterEach(() => {
    cleanup();
    claudeRequest.mockReset();
  });

  it("exposes every required ProjectAgentPanelClient runtime method including readTeam on desktopProjectAgentClient", () => {
    expect(typeof desktopProjectAgentClient.projectAgent).toBe("function");
    expect(typeof desktopProjectAgentClient.manageProjectAgent).toBe("function");
    expect(typeof desktopProjectAgentClient.designateWithWorkspaceResume).toBe("function");
    expect(typeof desktopProjectAgentClient.readTeam).toBe("function");
  });

  it("renders the entry via real desktopProjectAgentClient only on click-to-read without prefetch or writes", async () => {
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") return fixture.freeOverview;
      if (params.operation === REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT.readOperation) {
        return freeSettingsFixture;
      }
      throw new Error(`Unexpected desktop operation: ${String(params.operation)}`);
    });

    render(
      wrapDesktop(
        <ProjectAgentPanel
          locale="zh-CN"
          selected={fixture.readQuery.sessionId}
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={desktopProjectAgentClient}
        />,
      ),
    );

    await screen.findByText("团队模板");
    // Before clicking Preview, only lead-status may be called (zero readTeam prefetch).
    expect(claudeRequest.mock.calls).toEqual([
      [{ operation: "lead-status", sessionId: fixture.readQuery.sessionId }],
    ]);

    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    const dialog = await screen.findByRole("dialog", { name: "团队模板" });
    expect(dialog).toBeVisible();
    expect(claudeRequest.mock.calls).toEqual([
      [{ operation: "lead-status", sessionId: fixture.readQuery.sessionId }],
      [
        {
          operation: REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT.readOperation,
          sessionId: fixture.readQuery.sessionId,
        },
      ],
    ]);
  });

  it("hides the entry via desktopProjectAgentClient when the host omits agent.team", async () => {
    claudeRequest.mockResolvedValue(fixture.oldHost.overview);

    render(
      wrapDesktop(
        <ProjectAgentPanel
          locale="zh-CN"
          selected={fixture.readQuery.sessionId}
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={desktopProjectAgentClient}
        />,
      ),
    );

    await screen.findByText("项目 Agent");
    expect(screen.queryByText("团队模板")).toBeNull();
    expect(claudeRequest.mock.calls).toEqual([
      [{ operation: "lead-status", sessionId: fixture.readQuery.sessionId }],
    ]);
  });
});
