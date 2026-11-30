// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationSessionSummary } from "@agentkib/web-client";
import { SessionDetailHeader, SessionPlatformProvider } from "@agentkib/session-ui";
import { webSessionPlatform } from "@/features/conversation/session-platform";

afterEach(cleanup);

const session = (orchestration: ConversationSessionSummary["orchestration"]) =>
  ({ id: "lead", title: "发布计划", orchestration }) as ConversationSessionSummary;

const renderHeader = (
  orchestration: ConversationSessionSummary["orchestration"],
  onResume?: () => void,
  failure?: string,
) =>
  render(
    <SessionPlatformProvider platform={webSessionPlatform}>
      <SessionDetailHeader
        session={session(orchestration)}
        locale="zh-CN"
        forkTitle=""
        sourceTitle={(id) => id}
        delegation={{ onResume, busy: false, failure }}
      />
    </SessionPlatformProvider>,
  );

describe("paused delegation on the session page", () => {
  it("shows 委派已暂停 with 恢复, which resumes it", () => {
    const resume = vi.fn();
    renderHeader({ role: "lead", workers: 2, paused: true, reason: "auto-turn-limit" }, resume);
    expect(screen.getByText("委派已暂停")).toBeVisible();
    expect(screen.queryByText("项目 Agent · 已暂停")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "恢复委派" }));
    expect(resume).toHaveBeenCalledOnce();
  });

  it("keeps 恢复 dimmed where this device may not resume, and shows a refusal", () => {
    renderHeader({ role: "lead", workers: 1, paused: true }, undefined, "操作未完成");
    expect(screen.getByRole("button", { name: "恢复委派" })).toBeDisabled();
    expect(screen.getByText("操作未完成")).toBeVisible();
  });

  it("shows only the delegation line while it runs or recovers by itself", () => {
    renderHeader({ role: "lead", workers: 1, paused: false });
    expect(screen.getByText("项目 Agent")).toBeVisible();
    expect(screen.queryByRole("button", { name: "恢复委派" })).not.toBeInTheDocument();
    cleanup();
    renderHeader({
      role: "lead",
      workers: 1,
      paused: true,
      recovering: true,
      reason: "usage-limit",
    });
    expect(screen.queryByText("委派已暂停")).not.toBeInTheDocument();
  });
});
