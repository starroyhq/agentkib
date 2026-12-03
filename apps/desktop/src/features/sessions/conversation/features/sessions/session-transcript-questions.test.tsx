// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError, WebClient, type Access, type ConversationEvent } from "@agentkib/web-client";
import {
  clearMessageImageCache,
  createSessionImageScope,
  SessionTranscript,
  useSessionImageLoader,
} from "@agentkib/session-ui";

const props = {
  labels: {
    process: "Process",
    tools: "tools",
    failed: "failed",
    attachments: "attachments",
    truncated: "truncated",
    unknownTool: "Tool",
  },
  locale: "en-US",
  earlierLabel: "Earlier",
};

const questionEvent: ConversationEvent = {
  id: "toolu_question",
  turn_id: "turn",
  kind: "tool-summary",
  tool_name: "AskUserQuestion",
  attachment_count: 0,
  truncated: false,
  questionnaire: {
    status: "pending",
    questions: [
      {
        id: "layout",
        header: "Layout",
        question: "Which layout?",
        multiSelect: false,
        options: [
          { label: "Compact", description: "Less spacing", preview: "Preview from option" },
          { label: "Spacious", description: "More spacing" },
        ],
      },
      {
        id: "features",
        question: "Which features?",
        multiSelect: true,
        options: [
          { label: "Search" },
          { label: "Sync", preview: "Sync option preview" },
          { label: "Export" },
        ],
      },
      {
        id: "notes",
        question: "Any notes?",
        multiSelect: false,
        options: [{ label: "None" }],
      },
    ],
  },
};

afterEach(() => {
  cleanup();
  clearMessageImageCache();
  vi.unstubAllGlobals();
});

it("shows pending history questions and disables every option without adding answer controls", () => {
  render(<SessionTranscript {...props} events={[questionEvent]} />);
  const card = screen.getByRole("region", { name: "Question waiting" });
  expect(within(card).getByText("Layout")).toBeVisible();
  expect(within(card).getByRole("heading", { name: "Which layout?" })).toBeVisible();
  expect(within(card).getByRole("heading", { name: "Which features?" })).toBeVisible();
  expect(within(card).getByRole("heading", { name: "Any notes?" })).toBeVisible();
  expect(within(card).getByText("Less spacing")).toBeVisible();
  expect(within(card).getByRole("button", { name: "Compact" })).toBeDisabled();
  expect(within(card).getByRole("checkbox", { name: "Search" })).toBeDisabled();
  expect(within(card).queryByRole("textbox")).toBeNull();
  expect(within(card).queryByRole("button", { name: "Send" })).toBeNull();
  expect(screen.queryByRole("button", { name: /process/i })).toBeNull();
});

