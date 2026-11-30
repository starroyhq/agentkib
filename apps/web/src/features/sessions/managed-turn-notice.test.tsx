import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, beforeEach, vi } from "vitest";
import type { Live } from "@agentkib/web-client";
import { SessionPlatformProvider, sessionTurnStatusLabel } from "@agentkib/session-ui";
import { webSessionPlatform } from "@/features/conversation/session-platform";
import { ManagedTurnNotice, retryText } from "../conversation/web-session-display";
import { sessionReason } from "../conversation/session-copy";
import type { Locale } from "../conversation/i18n";

// Claude fixtures are hand-built after the frames CLI 2.1.311 sent to a local API stub; the Codex
// ones after the `error` notifications CLI 0.163.0 sent while a local stub answered 500 and 401.
const locales: Locale[] = ["zh-CN", "zh-Hant", "en-US", "ja-JP"];
const live = (patch: Partial<Live>): Live =>
  ({
    sessionId: "s",
    status: "running",
    sendEnabled: false,
    approvals: [],
    executionMode: "claude-managed",
    ...patch,
  }) as Live;
const rejected = { attempt: 3, maxRetries: 10, status: 401, error: "authentication_failed" };
const overloaded = { attempt: 1, maxRetries: 10, status: 529, error: "server_error" };
const codexRejected = {
  attempt: 1,
  maxRetries: 2,
  status: 401,
  error: "responseStreamDisconnected",
  detail: "unexpected status 401 Unauthorized: invalid key, url: http://127.0.0.1:1/v1/responses",
};
const codexBusy = {
  attempt: 2,
  maxRetries: 2,
  status: null,
  error: "responseStreamDisconnected",
  detail: "We’re currently experiencing high demand, which may cause temporary errors.",
};

describe("managed turn notice", () => {
  afterEach(cleanup);

  it.each(locales)("says which attempt is running and why in %s", (locale) => {
    const auth = retryText(locale, rejected);
    expect(auth).toContain("Claude Code");
    expect(auth).toContain("3");
    expect(auth).toContain("10");
    expect(auth).toContain("HTTP 401");
    expect(auth).toMatch(/API (key|キー)/);
    // Either report is enough for the hint: the status alone, or the CLI's category alone.
    for (const partial of [
      { ...rejected, error: null },
      { ...rejected, status: null },
      { ...rejected, status: null, error: "unauthorized" },
    ])
      expect(retryText(locale, partial)).toMatch(/API (key|キー)/);
    const other = retryText(locale, overloaded);
    expect(other).toContain("HTTP 529");
    // Only a rejected login or key gets the authentication hint.
    expect(other.length).toBeLessThan(auth.length);
    expect(
      retryText(locale, { attempt: 2, maxRetries: null, status: null, error: null }),
    ).not.toContain("HTTP");
    expect(retryText(locale, codexRejected, "Codex")).toContain("Codex");
    expect(retryText(locale, codexRejected, "Codex")).not.toContain("Claude");
  });

  it("shows no banner while a managed turn retries; the title reads 重试中", () => {
    for (const patch of [
      { apiRetry: rejected },
      { executionMode: "codex-managed" as const, apiRetry: codexRejected },
    ]) {
      const view = render(<ManagedTurnNotice locale="zh-CN" live={live(patch)} />);
      expect(screen.queryByRole("status")).toBeNull();
      view.unmount();
      expect(sessionTurnStatusLabel("zh-CN", live(patch))).toBe("重试中");
    }
    expect(sessionTurnStatusLabel("en-US", live({ apiRetry: codexBusy }))).toBe("Retrying");
    expect(
      sessionTurnStatusLabel("zh-CN", live({ status: "idle", apiRetry: rejected })),
    ).toBeNull();
  });

  it("shows a rejected login as Slot B 未登录 without the CLI's long text", () => {
    const reason = "claude-auth-failed: Not logged in · Please run /login; key source: none";
    render(
      <SessionPlatformProvider platform={webSessionPlatform}>
        <ManagedTurnNotice
          locale="zh-CN"
          surface="web"
          live={live({ status: "idle", sendEnabled: true, reason, apiRetry: null })}
        />
      </SessionPlatformProvider>,
    );
    expect(screen.getByText("未登录")).toBeVisible();
    expect(screen.queryByText(/Please run \/login/)).toBeNull();
    expect(screen.queryByText(sessionReason("zh-CN", reason, "web").text)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("stays out of the way otherwise", () => {
    const cases: Array<[Live | undefined, boolean?]> = [
      [undefined],
      [live({})],
      [live({ status: "idle", reason: "claude-background-task: x" })],
      // A stale retry after the turn ended is not shown.
      [live({ status: "idle", apiRetry: rejected })],
      [live({ status: "idle", executionMode: "codex-managed", apiRetry: codexBusy })],
      [live({ executionMode: "claude-follower", apiRetry: rejected })],
      [live({ executionMode: "codex-follower", apiRetry: codexBusy })],
      [live({ status: "idle", reason: "claude-auth-failed: x" }), true],
      // The Claude authentication reason never belongs to a Codex session.
      [live({ status: "idle", executionMode: "codex-managed", reason: "claude-auth-failed: x" })],
    ];
    for (const [value, retriesOnly] of cases) {
      const view = render(
        <ManagedTurnNotice locale="en-US" live={value} retriesOnly={retriesOnly} />,
      );
      expect(view.container).toBeEmptyDOMElement();
      view.unmount();
    }
  });
});
