// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";
import { SessionTranscript } from "@agentkib/session-ui";

const props = {
  labels: {
    process: "Process",
    tools: "tools",
    failed: "failed",
    incomplete: "incomplete",
    details: "Details",
    attachments: "attachments",
    truncated: "truncated",
    unknownTool: "Tool",
  },
  locale: "en-US",
  earlierLabel: "Earlier",
};

function event(
  id: string,
  kind: ConversationEvent["kind"] = "agent-message",
  turnId = "turn",
): ConversationEvent {
  return {
    id,
    kind,
    turn_id: turnId,
    content: id,
    attachment_count: 0,
    truncated: false,
  } as ConversationEvent;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("session transcript message error boundary", () => {
  it("replaces only the broken message and keeps the rest interactive", () => {
    const errors: unknown[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const report = vi.fn((err: unknown) => {
      errors.push(err);
    });
    const original = (globalThis as { reportError?: unknown }).reportError;
    (globalThis as { reportError?: typeof report }).reportError = report;

    const bomb: ConversationEvent = {
      ...event("bomb", "agent-message", "turn-bomb"),
      content: "SECRET_INTERNAL_CONTENT",
    };
    Object.defineProperty(bomb, "content", {
      get() {
        throw new Error("boom");
      },
    });

    try {
      render(
        <SessionTranscript
          {...props}
          events={[
            { ...event("before", "user-message", "turn-a"), content: "Visible before" },
            { ...event("before-reply", "agent-message", "turn-a"), content: "Reply before" },
            bomb,
            { ...event("after", "user-message", "turn-c"), content: "Visible after" },
            { ...event("after-reply", "agent-message", "turn-c"), content: "Reply after" },
          ]}
        />,
      );

      expect(screen.getByText("Visible before")).toBeInTheDocument();
      expect(screen.getByText("Reply before")).toBeInTheDocument();
      expect(screen.getByText("Visible after")).toBeInTheDocument();
      expect(screen.getByText("Reply after")).toBeInTheDocument();

      const fallback = screen.getByRole("note");
      expect(fallback).toHaveAttribute("data-message-render-error", "true");
      expect(fallback).toHaveTextContent("This message can't be displayed");
      expect(fallback).not.toHaveTextContent("SECRET_INTERNAL_CONTENT");

      expect(screen.queryByText("SECRET_INTERNAL_CONTENT")).not.toBeInTheDocument();

      // report once per failure (console.error + reportError channel)
      expect(report).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalled();
    } finally {
      if (original === undefined) {
        delete (globalThis as { reportError?: unknown }).reportError;
      } else {
        (globalThis as { reportError?: unknown }).reportError = original;
      }
    }
  });
});