it("keeps the assistant paragraphs in order around a standalone question and tool activity", () => {
  const before: ConversationEvent = {
    id: "before-question",
    kind: "agent-message",
    content: "This choice affects the requirements:",
    attachment_count: 0,
    truncated: false,
  };
  const after: ConversationEvent = {
    ...before,
    id: "after-question",
    content: "The document is ready.",
  };
  const tool: ConversationEvent = {
    ...before,
    id: "ordinary-tool",
    kind: "tool-summary",
    content: undefined,
    tool_name: "Bash",
    tool_status: "completed",
  };
  const waiting: ConversationEvent = { ...questionEvent, turn_id: undefined, ephemeral: true };
  const answered: ConversationEvent = {
    ...waiting,
    ephemeral: undefined,
    questionnaire: {
      status: "answered",
      questions: [
        {
          ...questionEvent.questionnaire!.questions[0],
          answer: { selected: ["Compact"] },
        },
      ],
    },
  };
  const transcript = (question: ConversationEvent) => (
    <SessionTranscript {...props} events={[before, tool, question, after]} />
  );
  const { rerender } = render(transcript(waiting));
  const firstParagraph = screen.getByText(before.content!);
  const lastParagraph = screen.getByText(after.content!);
  expect(firstParagraph.tagName).toBe("P");
  expect(lastParagraph.tagName).toBe("P");
  const process = screen.getByRole("button", { name: "Process · 1 tools" });
  const pending = screen.getByRole("region", { name: "Question waiting" });
  expect(
    firstParagraph.compareDocumentPosition(process) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(process.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    pending.compareDocumentPosition(lastParagraph) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  fireEvent.click(process);
  expect(screen.getByText("Bash")).toBeVisible();
  expect(within(pending).getByRole("button", { name: "Compact" })).toBeDisabled();

  rerender(transcript(answered));
  expect(screen.getByText(before.content!)).toBe(firstParagraph);
  expect(screen.getByText(after.content!)).toBe(lastParagraph);
  const history = screen.getByRole("region", { name: "Question answered" });
  expect(history).toBe(pending);
  const disclosure = within(history).getByRole("button", { name: /Question answered.*Compact/ });
  expect(disclosure).toHaveAttribute("aria-expanded", "false");
  expect(within(history).queryByText("Less spacing")).not.toBeInTheDocument();
  expect(within(history).queryByText("Spacious")).not.toBeInTheDocument();
  fireEvent.click(disclosure);
  expect(disclosure).toHaveAttribute("aria-expanded", "true");
  expect(within(history).getByText("Compact").closest("li")).toHaveAttribute("data-selected");
  expect(within(history).getByText("Spacious").closest("li")).not.toHaveAttribute("data-selected");
  expect(within(history).getByText("Preview from option")).toBeVisible();
  expect(within(history).queryByText("Note")).not.toBeInTheDocument();
});

it.each([
  ["en-US", "Question answered", "Note", ": "],
  ["zh-CN", "问题已回答", "备注", "："],
  ["zh-Hant", "問題已回答", "備註", "："],
  ["ja-JP", "回答済みの質問", "メモ", "："],
])("renders history answer notes in %s", (locale, label, note, separator) => {
  const [layout] = questionEvent.questionnaire!.questions;
  const withNotes: ConversationEvent = {
    ...questionEvent,
    id: "toolu_question_notes",
    questionnaire: {
      status: "answered",
      questions: [
        {
          ...layout,
          answer: {
            selected: ["Compact"],
            preview: "Open\n  Review draft",
            notes: "Put open entries first.",
          },
        },
      ],
    },
  };
  render(<SessionTranscript {...props} locale={locale} events={[withNotes]} />);
  const card = screen.getByRole("region", { name: label });
  const disclosure = within(card).getByRole("button", { name: /Put open entries first/ });
  expect(
    within(disclosure).getByText(`· ${note}${separator}Put open entries first.`),
  ).toBeVisible();
  expect(card.querySelector("pre")).toBeNull();
  fireEvent.click(disclosure);
  expect(within(card).getByText(note)).toBeVisible();
  expect(within(card).getByText("Put open entries first.")).toBeVisible();
  expect(card.querySelector("pre")?.textContent).toBe("Open\n  Review draft");
});

it("leaves only the latest matching pending prompt to the live dock when history has no turn ID", () => {
  const events = [
    { ...questionEvent, turn_id: undefined, id: "earlier-question" },
    { ...questionEvent, turn_id: undefined },
  ];
  const { container, rerender } = render(
    <SessionTranscript
      {...props}
      events={events}
      liveQuestions={[
        {
          requestId: "active-request",
          turnId: "managed-turn",
          supported: true,
          questions: questionEvent.questionnaire!.questions.map((question) => ({
            ...question,
            allowCustom: true,
          })),
        },
      ]}
    />,
  );
  expect(container.querySelector('[data-event-id="earlier-question"]')).toBeInTheDocument();
  expect(container.querySelector('[data-event-id="toolu_question"]')).toBeNull();
  rerender(<SessionTranscript {...props} events={events} />);
  expect(container.querySelector('[data-event-id="toolu_question"]')).toBeInTheDocument();
});

it("deduplicates a read-only terminal prompt by its exact tool ID", () => {
  const earlier = { ...questionEvent, id: "earlier-tool", turn_id: undefined };
  const active = { ...questionEvent, turn_id: undefined };
  const liveQuestions = [
    {
      requestId: active.id,
      turnId: "terminal-turn",
      supported: false,
      questions: active.questionnaire!.questions.map((question) => ({
        ...question,
        allowCustom: false,
      })),
    },
  ];
  const { container, rerender } = render(
    <SessionTranscript
      {...props}
      events={[earlier, active]}
      liveQuestions={liveQuestions}
      observesTerminalQuestions
    />,
  );
  expect(container.querySelector('[data-event-id="earlier-tool"]')).toBeInTheDocument();
  expect(container.querySelector('[data-event-id="toolu_question"]')).not.toBeInTheDocument();
  rerender(
    <SessionTranscript {...props} events={[earlier, active]} liveQuestions={liveQuestions} />,
  );
  expect(container.querySelector('[data-event-id="toolu_question"]')).toBeInTheDocument();
});

it("shows selections and preview and puts the image in the custom answer of a completed turn", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn(() => "blob:question-image");
      static revokeObjectURL = vi.fn();
    },
  );
  const imageLoader = vi.fn().mockResolvedValue({ mimeType: "image/png", base64: "iVBORw0KGgo=" });
  const [layout, features, notes] = questionEvent.questionnaire!.questions;
  render(
    <SessionTranscript
      {...props}
      events={[
        { ...questionEvent, id: "other-tool", tool_name: "Read", questionnaire: undefined },
        {
          ...questionEvent,
          attachment_count: 1,
          images: [{ id: "question-image", name: "reference.png" }],
          questionnaire: {
            status: "answered",
            questions: [
              { ...layout, answer: { selected: ["Compact"], preview: "Selected layout preview" } },
              { ...features, answer: { selected: ["Search", "Sync"] } },
              {
                ...notes,
                answer: { selected: [], custom: "Keep this exact text (Image attached)" },
              },
            ],
            imageQuestionId: "notes",
          },
        },
        {
          id: "reply",
          turn_id: "turn",
          kind: "agent-message",
          content: "Thanks",
          message_phase: "final_answer",
          attachment_count: 0,
          truncated: false,
          turn_meta: { outcome: "completed" },
        },
      ]}
      imageLoader={imageLoader}
    />,
  );
  const card = screen.getByRole("region", { name: "Question answered" });
  const disclosure = within(card).getByRole("button", { name: /Question answered/ });
  expect(disclosure).toHaveTextContent("Search, Sync");
  expect(disclosure).toHaveTextContent("“Keep this exact text (Image attached)”");
  expect(imageLoader).not.toHaveBeenCalled();
  fireEvent.click(disclosure);
  for (const selected of ["Compact", "Search", "Sync"])
    expect(within(card).getByText(selected).closest("li")).toHaveAttribute("data-selected");
  expect(within(card).getByText("Export").closest("li")).not.toHaveAttribute("data-selected");
  expect(within(card).getByText("Selected layout preview")).toBeVisible();
  expect(within(card).getByText("Sync option preview")).toBeVisible();
  expect(within(card).queryByText("Preview from option")).toBeNull();
  const remarks = within(card).getByRole("region", { name: "Any notes?" });
  expect(within(remarks).getByText("Keep this exact text (Image attached)")).toBeVisible();
  expect(await within(remarks).findByRole("img", { name: "reference.png" })).toBeVisible();
  expect(imageLoader).toHaveBeenCalledWith("question-image", expect.any(AbortSignal));
  expect(screen.queryByText("AskUserQuestion")).toBeNull();
  expect(screen.getByText("Thanks")).toBeVisible();
});

