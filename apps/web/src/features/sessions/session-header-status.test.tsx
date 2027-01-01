// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SessionHeaderStatus, webLayoutCopy } from "@agentkib/session-ui";
import { sessionDisplayState } from "@/features/conversation/web-session-display";
import type { UsageLimitNotice } from "@agentkib/web-client";
import { afterEach, describe, expect, it, vi } from "vitest";

const locale = "en-US";
const copy = webLayoutCopy[locale];
const offline = { label: copy.offline, reason: copy.offline, tone: "warning" } as const;
const ready = { label: copy.ready, reason: "", tone: "active" } as const;
const limit: UsageLimitNotice = {
  agent: "claude-code",
  resetsAt: null,
  kind: "weekly",
  scope: null,
  message: "Native error detail",
  continueAt: null,
  manual: "off",
  autoContinues: 0,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("session header status", () => {
  it.each([
    ["zh-CN", "需重启电脑"],
    ["zh-Hant", "需重啟電腦"],
    ["ja-JP", "コンピューターを再起動"],
    ["en-US", "Restart computer"],
  ] as const)(
    "shows the %s restart badge only when the host explicitly enables it",
    (locale, label) => {
      const status = (available: boolean) =>
        sessionDisplayState(
          {
            locale,
            selected: "session",
            current: undefined,
            notice: undefined,
            online: true,
            controlReady: true,
            busy: false,
            canSend: false,
            access: {
              status: "approved",
              protocolVersion: 2,
              bootId: "boot",
              csrfToken: "csrf",
              experimentalEnabled: true,
            },
            live: {
              sessionId: "session",
              executionMode: "claude-managed",
              status: "outcome-unknown",
              sendEnabled: false,
              revision: 2,
              approvals: [],
            },
            capabilities: {
              sessionId: "session",
              executionMode: "claude-managed",
              status: "outcome-unknown",
              features: { "writer-cleanup-restart": { available } },
            },
          },
          "web",
        );
      const view = render(
        <SessionHeaderStatus locale={locale} reconnecting={false} status={status(true)} />,
      );
      expect(screen.getByRole("status")).toHaveTextContent(label);
      view.rerender(
        <SessionHeaderStatus locale={locale} reconnecting={false} status={status(false)} />,
      );
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    },
  );

  it("shows only a reconnect dot after two seconds even during a long interruption", () => {
    vi.useFakeTimers();
    const view = render(<SessionHeaderStatus locale={locale} status={offline} reconnecting />);

    act(() => vi.advanceTimersByTime(1999));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("status", { name: copy.streamReconnecting })).toBeVisible();
    expect(screen.queryByText(copy.streamReconnecting)).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByRole("status", { name: copy.streamReconnecting })).toBeVisible();
    expect(screen.queryByText(copy.streamReconnecting)).not.toBeInTheDocument();

    view.rerender(<SessionHeaderStatus locale={locale} status={offline} reconnecting={false} />);
    expect(screen.getByRole("status")).toHaveTextContent(copy.offline);
    view.rerender(<SessionHeaderStatus locale={locale} status={offline} reconnecting />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps the result-verification dot visible even while reconnecting; Slot B has the word", () => {
    render(
      <SessionHeaderStatus
        locale={locale}
        reconnecting
        status={{ label: copy.uncertain, reason: "Do not send again", tone: "warning" }}
      />,
    );
    const status = screen.getByRole("status");
    expect(status).not.toHaveTextContent(copy.uncertainShort);
    expect(status).toHaveAttribute("aria-label", "Do not send again");
  });

  it("uses a delayed spinner for transient states and hides the normal ready label", () => {
    vi.useFakeTimers();
    const view = render(
      <SessionHeaderStatus
        locale={locale}
        reconnecting={false}
        status={{ label: copy.verifying, reason: copy.verifying, tone: "muted", loading: true }}
      />,
    );
    const status = screen.getByRole("status", { name: copy.verifying });
    expect(status).toBeEmptyDOMElement();
    act(() => vi.advanceTimersByTime(300));
    expect(status.querySelector("svg")).not.toBeNull();
    expect(status).not.toHaveTextContent(copy.verifying);
    view.rerender(
      <SessionHeaderStatus
        locale={locale}
        reconnecting={false}
        status={{ label: copy.ready, reason: "", tone: "active" }}
      />,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps the generic running header state icon-only", () => {
    render(
      <SessionHeaderStatus
        locale={locale}
        reconnecting={false}
        status={{ label: copy.running, reason: copy.running, tone: "active" }}
      />,
    );
    expect(screen.queryByText(copy.running)).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveAttribute("aria-label", copy.running);
    expect(screen.getByRole("status").querySelector("span[aria-hidden]")).toBeInTheDocument();
  });

  it("keeps session queue, Project Agent delegation, and pending reports separate", () => {
    render(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        schedule={{ paused: true, reason: "user-paused", revision: 2 }}
        orchestration={{
          role: "lead",
          workers: 2,
          paused: true,
          reason: "user-paused",
          reports: 3,
        }}
        live={{ status: "idle" }}
      />,
    );
    expect(screen.getByText("Session queue paused")).toBeVisible();
    expect(screen.getByText("Project Agent delegation paused")).toBeVisible();
    expect(screen.getByText("3 Worker reports waiting for delivery")).toBeVisible();
  });

  it("requires Worker scope evidence for a dispatch pause", () => {
    const schedule = { paused: true, reason: "user-paused", revision: 2 };
    const view = render(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        schedule={{ ...schedule, workerQueueRequiresResume: true }}
      />,
    );
    expect(screen.getByText("Session queue paused")).toBeVisible();
    expect(screen.queryByText("Worker dispatch paused")).toBeNull();
    view.rerender(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        orchestration={{ role: "worker", leadId: "lead", name: "Test Worker" }}
        schedule={schedule}
      />,
    );
    expect(screen.queryByText("Worker dispatch paused")).toBeNull();
    view.rerender(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        orchestration={{ role: "worker", leadId: "lead", name: "Test Worker" }}
        schedule={{ ...schedule, workerQueueRequiresResume: true }}
      />,
    );
    expect(screen.getByText("Worker dispatch paused")).toBeVisible();
    expect(screen.getByText("Session queue paused")).toBeVisible();
  });

  it("keeps a known quota hold visible during a personal attempt with both manual pauses", () => {
    render(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        schedule={{ paused: true, reason: "user-paused", revision: 2 }}
        orchestration={{ role: "lead", workers: 2, paused: true, reason: "user-paused" }}
        live={{ status: "running", usageLimit: limit }}
      />,
    );
    expect(screen.getByText("Usage limited")).toBeVisible();
    expect(screen.getByText("Session queue paused")).toBeVisible();
    expect(screen.getByText("Project Agent delegation paused")).toBeVisible();
  });

  it("separates quota-held delegation from the quota-held session queue", () => {
    render(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        schedule={{
          paused: true,
          reason: "usage-limit",
          revision: 2,
          workerQueueRequiresResume: true,
        }}
        orchestration={{ role: "lead", workers: 2, paused: true, reason: "usage-limit" }}
        live={{ status: "idle", usageLimit: limit }}
      />,
    );
    expect(screen.getByText("Project Agent delegation paused · Quota exhausted")).toBeVisible();
    expect(screen.getByText("Session queue paused")).toBeVisible();
  });

  it("keeps a stale reservation visible only with evidence that its quota is still held", () => {
    const recheckQuota = vi.fn();
    const stale: UsageLimitNotice = {
      ...limit,
      resetsAt: Date.now() - 31 * 60_000,
      manual: "stale",
    };
    const header = (usageLimit: UsageLimitNotice | null, requiresResume: boolean) => (
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        live={{ status: "idle", usageLimit }}
        schedule={{
          paused: false,
          reason: null,
          revision: 3,
          workerQueueRequiresResume: requiresResume,
        }}
        recheckQuota={recheckQuota}
      />
    );
    const view = render(header(stale, true));
    expect(screen.getByRole("status")).toHaveTextContent(/^Usage limited$/);
    expect(screen.queryByText("Session queue paused")).not.toBeInTheDocument();
    expect(recheckQuota).not.toHaveBeenCalled();

    view.rerender(header(stale, false));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    view.rerender(header(null, true));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("clears the quota label when the continuation is dispatched and only its count remains", () => {
    const continueAt = Date.now() + 60_000;
    const resumed = {
      executionMode: "claude-managed" as const,
      status: "running",
      usageLimit: { ...limit, continueAt: null, manual: null, autoContinues: 1 },
    };
    const header = (live: React.ComponentProps<typeof SessionHeaderStatus>["live"]) => (
      <SessionHeaderStatus locale={locale} status={ready} reconnecting={false} live={live} />
    );
    const view = render(
      header({ status: "idle", usageLimit: { ...limit, continueAt, manual: null } }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for quota");
    view.rerender(header(resumed));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    view.rerender(
      header({ ...resumed, apiRetry: { attempt: 1, maxRetries: 3, status: 503, error: null } }),
    );
    expect(screen.getByRole("status")).toHaveTextContent(/^Retrying$/);
    view.rerender(header({ status: "idle", usageLimit: null }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows the independent queue pause when a quota continuation can still run", () => {
    const live = {
      status: "idle",
      usageLimit: { ...limit, continueAt: Date.now() + 60_000, manual: null },
    };
    const header = (paused: boolean) => (
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        live={live}
        schedule={{
          paused,
          reason: paused ? "usage-limit" : null,
          revision: 2,
          workerQueueRequiresResume: paused,
        }}
      />
    );
    const view = render(header(false));
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for quota");
    expect(screen.queryByText("Session queue paused")).not.toBeInTheDocument();
    view.rerender(header(true));
    expect(screen.getByText(/^Session queue paused · Waiting for quota/)).toBeVisible();
    view.rerender(header(false));
    expect(screen.queryByText("Session queue paused")).not.toBeInTheDocument();
  });

  it.each(["off", null] as const)(
    "keeps the quota hold with independent pauses when no continuation can run (manual=%s)",
    (manual) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 10, 30, 14));
      const resetsAt = Date.now() + 60_000;
      const recheckQuota = vi.fn();
      const live = {
        status: "idle",
        usageLimit: { ...limit, resetsAt, manual, continueAt: manual ? null : resetsAt + 30_000 },
      };
      const header = () => (
        <SessionHeaderStatus
          locale={locale}
          status={ready}
          reconnecting={false}
          live={live}
          schedule={{
            paused: true,
            reason: "user-paused",
            revision: 2,
            workerQueueRequiresResume: true,
          }}
          orchestration={{ role: "lead", workers: 2, paused: true, reason: "user-paused" }}
          recheckQuota={recheckQuota}
        />
      );
      const view = render(header());
      expect(screen.queryByText(/Waiting for quota/)).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(3_600_000));
      view.rerender(header());
      expect(screen.getByText("Quota exhausted")).toBeVisible();
      expect(screen.getByText("Session queue paused")).toBeVisible();
      expect(screen.getByText("Project Agent delegation paused")).toBeVisible();
      expect(recheckQuota).not.toHaveBeenCalled();
    },
  );

  it("rechecks once at the continuation deadline and keeps the hold until fresh evidence arrives", () => {
    vi.useFakeTimers();
    const continueAt = Date.now() + 60_000;
    const recheckQuota = vi.fn();
    const header = (usageLimit: UsageLimitNotice | null) => (
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        live={{ status: "idle", usageLimit }}
        recheckQuota={recheckQuota}
      />
    );
    const view = render(header({ ...limit, continueAt, manual: null }));
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for quota");
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByRole("status")).toHaveTextContent(/^Quota exhausted$/);
    expect(recheckQuota).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(60_000));
    expect(recheckQuota).toHaveBeenCalledOnce();
    view.rerender(header(null));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("cancels a previous session's deadline when the selected live snapshot changes", () => {
    vi.useFakeTimers();
    const now = Date.now();
    const recheckQuota = vi.fn();
    const header = (sessionId: string, continueAt: number) => (
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        live={{ sessionId, status: "idle", usageLimit: { ...limit, continueAt, manual: null } }}
        recheckQuota={recheckQuota}
      />
    );
    const view = render(header("first", now + 1000));
    view.rerender(header("second", now + 2000));
    act(() => vi.advanceTimersByTime(1000));
    expect(recheckQuota).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1000));
    expect(recheckQuota).toHaveBeenCalledOnce();
  });

  it("shows the scheduled continuation time in the header and adds the date across days", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 30, 14));
    const today = new Date(2026, 10, 30, 18, 30).getTime();
    const tomorrow = new Date(2026, 11, 1, 18, 30).getTime();
    const state = (continueAt: number) => ({
      status: "idle",
      usageLimit: { ...limit, manual: null, continueAt },
    });
    const view = render(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        live={state(today)}
      />,
    );
    const badge = screen.getByRole("status");
    expect(badge).toHaveTextContent(/^Waiting for quota · 6:30 PM$/);
    expect(badge).not.toHaveAttribute("title");
    view.rerender(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        live={state(tomorrow)}
      />,
    );
    expect(badge).toHaveTextContent(/^Waiting for quota · Dec 1.*6:30 PM$/);
  });

  it.each([
    ["zh-CN", "额度已用完"],
    ["zh-Hant", "額度已用完"],
    ["ja-JP", "利用枠切れ"],
    ["en-US", "Quota exhausted"],
  ] as const)("shows and clears the short quota state in %s", (locale, exhausted) => {
    const status = { ...ready, label: webLayoutCopy[locale].ready };
    const view = render(
      <SessionHeaderStatus
        locale={locale}
        status={status}
        reconnecting={false}
        live={{ status: "idle", usageLimit: limit }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(exhausted);
    view.rerender(
      <SessionHeaderStatus
        locale={locale}
        status={status}
        reconnecting={false}
        live={{ status: "running", usageLimit: limit }}
      />,
    );
    expect(screen.queryByText(limit.message)).not.toBeInTheDocument();
    view.rerender(
      <SessionHeaderStatus
        locale={locale}
        status={status}
        reconnecting={false}
        live={{ status: "idle" }}
      />,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
