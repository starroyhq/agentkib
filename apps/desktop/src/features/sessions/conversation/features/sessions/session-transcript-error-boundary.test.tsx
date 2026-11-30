// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";

vi.mock("../../../../../../../../packages/session-ui/src/safe-markdown", () => ({
  SafeMarkdown: ({ text }: { text: string }) => {
    if (text.includes("TRIGGER_RENDER_CRASH")) {
      throw new RangeError("Maximum call stack size exceeded");
    }
    return <p data-mock-markdown="">{text}</p>;
  },
}));

import { SessionTranscript } from "@agentkib/session-ui";

class PageBoundary extends Component<{ children: ReactNode }, { tripped: boolean }> {
  state = { tripped: false };
  static getDerivedStateFromError() {
    return { tripped: true };
  }
  render() {
    return this.state.tripped ? <div data-page-error="true">PAGE_ERROR</div> : this.props.children;
  }
}

const labels = {
  process: "Execution process",
  tools: "tools",
  failed: "failed",
  attachments: "Attachments",
  truncated: "Truncated",
  unknownTool: "Tool",
};

afterEach(cleanup);

describe("SessionTranscript message-level error boundary", () => {
  it("falls back only the throwing message body to plain text without notices and keeps other messages rendered", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const events: ConversationEvent[] = [
      {
        id: "msg-before",
        kind: "user-message",
        content: "Healthy before",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "msg-crash",
        kind: "agent-message",
        content: "TRIGGER_RENDER_CRASH raw payload",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "msg-after",
        kind: "agent-message",
        content: "Healthy after",
        attachment_count: 0,
        truncated: false,
      },
    ];

    try {
      const { container } = render(
        <PageBoundary>
          <SessionTranscript
            events={events}
            labels={labels}
            locale="zh-CN"
            earlierLabel="Load earlier"
          />
        </PageBoundary>,
      );
      expect(container.querySelector("[data-page-error]")).toBeNull();
      expect(
        container.querySelector('[data-event-id="msg-before"] [data-mock-markdown]')?.textContent,
      ).toBe("Healthy before");
      expect(
        container.querySelector('[data-event-id="msg-after"] [data-mock-markdown]')?.textContent,
      ).toBe("Healthy after");
      const crashedBody = container.querySelector(
        '[data-event-id="msg-crash"] [data-message-body]',
      );
      expect(crashedBody?.querySelector("[data-markdown-plain-text]")?.textContent).toBe(
        "TRIGGER_RENDER_CRASH raw payload",
      );
      expect(crashedBody?.textContent).toBe("TRIGGER_RENDER_CRASH raw payload");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("isolates a throwing worker report reply body to plain text while keeping sibling messages intact", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const events: ConversationEvent[] = [
      {
        id: "report-crash",
        kind: "user-message",
        content: "",
        attachment_count: 0,
        truncated: false,
        worker_reports: {
          reportId: "rep-1",
          parts: [
            {
              kind: "turn-ended",
              outcome: "completed",
              workerSessionId: "worker-1",
              workerName: "Worker A",
              agent: "claude-code",
              occurredAt: "2026-09-07T03:04:05Z",
              requiresUser: false,
              reply: "TRIGGER_RENDER_CRASH worker reply",
            },
          ],
        },
      },
      {
        id: "msg-after-report",
        kind: "agent-message",
        content: "After worker report",
        attachment_count: 0,
        truncated: false,
      },
    ];

    try {
      const { container } = render(
        <PageBoundary>
          <SessionTranscript
            events={events}
            labels={labels}
            locale="zh-CN"
            earlierLabel="Load earlier"
          />
        </PageBoundary>,
      );
      expect(container.querySelector("[data-page-error]")).toBeNull();
      expect(
        container.querySelector('[data-event-id="msg-after-report"] [data-mock-markdown]')
          ?.textContent,
      ).toBe("After worker report");
      const replyPlain = container.querySelector(
        '[data-worker-report="rep-1"] [data-markdown-plain-text]',
      );
      expect(replyPlain?.textContent).toBe("TRIGGER_RENDER_CRASH worker reply");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
