// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";
import { createConversationStore, type SessionStreamEvent } from "@agentkib/conversation-state";
import { CodexFollowerStream } from "../../../../../../../../packages/backend/src/agents/codex/codex-follower-stream";
import { SessionDetailComposerNotices, SessionTranscript } from "@agentkib/session-ui";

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
  kind: ConversationEvent["kind"] = "tool-summary",
  turnId = "turn",
): ConversationEvent {
  return {
    id,
    kind,
    turn_id: turnId,
    content: id,
    tool_name: id,
    tool_status: "completed",
    attachment_count: 0,
    truncated: false,
  };
}

function fileEdit(id: string, turnId: string, path: string, added: number): ConversationEvent {
  return {
    ...event(id, "tool-summary", turnId),
    tool: {
      kind: "edit",
      title: path,
      content: [{ type: "diff", path, change: "update", added, removed: 0, preview: `+${id}` }],
    },
  };
}

afterEach(cleanup);

describe("production transcript identity", () => {
  it("copies selectable messages across sources and combines only the final reply parts", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const sent = "2026-11-12T02:38:00Z";
    const prompt = {
      ...event("legacy-prompt", "user-message"),
      turn_id: undefined,
      timestamp: sent,
      content: "Copy **this question**",
    };
    const legacyReply = {
      ...event("legacy-reply", "agent-message"),
      turn_id: undefined,
      timestamp: sent,
    };
    const first = {
      ...event("first-part", "agent-message"),
      message_phase: "final_answer" as const,
      content: "First paragraph.",
    };
    const last = {
      ...event("last-part", "agent-message"),
      timestamp: sent,
      message_phase: "final_answer" as const,
      content: "Second paragraph.\n\n```sh\necho ok\n```",
      turn_meta: { outcome: "completed" as const },
    };
    try {
      const { container } = render(
        <SessionTranscript {...props} events={[prompt, legacyReply, event("tool"), first, last]} />,
      );
      const body = container.querySelector('[data-event-id="legacy-prompt"] [data-message-body]');
      expect(body).toHaveClass("select-text");
      const actions = screen.getAllByRole("button", { name: "Copy message" });
      expect(actions).toHaveLength(3);
      expect(actions[0].closest("footer")?.querySelector("time")).toHaveAttribute("datetime", sent);
      const userFooter = actions[0].closest("footer");
      expect(userFooter).toHaveClass("opacity-0", "pointer-coarse:opacity-100");
      expect(userFooter?.querySelector("button, time")?.tagName).toBe("TIME");
      for (const action of actions.slice(1)) {
        const footer = action.closest("footer");
        expect(footer).not.toHaveClass("opacity-0");
        expect(footer?.querySelector("button, time")).toBe(action);
        expect(footer?.querySelector("time")).toHaveClass(
          "opacity-0",
          "group-hover/message:opacity-100",
          "group-focus-within/message:opacity-100",
        );
      }
      fireEvent.click(actions[0]);
      const copyStatus = within(userFooter!).getByRole("status");
      await waitFor(() => expect(copyStatus).toHaveTextContent("Copied"));
      expect(copyStatus).toHaveClass("sr-only");
      expect(actions[0].querySelector("svg")).toHaveClass("text-emerald-600");
      expect(actions[0]).toHaveAttribute("title", "Copy message");
      expect(writeText).toHaveBeenNthCalledWith(1, prompt.content);

      fireEvent.click(actions[2]);
      await waitFor(() =>
        expect(writeText).toHaveBeenNthCalledWith(2, `${first.content}\n\n${last.content}`),
      );
      writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
      fireEvent.click(actions[1]);
      await screen.findByText("Could not copy. Select the text to copy it.");
      expect(writeText).toHaveBeenNthCalledWith(3, legacyReply.content);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
  it("renders followed message deltas before completion without concatenating a turn", () => {
    const store = createConversationStore("followed");
    let seq = 0;
    const envelope = () => ({
      protocolVersion: 2 as const,
      sessionId: "followed",
      subscriptionId: "subscriber",
      runtimeBootId: "boot",
      epoch: "epoch",
      seq: seq++,
      cursor: String(seq),
    });
    store.dispatch({ ...envelope(), type: "snapshot", payload: { live: {}, items: [] } });
    const projection = new CodexFollowerStream();
    const push = (first: string, second?: string) =>
      projection.publish(
        {
          items: [first, ...(second === undefined ? [] : [second])].map((content, index) => ({
            ...event(`reply-${index}`, "agent-message"),
            content,
            ephemeral: true,
            message_phase: index === 0 ? "commentary" : "final_answer",
          })),
        },
        { status: "running", turnId: "turn" },
        (type, payload) => {
          store.dispatch({ ...envelope(), type, payload } as SessionStreamEvent);
        },
      );
    const transcript = () => <SessionTranscript {...props} events={store.getSnapshot().items} />;
    push("First reply");
    const view = render(transcript());
    const first = screen.getByText("First reply");
    push("First reply grows", "Final **answer**");
    view.rerender(transcript());
    expect(screen.getByText("First reply grows")).toBe(first);
    expect(screen.getByText("answer")).toBeVisible();
    expect(screen.getAllByText(/First reply/)).toHaveLength(1);
    expect(store.getSnapshot().live).toMatchObject({ status: "running", streamText: "" });
  });

  it("keeps partial paged commentary expanded without an incomplete label", () => {
    const commentary: ConversationEvent = {
      ...event("commentary", "agent-message"),
      content: "Still working",
      message_phase: "commentary",
    };
    const tool = event("tool");
    const view = render(<SessionTranscript {...props} events={[commentary, tool]} incomplete />);
    expect(screen.getByText("Still working")).toBeVisible();
    expect(screen.queryByText(props.labels.incomplete)).not.toBeInTheDocument();
    const row = view.container.querySelector('[data-event-id="commentary"]');
    view.rerender(
      <SessionTranscript
        {...props}
        events={[event("older", "tool-summary", "earlier-turn"), commentary, tool]}
        incomplete
      />,
    );
    expect(view.container.querySelector('[data-event-id="commentary"]')).toBe(row);
    expect(screen.getByText("Still working")).toBeVisible();
    expect(screen.queryByText(props.labels.incomplete)).not.toBeInTheDocument();
  });

  it.each([
    ["zh-CN", "执行中", "已完成"],
    ["zh-Hant", "執行中", "已完成"],
    ["en-US", "Running", "Completed"],
    ["ja-JP", "実行中", "完了"],
  ])(
    "localizes a native inProgress tool in %s and completes the same row",
    (locale, running, completed) => {
      const tool: ConversationEvent = {
        ...event("active-tool"),
        turn_id: undefined,
        tool_name: "shell",
        tool_status: "inProgress",
      };
      const view = render(<SessionTranscript {...props} events={[tool]} locale={locale} />);
      fireEvent.click(screen.getByRole("button", { name: /Process/ }));
      const row = view.container.querySelector('[data-event-id="active-tool"]');
      expect(screen.getByRole("button", { name: new RegExp(`shell.*${running}`) })).toBeVisible();
      view.rerender(
        <SessionTranscript
          {...props}
          events={[{ ...tool, tool_status: "completed" }]}
          locale={locale}
        />,
      );
      expect(screen.getByRole("button", { name: new RegExp(`shell.*${completed}`) })).toBeVisible();
      expect(view.container.querySelector('[data-event-id="active-tool"]')).toBe(row);
    },
  );

  it("demotes a completed historical process while a newer turn owns the active status", () => {
    const prompt = { ...event("old-prompt", "user-message", "old-turn"), content: "Old prompt" };
    const terminal = {
      ...event("turn-end:old-turn", "agent-message", "old-turn"),
      content: undefined,
      attachment_count: 0,
      turn_meta: { outcome: "completed" as const },
    };

    render(<SessionTranscript {...props} events={[prompt, terminal]} activeTurnId="new-turn" />);

    expect(screen.getByText("Completed")).toHaveClass("sr-only");
  });

  it("keeps the completed read marker semantic while hiding its generic status text", () => {
    const prompt = { ...event("marker-prompt", "user-message", "marker-turn"), content: "Prompt" };
    const terminal = {
      ...event("turn-end:marker-turn", "agent-message", "marker-turn"),
      content: undefined,
      attachment_count: 0,
      turn_meta: { outcome: "completed" as const },
    };

    const view = render(
      <SessionTranscript
        {...props}
        events={[prompt, terminal]}
        resultMarker={{
          id: "terminal",
          eventId: terminal.id,
          turnId: "marker-turn",
          label: "Completed",
          hideLabel: true,
        }}
      />,
    );

    const marker = view.container.querySelector('[data-read-result="terminal"]');
    expect(marker).toHaveClass("sr-only");
    expect(marker).toHaveTextContent("Completed");
  });

  it.each(["idle", "running", "awaiting-approval"] as const)(
    "keeps an accepted queue confirmation accessible but invisible in %s",
    (status) => {
      render(
        <SessionDetailComposerNotices
          live={{ status, approvals: [], questions: [] }}
          notice="accepted"
          noticeSource="queue-add"
          noticeText="Queued"
          interactions={null}
          hasSeparateBanner={false}
        />,
      );

      const confirmation = screen.getByRole("status");
      expect(confirmation).toHaveTextContent("Queued");
      expect(confirmation).toHaveClass("sr-only");
      expect(confirmation).toHaveAttribute("data-status-priority", "background");
    },
  );

  it("keeps an expanded process and existing rows mounted when another item arrives", () => {
    const tool = { ...event("first"), tool_status: undefined };
    const view = render(<SessionTranscript {...props} events={[tool]} />);
    const toggle = screen.getByRole("button", { name: /Process/ });
    fireEvent.click(toggle);
    const firstRow = view.container.querySelector('[data-event-id="first"]');
    expect(firstRow).toBeVisible();
    view.rerender(
      <SessionTranscript
        {...props}
        events={[tool, { ...tool, id: "second", content: "second" }]}
      />,
    );
    expect(screen.getByRole("button", { name: /Process/ })).toBe(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(view.container.querySelector('[data-event-id="first"]')).toBe(firstRow);
    expect(view.container.querySelector('[data-event-id="second"]')).toBeVisible();
  });

  it("keeps Markdown images, raw HTML and unsafe links inert", () => {
    const message = {
      ...event("markdown", "agent-message"),
      content: [
        "<script>window.evil = true</script>",
        '<img src="https://example.test/pixel" onerror="alert(1)">',
        "![tracking](https://example.test/tracking)",
        "[unsafe](javascript:alert(1))",
        "[local](file:///private/document)",
        "[relative](/private/document)",
        "[secure](https://example.test/secure)",
        "[plain](http://example.test/plain)",
      ].join("\n\n"),
    };
    const view = render(<SessionTranscript {...props} events={[message]} />);
    expect(view.container.querySelector("img, script")).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "https://example.test/secure",
      "http://example.test/plain",
    ]);
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noreferrer noopener");
    }
  });

  it("shows text Claude Code wrote itself with its line breaks and placeholders", () => {
    // CLI 2.1.311's reply to a bare /model, run offline against a local API stub; shortened.
    const content =
      "Current model: `Haiku 5.5`\nUsage: /model <name>. Available: sonnet, opus, or a full model ID.";
    const view = render(
      <SessionTranscript
        {...props}
        events={[
          { ...event("output", "agent-message", "turn-1"), content, cli_output: true },
          { ...event("reply", "agent-message", "turn-2"), content },
        ]}
      />,
    );
    const output = view.container.querySelector('[data-event-id="output"]')!;
    expect(output.querySelectorAll("br")).toHaveLength(1);
    expect(output).toHaveTextContent("Usage: /model <name>. Available:");
    expect(output.querySelector("code")).toHaveTextContent("Haiku 5.5");
    // A model's reply is Markdown as before.
    const reply = view.container.querySelector('[data-event-id="reply"]')!;
    expect(reply.querySelectorAll("br")).toHaveLength(0);
    expect(reply).not.toHaveTextContent("<name>");
  });

  it("keeps a text row and its focused link when earlier text is prepended", () => {
    const current = {
      ...event("current", "agent-message"),
      content: "[Current link](https://example.test/current)",
    };
    const view = render(<SessionTranscript {...props} events={[current]} />, {
      wrapper: StrictMode,
    });
    const row = view.container.querySelector('[data-event-id="current"]');
    const link = screen.getByRole("link", { name: "Current link" });
    link.focus();
    view.rerender(
      <SessionTranscript {...props} events={[event("earlier", "agent-message"), current]} />,
    );
    expect(view.container.querySelector('[data-event-id="current"]')).toBe(row);
    expect(screen.getByRole("link", { name: "Current link" })).toBe(link);
    expect(document.activeElement).toBe(link);
  });

  it("keeps expanded processes, focus and rows through same-turn prepends and live appends", () => {
    const first = event("first");
    const second = event("second");
    const earlier = event("earlier");
    const view = render(<SessionTranscript {...props} events={[first, second]} />, {
      wrapper: StrictMode,
    });
    const toggle = screen.getByRole("button", { name: /Process/ });
    fireEvent.click(toggle);
    toggle.focus();
    const row = view.container.querySelector('[data-event-id="first"]');
    const secondRow = view.container.querySelector('[data-event-id="second"]');
    expect(row).toBeVisible();
    expect(secondRow).toBeVisible();

    view.rerender(<SessionTranscript {...props} events={[earlier, first, second]} />);
    expect(screen.getByRole("button", { name: /Process/ })).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(toggle);
    expect(view.container.querySelector('[data-event-id="first"]')).toBe(row);
    expect(view.container.querySelector('[data-event-id="second"]')).toBe(secondRow);
    const earlierRow = view.container.querySelector('[data-event-id="earlier"]');
    expect(earlierRow).toBeVisible();

    view.rerender(
      <SessionTranscript {...props} events={[earlier, first, second, event("later")]} />,
    );
    expect(screen.getByRole("button", { name: /Process/ })).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(toggle);
    expect(view.container.querySelector('[data-event-id="first"]')).toBe(row);
    expect(view.container.querySelector('[data-event-id="second"]')).toBe(secondRow);
    expect(view.container.querySelector('[data-event-id="earlier"]')).toBe(earlierRow);
    expect(view.container.querySelector('[data-event-id="later"]')).toBeVisible();
  });

  it("keeps a failed process manually collapsed when earlier tools load", () => {
    const failed = { ...event("failed"), tool_status: "failed" };
    const view = render(<SessionTranscript {...props} events={[failed]} />);
    const toggle = screen.getByRole("button", { name: /Process/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    view.rerender(<SessionTranscript {...props} events={[event("earlier"), failed]} />);
    expect(screen.getByRole("button", { name: /Process/ })).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelector('[data-event-id="failed"]')).toBeNull();
  });

  it.each(["agent-message", "user-message"] as const)(
    "keeps independent processes across repeated turn IDs and an %s boundary",
    (boundaryKind) => {
      const first = event("first");
      const separator = event("separator", "agent-message");
      const second = event("second");
      const boundary = event("boundary", boundaryKind, "another-turn");
      const repeated = event("repeated");
      const events = [first, separator, second, boundary, repeated];
      const view = render(<SessionTranscript {...props} events={events} />);
      const [firstToggle, secondToggle, repeatedToggle] = screen.getAllByRole("button", {
        name: /Process/,
      });
      fireEvent.click(firstToggle);
      const row = view.container.querySelector('[data-event-id="first"]');
      expect(row).toBeVisible();
      view.rerender(
        <SessionTranscript
          {...props}
          events={[event("older-turn", "tool-summary", "older-turn"), event("earlier"), ...events]}
        />,
      );
      const toggles = screen.getAllByRole("button", { name: /Process/ });
      expect(toggles).toHaveLength(4);
      expect(toggles[1]).toBe(firstToggle);
      expect(toggles[2]).toBe(secondToggle);
      expect(toggles[3]).toBe(repeatedToggle);
      expect(toggles.map((toggle) => toggle.getAttribute("aria-expanded"))).toEqual([
        "false",
        "true",
        "false",
        "false",
      ]);
      expect(view.container.querySelector('[data-event-id="first"]')).toBe(row);
      fireEvent.click(secondToggle);
      expect(toggles.map((toggle) => toggle.getAttribute("aria-expanded"))).toEqual([
        "false",
        "true",
        "true",
        "false",
      ]);
      expect(view.container.querySelector('[data-event-id="second"]')).toBeVisible();
      expect(
        [...view.container.querySelectorAll("[data-event-id]")].map((node) =>
          node.getAttribute("data-event-id"),
        ),
      ).toEqual(["earlier", "first", "separator", "second", "boundary"]);
    },
  );

  it("keeps the assistant process when pagination adds the user at the start of its turn", () => {
    const tool = event("tool");
    const final = { ...event("answer", "agent-message"), message_phase: "final_answer" as const };
    const view = render(<SessionTranscript {...props} events={[tool, final]} />);
    const toggle = screen.getByRole("button", { name: /Process/ });
    fireEvent.click(toggle);
    const row = view.container.querySelector('[data-event-id="tool"]');
    view.rerender(
      <SessionTranscript {...props} events={[event("question", "user-message"), tool, final]} />,
    );
    expect(screen.getByRole("button", { name: /Process/ })).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(view.container.querySelector('[data-event-id="tool"]')).toBe(row);
    expect(
      [...view.container.querySelectorAll("[data-message-role]")].map((node) =>
        node.getAttribute("data-message-role"),
      ),
    ).toEqual(["user", "assistant"]);
    expect(
      [...view.container.querySelectorAll("[data-event-id]")].map((node) =>
        node.getAttribute("data-event-id"),
      ),
    ).toEqual(["question", "tool", "answer"]);
  });

  it("shows typed tool rows inline, hides wrappers with recorded items and summarizes edits", () => {
    const question = event("question", "user-message");
    const wrapper: ConversationEvent = {
      ...event("wrapper"),
      tool_name: "exec",
      tool: { kind: "other", children: 2 },
    };
    const shell: ConversationEvent = {
      ...event("shell"),
      tool_name: "shell",
      tool_status: "failed",
      tool: {
        kind: "execute",
        title: "pnpm test",
        content: [{ type: "terminal", command: "pnpm test", output: "1 failed", exit_code: 1 }],
      },
    };
    const edit: ConversationEvent = {
      ...event("edit"),
      tool_name: "apply_patch",
      tool: {
        kind: "edit",
        title: "src/app.ts",
        content: [
          {
            type: "diff",
            path: "src/app.ts",
            change: "update",
            added: 2,
            removed: 1,
            preview: "+b",
          },
        ],
      },
    };
    const answer: ConversationEvent = {
      ...event("answer", "agent-message"),
      content: "Fixed.",
      message_phase: "final_answer",
      turn_meta: { duration_ms: 127_000, outcome: "completed" },
    };
    const view = render(
      <SessionTranscript {...props} events={[question, wrapper, shell, edit, answer]} />,
    );
    const process = screen.getByRole("button", { name: /^Worked 2m 7s$/ });
    expect(process).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Fixed.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /pnpm test/ })).toBeNull();
    const card = screen.getByRole("heading", { name: /Edited 1 file/ }).closest("section")!;
    expect(card).toBeVisible();
    const answerRow = view.container.querySelector('[data-event-id="answer"]')!;
    const actions = answerRow.parentElement!.querySelector("[data-message-actions]")!;
    expect(answerRow.nextElementSibling).toBe(card);
    expect(card.nextElementSibling).toBe(actions);
    fireEvent.click(process);
    expect(view.container.querySelector('[data-event-id="wrapper"]')).toBeNull();
    const shellToggle = screen.getByRole("button", { name: /pnpm test/ });
    expect(shellToggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(shellToggle.getAttribute("aria-controls")!)).toHaveTextContent(
      "1 failed",
    );
    expect(view.container.querySelectorAll("[data-turn-file-changes]")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: /Edited 1 file/ }).closest("section")).toBe(card);
    fireEvent.click(within(card).getByRole("button", { name: /Show diff: src\/app\.ts/ }));
    expect(screen.getAllByText("+b")[0]).toBeVisible();
  });

  it("expands Bash and MCP tool rows independently with the keyboard", async () => {
    const user = userEvent.setup();
    const bash: ConversationEvent = {
      ...event("bash"),
      content: undefined,
      tool_name: "Bash",
      tool: {
        kind: "execute",
        title: "pnpm typecheck",
        content: [
          {
            type: "terminal",
            command: "pnpm typecheck",
            output: Array.from({ length: 15 }, (_, index) => `check ${index + 1}`).join("\n"),
            truncated: true,
          },
        ],
      },
    };
    const mcp: ConversationEvent = {
      ...event("mcp"),
      content: undefined,
      tool_name: "mcp__agentkib-bridge__worker_send",
      tool: {
        kind: "other",
        title: "agentkib-bridge · worker_send",
        mcp: { server: "agentkib-bridge", tool: "worker_send" },
        content: [
          { type: "text", label: "input", text: '{"worker":"reviewer"}' },
          { type: "text", label: "output", text: "Request accepted" },
        ],
      },
    };
    render(<SessionTranscript {...props} events={[bash, mcp]} />);
    await user.click(screen.getByRole("button", { name: /Process/ }));
    const shell = screen.getByRole("button", { name: /Show details: Run pnpm typecheck/ });
    const worker = screen.getByRole("button", { name: /Show details: MCP worker_send/ });
    expect(worker).toHaveAttribute("title", "agentkib-bridge");
    expect(worker).not.toHaveTextContent("agentkib-bridge");
    expect(shell).toHaveAttribute("aria-expanded", "false");
    shell.focus();
    await user.keyboard("{Enter}");
    const shellDetails = document.getElementById(shell.getAttribute("aria-controls")!)!;
    expect(shell).toHaveAttribute("aria-expanded", "true");
    expect(shell.nextElementSibling).toBe(shellDetails);
    expect(shellDetails).toHaveTextContent("$ pnpm typecheck");
    expect(shellDetails).toHaveTextContent("check 15");
    expect(shellDetails).toHaveTextContent("Preview truncated");
    expect(shellDetails.querySelector("[data-tool-detail-scroll]")).toHaveClass(
      "max-h-[12.5rem]",
      "overflow-auto",
    );
    worker.focus();
    await user.keyboard("[Space]");
    expect(worker).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText('{"worker":"reviewer"}')).toBeVisible();
    expect(screen.getByText("Request accepted")).toBeVisible();
    expect(shellDetails).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    shell.focus();
    await user.keyboard("{Enter}");
    expect(shell).toHaveAttribute("aria-expanded", "false");
    expect(shellDetails).not.toBeInTheDocument();
    expect(worker).toHaveAttribute("aria-expanded", "true");
  });

  it.each([
    ["zh-CN", "未发送 · 已暂停继续", "结果未确认", "未发送 · 状态未确认", "原始参数"],
    ["zh-Hant", "未傳送 · 已暫停繼續", "結果未確認", "未傳送 · 狀態未確認", "原始參數"],
    [
      "en-US",
      "Not sent · Continuation paused",
      "Outcome unconfirmed",
      "Not sent · State unverified",
      "Raw parameters",
    ],
    ["ja-JP", "未送信 · 続行を一時停止中", "結果未確認", "未送信 · 状態未確認", "元のパラメーター"],
  ])(
    "keeps worker dispatch rejection codes behind a second disclosure (%s)",
    (locale, paused, unknown, unverified, rawParameters) => {
      const dispatch = (
        id: string,
        reason: string,
        controlOutcome: "not-dispatched" | "unknown",
        status?: "not-dispatched" | "unknown",
      ): ConversationEvent => ({
        ...event(id),
        tool_name: "worker_send",
        tool_status: "failed",
        tool: {
          kind: "other",
          mcp: { server: "agentkib_workers", tool: "worker_send" },
          content: [
            { type: "text", label: "input", text: '{"text":"fixture task","worker":"worker-1"}' },
            {
              type: "text",
              label: "output",
              text: JSON.stringify({ accepted: false, controlOutcome, reason }),
            },
          ],
        },
        ...(status && {
          worker_dispatch: {
            dispatchId: id,
            direction: "sent",
            source: "worker-send",
            peer: { label: "fixture worker" },
            status,
            reason,
          },
        }),
      });
      const { container } = render(
        <SessionTranscript
          {...props}
          locale={locale}
          events={[
            dispatch("guard", "control-outcome-unconfirmed", "not-dispatched", "not-dispatched"),
            dispatch("receipt", "control-outcome-unconfirmed", "not-dispatched", "unknown"),
            dispatch("preflight", "session-unavailable", "not-dispatched"),
            dispatch("unregistered", "control-outcome-unconfirmed", "not-dispatched"),
          ]}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /Process/ }));
      const pausedReceipts = screen.getAllByText(paused);
      expect(pausedReceipts).toHaveLength(2);
      pausedReceipts.forEach((receipt) => expect(receipt).toBeVisible());
      expect(screen.getByText(unknown)).toBeVisible();
      expect(screen.getByText(unverified)).toBeVisible();
      expect(container).not.toHaveTextContent(
        /control-outcome-unconfirmed|session-unavailable|fixture task/,
      );

      const guard = container.querySelector('[data-event-id="guard"]')!;
      fireEvent.click(within(guard as HTMLElement).getByRole("button", { name: rawParameters }));
      expect(guard).toHaveTextContent("control-outcome-unconfirmed");
      expect(guard).toHaveTextContent("fixture task");
      expect(container).not.toHaveTextContent("session-unavailable");
    },
  );

  it.each([
    ["dsh-tool:call", "worker_send"],
    ["antigravity-update-4-result", "Run mcp_agentkib_workers_worker_send"],
  ])(
    "sanitizes an untyped Worker result from %s before opening execution details",
    (nativeId, toolName) => {
      const dispatch = (
        id: string,
        reason: string,
        controlOutcome: "not-dispatched" | "unknown",
        status?: "not-dispatched" | "unknown",
      ): ConversationEvent => ({
        ...event(id),
        tool_name: toolName,
        tool_status: "failed",
        content: JSON.stringify({ accepted: false, controlOutcome, reason }),
        ...(status && {
          worker_dispatch: {
            dispatchId: id,
            direction: "sent",
            source: "worker-send",
            peer: { label: "fixture worker" },
            status,
            reason,
          },
        }),
      });
      const recorded = dispatch(
        nativeId,
        "control-outcome-unconfirmed",
        "not-dispatched",
        "unknown",
      );
      const preflight = dispatch(
        nativeId.replace(/call|4/, "6"),
        "session-unavailable",
        "not-dispatched",
      );
      const { container } = render(<SessionTranscript {...props} events={[recorded, preflight]} />);
      fireEvent.click(screen.getByRole("button", { name: /Process/ }));
      expect(screen.getByText("Outcome unconfirmed")).toBeVisible();
      expect(screen.getByText("Not sent · State unverified")).toBeVisible();
      expect(container).not.toHaveTextContent(/control-outcome-unconfirmed|session-unavailable/);

      const preflightRow = container.querySelector(`[data-event-id="${preflight.id}"]`)!;
      fireEvent.click(
        within(preflightRow as HTMLElement).getByRole("button", { name: "Raw parameters" }),
      );
      expect(preflightRow).toHaveTextContent("session-unavailable");
      expect(container).not.toHaveTextContent("control-outcome-unconfirmed");
    },
  );

  it("normalizes worker restart refusals and receipt reads before default expansion", () => {
    const restart = {
      ...event("restart"),
      tool_name: "mcp__agentkib_workers__worker_restart",
      tool_status: "failed",
      content: JSON.stringify({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "worker-restart-user-only",
      }),
    };
    const check = {
      ...event("check"),
      tool_name: "mcp__agentkib_workers__worker_read",
      content: JSON.stringify({
        worker: "Fixture",
        receipt: { requestId: "opaque", controlOutcome: "unknown" },
      }),
    };
    const { container } = render(<SessionTranscript {...props} events={[restart, check]} />);
    fireEvent.click(screen.getByRole("button", { name: /Process/ }));
    expect(screen.getByText("Action did not complete · User restart required")).toBeVisible();
    expect(screen.getByText("Outcome unconfirmed")).toBeVisible();
    expect(container).not.toHaveTextContent(/worker-restart-user-only|controlOutcome|opaque/);
  });

  it.each(["worker_list", "worker_read"])(
    "renders %s status reasons as text without changing matching Worker prose",
    (operation) => {
      const status = {
        worker: "Fixture",
        agent: "antigravity",
        status: "unsupported",
        reason: "control-outcome-unconfirmed",
        offline: { durationMs: 10, reason: "session-unavailable" },
        settings: { editable: false, reason: "worker-settings-unavailable" },
        title: "Authored: control-outcome-unconfirmed",
      };
      const output =
        operation === "worker_list"
          ? { paused: false, workers: [{ ...status, session: "sample-worker", lastReport: null }] }
          : {
              ...status,
              replies: [{ turn: null, text: "Authored: session-unavailable" }],
              waitingForUser: [],
            };
      const result = {
        ...event("query-worker-state"),
        tool_name: `mcp__agentkib_workers__${operation}`,
        content: JSON.stringify(output),
      };
      const { container } = render(<SessionTranscript {...props} events={[result]} />);
      fireEvent.click(screen.getByRole("button", { name: /Process/ }));
      fireEvent.click(screen.getByRole("button", { name: new RegExp(operation) }));

      expect(container).toHaveTextContent("Authored: control-outcome-unconfirmed");
      expect(container).not.toHaveTextContent(
        /"reason"\s*:\s*"(?:control-outcome-unconfirmed|session-unavailable|worker-settings-unavailable)"/,
      );
      expect(screen.queryByText(/^(?:Not sent|Action did not complete)/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Raw parameters" })).toBeVisible();
      if (operation === "worker_read")
        expect(container).toHaveTextContent("Authored: session-unavailable");
    },
  );

  it("keeps complete fields in an older clipped Worker list readable without exposing reason codes", () => {
    const reason = "control-outcome-unconfirmed";
    const authored = `Quoted worker reply: ${reason}`;
    const text = JSON.stringify(
      {
        paused: false,
        workers: [
          {
            worker: "Fixture",
            agent: "antigravity",
            session: "sample",
            status: "unsupported",
            reason,
            title: authored,
          },
        ],
      },
      null,
      2,
    ).slice(25);
    const tool = {
      ...event("older-list"),
      tool_name: "mcp__agentkib_workers__worker_list",
      tool: {
        kind: "other" as const,
        content: [{ type: "text" as const, label: "output" as const, text, truncated: true }],
      },
    };
    const { container } = render(<SessionTranscript {...props} events={[tool]} />);
    fireEvent.click(screen.getByRole("button", { name: /Process/ }));
    fireEvent.click(screen.getByRole("button", { name: /worker_list/ }));
    expect(container).toHaveTextContent(authored);
    expect(container).toHaveTextContent("Outcome unconfirmed");
    expect(container).not.toHaveTextContent(/"reason"\s*:\s*"control-outcome-unconfirmed"/);
  });

  it("keeps archived tool receipts behind raw disclosure without replacing archive message text", () => {
    const reply = {
      ...event("archive-search"),
      tool_name: "mcp__agentkib__session_search",
      content: JSON.stringify({
        archive_id: "10000000-0000-4000-8000-000000000000",
        chunk_count: 3,
        hits: [
          {
            chunk_id: "chunk-000003",
            block_id: "block-000003",
            turn_id: "turn-1",
            role: "assistant",
            block_type: "tool-call",
            part: 1,
            parts: 1,
            content: JSON.stringify({
              call_id: "tool-call",
              name: "mcp__agentkib_workers__worker_send",
            }),
          },
          {
            chunk_id: "chunk-000001",
            block_id: "block-000001",
            turn_id: "turn-2",
            role: "tool",
            timestamp: null,
            block_type: "tool-result",
            part: 1,
            parts: 1,
            content: JSON.stringify({
              call_id: "tool-call",
              output: JSON.stringify({
                accepted: false,
                requestId: "20000000-0000-4000-8000-000000000000",
                controlOutcome: "unknown",
                reason: "control-outcome-unconfirmed",
                operation: "send",
              }),
              is_error: true,
            }),
            snippet: "control-outcome-unconfirmed",
          },
          {
            chunk_id: "chunk-000002",
            block_type: "text",
            parts: 1,
            content: "authored: control-outcome-unconfirmed",
          },
        ],
      }),
    };
    const { container } = render(<SessionTranscript {...props} events={[reply]} />);
    fireEvent.click(screen.getByRole("button", { name: /Process/ }));
    fireEvent.click(screen.getByRole("button", { name: /session_search/ }));
    expect(container).toHaveTextContent("Outcome unconfirmed");
    expect(container).toHaveTextContent("authored: control-outcome-unconfirmed");
    expect(container).not.toHaveTextContent("controlOutcome");
    expect(screen.getByRole("button", { name: "Raw parameters" })).toBeVisible();
  });

  it("shows no specific send outcome for contradictory native result representations", () => {
    const refusal = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-unavailable",
    };
    const { container } = render(
      <SessionTranscript
        {...props}
        events={[
          {
            ...event("antigravity-update-1-result"),
            tool_name: "Run mcp_agentkib_workers_worker_send",
            tool_status: "failed",
            content: JSON.stringify({
              rawOutput: refusal,
              contentText: JSON.stringify({ ...refusal, controlOutcome: "unknown" }),
            }),
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Process/ }));
    expect(screen.getByRole("button", { name: "Raw parameters" })).toBeVisible();
    expect(container).not.toHaveTextContent(
      /Outcome unconfirmed|Not sent|session-unavailable|controlOutcome/,
    );
  });

  it("associates each process toggle with its own body across transcript instances", () => {
    const sharedTool = event("shared-tool");
    render(
      <>
        <SessionTranscript {...props} events={[{ ...sharedTool, tool_name: "first-instance" }]} />
        <SessionTranscript {...props} events={[{ ...sharedTool, tool_name: "second-instance" }]} />
      </>,
    );
    const [firstToggle, secondToggle] = screen.getAllByRole("button", { name: /Process/ });
    fireEvent.click(firstToggle);
    fireEvent.click(secondToggle);

    const firstBody = document.getElementById(firstToggle.getAttribute("aria-controls")!);
    const secondBody = document.getElementById(secondToggle.getAttribute("aria-controls")!);
    expect(firstBody).toContainElement(
      screen.getByRole("button", { name: "Show details: first-instance, Completed" }),
    );
    expect(secondBody).toContainElement(
      screen.getByRole("button", { name: "Show details: second-instance, Completed" }),
    );
    expect(firstBody).not.toBe(secondBody);
    fireEvent.click(firstToggle);
    expect(document.getElementById(firstToggle.getAttribute("aria-controls")!)).toBeNull();
    expect(document.getElementById(secondToggle.getAttribute("aria-controls")!)).toBe(secondBody);
  });

  it("keeps the terminal disclosure open while loading an interrupted turn's earlier details", () => {
    const onLoadEarlier = vi.fn(async () => {});
    const marker: ConversationEvent = {
      ...event("codex-turn-end:turn", "agent-message"),
      content: undefined,
      turn_meta: { outcome: "aborted" },
    };
    const options = { ...props, hasEarlier: true, historyDetailTurnId: "turn", onLoadEarlier };
    const view = render(<SessionTranscript {...options} events={[marker]} />);
    const process = screen.getByRole("button", { name: "Interrupted" });
    expect(process).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(process);
    fireEvent.click(screen.getByRole("button", { name: "Load earlier activity for this turn" }));
    expect(onLoadEarlier).toHaveBeenCalledExactlyOnceWith("turn");

    view.rerender(
      <SessionTranscript
        {...options}
        events={[
          { ...event("partial-answer", "agent-message"), message_phase: "final_answer" },
          marker,
        ]}
      />,
    );
    expect(screen.getByRole("button", { name: "Interrupted" })).toBe(process);
    expect(process).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("partial-answer")).toBeVisible();
    fireEvent.click(process);
    expect(screen.queryByText("partial-answer")).toBeNull();
  });

  it("reuses the opened tool process when the elapsed time replaces its running label", () => {
    const commentary: ConversationEvent = {
      ...event("working-commentary", "agent-message"),
      message_phase: "commentary",
    };
    const events = [event("question", "user-message"), event("tool"), commentary];
    const view = render(<SessionTranscript {...props} events={events} />);
    expect(screen.getByText("working-commentary")).toBeVisible();
    const toggle = screen.getByRole("button", { name: /Process/ });
    fireEvent.click(toggle);
    toggle.focus();
    view.rerender(
      <SessionTranscript
        {...props}
        events={[
          ...events,
          {
            ...event("final-answer", "agent-message"),
            message_phase: "final_answer",
            turn_meta: { outcome: "completed", duration_ms: 129_000 },
          },
        ]}
      />,
    );
    expect(screen.getByRole("button", { name: "Worked 2m 9s" })).toBe(toggle);
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("working-commentary")).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.queryByText("working-commentary")).toBeNull();
    expect(screen.getByText("final-answer")).toBeVisible();
  });

  it("keeps file cards separate by turn while filling in earlier records", () => {
    const shared = "src/shared.ts";
    const answer = (id: string, turnId: string): ConversationEvent => ({
      ...event(id, "agent-message", turnId),
      message_phase: "final_answer",
      turn_meta: { outcome: "completed" },
    });
    const history = [
      fileEdit("first-edit", "first-turn", shared, 2),
      answer("first-answer", "first-turn"),
      event("second-question", "user-message", "second-turn"),
      fileEdit("second-edit", "second-turn", shared, 7),
      answer("second-answer", "second-turn"),
    ];
    const view = render(<SessionTranscript {...props} events={history} hasEarlier />);
    const cards = () =>
      Array.from(view.container.querySelectorAll<HTMLElement>("[data-turn-file-changes]"));
    const [first, second] = cards();
    expect(cards()).toHaveLength(2);
    expect(within(first).getByText(/Partial history/)).toBeVisible();
    expect(within(second).queryByText(/Partial history/)).toBeNull();
    expect(within(first).getAllByText("+2")[0]).toBeVisible();
    expect(within(second).getAllByText("+7")[0]).toBeVisible();
    fireEvent.click(within(first).getByRole("button", { name: /Show diff: src\/shared\.ts/ }));
    expect(within(first).getByText("+first-edit")).toBeVisible();

    view.rerender(
      <SessionTranscript
        {...props}
        events={[
          event("first-question", "user-message", "first-turn"),
          fileEdit("earlier-edit", "first-turn", "src/earlier.ts", 1),
          ...history,
        ]}
      />,
    );
    expect(cards()).toEqual([first, second]);
    expect(within(first).queryByText(/Partial history/)).toBeNull();
    expect(within(first).getByText("src/earlier.ts")).toBeVisible();
    expect(within(first).getByText("+first-edit")).toBeVisible();
    expect(within(second).queryByText("src/earlier.ts")).toBeNull();
  });

  it("shows applied edits after an interrupted turn and keeps active or unattributed edits in tool rows", () => {
    const interrupted = "interrupted-turn";
    const active = "active-turn";
    const history: ConversationEvent[] = [
      { ...fileEdit("legacy-edit", "legacy-turn", "src/legacy.ts", 9), turn_id: undefined },
      event("interrupted-question", "user-message", interrupted),
      fileEdit("applied-edit", interrupted, "src/applied.ts", 2),
      { ...fileEdit("declined-edit", interrupted, "src/declined.ts", 8), tool_status: "declined" },
      {
        ...event(`codex-turn-end:${interrupted}`, "agent-message", interrupted),
        content: "",
        turn_meta: { outcome: "aborted" },
      },
      event("active-question", "user-message", active),
      fileEdit("active-edit", active, "src/active.ts", 4),
    ];
    const view = render(<SessionTranscript {...props} events={history} liveTurnId={active} />);
    const cards = view.container.querySelectorAll<HTMLElement>("[data-turn-file-changes]");
    expect(cards).toHaveLength(1);
    expect(within(cards[0]).getByText("src/applied.ts")).toBeVisible();
    expect(within(cards[0]).queryByText("src/declined.ts")).toBeNull();
    const terminal = screen.getByRole("button", { name: /Interrupted/ });
    expect(
      terminal.compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const activeMessage = Array.from(
      view.container.querySelectorAll<HTMLElement>('[data-message-role="assistant"]'),
    ).at(-1)!;
    const activeToolToggle = within(activeMessage).getByRole("button", {
      name: /Process · 1 tools/,
    });
    fireEvent.click(activeToolToggle);
    expect(screen.getByRole("button", { name: /src\/active\.ts/ })).toBeVisible();
    expect(view.container.querySelectorAll("[data-turn-file-changes]")).toHaveLength(1);
  });
});
