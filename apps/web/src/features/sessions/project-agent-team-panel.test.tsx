import type { ProjectAgentAssignmentOptions } from "@agentkib/web-client";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationSessionSummary, ProjectAgentTeamSettings } from "@agentkib/web-client";
import { render } from "@/features/conversation/web-reader-test-utils";
import { ProjectAgentPanel, type NewTeamWorkerComposerProps } from "@agentkib/session-ui";
import {
  ProjectAgentTeamPanel,
  type ProjectAgentTeamClient,
} from "../../../../../packages/session-ui/src/conversation/sessions/project-agent-team-panel";
import fixture from "../../../../../packages/runtime-protocol/test/fixtures/project-agent-team-template.json";

const settings = fixture.settings as ProjectAgentTeamSettings;

function setup() {
  const sessionId = fixture.readQuery.sessionId;
  const candidate = fixture.assignExisting.workers[0];
  const model = vi.fn(() => Promise.resolve({ controlOutcome: "accepted" }));
  const client: ProjectAgentTeamClient = {
    read: vi.fn(async () => settings),
    save: vi.fn(async () => settings),
    cover: vi.fn(async () => fixture.configuredOverview.lead as never),
    candidates: vi.fn(async (): Promise<ProjectAgentAssignmentOptions> => ({
      capable: true,
      remaining: 8,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: true,
      },
      candidates: [{ sessionId: candidate, reason: null }],
    })),
    assign: model,
  };
  const sessions = [
    { id: candidate, agent: "codex", title: "Acceptance fixture" },
  ] as ConversationSessionSummary[];
  const onChanged = vi.fn();
  return {
    client,
    onChanged,
    props: {
      client,
      onChanged,
      sessionId,
      overview: settings.team,
      locale: "zh-CN",
      editable: true,
      sessions,
      choose: vi.fn(),
    },
  };
}

afterEach(cleanup);

