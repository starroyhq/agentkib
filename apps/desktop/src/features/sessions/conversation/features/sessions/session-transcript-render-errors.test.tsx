// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionTranscript } from "@agentkib/session-ui";
import type { ConversationEvent } from "@agentkib/web-client";

const { brokenText, markdownError, questionError } = vi.hoisted(() => ({
  brokenText: "**Fixture message**\n[Example](https://example.invalid/)\n<em>Plain text</em>",
  markdownError: new Error("Fixture Markdown renderer failed"),
  questionError: new Error("Fixture question renderer failed"),
}));

vi.mock("../../../../../../../../packages/session-ui/src/safe-markdown", async (original) => {
  const module =
    await original<
      typeof import("../../../../../../../../packages/session-ui/src/safe-markdown")
    >();
  return {
    ...module,
    SafeMarkdown(props: ComponentProps<typeof module.SafeMarkdown>) {
      if (props.text === brokenText) throw markdownError;
      return <module.SafeMarkdown {...props} />;
    },
  };
});

vi.mock("../../../../../../../../packages/session-ui/src/interaction-card", async (original) => ({
  ...(await original<
    typeof import("../../../../../../../../packages/session-ui/src/interaction-card")
  >()),
  HistoryQuestionCard() {
    throw questionError;
  },
}));

const props = {
  labels: {
    process: "Process",
    tools: "tools",
    failed: "failed",
    attachments: "attachments",
    truncated: "truncated",
    unknownTool: "Tool",
  },
  earlierLabel: "Earlier",
  locale: "en-US",
};

function message(id: string, content: string): ConversationEvent {
  return {
    id,
    kind: "agent-message",
    turn_id: "fixture-turn",
    content,
    attachment_count: 0,
    truncated: false,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("session transcript render errors", () => {
  it("falls back to literal text for just the failing message and reports it once", async () => {
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    const events = [
      message("before", "Message before"),
      message("broken", brokenText),
      message("after", "Message after"),
    ];
    const { rerender } = render(
      <StrictMode>
        <SessionTranscript {...props} events={events} />
      </StrictMode>,
    );

    const before = screen.getByText("Message before");
    const after = screen.getByText("Message after");
    const plaintext = screen.getByText(/\*\*Fixture message\*\*/);
    expect(plaintext).toHaveClass("select-text");
    expect(plaintext.textContent).toBe(brokenText);
    expect(plaintext.querySelector("a, em, button")).toBeNull();
    expect(before.closest("article")).toBe(plaintext.closest("article"));
    expect(after.closest("article")).toBe(plaintext.closest("article"));
    const copyButtons = within(plaintext.closest("article")!).getAllByRole("button", {
      name: "Copy message",
    });
    expect(copyButtons).toHaveLength(2);
    await user.click(copyButtons[1]);
    expect(await navigator.clipboard.readText()).toBe("Message after");
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(diagnostic.mock.calls[0]).toContain(markdownError);

    rerender(
      <StrictMode>
        <SessionTranscript {...props} events={[...events, message("new", "New message")]} />
      </StrictMode>,
    );
    expect(screen.getByText("New message")).toBeVisible();
    expect(screen.getByText(/\*\*Fixture message\*\*/)).toBe(plaintext);
    expect(diagnostic).toHaveBeenCalledTimes(1);
  });

  it("recovers the visible text of a Claude progress update", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const update: ConversationEvent = {
      ...message("update", brokenText),
      message_phase: "commentary",
      claude_update_summary: true,
    };
    render(<SessionTranscript {...props} events={[update, message("answer", "Final answer")]} />);
    expect(screen.getByText(/\*\*Fixture message\*\*/).textContent).toBe(brokenText);
    expect(screen.getByText("Final answer")).toBeVisible();
  });

  it("keeps native user message metadata out of the plaintext fallback", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const internal =
      '<external_codex_apps_open_page>{"page_id":"fixture-hidden-page"}</external_codex_apps_open_page>';
    const prompt: ConversationEvent = {
      ...message("prompt", `${internal}\n\n${brokenText}`),
      kind: "user-message",
    };
    const { container } = render(<SessionTranscript {...props} events={[prompt]} />);
    expect(screen.getByText(/\*\*Fixture message\*\*/).textContent).toBe(brokenText);
    expect(container).not.toHaveTextContent("fixture-hidden-page");
  });

  it("isolates a Worker report reply that fails to render from the rest of the conversation", () => {
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const envelope = "Fixture report metadata";
    const reports = [brokenText, "Another visible Worker reply"].map(
      (reply, index): ConversationEvent => ({
        ...message(`report-${index}`, envelope),
        kind: "user-message",
        worker_reports: {
          reportId: `fixture-report-${index}`,
          parts: [
            {
              kind: "turn-ended",
              outcome: "completed",
              workerSessionId: `fixture-worker-${index}`,
              workerName: `Fixture Worker ${index + 1}`,
              agent: "codex",
              occurredAt: "2026-12-01T00:00:00Z",
              requiresUser: true,
              reply,
            },
          ],
        },
      }),
    );
    const { container } = render(
      <SessionTranscript {...props} events={[...reports, message("after", "Message after")]} />,
    );
    const plaintext = screen.getByText(/\*\*Fixture message\*\*/, {
      selector: "[data-worker-report-reply] p",
    });
    expect(plaintext.textContent).toBe(brokenText);
    expect(plaintext.querySelector("a, button")).toBeNull();
    expect(
      screen.getByText("Another visible Worker reply", {
        selector: "[data-worker-report-reply] p",
      }),
    ).toBeVisible();
    expect(screen.getByText("Message after")).toBeVisible();
    expect(container).not.toHaveTextContent(envelope);
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(diagnostic.mock.calls[0]).toContain(markdownError);
  });

  it.each([
    ["en-US", "This message can't be displayed."],
    ["zh-CN", "此消息无法显示。"],
    ["zh-Hant", "此訊息無法顯示。"],
    ["ja-JP", "このメッセージは表示できません。"],
  ])("uses the %s notice when there is no public message text", (locale, notice) => {
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const question: ConversationEvent = {
      ...message("question", "Fixture private question data"),
      questionnaire: { status: "pending", questions: [] },
    };
    const { container } = render(
      <SessionTranscript {...props} locale={locale} events={[question]} />,
    );
    expect(screen.getByText(notice)).toBeVisible();
    expect(container).not.toHaveTextContent("Fixture private question data");
    expect(container.querySelector("a, button")).toBeNull();
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(diagnostic.mock.calls[0]).toContain(questionError);
  });
});
