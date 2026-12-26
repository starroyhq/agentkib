import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Approval, type UserQuestionRequest } from "@agentkib/web-client";
import {
  answerRequestBody,
  approvalCardModel,
  classifyInteractionRefusal,
  CompactApprovalCard,
  createTerminalGoneStore,
  displayCommand,
  interactionCardCopy,
  InteractionDock,
  SessionInteractionDock,
  sessionInteractionItems,
  terminalGoneAuthScope,
  type AnswerContext,
  type InteractionDockItem,
  type InteractionLocale,
  type InteractionNotice,
} from "@agentkib/session-ui";
import interactionRefusalFixture from "../../../../../packages/runtime-protocol/test/fixtures/interaction-refusals.json";

afterEach(cleanup);

const request: UserQuestionRequest = {
  requestId: "request",
  turnId: "turn",
  supported: true,
  questions: [
    {
      id: "one",
      question: "选择方案",
      options: [{ label: "方案 A", description: "说明 A" }, { label: "方案 B" }],
      multiSelect: false,
      allowCustom: true,
    },
    {
      id: "two",
      question: "选择功能",
      options: [{ label: "搜索" }, { label: "目录" }],
      multiSelect: true,
      allowCustom: false,
    },
  ],
};
const single = { ...request, questions: [request.questions[0]] };

function renderQuestion(
  question: UserQuestionRequest,
  options: {
    enabled?: boolean;
    locale?: InteractionLocale;
    answerContext?: AnswerContext;
    answerNotes?: boolean;
    terminalOwned?: true;
    notice?: InteractionNotice;
  } = {},
) {
  const onAnswer = vi.fn((..._args: unknown[]) => true);
  const items: InteractionDockItem[] = [
    {
      kind: "question",
      key: "q",
      request: question,
      enabled: options.enabled ?? true,
      ...(options.answerNotes ? { answerNotes: true } : {}),
      answerContext: options.answerContext,
      terminalOwned: options.terminalOwned,
      notice: options.notice,
    },
  ];
  render(
    <InteractionDock
      locale={options.locale ?? "zh-CN"}
      items={items}
      busy={false}
      onChoose={vi.fn()}
      onAnswer={onAnswer}
    />,
  );
  return {
    onAnswer,
    answers: (call = 0) => onAnswer.mock.calls[call]?.[1],
    notes: (call = 0) => onAnswer.mock.calls[call]?.[2],
  };
}

