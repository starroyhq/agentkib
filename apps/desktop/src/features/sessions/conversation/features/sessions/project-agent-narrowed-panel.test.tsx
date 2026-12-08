// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import {
  ProjectAgentPanel,
  SessionPlatformProvider,
  UserTodoProvider,
  projectAgentCopy,
  type ProjectAgentPanelClient,
  type SessionPlatform,
} from "@agentkib/session-ui";
import { WebClient, type UserTodoEntry } from "@agentkib/web-client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { cn } from "cn";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@agentkib/ui/button";
import { Input } from "@agentkib/ui/input";
import { NativeCheckbox } from "@agentkib/ui/native-checkbox";
import { Switch } from "@/components/ui/switch";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useSessionViewStore } from "../../../session-view-store";
import { desktopProjectAgentClient } from "./project-agent-adapter";

const request = vi.fn();
const choose = vi.fn();
vi.mock("@/core/desktop", () => ({ desktopApi: () => ({ claude: { request } }) }));

const here = dirname(fileURLToPath(import.meta.url));
const components = {
  Button,
  Input,
  NativeCheckbox,
  mergeClassNames: cn,
  collapsible: { Collapsible, CollapsibleTrigger, CollapsibleContent },
};

const sampleWorkers = [
  {
    sessionId: "w-1",
    name: "frontend-worker",
    title: "重构侧栏抽屉",
    status: "running",
    stopEnabled: true,
    role: { label: "前端", description: "负责侧栏实现" },
  },
  {
    sessionId: "w-2",
    name: "review-worker",
    title: "审查对比度",
    status: "idle",
    role: { label: "审查", description: "负责无障碍审查" },
  },
];

function sampleLeadResponse(overrides: Record<string, unknown> = {}) {
  return {
    lead: {
      sessionId: "lead-1",
      paused: false,
      reason: null,
      scope: {
        workspaceIds: ["ws-1"],
        policies: ["workspace-write-on-request"],
        maxLanes: 32,
        maxAutoTurns: 25,
        stallMinutes: 10,
        approvals: ["file-change"],
        answers: false,
      },
      pendingReports: 0,
      workers: sampleWorkers,
      roleChanges: [
        {
          workerSessionId: "w-1",
          roleLabel: "前端",
          updatedBy: "user",
          updatedAt: "2026-12-08T03:00:00Z",
        },
      ],
      ...overrides,
    },
  };
}

function renderDesktopNarrowed({
  locale = "zh-CN",
  onOpenWorkerDrawer = vi.fn(),
  providerDisabled = false,
  todos,
}: {
  locale?: string;
  onOpenWorkerDrawer?: () => void;
  providerDisabled?: boolean;
  todos?: UserTodoEntry[];
} = {}) {
  const platform = {
    kind: "desktop",
    components,
    desktop: {
      isMacOS: true,
      requestBridge: vi.fn(),
      openExternal: vi.fn(),
      components: { Switch },
    },
  } as unknown as SessionPlatform;

  const panel = (
    <ProjectAgentPanel
      locale={locale}
      selected="lead-1"
      choose={choose}
      formatCatalogTime={() => "刚刚"}
      client={desktopProjectAgentClient}
      providerDisabled={providerDisabled}
      compactDrawerMode
      onOpenWorkerDrawer={onOpenWorkerDrawer}
      todoSource={{ id: "lead-1", title: "主控会话" }}
    />
  );

  if (todos) {
    const todoClient = new WebClient(undefined, { type: "same-origin" });
    const empty = { count: 0, entries: [] };
    vi.spyOn(todoClient, "taskSummary").mockResolvedValue({
      version: "1",
      groups: {
        pendingApproval: empty,
        pendingAnswer: empty,
        running: empty,
        needsReview: empty,
        failed: empty,
        completed: empty,
      },
      coverage: { complete: true, sources: [] },
      userTodos: {
        entries: todos,
        count: todos.length,
      },
    });
    return render(
      <SessionPlatformProvider platform={platform}>
        <UserTodoProvider
          access={
            {
              status: "approved",
              protocolVersion: 2,
              taskSummaryVersion: 1,
              userTodoVersion: 1,
              device: {
                id: "local",
                name: "Local",
                accessMode: "full",
                send: true,
                approve: true,
                manage: true,
                advancedControl: true,
              },
            } as never
          }
          client={todoClient}
          scope="local"
        >
          {panel}
        </UserTodoProvider>
      </SessionPlatformProvider>,
    );
  }

  return render(<SessionPlatformProvider platform={platform}>{panel}</SessionPlatformProvider>);
}

