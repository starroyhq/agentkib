// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  ProjectAgentPanel,
  ProjectAgentTeamPreviewDialog,
  WorkerDisplayNameProvider,
  type ProjectAgentPanelClient,
} from "@agentkib/session-ui";
import type { ProjectAgentTeamSettings } from "@agentkib/web-client";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@/features/conversation/web-reader-test-utils";
import fixture from "../../../../../packages/runtime-protocol/test/fixtures/project-agent-team-template.json";

const settingsFixture = fixture.settings as ProjectAgentTeamSettings;
const freeSettingsFixture: ProjectAgentTeamSettings = {
  ...settingsFixture,
  team: fixture.freeOverview.lead.team as ProjectAgentTeamSettings["team"],
};

const catalogSessions = [
  { id: "worker-api", title: "API 协议会话" },
  { id: "worker-review", title: "审查对照会话" },
  { id: "worker-arch", title: "架构边界会话" },
  { id: "worker-ui", title: "网页交互会话" },
];

function withDisplayNames(ui: React.ReactNode) {
  return (
    <WorkerDisplayNameProvider sessions={catalogSessions} leadId="lead-p9" untitled="未命名会话">
      {ui}
    </WorkerDisplayNameProvider>
  );
}

afterEach(cleanup);

describe("Paired Web team template 7-tier dynamic preview (D1)", () => {
  afterEach(cleanup);

  it("keeps older hosts on the existing panel without exposing template entry", async () => {
    const readTeam = vi.fn();
    const client: ProjectAgentPanelClient = {
      projectAgent: vi.fn(async () => fixture.oldHost.overview),
      manageProjectAgent: vi.fn(),
      readTeam,
    };

    render(
      withDisplayNames(
        <ProjectAgentPanel
          locale="zh-CN"
          selected={fixture.readQuery.sessionId}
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

  it("previews 2..8 tiers dynamically on Paired Web with 2/5/8 quick anchors, parallel stages, and zero writes", async () => {
    const readTeam = vi.fn(async () => freeSettingsFixture);
    const manageProjectAgent = vi.fn();
    const client: ProjectAgentPanelClient = {
      projectAgent: vi.fn(async () => fixture.freeOverview),
      manageProjectAgent,
      readTeam,
    };

    render(
      withDisplayNames(
        <ProjectAgentPanel
          locale="zh-CN"
          selected={fixture.readQuery.sessionId}
          choose={vi.fn()}
          formatCatalogTime={(t) => t}
          client={client}
        />,
      ),
    );

    await screen.findByText("团队模板");
    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    const dialog = await screen.findByRole("dialog", { name: "团队模板" });

    // Free mode by default; switching to Software development shows 2..8 controls.
    fireEvent.click(within(dialog).getByRole("button", { name: "软件开发" }));
    const diagram = within(dialog).getByRole("list", { name: "角色排班" });

    // Quick anchor 2: backend + reviewer with dual-duty tags; stepper "-" disabled at 2.
    fireEvent.click(within(dialog).getByRole("button", { name: "2" }));
    expect(within(dialog).getByRole("button", { name: "减少 Worker" })).toBeDisabled();
    expect(diagram).toHaveTextContent("后端工程师");
    expect(diagram).toHaveTextContent("代码审查工程师");
    expect(diagram).not.toHaveTextContent("发布工程师");

    // Step 2 -> 3 adds Software Architect as an added vacant slot.
    fireEvent.click(within(dialog).getByRole("button", { name: "增加 Worker" }));
    expect(diagram).toHaveTextContent("软件架构师");
    expect(diagram).toHaveTextContent("新增");

    // Quick anchor 8: parallel stages + Release Engineer; stepper "+" disabled at 8.
    fireEvent.click(within(dialog).getByRole("button", { name: "8" }));
    expect(within(dialog).getByRole("button", { name: "增加 Worker" })).toBeDisabled();
    expect(diagram).toHaveTextContent("并行");
    expect(diagram).toHaveTextContent("前端工程师");
    expect(diagram).toHaveTextContent("发布工程师");

    // Reset restores saved free mode; closing makes zero writes.
    fireEvent.click(within(dialog).getByRole("button", { name: "还原" }));
    expect(within(dialog).queryByRole("list", { name: "角色排班" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(manageProjectAgent).not.toHaveBeenCalled();
  });

  it("shows occupied closing seats with P30 display names and preserves saved boundary separate from draft", () => {
    render(
      withDisplayNames(
        <ProjectAgentTeamPreviewDialog
          settings={settingsFixture}
          locale="zh-CN"
          onClose={vi.fn()}
        />,
      ),
    );

    const dialog = screen.getByRole("dialog", { name: "团队模板" });
    const fewer = within(dialog).getByRole("button", { name: "减少 Worker" });
    fireEvent.click(fewer);
    fireEvent.click(fewer);

    const closing = within(dialog).getByRole("region", { name: "将收起位置" });
    expect(closing).toHaveTextContent("前端工程师");
    expect(closing).toHaveTextContent("网页交互会话");
    expect(closing).not.toHaveTextContent("架构边界会话");
  });
});