it("loads a refreshed Claude history image in the associated question after the visit changes", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn(() => "blob:refreshed-question-image");
      static revokeObjectURL = vi.fn();
    },
  );
  const access: Access = {
    status: "approved",
    protocolVersion: 2,
    csrfToken: "csrf",
    bootId: "boot",
    historySearchScope: "workspace-grant",
    experimentalEnabled: true,
    device: { id: "device", name: "Fixture", send: true, approve: true },
  };
  const client = new WebClient();
  const loadImage = vi
    .spyOn(client, "sessionImage")
    .mockRejectedValueOnce(new ApiError(404, "image_unavailable"))
    .mockResolvedValueOnce({ mimeType: "image/png", base64: "iVBORw0KGgo=" });
  const images = createSessionImageScope("desktop", {
    getImageSnapshot: () => ({ ready: true, identityKey: "fixture" }),
  });
  const stop = images.mountSessionImages(client);
  images.acceptSessionImageAccess(client, access);
  let version = 1;
  const requestVersion = () => version;
  const [layout, , notes] = questionEvent.questionnaire!.questions;
  const questionnaire: NonNullable<ConversationEvent["questionnaire"]> = {
    status: "answered",
    questions: [layout, { ...notes, answer: { selected: [], custom: "See preview" } }],
    imageQuestionId: notes.id,
  };
  function History({ imageId }: { imageId: string }) {
    const imageLoader = useSessionImageLoader({
      images,
      client,
      access,
      sessionId: "claude-session",
      requestVersion,
    });
    const event = {
      ...questionEvent,
      questionnaire,
      attachment_count: 1,
      images: [{ id: imageId, name: "preview.png" }],
    };
    return <SessionTranscript {...props} events={[event]} imageLoader={imageLoader} />;
  }

  try {
    const view = render(<History imageId="expired-image" />);
    fireEvent.click(screen.getByRole("button", { name: /Question answered/ }));
    await screen.findByRole("button", { name: "Retry image: preview.png" });
    version++;
    view.rerender(<History imageId="refreshed-image" />);
    const remarks = screen.getByRole("region", { name: "Any notes?" });
    expect(await within(remarks).findByRole("img", { name: "preview.png" })).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Which layout?" })).queryByRole("img"),
    ).toBeNull();
    expect(loadImage).toHaveBeenNthCalledWith(
      1,
      "claude-session",
      "expired-image",
      expect.any(AbortSignal),
    );
    expect(loadImage).toHaveBeenNthCalledWith(
      2,
      "claude-session",
      "refreshed-image",
      expect.any(AbortSignal),
    );
  } finally {
    stop();
  }
});