describe("ProjectAgentPanel Desktop Narrowing (P28 / P29 A7)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    request.mockResolvedValue(sampleLeadResponse());
    useSessionViewStore.setState({
      workerDrawerOpen: false,
      workerDrawerFocusTick: 0,
    });
  });

  afterEach(cleanup);

  it("A7 Desktop: omits duplicate worker list, shows member drawer jump row, direct switches without U68 note, guardrails, collapsed role changes, and bottom danger release", async () => {
    const user = userEvent.setup();
    const onOpenWorkerDrawer = vi.fn();
    const { container } = renderDesktopNarrowed({ onOpenWorkerDrawer });

    const narrowed = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('[data-project-agent-narrowed="true"]');
      expect(node).not.toBeNull();
      return node!;
    });

    // Zero duplicate Worker list rows or per-worker buttons.
    expect(within(narrowed).queryByText("重构侧栏抽屉")).toBeNull();
    expect(within(narrowed).queryByText("frontend-worker · 运行中")).toBeNull();
    expect(within(narrowed).queryByRole("button", { name: "打开" })).toBeNull();
    expect(within(narrowed).queryByRole("button", { name: "移出" })).toBeNull();

    // Status summary + member list jump row.
    expect(within(narrowed).getByText("2 个 Worker · 1 运行中")).toBeVisible();
    expect(within(narrowed).getByText("成员名单（2）")).toBeVisible();
    const drawerJump = within(narrowed).getByRole("button", { name: /左侧抽屉查看/ });
    await user.click(drawerJump);
    expect(onOpenWorkerDrawer).toHaveBeenCalledOnce();

    // Zero permanent explanation copy (U68).
    expect(within(narrowed).queryByText(projectAgentCopy("zh-CN").decidesNote)).toBeNull();
    expect(within(narrowed).queryByRole("button", { name: "修改设定…" })).toBeNull();

    // Direct delegation switches: toggle "Worker 的提问" immediately saves via lead-update.
    const answersSwitch = within(narrowed).getByRole("switch", { name: "Worker 的提问" });
    expect(answersSwitch).toHaveAttribute("aria-checked", "false");
    const filesSwitch = within(narrowed).getByRole("switch", { name: "Worker 修改文件的审批" });
    expect(filesSwitch).toHaveAttribute("aria-checked", "true");

    request.mockResolvedValueOnce(
      sampleLeadResponse({
        scope: {
          workspaceIds: ["ws-1"],
          policies: ["workspace-write-on-request"],
          maxLanes: 32,
          maxAutoTurns: 25,
          stallMinutes: 10,
          approvals: ["file-change"],
          answers: true,
        },
      }),
    );
    await user.click(answersSwitch);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "lead-update",
          sessionId: "lead-1",
          scope: expect.objectContaining({
            approvals: ["file-change"],
            answers: true,
            maxAutoTurns: 25,
            stallMinutes: 10,
          }),
        }),
      ),
    );

    // Run guardrails: edit maxAutoTurns and blur commits lead-update.
    const turnsInput = within(narrowed).getByLabelText("连续自动轮次上限");
    expect(turnsInput).toHaveValue(25);
    request.mockResolvedValueOnce(
      sampleLeadResponse({
        scope: {
          workspaceIds: ["ws-1"],
          policies: ["workspace-write-on-request"],
          maxLanes: 32,
          maxAutoTurns: 40,
          stallMinutes: 10,
          approvals: ["file-change"],
          answers: true,
        },
      }),
    );
    fireEvent.change(turnsInput, { target: { value: "40" } });
    fireEvent.blur(turnsInput);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "lead-update",
          sessionId: "lead-1",
          scope: expect.objectContaining({ maxAutoTurns: 40 }),
        }),
      ),
    );

    // Role changes default collapsed under OperationDisclosure ("职责变更记录（1）").
    const roleDisclosure = within(narrowed).getByRole("button", { name: /职责变更记录（1）/ });
    expect(roleDisclosure).toHaveAttribute("aria-expanded", "false");
    await user.click(roleDisclosure);
    expect(roleDisclosure).toHaveAttribute("aria-expanded", "true");

    // Bottom danger zone: inline red confirmation for release.
    const releaseBtn = within(narrowed).getByRole("button", { name: "不再作为项目 Agent" });
    await user.click(releaseBtn);
    expect(within(narrowed).getByText(projectAgentCopy("zh-CN").releaseConfirm)).toBeVisible();
    await user.click(within(narrowed).getByRole("button", { name: "取消" }));
    expect(within(narrowed).queryByText(projectAgentCopy("zh-CN").releaseConfirm)).toBeNull();
  });

  it("A7 Paused state & conditional Todo row (U140): shows amber paused state with Resume and hides Todo row when 0", async () => {
    request.mockResolvedValue(
      sampleLeadResponse({
        paused: true,
        reason: "usage-limit",
        workers: sampleWorkers.map((w) => ({ ...w, status: "idle" })),
      }),
    );
    const activeTodo = {
      id: "todo-1",
      state: "open",
      deferred: false,
      urgency: "blocking",
      kind: "decision",
      title: "确认发布方案",
      source: { state: "active", sessionId: "lead-1" },
      updatedAt: "2026-12-08T03:10:00Z",
      revision: 1,
    } as unknown as UserTodoEntry;

    const { container } = renderDesktopNarrowed({ todos: [activeTodo] });
    const narrowed = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('[data-project-agent-narrowed="true"]');
      expect(node).not.toBeNull();
      return node!;
    });

    expect(narrowed.querySelector('[data-project-agent-paused="true"]')).not.toBeNull();
    expect(within(narrowed).getByRole("button", { name: "恢复委派" })).toBeVisible();
    await waitFor(() => expect(within(narrowed).getByText("待办")).toBeVisible());
    expect(within(narrowed).getByTestId("project-agent-todo-count")).toHaveTextContent("1");

    // 0 active todos -> Todo row hidden (U140).
    cleanup();
    const { container: noTodoContainer } = renderDesktopNarrowed({ todos: [] });
    const noTodoNarrowed = await waitFor(() => {
      const node = noTodoContainer.querySelector<HTMLElement>(
        '[data-project-agent-narrowed="true"]',
      );
      expect(node).not.toBeNull();
      return node!;
    });
    expect(within(noTodoNarrowed).queryByText("待办")).toBeNull();
  });

  it("U16: disables delegation switches and guardrails in place when providerDisabled is true", async () => {
    const { container } = renderDesktopNarrowed({ providerDisabled: true });
    const narrowed = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('[data-project-agent-narrowed="true"]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(within(narrowed).getByRole("switch", { name: "Worker 修改文件的审批" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(within(narrowed).getByLabelText("连续自动轮次上限")).toBeDisabled();
    expect(within(narrowed).getByLabelText("模型静默阈值（分钟）")).toBeDisabled();
  });

  it("A7 Web non-regression: paired Web panel without compactDrawerMode still renders full worker list", async () => {
    const webClient: ProjectAgentPanelClient = {
      projectAgent: vi.fn().mockResolvedValue(sampleLeadResponse()),
      manageProjectAgent: vi.fn().mockResolvedValue(sampleLeadResponse()),
    };
    const { container } = render(
      <SessionPlatformProvider platform={{ kind: "web", components } as SessionPlatform}>
        <ProjectAgentPanel
          locale="zh-CN"
          selected="lead-1"
          choose={choose}
          formatCatalogTime={() => "刚刚"}
          client={webClient}
          device={{
            id: "phone",
            name: "Phone",
            accessMode: "full",
            send: true,
            approve: true,
            manage: true,
            advancedControl: true,
          }}
        />
      </SessionPlatformProvider>,
    );

    await waitFor(() => expect(screen.getByText("frontend-worker · 运行中")).toBeVisible());
    expect(container.querySelector('[data-project-agent-narrowed="true"]')).toBeNull();
    expect(screen.queryByText("成员名单（2）")).toBeNull();
    expect(screen.getAllByRole("button", { name: "打开" })).toHaveLength(2);
  });

  it.each(["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const)(
    "renders localized narrowed member entry and guardrails copy in %s",
    async (locale) => {
      const copy = projectAgentCopy(locale);
      renderDesktopNarrowed({ locale });
      await waitFor(() => expect(screen.getByText(copy.membersCount(2))).toBeVisible());
      expect(screen.getByRole("button", { name: new RegExp(copy.viewInSidebar) })).toBeVisible();
    },
  );

  it("U273: narrowed panel CSS has zero backdrop-filter and explicit high-contrast rules", () => {
    const css = readFileSync(
      join(
        here,
        "../../../../../../../../packages/session-ui/src/conversation/sessions/project-agent-narrowed.css",
      ),
      "utf8",
    );
    expect(css).not.toMatch(/backdrop-filter/i);
    expect(css).toContain("@media (prefers-contrast: more)");
  });
});
