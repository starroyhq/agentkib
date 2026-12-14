// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Component, StrictMode, type ComponentProps, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionTranscript } from "@agentkib/session-ui";
import type { ConversationEvent } from "@agentkib/web-client";
import workerReportsFixture from "../../../../../../../../packages/runtime-protocol/test/fixtures/worker-reports.json";

const reportFixture = workerReportsFixture as unknown as {
  events: ConversationEvent[];
};

const { brokenText, markdownError, questionError, badgeError } = vi.hoisted(() => ({
  brokenText: "**Fixture message**\n[Example](https://example.invalid/)\n<em>Plain text</em>",
  markdownError: new Error("Fixture Markdown renderer failed"),
  questionError: new Error("Fixture question renderer failed"),
  badgeError: new Error("Fixture Worker agent badge failed"),
}));

class OuterTestBoundary extends Component<{ children: ReactNode }, { caught: boolean }> {
  state = { caught: false };
  static getDerivedStateFromError() {
    return { caught: true };
  }
  render() {
    return this.state.caught ? <div>OUTER</div> : this.props.children;
  }
}

function ThrowingBadge(): ReactNode {
  throw badgeError;
}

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
    expect(plaintext).toHaveClass("select-text", "whitespace-pre-wrap");
    expect(plaintext).toHaveAttribute("data-event-id", "broken");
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

    // Updating content for the same failing event ID updates the plaintext without re-reporting.
    rerender(
      <StrictMode>
        <SessionTranscript
          {...props}
          events={[
            message("before", "Message before"),
            message("broken", "Updated literal text"),
            message("after", "Message after"),
          ]}
        />
      </StrictMode>,
    );
    expect(screen.getByText("Updated literal text")).toBe(plaintext);
    expect(diagnostic).toHaveBeenCalledTimes(1);

    // Replacing with a new event ID mounts a fresh boundary and restores normal actions.
    rerender(
      <StrictMode>
        <SessionTranscript
          {...props}
          events={[
            message("before", "Message before"),
            message("recovered", "Recovered message"),
            message("after", "Message after"),
          ]}
        />
      </StrictMode>,
    );
    expect(screen.getByText("Recovered message")).toBeVisible();
    expect(
      within(screen.getByText("Recovered message").closest("article")!).getAllByRole("button", {
        name: "Copy message",
      }),
    ).toHaveLength(3);
  });

  it("preserves fragment order when adjacent final-answer messages fail to render", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <SessionTranscript
        {...props}
        events={[
          { ...message("frag-1", "First fragment"), message_phase: "final_answer" },
          { ...message("frag-2", brokenText), message_phase: "final_answer" },
        ]}
      />,
    );
    const plaintext = screen.getByText(/First fragment/);
    expect(plaintext).toHaveAttribute("data-event-id", "frag-1");
    expect(plaintext.textContent).toBe(`First fragment\n\n${brokenText}`);
  });

  it("never echoes raw worker_dispatch or empty worker_reports payloads on render failure", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dispatchEvent: ConversationEvent = {
      ...message("dispatch-1", brokenText),
      worker_dispatch: {
        dispatchId: "fixture-dispatch-1",
        direction: "received",
        source: "host-forwarded",
        peer: { label: "Lead A" },
      },
    };
    const emptyReportEvent: ConversationEvent = {
      ...message("empty-report-1", brokenText),
      kind: "user-message",
      worker_reports: {
        reportId: "fixture-empty-report",
        parts: [],
      },
    };
    const { container } = render(
      <SessionTranscript {...props} events={[dispatchEvent, emptyReportEvent]} />,
    );
    expect(screen.getAllByText("This message can't be displayed")).toHaveLength(2);
    expect(container).not.toHaveTextContent("Fixture message");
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

  it("isolates a single Worker report card when its agent badge throws without degrading surrounding messages", async () => {
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    const completed = reportFixture.events.find((event) => event.id === "turn-ended-completed")!;
    const endedNoReply = reportFixture.events.find((event) => event.id === "turn-ended-ended")!;
    const failingAgent = completed.worker_reports!.parts[0].agent;
    const events = [message("before", "BEFORE"), completed, message("after", "AFTER")];

    const { container, rerender } = render(
      <StrictMode>
        <OuterTestBoundary>
          <SessionTranscript
            {...props}
            events={events}
            agentMark={(agent) =>
              agent === failingAgent ? <ThrowingBadge /> : <span>{agent}</span>
            }
          />
        </OuterTestBoundary>
      </StrictMode>,
    );

    expect(screen.queryByText("OUTER")).not.toBeInTheDocument();
    const reportNodes = container.querySelectorAll<HTMLElement>("[data-worker-report]");
    expect(reportNodes).toHaveLength(1);
    const degradedText = within(reportNodes[0]).getByText(/Finished the handoff\./);
    expect(degradedText).toHaveClass("select-text", "whitespace-pre-wrap");
    expect(degradedText).toHaveAttribute("data-event-id", completed.id);
    expect(degradedText.textContent).toBe(completed.worker_reports!.parts[0].reply);
    expect(reportNodes[0].querySelector("a, button")).toBeNull();
    expect(container).not.toHaveTextContent("[AgentKib report]");
    expect(container).not.toHaveTextContent("Below is the worker's last reply");
    expect(container).not.toHaveTextContent("Use worker_read");

    const copyButtons = screen.getAllByRole("button", { name: "Copy message" });
    expect(copyButtons).toHaveLength(2);
    await user.click(copyButtons[1]);
    expect(await navigator.clipboard.readText()).toBe("AFTER");
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(diagnostic.mock.calls[0]).toContain(badgeError);

    rerender(
      <StrictMode>
        <OuterTestBoundary>
          <SessionTranscript
            {...props}
            events={[...events, message("appended", "APPENDED")]}
            agentMark={(agent) =>
              agent === failingAgent ? <ThrowingBadge /> : <span>{agent}</span>
            }
          />
        </OuterTestBoundary>
      </StrictMode>,
    );
    expect(screen.getByText("APPENDED")).toBeVisible();
    expect(screen.queryByText("OUTER")).not.toBeInTheDocument();
    expect(diagnostic).toHaveBeenCalledTimes(1);

    cleanup();
    const noReplyRender = render(
      <StrictMode>
        <OuterTestBoundary>
          <SessionTranscript
            {...props}
            events={[endedNoReply]}
            agentMark={() => <ThrowingBadge />}
          />
        </OuterTestBoundary>
      </StrictMode>,
    );
    expect(screen.queryByText("OUTER")).not.toBeInTheDocument();
    expect(screen.getByText("This message can't be displayed")).toBeVisible();
    expect(noReplyRender.container).not.toHaveTextContent("[AgentKib report]");
    expect(diagnostic).toHaveBeenCalledTimes(2);
  });

  it("isolates one failing entry in a grouped Worker report so healthy sibling cards and surrounding messages remain interactive", async () => {
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    const completed = reportFixture.events.find((event) => event.id === "turn-ended-completed")!;
    const waiting = reportFixture.events.find((event) => event.id === "waiting-question-person")!;
    const failingAgent = completed.worker_reports!.parts[0].agent;
    const onOpenSession = vi.fn();
    const events = [message("before", "BEFORE"), completed, waiting, message("after", "AFTER")];

    const { container, rerender } = render(
      <StrictMode>
        <OuterTestBoundary>
          <SessionTranscript
            {...props}
            events={events}
            onOpenSession={onOpenSession}
            agentMark={(agent) =>
              agent === failingAgent ? <ThrowingBadge /> : <span>{agent}</span>
            }
          />
        </OuterTestBoundary>
      </StrictMode>,
    );

    expect(screen.queryByText("OUTER")).not.toBeInTheDocument();
    const reportNodes = container.querySelectorAll<HTMLElement>("[data-worker-report]");
    expect(reportNodes).toHaveLength(2);

    const failedNode = container.querySelector<HTMLElement>(
      `[data-worker-report="${completed.worker_reports!.reportId}"]`,
    )!;
    const healthyNode = container.querySelector<HTMLElement>(
      `[data-worker-report="${waiting.worker_reports!.reportId}"]`,
    )!;
    expect(failedNode).not.toBeNull();
    expect(healthyNode).not.toBeNull();

    const degradedText = within(failedNode).getByText(/Finished the handoff\./);
    expect(degradedText).toHaveClass("select-text", "whitespace-pre-wrap");
    expect(degradedText).toHaveAttribute("data-event-id", completed.id);
    expect(degradedText.textContent).toBe(completed.worker_reports!.parts[0].reply);
    expect(failedNode.querySelector("a, button")).toBeNull();
    expect(container).not.toHaveTextContent("[AgentKib report]");
    expect(container).not.toHaveTextContent("Below is the worker's last reply");

    // Healthy sibling card stays interactive: question visible, action button works, and row toggles cleanly.
    expect(
      within(healthyNode).getByText("Which workspace should supply the examples?"),
    ).toBeVisible();
    const handleBtn = within(healthyNode).getByRole("button", { name: "Handle" });
    await user.click(handleBtn);
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      waiting.worker_reports!.parts[0].workerSessionId,
    );
    const toggleBtn = within(healthyNode).getByRole("button", { expanded: true });
    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");

    // Surrounding messages stay visible and interactive.
    const copyButtons = screen.getAllByRole("button", { name: "Copy message" });
    expect(copyButtons).toHaveLength(2);
    await user.click(copyButtons[1]);
    expect(await navigator.clipboard.readText()).toBe("AFTER");
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(diagnostic.mock.calls[0]).toContain(badgeError);

    // Re-rendering with another message does not re-trigger the failing entry diagnostic.
    rerender(
      <StrictMode>
        <OuterTestBoundary>
          <SessionTranscript
            {...props}
            events={[...events, message("appended", "APPENDED")]}
            onOpenSession={onOpenSession}
            agentMark={(agent) =>
              agent === failingAgent ? <ThrowingBadge /> : <span>{agent}</span>
            }
          />
        </OuterTestBoundary>
      </StrictMode>,
    );
    expect(screen.getByText("APPENDED")).toBeVisible();
    expect(screen.queryByText("OUTER")).not.toBeInTheDocument();
    expect(diagnostic).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["en-US", "This message can't be displayed"],
    ["zh-CN", "此消息无法显示"],
    ["zh-Hant", "此訊息無法顯示"],
    ["ja-JP", "このメッセージは表示できません"],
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