describe("project agent team template", () => {
  it("keeps older hosts on the existing panel", async () => {
    const { client } = setup();
    render(
      <ProjectAgentPanel
        locale="zh-CN"
        selected={fixture.readQuery.sessionId}
        choose={vi.fn()}
        formatCatalogTime={(time) => time}
        client={{
          team: client,
          projectAgent: async () => fixture.oldHost.overview,
          manageProjectAgent: vi.fn(),
        }}
      />,
    );
    await screen.findByText("项目 Agent");
    expect(client.read).not.toHaveBeenCalled();
    expect(screen.queryByText("团队模板")).not.toBeInTheDocument();
  });

  it("uses the shared exact worker and revisions when confirming a reduced tier", async () => {
    const { client, props } = setup();
    render(<ProjectAgentTeamPanel {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "配置" }));
    const dialog = await screen.findByRole("dialog", { name: "团队模板" });
    const fewer = within(dialog).getByRole("button", { name: "减少 Worker" });
    fireEvent.click(fewer);
    fireEvent.click(fewer);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(client.save).not.toHaveBeenCalled();
    const confirmation = within(dialog).getByRole("group", { name: "移出 Worker？" });
    expect(confirmation).toHaveTextContent("前端工程师 · worker-4");
    expect(confirmation).not.toHaveTextContent("worker-3");
    fireEvent.click(within(dialog).getByRole("button", { name: "移出" }));
    expect(client.save).toHaveBeenCalledExactlyOnceWith(fixture.saveTier);
  });

  it("binds an existing session using only the host's position, revisions and session IDs", async () => {
    const { client, props } = setup();
    render(<ProjectAgentTeamPanel {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "拉入已有" }));
    const dialog = await screen.findByRole("dialog", { name: "拉入已有" });
    fireEvent.click(await within(dialog).findByRole("radio", { name: "Acceptance fixture" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "拉入已有" }));
    expect(client.assign).toHaveBeenCalledExactlyOnceWith(fixture.assignExisting);
  });

  it("reuses the open seat and host workflow stages as tiers grow", async () => {
    const { client, props } = setup();
    render(<ProjectAgentTeamPanel {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "配置" }));
    const dialog = await screen.findByRole("dialog", { name: "团队模板" });
    const diagram = within(dialog).getByRole("list", { name: "角色排班" });
    fireEvent.click(within(dialog).getByRole("button", { name: "2" }));
    expect(diagram).toHaveTextContent("后端工程师");
    expect(diagram).toHaveTextContent("代码审查工程师");
    expect(diagram).not.toHaveTextContent("前端工程师");
    fireEvent.click(within(dialog).getByRole("button", { name: "8" }));
    expect(diagram).toHaveTextContent("并行");
    expect(diagram).toHaveTextContent("前端工程师");
    expect(diagram).toHaveTextContent("发布工程师");
    expect(client.save).not.toHaveBeenCalled();
  });

  it("creates a workspace template with the shared definition, without changing existing seat IDs", async () => {
    const { client, props } = setup();
    render(<ProjectAgentTeamPanel {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "配置" }));
    const dialog = await screen.findByRole("dialog", { name: "团队模板" });
    fireEvent.click(within(dialog).getByRole("button", { name: "新建自定义" }));
    const save = within(dialog).getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "模板名称" }), {
      target: { value: fixture.saveCustom.template.label },
    });
    fireEvent.click(save);
    expect(client.save).toHaveBeenCalledOnce();
    const [input] = vi.mocked(client.save).mock.calls[0];
    expect(input).toMatchObject({
      operation: fixture.saveCustom.operation,
      sessionId: fixture.saveCustom.sessionId,
      tier: fixture.saveCustom.tier,
      expectedRevision: fixture.saveCustom.expectedRevision,
      expectedTeamRevision: fixture.saveCustom.expectedTeamRevision,
      template: {
        templateId: input.templateId,
        label: fixture.saveCustom.template.label,
        positions: fixture.saveCustom.template.positions.map(({ positionId, roleId }) => ({
          positionId,
          roleId,
        })),
        tiers: fixture.saveCustom.template.tiers,
        rules: fixture.saveCustom.template.rules,
      },
    });
    expect(input.template).not.toHaveProperty("builtin");
    expect(input.templateId).toMatch(/^custom-/);
  });

  it("opens the prefilled normal composer and binds only after a user-created session exists", async () => {
    const { client, props } = setup();
    const position = fixture.assignNewSession.teamPosition.positionId;
    const template = settings.templates.find(
      ({ templateId }) => templateId === settings.team.templateId,
    )!;
    const { suggestion } = template.positions.find(({ positionId }) => positionId === position)!;
    vi.mocked(client.read).mockResolvedValue({
      ...settings,
      suggestions: [
        ...settings.suggestions,
        {
          templateId: template.templateId,
          positionId: position,
          status: "available",
        },
      ],
    });
    const renderNewWorker = vi.fn((input: NewTeamWorkerComposerProps) => (
      <button
        type="button"
        onClick={() => void input.onCreated(fixture.assignNewSession.workers[0])}
      >
        Confirm session creation
      </button>
    ));
    render(<ProjectAgentTeamPanel {...props} renderNewWorker={renderNewWorker} />);
    fireEvent.click(await screen.findByRole("button", { name: "新建" }));
    expect(client.assign).not.toHaveBeenCalled();
    const [{ target, model, effort, draftStore }] = renderNewWorker.mock.calls[0];
    expect(target).toEqual({ agent: suggestion.agent, workspaceId: fixture.settings.workspaceId });
    expect(model).toBe(suggestion.model);
    expect(effort).toBe(suggestion.effort);
    expect(draftStore.read().draft.text).toContain("测试工程师");
    fireEvent.click(screen.getByRole("button", { name: "Confirm session creation" }));
    expect(client.assign).toHaveBeenCalledExactlyOnceWith(fixture.assignNewSession);
  });

  it("requires an explicit choice before creating with an unavailable suggestion", async () => {
    const { client, props } = setup();
    const renderNewWorker = vi.fn((_input: NewTeamWorkerComposerProps) => null);
    render(<ProjectAgentTeamPanel {...props} renderNewWorker={renderNewWorker} />);
    expect(await screen.findByRole("button", { name: "新建" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "建议配置" }));
    const dialog = screen.getByRole("dialog", { name: "建议配置" });
    expect(renderNewWorker).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "codex" }));
    expect(renderNewWorker).toHaveBeenCalled();
    expect(renderNewWorker.mock.calls[0][0]).toMatchObject({
      target: { agent: "codex", workspaceId: fixture.settings.workspaceId },
      model: undefined,
      effort: undefined,
    });
    expect(client.assign).not.toHaveBeenCalled();
  });

  it("requests cover without dropping the assigned worker", async () => {
    const { client, props } = setup();
    render(<ProjectAgentTeamPanel {...props} />);
    const worker = await screen.findByRole("button", { name: "worker-3" });
    fireEvent.click(within(worker.closest("li")!).getByRole("button", { name: "临时代行" }));
    expect(client.cover).toHaveBeenCalledExactlyOnceWith(fixture.setCover);
    expect(worker).toBeVisible();
  });
});
