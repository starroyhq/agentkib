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
    expect(screen.getByText("Queue paused")).toBeVisible();
    expect(screen.getByText("Delegation paused")).toBeVisible();
  });

  it("shows quota-only delegation and queue holds as one related state", () => {
    render(
      <SessionHeaderStatus
        locale={locale}
        status={ready}
        reconnecting={false}
        schedule={{ paused: true, reason: "usage-limit", revision: 2 }}
        orchestration={{ role: "lead", workers: 2, paused: true, reason: "usage-limit" }}
        live={{ status: "idle", usageLimit: limit }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/^Delegation paused · Quota exhausted$/);
    expect(screen.queryByText("Queue paused")).not.toBeInTheDocument();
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