describe("question card", () => {
  it("asks each question in turn and sends the original option labels", () => {
    const { answers } = renderQuestion(request);
    expect(screen.getByRole("heading", { name: "选择方案" })).toBeVisible();
    expect(screen.getByText("说明 A")).toBeVisible();
    const available = screen.getByRole("button", { name: "方案 A" });
    expect(available).not.toHaveAttribute("data-session-disabled-action");
    fireEvent.click(available);
    expect(screen.getByRole("heading", { name: "选择功能" })).toBeVisible();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "搜索" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "目录" }));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(answers()).toEqual({ one: ["方案 A"], two: ["搜索", "目录"] });
  });

  it("sends a chosen option at once on the last question", () => {
    const { answers } = renderQuestion(single);
    fireEvent.click(screen.getByRole("button", { name: "方案 A" }));
    expect(answers()).toEqual({ one: ["方案 A"] });
  });

  it.each([" (推荐)", "（推薦）", " (Recommended)", "（推奨）"])(
    "displays the localized recommendation but submits the untouched label %s",
    (suffix) => {
      const label = `方案 A${suffix}`;
      const { answers } = renderQuestion({
        ...single,
        questions: [
          { ...single.questions[0], options: [{ label }, { label: "方案 B (推荐草稿)" }] },
        ],
      });
      expect(screen.queryByText(label)).not.toBeInTheDocument();
      expect(screen.getByText("方案 B (推荐草稿)")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "方案 A · 推荐" }));
      expect(answers()).toEqual({ one: [label] });
    },
  );

  it("lets the user revisit a tagged question and navigate the grouped options with the keyboard", () => {
    const { onAnswer } = renderQuestion({
      ...request,
      questions: [
        { ...request.questions[0], header: "方案" },
        { ...request.questions[1], header: "功能" },
      ],
    });
    const first = screen.getByRole("button", { name: "方案 A" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    const second = screen.getByRole("button", { name: "方案 B" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "2" });
    expect(screen.getByRole("button", { name: "功能" })).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("多选")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "方案" }));
    expect(screen.getByRole("button", { name: "方案 B" })).toHaveAttribute("aria-pressed", "true");
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("sends a written answer in place of an option, never a blank one", () => {
    const { onAnswer, answers } = renderQuestion(single);
    const input = screen.getByLabelText("选择方案 · 或自行撰写回复");
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: " 自己的方案 " } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(answers()).toEqual({ one: ["自己的方案"] });
  });

  it("uses the free-text row's number to focus it and leaves digits typed into it alone", () => {
    const { onAnswer, answers } = renderQuestion(single);
    const card = screen.getByRole("region", { name: "有问题待回答" });
    const input = within(card).getByLabelText("选择方案 · 或自行撰写回复");
    fireEvent.keyDown(card, { key: "3" });
    expect(input).toHaveFocus();
    expect(fireEvent.keyDown(input, { key: "1" })).toBe(true);
    fireEvent.change(input, { target: { value: "1 个方案" } });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(answers()).toEqual({ one: ["1 个方案"] });
  });

  it("cannot answer when this device may not or the request has gone", () => {
    const { onAnswer } = renderQuestion(request, { enabled: false });
    expect(screen.getByRole("button", { name: "方案 A" })).toBeDisabled();
    expect(screen.getByLabelText("选择方案 · 或自行撰写回复")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "方案 A" }));
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("renders a terminal-occupied question with QuestionCard pagination, disabled options with readable colors, and working handover button", () => {
    const onAnswer = vi.fn();
    const onHandover = vi.fn();
    const observed: UserQuestionRequest = {
      requestId: "term-q",
      turnId: "turn-term",
      supported: false,
      questions: [
        {
          id: "q1",
          header: "手机打磨",
          question: "做哪些条目？",
          options: [
            { label: "7 条都做", description: "包含全部必修项与小打磨", preview: "包含全部调整" },
            { label: "只做前 5 条", description: "先处理必修项" },
          ],
          multiSelect: false,
          allowCustom: false,
        },
        {
          id: "q2",
          header: "离线只读",
          question: "要不要允许离线只读？",
          options: [{ label: "1.0 之后再做" }, { label: "1.0 之前做" }],
          multiSelect: true,
          allowCustom: false,
        },
      ],
    };
    render(
      <InteractionDock
        locale="zh-CN"
        items={[
          {
            kind: "question",
            key: "q-term",
            request: observed,
            enabled: false,
            readOnly: true,
            terminalOwned: true,
          },
        ]}
        busy={false}
        terminalAction={
          <button type="button" onClick={onHandover}>
            结束终端并接管
          </button>
        }
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );

    const card = screen.getByRole("region", { name: "有问题待回答" });
    expect(within(card).getByText("1/2")).toBeVisible();
    expect(within(card).getByText("终端占用中")).toBeVisible();
    expect(within(card).getByText("做哪些条目？")).toBeVisible();
    expect(within(card).queryByText("要不要允许离线只读？")).not.toBeInTheDocument();

    const opt1 = within(card).getByRole("button", { name: "7 条都做" });
    expect(opt1).toBeDisabled();
    expect(opt1).toHaveAttribute("tabindex", "-1");
    expect(opt1).toHaveAttribute("data-session-disabled-action", "true");
    expect(opt1).not.toHaveClass("disabled:opacity-50");
    const preview = within(card).getByText("包含全部调整");
    expect(preview.parentElement).toHaveClass("bg-muted");
    expect(preview.parentElement).not.toHaveClass("opacity-60");

    const customInput = within(card).getByLabelText("做哪些条目？ · 或自行撰写回复");
    expect(customInput).toBeDisabled();
    expect(customInput).toHaveAttribute("tabindex", "-1");
    expect(customInput.parentElement).toHaveClass("bg-muted");
    expect(customInput.parentElement).not.toHaveClass("opacity-50");

    // Clicking disabled options, pressing number keys, or pressing Enter does not trigger onAnswer or advance.
    fireEvent.click(opt1);
    fireEvent.keyDown(card, { key: "1" });
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(customInput, { key: "Enter" });
    expect(onAnswer).not.toHaveBeenCalled();
    expect(within(card).getByText("1/2")).toBeVisible();

    // Pagination works so the user can inspect every question.
    fireEvent.click(within(card).getByRole("button", { name: "下一步" }));
    expect(within(card).getByText("2/2")).toBeVisible();
    expect(within(card).getByText("要不要允许离线只读？")).toBeVisible();
    const multiOpt = within(card).getByRole("checkbox", { name: "1.0 之后再做" });
    expect(multiOpt).toBeDisabled();
    expect(multiOpt).toHaveAttribute("tabindex", "-1");
    expect(within(card).getByRole("button", { name: "发送" })).toBeDisabled();

    fireEvent.click(within(card).getByRole("button", { name: "上一题" }));
    expect(within(card).getByText("1/2")).toBeVisible();

    // Handover button remains the active control.
    const handover = within(card).getByRole("button", { name: "结束终端并接管" });
    expect(handover).toBeEnabled();
    expect(handover.parentElement).toHaveClass("justify-end");
    fireEvent.click(handover);
    expect(onHandover).toHaveBeenCalledOnce();
  });

  it.each([
    { tone: "pending", text: "核对中" },
    { tone: "done", text: "已在别处回答" },
    { tone: "danger", text: "回答失败" },
  ] as const)("keeps the terminal question's $tone status without a handover action", (notice) => {
    renderQuestion(single, { terminalOwned: true, enabled: false, notice });
    expect(screen.getByRole("status")).toHaveTextContent(notice.text);
  });

  it("omits terminal question explanations", () => {
    renderQuestion(single, {
      terminalOwned: true,
      enabled: false,
      notice: { tone: "terminal", text: "请在终端处理" },
    });
    expect(screen.queryByText("请在终端处理")).not.toBeInTheDocument();
  });

  it("allows answering directly when terminalOwned and supported are both true", () => {
    const onAnswer = vi.fn((..._args: unknown[]) => true);
    render(
      <InteractionDock
        locale="zh-CN"
        items={[
          {
            kind: "question",
            key: "q-term-live",
            request: single,
            enabled: true,
            terminalOwned: true,
          },
        ]}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.getByText("终端占用中")).toBeVisible();
    const opt = screen.getByRole("button", { name: "方案 A" });
    expect(opt).toBeEnabled();
    fireEvent.click(opt);
    expect(onAnswer).toHaveBeenCalledOnce();
  });

  it("accepts the 4096-character boundary and blocks longer input", async () => {
    const { onAnswer } = renderQuestion(single);
    const input = screen.getByLabelText("选择方案 · 或自行撰写回复");
    expect(input).toHaveAttribute("maxlength", "4096");
    fireEvent.change(input, { target: { value: "x".repeat(4096) } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: "x".repeat(4097) } });
    expect(screen.getByRole("alert")).toHaveTextContent("4096");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("matches the native single-answer UTF-8 byte boundary", async () => {
    const { onAnswer } = renderQuestion(single);
    const input = screen.getByLabelText("选择方案 · 或自行撰写回复");
    for (const value of ["文".repeat(2730), "文".repeat(2730) + "ab"]) {
      await waitFor(() => expect(input).toBeEnabled());
      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    }
    expect(onAnswer).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: "文".repeat(2731) } });
    expect(screen.getByRole("alert")).toHaveTextContent("8192");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("rejects a written answer that repeats a chosen option", () => {
    renderQuestion({ ...request, questions: [{ ...request.questions[0], multiSelect: true }] });
    fireEvent.click(screen.getByRole("checkbox", { name: "方案 A" }));
    const input = screen.getByLabelText("选择方案 · 或自行撰写回复");
    fireEvent.change(input, { target: { value: "方案 A" } });
    expect(screen.getByRole("alert")).toHaveTextContent("重复");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "新方案" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  });

  it("counts the complete UTF-8 JSON body, including context", () => {
    const questions = Array.from({ length: 9 }, (_, i) => ({
      ...request.questions[0],
      id: String(i),
      question: `问题 ${i}`,
      options: [],
    }));
    renderQuestion(
      { ...request, questions },
      {
        answerContext: { sessionId: "s".repeat(64), bootId: "b".repeat(43), expectedRevision: 123 },
      },
    );
    for (let i = 0; i < 9; i++) {
      fireEvent.change(screen.getByLabelText(`问题 ${i} · 回复…`), {
        target: { value: "文".repeat(2700) },
      });
      if (i < 8) fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    }
    expect(screen.getByRole("alert")).toHaveTextContent("总量");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("问题 8 · 回复…"), { target: { value: "文" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  });

  it.each(["__proto__", "constructor", "toString"])("answers a question whose id is %s", (id) => {
    const native = { ...single, questions: [{ ...single.questions[0], id }] };
    const chosen = renderQuestion(native);
    fireEvent.click(screen.getByRole("button", { name: "方案 A" }));
    expect(chosen.answers()).toEqual(Object.fromEntries([[id, ["方案 A"]]]));
    cleanup();
    const written = renderQuestion(native);
    fireEvent.change(screen.getByLabelText("选择方案 · 或自行撰写回复"), {
      target: { value: "自己的方案" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(written.answers()).toEqual(Object.fromEntries([[id, ["自己的方案"]]]));
  });

  it("keeps prototype-named multi-choice answers independent", () => {
    const { answers } = renderQuestion({
      ...request,
      questions: [{ ...request.questions[1], id: "__proto__" }],
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "搜索" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "目录" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "搜索" }));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(answers()).toEqual(Object.fromEntries([["__proto__", ["目录"]]]));
  });

  it.each([
    { ...request, supported: false },
    { ...request, questions: null },
    { ...request, questions: [{ ...request.questions[0], options: null }] },
    { ...request, questions: [{ ...request.questions[0], options: [null] }] },
    { ...request, questions: [{ ...request.questions[0], question: {} }] },
    { ...request, questions: [request.questions[0], request.questions[0]] },
  ])("shows unsupported or malformed requests without a way to answer", (native) => {
    const { onAnswer } = renderQuestion(native as unknown as UserQuestionRequest);
    expect(screen.getByRole("status")).toHaveTextContent("此问题已失效或暂时无法回答");
    expect(screen.queryByRole("button", { name: "方案 A" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("masks secret answers and clears them as soon as they are sent", () => {
    const { answers } = renderQuestion(
      {
        requestId: "secret",
        turnId: "turn",
        supported: true,
        questions: [
          {
            id: "token",
            question: "Token",
            isSecret: true,
            options: [],
            multiSelect: false,
            allowCustom: true,
          },
        ],
      },
      { locale: "en-US" },
    );
    const input = screen.getByLabelText("Token · Reply…");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "new-password");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(input).toHaveAttribute("type", "text");
    fireEvent.change(input, { target: { value: " secret-value " } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(answers()).toEqual({ token: [" secret-value "] });
    expect(screen.queryByDisplayValue(" secret-value ")).not.toBeInTheDocument();
  });

  it("keeps single-select preview questions on the page, renders untrusted preview text, and submits optional notes", () => {
    const previewText = "Open\n  Review draft\n  <script>alert(1)</script>\nDone\n  Merge update";
    const previewQuestion: UserQuestionRequest = {
      requestId: "q-preview",
      turnId: "turn-preview",
      supported: true,
      questions: [
        {
          id: "How should entries be grouped?",
          header: "Grouping",
          question: "How should entries be grouped?",
          options: [
            { label: "By status", description: "Group open items first", preview: previewText },
            { label: "By date", description: "Sort newest first" },
          ],
          multiSelect: false,
          allowCustom: true,
        },
        {
          id: "Follow up",
          question: "Ship immediately?",
          options: [{ label: "Yes" }, { label: "No" }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
    };
    const { onAnswer, answers, notes } = renderQuestion(previewQuestion, {
      locale: "zh-CN",
      answerNotes: true,
    });

    // Selecting a preview option stays on page 1 instead of auto-advancing.
    fireEvent.click(screen.getByRole("button", { name: "By status" }));
    expect(onAnswer).not.toHaveBeenCalled();
    expect(screen.getByText("1/2")).toBeVisible();
    const pre = document.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe(previewText);
    expect(pre?.querySelector("script")).toBeNull();

    // Typing digits inside the note input does not trigger option number shortcuts.
    const noteInput = screen.getByLabelText("How should entries be grouped? · 补充备注（可选）");
    fireEvent.keyDown(noteInput, { key: "2" });
    expect(screen.getByRole("button", { name: "By status" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.change(noteInput, { target: { value: "  Keep 2 open items first.  " } });

    // Explicit Next moves to question 2; non-preview single-select on page 2 still auto-submits.
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.getByText("2/2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(onAnswer).toHaveBeenCalledOnce();
    expect(answers()).toEqual({
      "How should entries be grouped?": ["By status"],
      "Follow up": ["Yes"],
    });
    expect(notes()).toEqual({
      "How should entries be grouped?": "Keep 2 open items first.",
    });
  });

  it("clears notes when switching options, switching to custom text, or expiring, and omits empty notes", async () => {
    const previewSingle: UserQuestionRequest = {
      requestId: "q-preview-single",
      turnId: "turn-preview",
      supported: true,
      questions: [
        {
          id: "layout",
          question: "选择布局",
          options: [
            { label: "分组", preview: "Group A\n  Item 1" },
            { label: "时间线", preview: "2026-11-27\n  Item 1" },
            { label: "平铺" },
          ],
          multiSelect: false,
          allowCustom: true,
        },
      ],
    };
    const onAnswer = vi.fn((..._args: unknown[]) => true);
    const makeItem = (enabled = true): InteractionDockItem => ({
      kind: "question",
      key: "q-preview-single",
      request: previewSingle,
      enabled,
      answerNotes: true,
    });
    const view = render(
      <InteractionDock
        locale="zh-CN"
        items={[makeItem(true)]}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );

    // Select option 1 -> note input appears -> type note.
    fireEvent.click(screen.getByRole("button", { name: "分组" }));
    const note1 = screen.getByLabelText("选择布局 · 补充备注（可选）");
    fireEvent.change(note1, { target: { value: "仅保留分组标题" } });
    expect(note1).toHaveValue("仅保留分组标题");

    // Switching to another preview option clears the previous option's note.
    fireEvent.click(screen.getByRole("button", { name: "时间线" }));
    const note2 = screen.getByLabelText("选择布局 · 补充备注（可选）");
    expect(note2).toHaveValue("");
    fireEvent.change(note2, { target: { value: "倒序排列" } });

    // Switching to an option without preview hides and clears the note.
    fireEvent.click(screen.getByRole("button", { name: "平铺" }));
    expect(screen.queryByLabelText("选择布局 · 补充备注（可选）")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "时间线" }));
    expect(screen.getByLabelText("选择布局 · 补充备注（可选）")).toHaveValue("");

    // Switching to custom text hides and clears the note, and sends no answerNotes.
    fireEvent.change(screen.getByLabelText("选择布局 · 补充备注（可选）"), {
      target: { value: "将被清空的备注" },
    });
    const customInput = screen.getByLabelText("选择布局 · 或自行撰写回复");
    fireEvent.change(customInput, { target: { value: "自定义布局" } });
    expect(screen.queryByLabelText("选择布局 · 补充备注（可选）")).not.toBeInTheDocument();

    // Selecting option 1 again after custom text starts with an empty note; blank note is omitted.
    fireEvent.click(screen.getByRole("button", { name: "分组" }));
    const noteAgain = screen.getByLabelText("选择布局 · 补充备注（可选）");
    expect(noteAgain).toHaveValue("");
    fireEvent.change(noteAgain, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer.mock.calls[0]?.[1]).toEqual({ layout: ["分组"] });
    expect(onAnswer.mock.calls[0]?.[2]).toBeUndefined();

    // Wait for the async submission settle, then verify request expiry clears any in-progress note.
    await waitFor(() => expect(screen.getByLabelText("选择布局 · 补充备注（可选）")).toBeEnabled());
    fireEvent.change(screen.getByLabelText("选择布局 · 补充备注（可选）"), {
      target: { value: "过期前填写的备注" },
    });
    expect(screen.getByLabelText("选择布局 · 补充备注（可选）")).toHaveValue("过期前填写的备注");
    view.rerender(
      <InteractionDock
        locale="zh-CN"
        items={[makeItem(false)]}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.getByLabelText("选择布局 · 补充备注（可选）")).toHaveValue("");
    expect(screen.getByLabelText("选择布局 · 补充备注（可选）")).toBeDisabled();
  });

  it("enforces the 8192 UTF-8 byte limit on preview notes and keeps multi-select free of note inputs", () => {
    const previewSingle: UserQuestionRequest = {
      requestId: "q-limit",
      turnId: "turn-limit",
      supported: true,
      questions: [
        {
          id: "fmt",
          question: "选择格式",
          options: [{ label: "代码块", preview: "```ts\nconst x = 1;\n```" }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
    };
    const { onAnswer } = renderQuestion(previewSingle, { answerNotes: true });
    fireEvent.click(screen.getByRole("button", { name: "代码块" }));
    const noteInput = screen.getByLabelText("选择格式 · 补充备注（可选）");
    fireEvent.change(noteInput, { target: { value: "文".repeat(2731) } });
    expect(screen.getByRole("alert")).toHaveTextContent("8192");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.change(noteInput, { target: { value: "文".repeat(2730) + "ab" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    fireEvent.keyDown(noteInput, { key: "Enter" });
    expect(onAnswer).toHaveBeenCalledOnce();
    expect(onAnswer.mock.calls[0]?.[2]).toEqual({ fmt: "文".repeat(2730) + "ab" });

    cleanup();
    const multiWithPreview: UserQuestionRequest = {
      requestId: "q-multi",
      turnId: "turn-multi",
      supported: true,
      questions: [
        {
          id: "features",
          question: "选择功能",
          options: [{ label: "搜索", preview: "Search bar preview" }, { label: "目录" }],
          multiSelect: true,
          allowCustom: false,
        },
      ],
    };
    const multi = renderQuestion(multiWithPreview, { answerNotes: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "搜索" }));
    expect(screen.getByText("Search bar preview")).toBeVisible();
    expect(screen.queryByLabelText(/补充备注/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(multi.answers()).toEqual({ features: ["搜索"] });
    expect(multi.notes()).toBeUndefined();
  });

  it("shows dimmed read-only previews on terminal-occupied questions without allowing answers or notes", () => {
    const onAnswer = vi.fn();
    const observed: UserQuestionRequest = {
      requestId: "term-preview",
      turnId: "turn-term",
      supported: false,
      questions: [
        {
          id: "q1",
          question: "选择展示方式",
          options: [
            { label: "分栏", preview: "Left | Right\n-----+------\nList | Code" },
            { label: "单栏" },
          ],
          multiSelect: false,
          allowCustom: false,
        },
      ],
    };
    render(
      <InteractionDock
        locale="zh-CN"
        items={[
          {
            kind: "question",
            key: "term-preview",
            request: observed,
            enabled: false,
            readOnly: true,
            terminalOwned: true,
          },
        ]}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );
    const card = screen.getByRole("region", { name: "有问题待回答" });
    expect(within(card).getByRole("button", { name: "分栏" })).toBeDisabled();
    const pre = card.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe("Left | Right\n-----+------\nList | Code");
    expect(within(card).queryByLabelText(/补充备注/)).not.toBeInTheDocument();
    expect(within(card).queryByText(/接管后可在此重新发起/)).not.toBeInTheDocument();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("hides preview note input unless the host advertises answerNotesVersion: 1", () => {
    const previewSingle: UserQuestionRequest = {
      requestId: "q-gated",
      turnId: "turn-gated",
      supported: true,
      questions: [
        {
          id: "grouping",
          question: "如何分组？",
          options: [{ label: "按状态", preview: "Open\n  Draft" }, { label: "按时间" }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
    };
    const baseAccess = {
      bootId: "boot-1",
      experimentalEnabled: true,
      device: { approve: true, send: true },
    };
    const baseLive = { revision: 2, approvals: [], questions: [previewSingle] };
    const ctx = {
      locale: "zh-CN" as const,
      sessionId: "s-1",
      agent: "Claude Code",
      canStop: false,
      ready: true,
      uncertain: false,
    };

    const withoutFlag = sessionInteractionItems(baseLive, baseAccess, ctx);
    const onAnswerWithout = vi.fn((..._args: unknown[]) => true);
    render(
      <InteractionDock
        locale="zh-CN"
        items={withoutFlag.items}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={onAnswerWithout}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "按状态" }));
    expect(document.querySelector("pre")?.textContent).toBe("Open\n  Draft");
    expect(screen.queryByLabelText(/补充备注/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onAnswerWithout).toHaveBeenCalledOnce();
    expect(onAnswerWithout.mock.calls[0]?.[1]).toEqual({ grouping: ["按状态"] });
    expect(onAnswerWithout.mock.calls[0]?.[2]).toBeUndefined();

    cleanup();
    const withFlag = sessionInteractionItems(
      baseLive,
      { ...baseAccess, answerNotesVersion: 1 },
      ctx,
    );
    const onAnswerWith = vi.fn((..._args: unknown[]) => true);
    render(
      <InteractionDock
        locale="zh-CN"
        items={withFlag.items}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={onAnswerWith}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "按状态" }));
    const noteInput = screen.getByLabelText("如何分组？ · 补充备注（可选）");
    fireEvent.change(noteInput, { target: { value: "置顶进行中" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onAnswerWith).toHaveBeenCalledOnce();
    expect(onAnswerWith.mock.calls[0]?.[2]).toEqual({ grouping: "置顶进行中" });
  });

  it("only attaches answerNotes in answerRequestBody for selected single-choice preview options with non-empty notes", () => {
    const req: UserQuestionRequest = {
      requestId: "req-1",
      turnId: "turn-1",
      supported: true,
      questions: [
        {
          id: "q-preview",
          question: "How should entries be grouped?",
          options: [{ label: "By status", preview: "Open\n  Review draft" }, { label: "By date" }],
          multiSelect: false,
          allowCustom: true,
        },
        {
          id: "q-multi",
          question: "Extra",
          options: [{ label: "A", preview: "Preview A" }],
          multiSelect: true,
          allowCustom: false,
        },
      ],
    };
    const context = { sessionId: "s1", bootId: "b1", expectedRevision: 3 };
    const withNote = answerRequestBody(
      req,
      { "q-preview": ["By status"], "q-multi": ["A"] },
      context,
      "rid-1",
      { "q-preview": "  Put open entries first. ", "q-multi": "ignored" },
    );
    expect(withNote).toEqual({
      ...context,
      requestId: "rid-1",
      turnId: "turn-1",
      questionId: "req-1",
      answers: { "q-preview": ["By status"], "q-multi": ["A"] },
      answerNotes: { "q-preview": "Put open entries first." },
    });
    expect(JSON.stringify(withNote)).not.toContain("Review draft");

    const withoutNote = answerRequestBody(
      req,
      { "q-preview": ["By status"], "q-multi": ["A"] },
      context,
      "rid-2",
      { "q-preview": "   " },
    );
    expect("answerNotes" in withoutNote).toBe(false);

    const nonPreviewSelected = answerRequestBody(
      req,
      { "q-preview": ["By date"], "q-multi": ["A"] },
      context,
      "rid-3",
      { "q-preview": "should be omitted" },
    );
    expect("answerNotes" in nonPreviewSelected).toBe(false);
  });
});

const command: Approval = {
  requestId: 1,
  turnId: "t",
  method: "item/commandExecution/requestApproval",
  command: "/bin/zsh -lc 'pnpm install --frozen-lockfile'",
  cwd: "/projects/app",
  supported: true,
  availableDecisions: [],
  decisionOptions: [
    { id: "once", label: "accept", decision: "accept", scope: "once" },
    { id: "session", label: "acceptForSession", decision: "acceptForSession", scope: "session" },
    {
      id: "persist",
      label: "acceptWithExecpolicyAmendment",
      decision: {
        acceptWithExecpolicyAmendment: {
          execpolicy_amendment: ["pnpm", "install", "--frozen-lockfile"],
        },
      },
      scope: "persistent",
    },
    { id: "decline", label: "decline", decision: "decline", scope: "once" },
    { id: "cancel", label: "cancel", decision: "cancel", scope: "once" },
  ],
  requestContext: { reason: "安装依赖需要访问网络" },
};

function model(approval: Approval, locale: InteractionLocale = "zh-CN", canStop = true) {
  return approvalCardModel(approval, {
    locale,
    agent: approval.method.startsWith("claude/") ? "Claude Code" : "Codex",
    workspacePath: "/projects/app",
    canStop,
  });
}

function renderApprovals(
  approvals: Approval[],
  options: {
    locale?: InteractionLocale;
    canStop?: boolean;
    failure?: string;
    result?: unknown;
  } = {},
) {
  const onChoose = vi.fn((..._args: unknown[]) => ("result" in options ? options.result : true));
  render(
    <InteractionDock
      locale={options.locale ?? "zh-CN"}
      items={approvals.map((approval, index) => ({
        kind: "approval",
        key: `a${index}`,
        model: model(approval, options.locale, options.canStop ?? true),
        enabled: true,
      }))}
      busy={false}
      failure={options.failure}
      onChoose={onChoose}
      onAnswer={vi.fn()}
    />,
  );
  return onChoose;
}

describe("approval card", () => {
  it("fences approval, question, and stop actions for shallow Antigravity capabilities", () => {
    const control = vi.fn(() => true);
    render(
      <SessionInteractionDock
        agent="Antigravity"
        surface="web"
        session={{
          selected: "session",
          current: { id: "session", agent: "antigravity" },
          locale: "en-US",
          online: true,
          controlReady: true,
          busy: false,
          canStop: true,
          setModal: vi.fn(),
          control,
          capabilities: {
            sessionId: "session",
            supportTier: "shallow",
            status: "idle",
            executionMode: "acp-managed",
            features: { send: { available: true }, stop: { available: false } },
          },
          access: {
            status: "approved",
            protocolVersion: 2,
            experimentalEnabled: true,
            answerNotesVersion: 1,
            bootId: "boot",
            csrfToken: "fixture",
            device: { id: "device", name: "Fixture", approve: true, send: true },
          },
          live: {
            sessionId: "session",
            executionMode: "acp-managed",
            status: "awaiting-approval",
            revision: 3,
            sendEnabled: false,
            stopEnabled: true,
            approvals: [command],
            questions: [single],
          },
        }}
      />,
    );
    const actionButtons = screen
      .getAllByRole("button")
      .filter((button) => /Allow|Deny|stop/i.test(button.textContent ?? ""));
    expect(actionButtons.length).toBeGreaterThan(0);
    expect(actionButtons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    fireEvent.click(actionButtons[0]!);
    expect(control).not.toHaveBeenCalled();

    cleanup();
    render(
      <SessionInteractionDock
        agent="Antigravity"
        surface="web"
        session={{
          selected: "session",
          current: { id: "session", agent: "antigravity" },
          locale: "en-US",
          online: true,
          controlReady: true,
          busy: false,
          canStop: true,
          setModal: vi.fn(),
          control,
          capabilities: {
            sessionId: "session",
            supportTier: "shallow",
            status: "idle",
            executionMode: "acp-managed",
            features: { send: { available: true }, stop: { available: false } },
          },
          access: {
            status: "approved",
            protocolVersion: 2,
            experimentalEnabled: true,
            answerNotesVersion: 1,
            bootId: "boot",
            csrfToken: "fixture",
            device: { id: "device", name: "Fixture", approve: true, send: true },
          },
          live: {
            sessionId: "session",
            executionMode: "acp-managed",
            status: "awaiting-input",
            revision: 4,
            sendEnabled: false,
            stopEnabled: true,
            approvals: [],
            questions: [single],
          },
        }}
      />,
    );
    const questionButtons = screen
      .getAllByRole("button")
      .filter((button) => /Allow|Send|Answer|Option|A|B/i.test(button.textContent ?? ""));
    expect(questionButtons.length).toBeGreaterThan(0);
    expect(questionButtons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    fireEvent.click(questionButtons[0]!);
    expect(control).not.toHaveBeenCalled();
  });

  it("gives the command preview keyboard focus without consuming scroll keys", () => {
    const longCommand = Array.from({ length: 60 }, (_, index) => `echo line ${index + 1}`).join(
      "\n",
    );
    const onChoose = renderApprovals([{ ...command, command: ["/bin/zsh", "-lc", longCommand] }]);
    const card = screen.getByRole("region", { name: "等待审批" });
    const preview = within(card).getByRole("group", { name: "终端" });
    expect(preview).toHaveAttribute("tabindex", "0");
    expect(preview).toHaveTextContent(/echo line 1.*echo line 60/);

    preview.focus();
    for (const key of ["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"]) {
      expect(fireEvent.keyDown(preview, { key })).toBe(true);
      expect(preview).toHaveFocus();
    }
    fireEvent.keyDown(preview, { key: "1" });
    expect(onChoose).not.toHaveBeenCalled();

    const allow = within(card).getByRole("button", { name: "允许一次" });
    allow.focus();
    fireEvent.keyDown(allow, { key: "ArrowDown" });
    expect(within(card).getByRole("button", { name: "允许此会话" })).toHaveFocus();
  });

  it("asks in the agent's words and shows the bare command, the reason and what each option keeps", () => {
    renderApprovals([command]);
    const card = screen.getByRole("region", { name: "等待审批" });
    expect(
      within(card).getByRole("heading", { name: "是否要让 Codex 运行此命令？" }),
    ).toBeVisible();
    expect(within(card).getByText("pnpm install --frozen-lockfile")).toBeVisible();
    expect(within(card).getByText("安装依赖需要访问网络")).toBeVisible();
    for (const name of ["允许一次", "允许此会话", "始终允许", "拒绝"])
      expect(within(card).getByRole("button", { name })).toBeEnabled();
    expect(within(card).getByRole("button", { name: "始终允许" })).toHaveAccessibleDescription(
      "以后以 pnpm install --frozen-lockfile 开头的命令都不再询问",
    );
    expect(within(card).queryByRole("button", { name: "拒绝并停止本轮" })).not.toBeInTheDocument();
    expect(within(card).queryByText(/中运行/)).not.toBeInTheDocument();
    expect(within(card).queryByText(/原客户端/)).not.toBeInTheDocument();
    expect(card.querySelector("details")).not.toHaveAttribute("open");
  });

  it("sends the exact offered decision with one click, without a confirmation step", () => {
    const onChoose = renderApprovals([command]);
    fireEvent.click(screen.getByRole("button", { name: "始终允许" }));
    expect(onChoose).toHaveBeenCalledTimes(1);
    expect(onChoose.mock.calls[0][1]).toMatchObject({
      key: "persist",
      nativeDecision: command.decisionOptions![2].decision,
    });
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it.each([
    ["codex-managed", ["accept", "cancel"]],
    ["codex-follower", ["cancel"]],
  ] as const)(
    "keeps native cancellation on the full %s card when Stop is available",
    (mode, offered) => {
      const approval: Approval = {
        ...command,
        command: "/bin/zsh -lc '" + "echo test\n".repeat(117) + " true  '",
        decisionOptions: undefined,
        requestContext: undefined,
        unsupportedMetadata: [{ field: "proposedExecpolicyAmendment", type: "array" }],
        availableDecisions: [...offered],
      };
      const control = vi.fn(() => true);
      render(
        <SessionInteractionDock
          agent="Codex"
          surface="web"
          session={{
            selected: "session",
            current: { id: "session", agent: "codex" },
            locale: "en-US",
            online: true,
            controlReady: true,
            busy: false,
            canStop: true,
            setModal: vi.fn(),
            control,
            access: {
              status: "approved",
              protocolVersion: 2,
              experimentalEnabled: true,
              bootId: "boot",
              csrfToken: "fixture",
              device: { id: "device", name: "Fixture", approve: true, send: true },
            },
            live: {
              sessionId: "session",
              executionMode: mode,
              status: "awaiting-approval",
              revision: 3,
              sendEnabled: false,
              stopEnabled: true,
              approvals: [approval],
            },
          }}
        />,
      );
      const card = screen.getByRole("region", { name: "Approval required" });
      expect(within(card).queryAllByRole("button", { name: "Allow once" })).toHaveLength(
        offered[0] === "accept" ? 1 : 0,
      );
      expect(within(card).queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
      const cancel = within(card).getByRole("button", { name: "Cancel and stop this turn" });
      expect(cancel).toBeEnabled();
      fireEvent.click(cancel);
      expect(control).toHaveBeenCalledExactlyOnceWith("approve", approval, "cancel");
    },
  );

  it("uses the reported presentation while preserving the choices and their native decisions", () => {
    const approval: Approval = {
      ...command,
      method: "example/request",
      presentation: "files",
      changes: [{ path: "src/main.ts" }],
    };
    const onChoose = renderApprovals([approval], { locale: "en-US" });
    const card = screen.getByRole("region", { name: "Approval required" });
    expect(
      within(card).getByRole("heading", { name: "Allow Codex to edit the following files?" }),
    ).toBeVisible();
    const choices = within(
      within(card).getByRole("group", { name: "Approval required" }),
    ).getAllByRole("button");
    expect(choices.map((choice) => choice.getAttribute("aria-label"))).toEqual([
      "Allow once",
      "Allow all edits",
      "Always allow",
      "Deny",
    ]);
    fireEvent.click(choices[2]);
    expect(onChoose.mock.calls[0][1]).toMatchObject({
      key: "persist",
      nativeDecision: command.decisionOptions![2].decision,
    });
  });

  it("shows an unsupported offered decision disabled without a disabled-reason title", () => {
    const onChoose = renderApprovals([
      {
        ...command,
        decisionOptions: [{ id: "new", decision: { unknown: true }, label: "new", scope: "once" }],
      },
    ]);
    const choice = screen.getByRole("button", { name: /new/ });
    expect(choice).toBeVisible();
    expect(choice).toBeDisabled();
    expect(choice).not.toHaveAttribute("title");
    fireEvent.click(choice);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("offers deny-and-stop only when the composer cannot stop the turn", () => {
    renderApprovals([command], { canStop: false });
    expect(screen.getByRole("button", { name: "拒绝并停止本轮" })).toBeEnabled();
  });

  it("answers with number keys and collapses without deciding", () => {
    const onChoose = renderApprovals([command]);
    const card = screen.getByRole("region", { name: "等待审批" });
    fireEvent.keyDown(card, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "等待审批" })).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "展开 · 等待审批 · pnpm install --frozen-lockfile" }),
    );
    fireEvent.click(within(screen.getByRole("region")).getByRole("button", { name: "收起" }));
    expect(onChoose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^展开/ }));
    fireEvent.keyDown(screen.getByRole("region", { name: "等待审批" }), { key: "1" });
    expect(onChoose.mock.calls[0][1]).toMatchObject({ key: "once", nativeDecision: "accept" });
  });

  it("pages through waiting requests", () => {
    renderApprovals([
      command,
      {
        requestId: "bash",
        turnId: "t",
        method: "claude/can_use_tool",
        toolName: "Bash",
        input: { command: "echo hello" },
        availableDecisions: ["allow", "deny"],
        supported: true,
      },
    ]);
    expect(within(screen.getByRole("region")).getByText("1/2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "下一项" }));
    const card = screen.getByRole("region", { name: "等待审批" });
    expect(
      within(card).getByRole("heading", { name: "是否要让 Claude Code 运行此命令？" }),
    ).toBeVisible();
    expect(within(card).getByText("echo hello")).toBeVisible();
    expect(within(card).getByRole("button", { name: "允许" })).toBeEnabled();
  });

  it("shows inline '未送达' on the failed approval choice without a red banner, allows retry, and clears on choosing another option", async () => {
    const onChoose = renderApprovals([command], {
      result: false,
      failure: "未送达",
    });
    const deny = screen.getByRole("button", { name: "拒绝" });
    const allow = screen.getByRole("button", { name: "允许一次" });
    fireEvent.click(deny);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("未送达");
    expect(deny.contains(alert)).toBe(true);
    expect(allow.contains(alert)).toBe(false);
    expect(alert.tagName).not.toBe("P");
    expect(deny).toBeEnabled();
    expect(allow).toBeEnabled();

    // Clicking the same option resends that decision.
    fireEvent.click(deny);
    await waitFor(() => expect(onChoose).toHaveBeenCalledTimes(2));
    expect(onChoose.mock.calls[1]?.[1]).toMatchObject({ key: "decline" });

    // Clicking another option moves/clears the failed marker from the old row.
    onChoose.mockReturnValueOnce(true);
    fireEvent.click(allow);
    await waitFor(() => expect(onChoose).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["zh-CN", "未送达", "已失效", "已在别处处理", "核对中", "结果未确认"],
    ["zh-Hant", "未送達", "已失效", "已在別處處理", "核對中", "結果未確認"],
    ["ja-JP", "未送信", "期限切れ", "他で対応済み", "確認中", "結果未確認"],
    ["en-US", "Not delivered", "Expired", "Handled elsewhere", "Checking", "Outcome unconfirmed"],
  ] as const)(
    "provides U211 four-locale interaction status copy for %s",
    (locale, sendFailed, requestExpired, handledElsewhere, uncertain, outcomeUnconfirmed) => {
      const t = interactionCardCopy(locale);
      expect(t.sendFailed).toBe(sendFailed);
      expect(t.requestExpired).toBe(requestExpired);
      expect(t.handledElsewhere).toBe(handledElsewhere);
      expect(t.uncertain).toBe(uncertain);
      expect(t.outcomeUnconfirmed).toBe(outcomeUnconfirmed);
    },
  );

  it("shows inline '未送达' on the chosen single-select question option and beside Send for button-submitted questions", async () => {
    const onAnswer = vi.fn().mockResolvedValue(false);
    const view = render(
      <InteractionDock
        locale="zh-CN"
        items={[{ kind: "question", key: "q-single", request: single, enabled: true }]}
        busy={false}
        failure="未送达"
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );
    const optA = screen.getByRole("button", { name: "方案 A" });
    const optB = screen.getByRole("button", { name: "方案 B" });
    fireEvent.click(optA);
    const inlineAlert = await screen.findByRole("alert");
    expect(inlineAlert).toHaveTextContent("未送达");
    expect(optA.contains(inlineAlert)).toBe(true);
    expect(optB.contains(inlineAlert)).toBe(false);
    expect(optA).toBeEnabled();

    // Clicking the failed single-select option again retries it.
    fireEvent.click(optA);
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));

    // Clicking another option clears the old row marker and submits the new choice.
    onAnswer.mockResolvedValueOnce(true);
    fireEvent.click(optB);
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    view.unmount();

    // Multi-select question (button-submitted): places '未送达' beside the Send button.
    const onMultiAnswer = vi.fn().mockResolvedValue(false);
    const multiOnly: UserQuestionRequest = {
      ...request,
      requestId: "q-multi",
      questions: [request.questions[1]],
    };
    render(
      <InteractionDock
        locale="zh-CN"
        items={[{ kind: "question", key: "q-multi", request: multiOnly, enabled: true }]}
        busy={false}
        failure="未送达"
        onChoose={vi.fn()}
        onAnswer={onMultiAnswer}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "搜索" }));
    const sendButton = screen.getByRole("button", { name: "发送" });
    fireEvent.click(sendButton);
    const footerAlert = await screen.findByRole("alert");
    expect(footerAlert).toHaveTextContent("未送达");
    expect(footerAlert.tagName).not.toBe("P");
    expect(sendButton).toBeEnabled();
    expect(sendButton).toHaveTextContent("发送");
    expect(sendButton.parentElement?.contains(footerAlert)).toBe(true);

    // Clicking Send again resends the exact same answers.
    fireEvent.click(sendButton);
    await waitFor(() => expect(onMultiAnswer).toHaveBeenCalledTimes(2));
    expect(onMultiAnswer.mock.calls[1]?.[1]).toEqual({ two: ["搜索"] });
  });

  it("dims stale approval and question cards in place with a neutral top-right pill", () => {
    const onChoose = vi.fn();
    const view = render(
      <InteractionDock
        locale="zh-CN"
        items={[
          {
            kind: "approval",
            key: "a-expired",
            model: model(command, "zh-CN"),
            enabled: false,
            stale: "expired",
          },
        ]}
        busy={false}
        onChoose={onChoose}
        onAnswer={vi.fn()}
      />,
    );
    const approvalCard = screen.getByRole("region", { name: "等待审批" });
    const badge = within(approvalCard).getByRole("status");
    expect(badge).toHaveTextContent("已失效");
    expect(badge).toHaveAttribute("data-interaction-stale");
    const allow = within(approvalCard).getByRole("button", { name: "允许一次" });
    expect(allow).toBeVisible();
    expect(allow).toBeDisabled();
    expect(within(approvalCard).queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(allow);
    expect(onChoose).not.toHaveBeenCalled();
    view.unmount();

    const onAnswer = vi.fn();
    render(
      <InteractionDock
        locale="zh-CN"
        items={[
          {
            kind: "question",
            key: "q-elsewhere",
            request: single,
            enabled: false,
            stale: "handled-elsewhere",
          },
        ]}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );
    const questionCard = screen.getByRole("region", { name: "有问题待回答" });
    expect(within(questionCard).getByRole("status")).toHaveTextContent("已在别处处理");
    const optA = within(questionCard).getByRole("button", { name: "方案 A" });
    expect(optA).toBeVisible();
    expect(optA).toBeDisabled();
    fireEvent.click(optA);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("shows U118 outcome checking (>=300ms) and static unconfirmed status inline on the chosen option without auto-retry", async () => {
    vi.useFakeTimers();
    try {
      const onChoose = vi.fn().mockResolvedValue(undefined);
      const baseItem: InteractionDockItem = {
        kind: "approval",
        key: "a-u118",
        model: model(command, "zh-CN"),
        enabled: true,
      };
      const view = render(
        <InteractionDock
          locale="zh-CN"
          items={[baseItem]}
          busy={false}
          onChoose={onChoose}
          onAnswer={vi.fn()}
        />,
      );
      const allow = screen.getByRole("button", { name: "允许一次" });
      fireEvent.click(allow);
      await vi.waitFor(() => expect(onChoose).toHaveBeenCalledTimes(1));

      // Transition to checking: silent before 300ms, then shows inline '核对中' on the chosen option.
      view.rerender(
        <InteractionDock
          locale="zh-CN"
          items={[{ ...baseItem, enabled: false, outcome: "checking" }]}
          busy={false}
          onChoose={onChoose}
          onAnswer={vi.fn()}
        />,
      );
      expect(screen.queryByText("核对中")).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(320);
      });
      const checkingStatus = screen.getByText("核对中");
      expect(screen.getByRole("button", { name: "允许一次" }).contains(checkingStatus)).toBe(true);
      expect(screen.getByRole("button", { name: "允许一次" })).toBeDisabled();

      // Transition to unconfirmed: static amber indicator inline on the chosen option, no retry button, no replay.
      view.rerender(
        <InteractionDock
          locale="zh-CN"
          items={[{ ...baseItem, enabled: false, outcome: "unconfirmed" }]}
          busy={false}
          onChoose={onChoose}
          onAnswer={vi.fn()}
        />,
      );
      const unconfirmedStatus = screen.getByText("结果未确认");
      expect(screen.getByRole("button", { name: "允许一次" }).contains(unconfirmedStatus)).toBe(
        true,
      );
      expect(screen.queryByText("核对中")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /重试|核对|刷新/ })).not.toBeInTheDocument();
      expect(onChoose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies every host response in interaction-refusals.json identically to the shared contract", () => {
    for (const scenario of interactionRefusalFixture.scenarios) {
      const error = new ApiError(
        scenario.response.httpStatus,
        scenario.response.error,
        scenario.response.controlOutcome as ConstructorParameters<typeof ApiError>[2],
        (scenario.response.reason ?? undefined) as ConstructorParameters<typeof ApiError>[3],
      );
      expect(classifyInteractionRefusal(error), scenario.id).toBe(scenario.expected.cardState);
    }
  });

  it("keeps a clicked card visible for 5 seconds as a dimmed ghost when refusedStale is reported", async () => {
    vi.useFakeTimers();
    try {
      const onAnswer = vi.fn().mockResolvedValue(undefined);
      const item: InteractionDockItem = {
        kind: "question",
        key: "q-refused-expired",
        request: single,
        enabled: true,
      };
      const view = render(
        <InteractionDock
          locale="zh-CN"
          items={[item]}
          busy={false}
          onChoose={vi.fn()}
          onAnswer={onAnswer}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "方案 A" }));
      await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));

      // Host drops item on refresh and reports interaction_expired via refusedStale.
      view.rerender(
        <InteractionDock
          locale="zh-CN"
          items={[]}
          busy={false}
          refusedStale="expired"
          onChoose={vi.fn()}
          onAnswer={onAnswer}
        />,
      );
      const stalePill = screen.getByText("已失效");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(screen.queryByText("未送达")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "方案 A" })).toBeDisabled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("已失效")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByRole("region", { name: "有问题待回答" })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never renders '未送达' on approval or question cards whose outcome is unknown even when failure text is supplied", async () => {
    const onChoose = vi.fn().mockResolvedValue(undefined);
    const approvalItem: InteractionDockItem = {
      kind: "approval",
      key: "a-unknown-no-fail",
      model: model(command, "zh-CN"),
      enabled: true,
    };
    const view = render(
      <InteractionDock
        locale="zh-CN"
        items={[approvalItem]}
        busy={false}
        failure="未送达"
        onChoose={onChoose}
        onAnswer={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(onChoose).toHaveBeenCalledTimes(1));

    for (const outcome of ["checking", "unconfirmed"] as const) {
      view.rerender(
        <InteractionDock
          locale="zh-CN"
          items={[{ ...approvalItem, enabled: false, outcome }]}
          busy={false}
          failure="未送达"
          onChoose={onChoose}
          onAnswer={vi.fn()}
        />,
      );
      expect(screen.queryByText("未送达")).not.toBeInTheDocument();
      expect(document.querySelector("[data-interaction-failure]")).toBeNull();
    }
    view.unmount();

    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const questionItem: InteractionDockItem = {
      kind: "question",
      key: "q-unknown-no-fail",
      request: single,
      enabled: true,
    };
    const qView = render(
      <InteractionDock
        locale="zh-CN"
        items={[questionItem]}
        busy={false}
        failure="未送达"
        onChoose={vi.fn()}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "方案 A" }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));

    for (const outcome of ["checking", "unconfirmed"] as const) {
      qView.rerender(
        <InteractionDock
          locale="zh-CN"
          items={[{ ...questionItem, enabled: false, outcome }]}
          busy={false}
          failure="未送达"
          onChoose={vi.fn()}
          onAnswer={onAnswer}
        />,
      );
      expect(screen.queryByText("未送达")).not.toBeInTheDocument();
      expect(document.querySelector("[data-interaction-failure]")).toBeNull();
    }
  });
});

describe("approval card model", () => {
  it("uses the generic presentation when the host declares an unknown kind", () => {
    const card = model({ ...command, presentation: "unknown" }, "en-US");
    expect(card.icon).toBe("unknown");
    expect(card.block).toBeUndefined();
    expect(card.choices.map((choice) => choice.key)).toEqual([
      "once",
      "session",
      "persist",
      "decline",
    ]);
  });

  it("shows the complete degraded command and leaves choices off the compact card", () => {
    const original = "/bin/zsh -lc '" + "echo test\n".repeat(116) + " true  '";
    const approval: Approval = {
      ...command,
      command: original,
      decisionOptions: undefined,
      requestContext: undefined,
      unsupportedMetadata: [{ field: "proposedExecpolicyAmendment", type: "array" }],
      availableDecisions: ["accept", "cancel"],
    };
    const card = model(approval, "zh-CN", true);
    expect(card.block?.lines).toEqual([original]);
    expect(card.choices.map(({ decision, quick }) => [decision, quick])).toEqual([
      ["accept", undefined],
      ["cancel", undefined],
    ]);
    expect(card.message).toBe("命令可以执行一次。规则参数过长，本次不能保存规则");
    for (const locale of ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const) {
      const cancelOnly = model({ ...approval, availableDecisions: ["cancel"] }, locale);
      expect(cancelOnly.message).toBe(interactionCardCopy(locale).longRuleUnavailable);
      expect(cancelOnly.message).not.toMatch(/[.。]$/u);
    }
  });

  it("drops the shell wrapper Codex adds around commands", () => {
    expect(displayCommand(["/bin/zsh", "-lc", "pnpm install"])).toBe("pnpm install");
    expect(displayCommand("/bin/bash -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
    expect(displayCommand('sh -c "echo \\"quoted\\""')).toBe('echo "quoted"');
    expect(displayCommand("git status")).toBe("git status");
    expect(displayCommand(["git", "commit", "-m", "two words"])).toBe('git commit -m "two words"');
  });

  it.each([
    ["zh-CN", "允许 Codex 与 https://destination.example.test 建立连接？"],
    ["zh-Hant", "允許 Codex 連線到 https://destination.example.test 嗎？"],
    ["en-US", "Allow Codex to connect to https://destination.example.test?"],
    ["ja-JP", "Codex が https://destination.example.test に接続することを許可しますか？"],
  ] as const)("names the network destination in %s", (locale, title) => {
    const card = model(
      {
        ...command,
        decisionOptions: undefined,
        availableDecisions: ["accept", "decline"],
        requestContext: {
          networkApprovalContext: { host: "destination.example.test", protocol: "https" },
        },
      },
      locale,
    );
    expect(card.title).toBe(title);
    expect(card.icon).toBe("network");
  });

  it("lists requested permissions in plain words and keeps the raw request for details", () => {
    const card = model(
      {
        ...command,
        method: "item/permissions/requestApproval",
        command: undefined,
        requestContext: {
          grantRoot: "/authorized",
          additionalPermissions: {
            network: { enabled: true },
            fileSystem: {
              read: ["/read"],
              write: ["/write"],
              entries: [{ access: "deny", path: { type: "glob_pattern", pattern: "/private/**" } }],
            },
          },
        },
      },
      "en-US",
    );
    expect(card.title).toBe("Codex is asking for permissions");
    expect(card.needs?.text).toBe(
      "granted folder /authorized, network access, read /read, write /write, no access to /private/**",
    );
    expect(card.details).toContain("glob_pattern");
  });

  it("explains command and network rules on the options that save them", () => {
    const card = model({
      ...command,
      decisionOptions: [
        {
          id: "rule",
          label: "applyNetworkPolicyAmendment",
          decision: {
            applyNetworkPolicyAmendment: {
              network_policy_amendment: { action: "deny", host: "private.test" },
            },
          },
          scope: "persistent",
        },
      ],
    });
    expect(card.choices).toEqual([
      expect.objectContaining({ label: "始终拒绝", detail: "以后连接 private.test 直接拒绝" }),
    ]);
  });

  it("names the directory only when it is not the workspace itself", () => {
    expect(model({ ...command, cwd: "/projects/app" }).location).toBeUndefined();
    expect(model({ ...command, cwd: "/projects/app/packages/api" }).location).toBe(
      "在 packages/api 中运行",
    );
    expect(model({ ...command, cwd: "/tmp/elsewhere" }).location).toBe("在 /tmp/elsewhere 中运行");
  });

  it("lists changed files with their line counts", () => {
    const card = model({
      ...command,
      method: "item/fileChange/requestApproval",
      command: undefined,
      changes: [{ path: "src/auth/refresh.ts", kind: { type: "update" }, diff: "+a\n+b\n-c\n" }],
    });
    expect(card.title).toBe("允许 Codex 编辑以下文件吗？");
    expect(card.block).toEqual({ label: "编辑文件", lines: ["src/auth/refresh.ts   +2 −1"] });
    expect(card.choices.find((choice) => choice.key === "session")).toMatchObject({
      label: "允许所有修改",
      detail: "本会话中这次及之后的文件编辑都不再询问",
    });
  });

  it("uses each agent's own options: Claude allow or deny, ACP names as given", () => {
    const tool = model({
      requestId: "fetch",
      turnId: "t",
      method: "claude/can_use_tool",
      toolName: "WebFetch",
      input: { url: "https://docs.example.test" },
      availableDecisions: ["allow", "deny"],
      supported: true,
    });
    expect(tool.title).toBe("是否允许 Claude Code 使用 WebFetch？");
    expect(tool.block).toEqual({ label: "参数", lines: ["url: https://docs.example.test"] });
    expect(tool.choices.map((choice) => choice.label)).toEqual(["允许", "拒绝"]);
    const acp = model({
      requestId: "acp",
      turnId: "t",
      method: "session/request_permission",
      toolCall: { title: "bash" },
      options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
      availableDecisions: ["once", "reject"],
      supported: true,
    });
    expect(acp.choices.map((choice) => [choice.label, choice.decision])).toEqual([
      ["Allow once", "once"],
      ["Reject", "reject"],
    ]);
  });

  it("offers only declining when an MCP request needs a form or a link", () => {
    const card = model({
      requestId: "mcp",
      turnId: "t",
      method: "mcpServer/elicitation/request",
      input: { serverName: "linear", message: "请选择要关联的项目。" },
      availableDecisions: ["decline"],
      supported: true,
    });
    expect(card.title).toBe("linear 需要你处理");
    expect(card.message).toBe("请选择要关联的项目。");
    expect(card.declineOnly).toBe("需要填写表单或打开链接，AgentKib 还不支持");
    expect(card.choices).toEqual([
      expect.objectContaining({ label: "拒绝", detail: "拒绝后 Codex 继续本轮" }),
    ]);
  });

  it("dims disabled approval choices when the request is held by a terminal", () => {
    const approvalModel = model({
      requestId: "term-1",
      turnId: "t",
      method: "item/commandExecution/requestApproval",
      command: "git status",
      availableDecisions: ["accept", "decline"],
      supported: true,
    });
    render(
      <InteractionDock
        locale="zh-CN"
        items={[
          {
            kind: "approval",
            key: "a-term",
            model: approvalModel,
            enabled: false,
            terminalOwned: true,
            notice: { tone: "terminal", text: "这项请求请在终端中处理" },
          },
        ]}
        busy={false}
        onChoose={vi.fn()}
        onAnswer={vi.fn()}
      />,
    );
    const allow = screen.getByRole("button", { name: "允许一次" });
    expect(allow).toBeDisabled();
    expect(allow).toHaveClass("disabled:opacity-50");
  });

  it("renders stale pill, suppresses failure alert, and disables decisions on CompactApprovalCard", () => {
    const approvalModel = model({
      requestId: "compact-stale",
      turnId: "t",
      method: "item/commandExecution/requestApproval",
      command: "pnpm test",
      availableDecisions: ["accept", "decline"],
      supported: true,
    });
    const onChoose = vi.fn();
    const onMore = vi.fn();
    render(
      <CompactApprovalCard
        locale="zh-CN"
        item={{
          kind: "approval",
          key: "a-compact-stale",
          model: approvalModel,
          enabled: false,
          stale: "handled-elsewhere",
        }}
        busy={false}
        failure="未送达"
        onChoose={onChoose}
        onMore={onMore}
      />,
    );
    const pill = screen.getByText("已在别处处理");
    expect(pill).toHaveAttribute("data-interaction-stale");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("未送达")).not.toBeInTheDocument();
    const allow = screen.getByRole("button", { name: "允许一次" });
    const deny = screen.getByRole("button", { name: "拒绝" });
    expect(allow).toBeDisabled();
    expect(deny).toBeDisabled();
    fireEvent.click(allow);
    fireEvent.click(deny);
    expect(onChoose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "更多选项" }));
    expect(onMore).toHaveBeenCalledOnce();
  });

  it("scopes terminal-gone records by authorization scope, session, and request key while 5s only collapses the badge", () => {
    vi.useFakeTimers();
    const store = createTerminalGoneStore();
    try {
      const scopeA = terminalGoneAuthScope("http://127.0.0.1:1430", {
        status: "approved",
        bootId: "boot-1",
        device: { id: "dev-1" },
      });
      const scopeRebooted = terminalGoneAuthScope("http://127.0.0.1:1430", {
        status: "approved",
        bootId: "boot-2",
        device: { id: "dev-1" },
      });
      const scopeOtherDevice = terminalGoneAuthScope("http://127.0.0.1:1430", {
        status: "approved",
        bootId: "boot-1",
        device: { id: "dev-2" },
      });
      const itemA: InteractionDockItem = {
        kind: "approval",
        key: "approval:7",
        model: model({
          requestId: 7,
          turnId: "t",
          method: "item/commandExecution/requestApproval",
          command: "pnpm test",
          availableDecisions: ["accept", "decline"],
          supported: true,
        }),
        enabled: true,
      };

      store.markGone(scopeA, "session-1", itemA, "handled-elsewhere", 0, 5000);
      expect(store.isGone(scopeA, "session-1", "approval:7")).toBe(true);
      expect(store.hasActiveGone(scopeA, "session-1")).toBe(true);
      // Isolated across different request, session, host boot, and paired device.
      expect(store.isGone(scopeA, "session-1", "approval:8")).toBe(false);
      expect(store.isGone(scopeA, "session-2", "approval:7")).toBe(false);
      expect(store.isGone(scopeRebooted, "session-1", "approval:7")).toBe(false);
      expect(store.isGone(scopeOtherDevice, "session-1", "approval:7")).toBe(false);

      // After 5s, badge closes (hasActiveGone becomes false), but terminal record stays blocked.
      vi.advanceTimersByTime(5000);
      expect(store.hasActiveGone(scopeA, "session-1")).toBe(false);
      expect(store.isGone(scopeA, "session-1", "approval:7")).toBe(true);
      expect(store.snapshot(scopeA, "session-1").dismissedKeys.has("approval:7")).toBe(true);
      expect(store.snapshot(scopeA, "session-1").activeGhosts).toHaveLength(0);
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("preserves dismissed request locks past 128 sessions in the same authorization scope", () => {
    vi.useFakeTimers();
    const store = createTerminalGoneStore();
    try {
      const scope = terminalGoneAuthScope("http://127.0.0.1:1430", {
        status: "approved",
        bootId: "boot-1",
        device: { id: "dev-1" },
      });
      const makeItem = (requestId: number): InteractionDockItem => ({
        kind: "approval",
        key: `approval:${requestId}`,
        model: model({
          requestId,
          turnId: "t",
          method: "item/commandExecution/requestApproval",
          command: `pnpm test --shard ${requestId}`,
          availableDecisions: ["accept", "decline"],
          supported: true,
        }),
        enabled: true,
      });

      store.markGone(scope, "session-0", makeItem(0), "handled-elsewhere", 0, 5000);
      vi.advanceTimersByTime(5000);
      expect(store.hasActiveGone(scope, "session-0")).toBe(false);
      expect(store.isGone(scope, "session-0", "approval:0")).toBe(true);

      for (let i = 1; i <= 130; i += 1) {
        store.markGone(scope, `session-${i}`, makeItem(i), "expired", 0, 5000);
      }
      vi.advanceTimersByTime(5000);

      // Session 0's dismissed lock MUST remain intact so stale snapshots can never re-enable it.
      expect(store.isGone(scope, "session-0", "approval:0")).toBe(true);
      expect(store.snapshot(scope, "session-0").dismissedKeys.has("approval:0")).toBe(true);
      expect(store.snapshot(scope, "session-0").activeGhosts).toHaveLength(0);
      expect(store.isGone(scope, "session-130", "approval:130")).toBe(true);
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("never self-evicts a 129th newly created bucket when 128 earlier badges are simultaneously active", () => {
    vi.useFakeTimers();
    const store = createTerminalGoneStore();
    try {
      const scope = terminalGoneAuthScope("http://127.0.0.1:1430", {
        status: "approved",
        bootId: "boot-1",
        device: { id: "dev-1" },
      });
      const makeItem = (requestId: number): InteractionDockItem => ({
        kind: "approval",
        key: `approval:${requestId}`,
        model: model({
          requestId,
          turnId: "t",
          method: "item/commandExecution/requestApproval",
          command: `pnpm test --active ${requestId}`,
          availableDecisions: ["accept", "decline"],
          supported: true,
        }),
        enabled: true,
      });

      for (let i = 1; i <= 128; i += 1) {
        store.markGone(scope, `active-${i}`, makeItem(1000 + i), "handled-elsewhere", 0, 5000);
      }
      store.markGone(scope, "active-129", makeItem(1129), "handled-elsewhere", 0, 5000);

      expect(store.isGone(scope, "active-129", "approval:1129")).toBe(true);
      expect(store.hasActiveGone(scope, "active-129")).toBe(true);
      expect(store.snapshot(scope, "active-129").activeGhosts).toHaveLength(1);
      expect(store.hasActiveGone(scope, "active-1")).toBe(true);

      // After 5s all badges close independently while every request lock stays blocked.
      vi.advanceTimersByTime(5000);
      expect(store.hasActiveGone(scope, "active-129")).toBe(false);
      expect(store.snapshot(scope, "active-129").activeGhosts).toHaveLength(0);
      expect(store.isGone(scope, "active-129", "approval:1129")).toBe(true);
      expect(store.snapshot(scope, "active-129").dismissedKeys.has("approval:1129")).toBe(true);
      expect(store.isGone(scope, "active-1", "approval:1001")).toBe(true);
      expect(store.snapshot(scope, "active-1").dismissedKeys.has("approval:1001")).toBe(true);
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("prunes only idle retired authorization scopes once past the scope limit while preserving active scopes and live badges", () => {
    vi.useFakeTimers();
    const store = createTerminalGoneStore();
    try {
      const scopeFor = (boot: number) =>
        terminalGoneAuthScope("http://127.0.0.1:1430", {
          status: "approved",
          bootId: `boot-${boot}`,
          device: { id: "dev-1" },
        });
      const makeItem = (requestId: number): InteractionDockItem => ({
        kind: "approval",
        key: `approval:${requestId}`,
        model: model({
          requestId,
          turnId: "t",
          method: "item/commandExecution/requestApproval",
          command: `pnpm test --boot ${requestId}`,
          availableDecisions: ["accept", "decline"],
          supported: true,
        }),
        enabled: true,
      });

      // Boot 0 has an expired record; Boot 1 keeps an active 5s badge while Boots 2..18 arrive.
      store.markGone(scopeFor(0), "session-1", makeItem(0), "expired", 0, 5000);
      vi.advanceTimersByTime(5000);
      store.markGone(scopeFor(1), "session-1", makeItem(1), "handled-elsewhere", 0, 5000);

      for (let boot = 2; boot <= 18; boot += 1) {
        store.markGone(scopeFor(boot), "session-1", makeItem(boot), "expired", 0, 100);
        vi.advanceTimersByTime(100);
      }

      // Retired idle Boot 0 was pruned; Boot 1 (still active 5s badge) and latest Boot 18 remain.
      expect(store.isGone(scopeFor(0), "session-1", "approval:0")).toBe(false);
      expect(store.hasActiveGone(scopeFor(1), "session-1")).toBe(true);
      expect(store.isGone(scopeFor(1), "session-1", "approval:1")).toBe(true);
      expect(store.isGone(scopeFor(18), "session-1", "approval:18")).toBe(true);
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });
});
