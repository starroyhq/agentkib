// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationSessionSummary } from "@agentkib/web-client";
import {
  DelegationPausedSlot,
  isDelegationPaused,
  SessionDetailHeader,
  SessionInfoGroup,
  SessionPlatformProvider,
} from "@agentkib/session-ui";
import { webSessionPlatform } from "@/features/conversation/session-platform";

afterEach(cleanup);

const session = (orchestration: ConversationSessionSummary["orchestration"]) =>
  ({ id: "lead", title: "发布计划", orchestration }) as ConversationSessionSummary;

const renderSlot = (onResume?: () => void, failure?: string) =>
  render(
    <SessionPlatformProvider platform={webSessionPlatform}>
      <DelegationPausedSlot locale="zh-CN" delegation={{ onResume, busy: false, failure }} />
    </SessionPlatformProvider>,
  );

it("omits unresolved sources in Session info and shows readable titles", () => {
  const current = {
    ...session(undefined),
    forked_from_session_id: "fixture-fork-source",
    spawned_by_session_id: "fixture-spawn-source",
  };
  const info = (sourceTitle: (id: string) => string | undefined) => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <SessionInfoGroup session={{ current, locale: "en-US", online: true, sourceTitle }} />
    </SessionPlatformProvider>
  );
  const { rerender } = render(info(() => undefined));
  fireEvent.click(screen.getByText("More details", { selector: "summary" }));
  expect(screen.queryByText("Forked from")).not.toBeInTheDocument();
  expect(screen.queryByText("Spawned from")).not.toBeInTheDocument();
  expect(screen.queryByText(/fixture-(fork|spawn)-source/)).not.toBeInTheDocument();

  rerender(info((id) => (id === current.forked_from_session_id ? "Visible source" : undefined)));
  expect(screen.getByText("Forked from")).toBeVisible();
  expect(screen.getByText("Visible source")).toBeVisible();
  expect(screen.queryByText("Spawned from")).not.toBeInTheDocument();
});

describe("paused delegation on the session page", () => {
  it("shows 委派已暂停 with 恢复, which resumes it", () => {
    const resume = vi.fn();
    renderSlot(resume);
    expect(screen.getByText("委派已暂停")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "恢复委派" }));
    expect(resume).toHaveBeenCalledOnce();
  });

  it("keeps 恢复 dimmed where this device may not resume, and shows a refusal", () => {
    renderSlot(undefined, "操作未完成");
    expect(screen.getByRole("button", { name: "恢复委派" })).toBeDisabled();
    expect(screen.getByText("操作未完成")).toBeVisible();
  });

  it("omits decorative Project Agent and Worker delegation lines from the session page header", () => {
    const worker = session({ role: "worker", leadId: "lead", name: "worker-fixture" });
    const activeLead = session({ role: "lead", workers: 2, paused: false });
    const recoveringLead = session({
      role: "lead",
      workers: 2,
      paused: true,
      recovering: true,
      reason: "usage-limit",
    });
    const pausedLead = session({ role: "lead", workers: 2, paused: true });

    const { container, rerender } = render(<SessionDetailHeader session={worker} locale="en-US" />);
    expect(container.querySelector("[data-orchestration]")).toBeNull();
    expect(screen.queryByText(/Delegated by|委派自/)).not.toBeInTheDocument();

    rerender(<SessionDetailHeader session={activeLead} locale="zh-CN" />);
    expect(container.querySelector("[data-orchestration]")).toBeNull();
    expect(screen.queryByText(/项目 Agent/)).not.toBeInTheDocument();

    rerender(<SessionDetailHeader session={recoveringLead} locale="zh-CN" />);
    expect(container.querySelector("[data-orchestration]")).toBeNull();
    expect(screen.queryByText(/项目 Agent/)).not.toBeInTheDocument();

    rerender(<SessionDetailHeader session={pausedLead} locale="zh-CN" forkTitle="" />);
    expect(container.querySelector("[data-orchestration]")).toBeNull();
    expect(screen.queryByText(/项目 Agent/)).not.toBeInTheDocument();
  });

  it("is paused only while not recovering by itself", () => {
    expect(isDelegationPaused(session({ role: "lead", workers: 1, paused: true }))).toBe(true);
    expect(isDelegationPaused(session({ role: "lead", workers: 1, paused: false }))).toBe(false);
    expect(
      isDelegationPaused(
        session({
          role: "lead",
          workers: 1,
          paused: true,
          recovering: true,
          reason: "usage-limit",
        }),
      ),
    ).toBe(false);
  });
});
