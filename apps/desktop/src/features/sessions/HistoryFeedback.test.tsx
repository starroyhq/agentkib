// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, decodeApiError } from "@agentkib/web-client";
import { presentReasonCode } from "@agentkib/session-ui";
import { changeLocale, initializeI18n, tr } from "@/core/i18n";
import { HistoryError, HistoryWarning } from "./HistoryFeedback";

describe("HistoryFeedback", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(cleanup);

  it.each([
    ["TRANSCRIPT_CURSOR_INVALID", "TRANSCRIPT_CURSOR_INVALID", false],
    ["TRANSCRIPT_CURSOR_STALE", "TRANSCRIPT_CURSOR_STALE", true],
    ["TRANSCRIPT_UNREADABLE", "TRANSCRIPT_UNREADABLE", true],
    ["REMOTE_SESSION_NOT_FOUND", "REMOTE_SESSION_NOT_FOUND", false],
    ["TRANSCRIPT_SCAN_STATE_LIMIT", "TRANSCRIPT_SCAN_STATE_LIMIT", false],
    ["Transcript exceeds the 256 MiB read limit", "transcript-size-limit", false],
    ["Unexpected provider detail", undefined, false],
  ] as const)(
    "presents %s with shared phrase, gated action, and no raw details",
    (rawError, expectedCode, hasAction) => {
      const retry = vi.fn();
      render(
        <HistoryError error={new Error(`RuntimeRequestError: ${rawError}`)} onRetry={retry} />,
      );
      const expected = presentReasonCode(expectedCode, "en-US");
      expect(screen.getByText(expected.phrase)).toBeVisible();
      expect(screen.queryByRole("button", { name: tr("errors.details") })).toBeNull();
      expect(screen.queryByText(`RuntimeRequestError: ${rawError}`)).toBeNull();
      if (hasAction) {
        fireEvent.click(screen.getByRole("button", { name: expected.actionLabel! }));
        expect(retry).toHaveBeenCalledOnce();
      } else {
        expect(screen.queryByRole("button")).toBeNull();
      }
    },
  );

  it("maps unregistered ApiError reasons to Action not completed with no button or raw text", () => {
    const retry = vi.fn();
    const err = decodeApiError(
      500,
      { error: "request_failed", reason: "neon32_unknown_example" },
      "events?sessionId=s",
    );
    expect(err).toBeInstanceOf(ApiError);
    render(<HistoryError error={err} onRetry={retry} />);
    expect(screen.getByText("Action not completed")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(/neon32_unknown_example/)).toBeNull();
  });

  it("updates known errors and budget warnings across all languages without remounting", async () => {
    render(
      <>
        <HistoryError error="TRANSCRIPT_CURSOR_STALE" />
        <HistoryWarning warning="TRANSCRIPT_SCAN_BUDGET" />
        <HistoryWarning warning="TRANSCRIPT_ASSOCIATION_WINDOW" />
      </>,
    );
    const alert = screen.getByRole("alert");
    try {
      for (const locale of ["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const) {
        await act(() => changeLocale(locale));
        expect(screen.getByRole("alert")).toBe(alert);
        expect(
          screen.getByText(presentReasonCode("TRANSCRIPT_CURSOR_STALE", locale).phrase),
        ).toBeVisible();
        expect(screen.getByText(tr("history.warning.scanBudget"))).toBeVisible();
        expect(screen.getByText(tr("history.warning.associationWindow"))).toBeVisible();
      }
    } finally {
      await act(() => changeLocale("en-US"));
    }
  });
});
