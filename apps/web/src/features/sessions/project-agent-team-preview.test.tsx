// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  ProjectAgentPanel,
  ProjectAgentTeamPreviewDialog,
  SessionOperations,
  WorkerDisplayNameProvider,
  type ProjectAgentPanelClient,
} from "@agentkib/session-ui";
import {
  WebClient,
  sessionProviderDeclaration,
  type ProjectAgentTeamSettings,
} from "@agentkib/web-client";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@/features/conversation/web-reader-test-utils";
import { dictionaries } from "@/features/conversation/i18n";
import type { useSession } from "@/features/conversation/web-session-context";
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

describe("Paired Web production WebClient + SessionOperations wiring (F1)", () => {
  afterEach(cleanup);

  function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  function makeWebSession(client: WebClient) {
    return {
      client,
      selected: fixture.readQuery.sessionId,
      current: {
        id: fixture.readQuery.sessionId,
        agent: "codex",
        projectAgent: { lead: true, worker: false },
      },
      locale: "zh-CN",
      online: true,
      busy: false,
      access: {
        status: "approved",
        bootId: "boot",
        device: {
          id: "device",
          name: "Browser",
          accessMode: "full",
          send: true,
          approve: true,
          manage: true,
          advancedControl: true,
        },
      },
      capabilities: {
        sessionId: fixture.readQuery.sessionId,
        features: {},
        provider: {
          ...sessionProviderDeclaration("codex")!,
          projectAgent: { lead: true, worker: false },
        },
      },
      choose: vi.fn(),
      formatCatalogTime: (t: string) => t,
      setModal: vi.fn(),
      refresh: vi.fn(),
      t: dictionaries["zh-CN"],
    } as unknown as ReturnType<typeof useSession> & { t: (typeof dictionaries)["zh-CN"] };
  }

  it("exposes WebClient.readTeam and opens the preview via SessionOperations with on-demand GET only", async () => {
    const transport = vi.fn<typeof fetch>(async (input) => {
      const path = String(input);
      const query = new URLSearchParams(path.split("?")[1] ?? "");
      if (query.get("operation") === "lead-team-template") {
        return jsonResponse(freeSettingsFixture);
      }
      return jsonResponse(fixture.freeOverview);
    });
    const webClient = new WebClient(transport);
    expect(typeof webClient.readTeam).toBe("function");

    render(
      withDisplayNames(
        <SessionOperations
          open
          onOpenChange={vi.fn()}
          session={makeWebSession(webClient)}
          projectAgentClient={webClient}
          ExecutionControls={({ shortcuts }) => <section>{shortcuts}</section>}
        />,
      ),
    );

    await screen.findByText("团队模板");
    // Only the initial overview read should have happened prior to clicking Preview.
    expect(transport).toHaveBeenCalledTimes(1);
    expect(String(transport.mock.calls[0]![0])).not.toContain("lead-team-template");

    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    const dialog = await screen.findByRole("dialog", { name: "团队模板" });
    expect(dialog).toBeVisible();
    expect(transport).toHaveBeenCalledTimes(2);
    const [teamInput, teamInit] = transport.mock.calls[1]!;
    const teamPath = String(teamInput);
    expect(teamPath).toContain("/managed/project-agent?");
    expect(new URLSearchParams(teamPath.split("?")[1]).get("operation")).toBe("lead-team-template");
    expect(teamInit?.body).toBeUndefined();
  });

  it("hides the preview entry via real WebClient + SessionOperations when the host omits agent.team", async () => {
    const transport = vi.fn<typeof fetch>(async () => jsonResponse(fixture.oldHost.overview));
    const webClient = new WebClient(transport);

    render(
      withDisplayNames(
        <SessionOperations
          open
          onOpenChange={vi.fn()}
          session={makeWebSession(webClient)}
          projectAgentClient={webClient}
          ExecutionControls={({ shortcuts }) => <section>{shortcuts}</section>}
        />,
      ),
    );

    await screen.findByText("项目 Agent");
    expect(screen.queryByText("团队模板")).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(String(transport.mock.calls[0]![0])).not.toContain("lead-team-template");
  });
});
