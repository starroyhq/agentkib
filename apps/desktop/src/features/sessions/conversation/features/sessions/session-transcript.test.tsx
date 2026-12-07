// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";
import {
  createConversationStore,
  mergeOrderedPersistedHistory,
  type SessionStreamEvent,
} from "@agentkib/conversation-state";
import { CodexFollowerStream } from "../../../../../../../../packages/backend/src/agents/codex/codex-follower-stream";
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
      const toggle = screen.getByRole("button", { name: "shell" });
      expect(toggle).toHaveAttribute("data-process-state", "running");
      fireEvent.click(toggle);
      const row = view.container.querySelector('[data-event-id="active-tool"]');
      expect(screen.getByRole("button", { name: new RegExp(`shell.*${running}`) })).toBeVisible();
      view.rerender(
        <SessionTranscript
          {...props}
          events={[{ ...tool, tool_status: "completed" }]}
          locale={locale}
        />,
      );
      expect(screen.getByRole("button", { name: "Process" })).toBe(toggle);
      expect(toggle).toHaveAttribute("data-process-state", "ended");
      expect(screen.getByRole("button", { name: new RegExp(`shell.*${completed}`) })).toBeVisible();
      expect(view.container.querySelector('[data-event-id="active-tool"]')).toBe(row);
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
    const view = render(
      <SessionTranscript {...props} events={history} liveTurnId={active} activeTurnId={active} />,
    );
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
      name: "Edit src/active.ts",
    });
    expect(activeToolToggle).toHaveAttribute("data-process-state", "running");
    fireEvent.click(activeToolToggle);
    expect(
      screen.getByRole("button", { name: /Show details: Edit src\/active\.ts/ }),
    ).toBeVisible();
    expect(view.container.querySelectorAll("[data-turn-file-changes]")).toHaveLength(1);
  });

  it("shows only the current running step title without tool count or list, holds the last step between calls, and switches to duration only after turn end", () => {
    const turnId = "live-turn";
    const readTool: ConversationEvent = {
      ...event("read-step", "tool-summary", turnId),
      tool_name: "Read",
      tool_status: "completed",
      tool: { kind: "read", title: "src/app.ts" },
    };
    const runToolRunning: ConversationEvent = {
      ...event("run-step", "tool-summary", turnId),
      tool_name: "Bash",
      tool_status: "running",
      tool: {
        kind: "execute",
        title: "pnpm test",
        content: [{ type: "terminal", command: "pnpm test", output: "running..." }],
      },
    };
    const runToolDone: ConversationEvent = {
      ...runToolRunning,
      tool_status: "completed",
    };

    const view = render(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId={turnId}
        events={[event("u", "user-message", turnId), readTool, runToolRunning]}
      />,
    );

    // While running: shows ONLY the active step title, without "执行过程", tool count, or earlier tools.
    const toggle = screen.getByRole("button", { name: "运行 pnpm test" });
    expect(toggle).toHaveAttribute("data-process-state", "running");
    expect(toggle).toHaveTextContent("运行pnpm test");
    expect(toggle).not.toHaveTextContent("执行过程");
    expect(toggle).not.toHaveTextContent("次工具调用");
    expect(toggle).not.toHaveTextContent("src/app.ts");

    // Between tool calls while the turn is still active: keeps showing the latest step title (no flicker).
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId={turnId}
        events={[event("u", "user-message", turnId), readTool, runToolDone]}
      />,
    );
    expect(screen.getByRole("button", { name: "运行 pnpm test" })).toBe(toggle);
    expect(toggle).toHaveAttribute("data-process-state", "running");

    // Clicking expands the full tool list (both Read and Run).
    fireEvent.click(toggle);
    expect(screen.getByText("src/app.ts")).toBeVisible();
    expect(screen.getByRole("button", { name: "展开详情：运行 pnpm test" })).toBeVisible();

    // After turn finishes with duration_ms: shows ONLY "用时 12 秒", without tool list, while preserving expansion.
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        events={[
          event("u", "user-message", turnId),
          readTool,
          runToolDone,
          {
            ...event("reply", "agent-message", turnId),
            content: "完成。",
            message_phase: "final_answer",
            turn_meta: { outcome: "completed", duration_ms: 12_000 },
          },
        ]}
      />,
    );
    expect(screen.getByRole("button", { name: "用时 12 秒" })).toBe(toggle);
    expect(toggle).toHaveAttribute("data-process-state", "ended");
    expect(toggle).toHaveTextContent("用时 12 秒");
    expect(toggle).not.toHaveTextContent("pnpm test");
    expect(toggle).not.toHaveTextContent("Read");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("detects a running tool step by tool_status even when activeTurnId is absent, and falls back cleanly on ended turns without duration_ms", () => {
    const runningTool: ConversationEvent = {
      ...event("search-step", "tool-summary", "t-no-active-id"),
      tool_name: "Grep",
      tool_status: "in-progress",
      tool: { kind: "search", title: "SessionTranscript" },
    };
    const endedTool: ConversationEvent = {
      ...runningTool,
      tool_status: "completed",
    };

    const view = render(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        events={[event("u", "user-message", "t-no-active-id"), runningTool]}
      />,
    );
    expect(screen.getByRole("button", { name: "搜索 SessionTranscript" })).toHaveAttribute(
      "data-process-state",
      "running",
    );

    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        events={[
          event("u", "user-message", "t-no-active-id"),
          endedTool,
          {
            ...event("a", "agent-message", "t-no-active-id"),
            content: "找到了。",
          },
        ]}
      />,
    );
    const endedToggle = screen.getByRole("button", { name: "执行过程" });
    expect(endedToggle).toHaveAttribute("data-process-state", "ended");
    expect(endedToggle).not.toHaveTextContent("SessionTranscript");
    expect(endedToggle).not.toHaveTextContent("次工具调用");
  });

  it("prefers a still-running tool over a later completed parallel tool in the same running segment", () => {
    const turnId = "parallel-turn";
    const stillRunning: ConversationEvent = {
      ...event("slow-bash", "tool-summary", turnId),
      tool_name: "Bash",
      tool_status: "running",
      tool: { kind: "execute", title: "pnpm build" },
    };
    const finishedLater: ConversationEvent = {
      ...event("fast-read", "tool-summary", turnId),
      tool_name: "Read",
      tool_status: "completed",
      tool: { kind: "read", title: "README.md" },
    };

    render(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId={turnId}
        events={[event("u", "user-message", turnId), stillRunning, finishedLater]}
      />,
    );

    const toggle = screen.getByRole("button", { name: "运行 pnpm build" });
    expect(toggle).toHaveAttribute("data-process-state", "running");
    expect(toggle).not.toHaveTextContent("README.md");
  });

  it("does not keep stale in-progress tools shown as running once a turn has answered or a later turn exists", () => {
    const staleTool: ConversationEvent = {
      ...event("stale-bash", "tool-summary", "old-turn"),
      tool_name: "Bash",
      tool_status: "in-progress",
      tool: { kind: "execute", title: "npm run dev" },
    };

    // Case 1: Agent omits turn_meta, tool stayed in-progress, assistant answered, and a newer turn followed.
    const view = render(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        events={[
          event("u1", "user-message", "old-turn"),
          staleTool,
          { ...event("a1", "agent-message", "old-turn"), content: "第一轮已完成。" },
          event("u2", "user-message", "new-turn"),
          { ...event("a2", "agent-message", "new-turn"), content: "第二轮已完成。" },
        ]}
      />,
    );
    const oldToggle = screen.getByRole("button", { name: "执行过程" });
    expect(oldToggle).toHaveAttribute("data-process-state", "ended");
    expect(oldToggle).not.toHaveTextContent("npm run dev");

    // Case 2: Single turn without turn_meta or a newer turn, but assistant already gave a final answer.
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        events={[
          event("u1", "user-message", "old-turn"),
          staleTool,
          { ...event("a1", "agent-message", "old-turn"), content: "已处理完毕。" },
        ]}
      />,
    );
    const answeredToggle = screen.getByRole("button", { name: "执行过程" });
    expect(answeredToggle).toHaveAttribute("data-process-state", "ended");
    expect(answeredToggle).not.toHaveTextContent("npm run dev");

    // Case 3: Older turn had no answer at all, tool stayed in-progress, and a newer turn is now active.
    const newerRunningTool: ConversationEvent = {
      ...event("new-read", "tool-summary", "new-turn"),
      tool_name: "Read",
      tool_status: "running",
      tool: { kind: "read", title: "src/index.ts" },
    };
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId="new-turn"
        events={[
          event("u1", "user-message", "old-turn"),
          staleTool,
          event("u2", "user-message", "new-turn"),
          newerRunningTool,
        ]}
      />,
    );
    const toggles = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("[data-process-state]"),
    );
    expect(toggles).toHaveLength(2);
    expect(toggles[0]).toHaveAttribute("data-process-state", "ended");
    expect(toggles[0]).toHaveTextContent("执行过程");
    expect(toggles[0]).not.toHaveTextContent("npm run dev");
    expect(toggles[1]).toHaveAttribute("data-process-state", "running");
    expect(toggles[1]).toHaveAccessibleName("读取 src/index.ts");

    // Case 4 (K2): Without activeTurnId, an older turn with an in-progress tool and no reply ends once a newer turn appears.
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        events={[
          event("u1", "user-message", "old-turn"),
          staleTool,
          event("u2", "user-message", "new-turn"),
          { ...event("a2", "agent-message", "new-turn"), content: "新轮次回复。" },
        ]}
      />,
    );
    const k2Toggle = screen.getByRole("button", { name: "执行过程" });
    expect(k2Toggle).toHaveAttribute("data-process-state", "ended");
    expect(k2Toggle).not.toHaveTextContent("npm run dev");
  });

  it("keeps the latest active tool running when activeTurnId does not match any assistant turn_id (empty or native prompt UUID)", () => {
    const staleOldTool: ConversationEvent = {
      ...event("old-bash", "tool-summary", "older-native-uuid"),
      tool_name: "Bash",
      tool_status: "in-progress",
      tool: { kind: "execute", title: "old command" },
    };
    const emptyTurnIdTool: ConversationEvent = {
      ...event("untagged-grep", "tool-summary"),
      turn_id: undefined,
      tool_name: "Grep",
      tool_status: "in-progress",
      tool: { kind: "search", title: "claude-bridge" },
    };
    const nativeUuidTool: ConversationEvent = {
      ...event("native-read", "tool-summary", "native-prompt-uuid"),
      tool_name: "Read",
      tool_status: "running",
      tool: { kind: "read", title: "src/session-event-parser.ts" },
    };

    // P1: activeTurnId reported by host, latest tool row has empty turn_id.
    const view = render(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId="plugin-turn-1"
        events={[
          event("u-old", "user-message", "older-native-uuid"),
          staleOldTool,
          event("u-now", "user-message", "plugin-turn-1"),
          emptyTurnIdTool,
        ]}
      />,
    );
    let toggles = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("[data-process-state]"),
    );
    expect(toggles).toHaveLength(2);
    expect(toggles[0]).toHaveAttribute("data-process-state", "ended");
    expect(toggles[1]).toHaveAttribute("data-process-state", "running");
    expect(toggles[1]).toHaveAccessibleName("搜索 claude-bridge");

    // P2: activeTurnId reported by host, latest native tool row carries a mismatched native prompt UUID.
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId="plugin-turn-2"
        events={[
          event("u-old", "user-message", "older-native-uuid"),
          staleOldTool,
          event("u-native", "user-message", "native-prompt-uuid"),
          nativeUuidTool,
        ]}
      />,
    );
    toggles = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("[data-process-state]"),
    );
    expect(toggles).toHaveLength(2);
    expect(toggles[0]).toHaveAttribute("data-process-state", "ended");
    expect(toggles[1]).toHaveAttribute("data-process-state", "running");
    expect(toggles[1]).toHaveAccessibleName("读取 src/session-event-parser.ts");
  });

  it("keeps the trailing active tool running when a partial native page splits bridged tools A and B of the same Claude terminal turn into two assistant messages", () => {
    const staleOldTool: ConversationEvent = {
      ...event("older-bash", "tool-summary", "older-turn"),
      tool_name: "Bash",
      tool_status: "in-progress",
      tool: { kind: "execute", title: "old command" },
    };
    const bridgedToolA: ConversationEvent = {
      ...event("toolu_A", "tool-summary", "plugin-turn-1"),
      ephemeral: true,
      tool_name: "Read",
      tool_status: "completed",
      tool: { kind: "read", title: "src/a.ts" },
    };
    const bridgedToolB: ConversationEvent = {
      ...event("toolu_B", "tool-summary", "plugin-turn-1"),
      ephemeral: true,
      tool_name: "Bash",
      tool_status: "running",
      tool: { kind: "execute", title: "pnpm test" },
    };
    const nativeToolB: ConversationEvent = {
      ...event("toolu_B", "tool-summary", "native-prompt-uuid"),
      tool_name: "Bash",
      tool_status: "in-progress",
      tool: { kind: "execute", title: "pnpm test" },
    };

    // Real mergeOrderedPersistedHistory replaces only tool B with the native page row while keeping
    // bridged tool A under plugin-turn-1, splitting the same turn into two assistant messages.
    const merged = mergeOrderedPersistedHistory(
      [
        event("u-old", "user-message", "older-turn"),
        staleOldTool,
        event("u-now", "user-message", "plugin-turn-1"),
        bridgedToolA,
        bridgedToolB,
      ],
      [nativeToolB],
      "latest",
    );
    expect(merged.map((item) => [item.id, item.turn_id])).toEqual([
      ["u-old", "older-turn"],
      ["older-bash", "older-turn"],
      ["u-now", "plugin-turn-1"],
      ["toolu_A", "plugin-turn-1"],
      ["toolu_B", "native-prompt-uuid"],
    ]);

    // Before native prompt UUID is verified (transcriptTurnId is null): activeTurnId matches tool A,
    // and trailing tool B (still in-progress under native-prompt-uuid) must ALSO stay running.
    const view = render(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId="plugin-turn-1"
        liveTurnId="plugin-turn-1"
        events={merged}
      />,
    );
    let toggles = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("[data-process-state]"),
    );
    expect(toggles).toHaveLength(3);
    expect(toggles[0]).toHaveAttribute("data-process-state", "ended");
    expect(toggles[0]).toHaveTextContent("执行过程");
    expect(toggles[1]).toHaveAttribute("data-process-state", "running");
    expect(toggles[1]).toHaveAccessibleName("读取 src/a.ts");
    expect(toggles[2]).toHaveAttribute("data-process-state", "running");
    expect(toggles[2]).toHaveAccessibleName("运行 pnpm test");

    // After transcriptTurnId is verified: both tool A and tool B remain running and older turn stays ended.
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId="plugin-turn-1"
        liveTurnId="native-prompt-uuid"
        events={merged}
      />,
    );
    toggles = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("[data-process-state]"),
    );
    expect(toggles).toHaveLength(3);
    expect(toggles[0]).toHaveAttribute("data-process-state", "ended");
    expect(toggles[1]).toHaveAttribute("data-process-state", "running");
    expect(toggles[2]).toHaveAttribute("data-process-state", "running");
  });

  it("handles split process segments in the same message differently depending on whether activeTurnId matches (K4 and K6)", () => {
    const turnId = "split-turn";
    const firstRunningTool: ConversationEvent = {
      ...event("first-running", "tool-summary", turnId),
      tool_name: "Bash",
      tool_status: "in-progress",
      tool: { kind: "execute", title: "pnpm lint" },
    };
    const updateSummary: ConversationEvent = {
      ...event("summary-between", "agent-message", turnId),
      content: "正在继续检查。",
      message_phase: "commentary",
      claude_update_summary: true,
    };
    const secondRunningTool: ConversationEvent = {
      ...event("second-running", "tool-summary", turnId),
      tool_name: "Read",
      tool_status: "running",
      tool: { kind: "read", title: "packages/session-ui/src/session-transcript.tsx" },
    };
    const secondDoneTool: ConversationEvent = {
      ...secondRunningTool,
      tool_status: "completed",
    };

    // K4: Without activeTurnId, only the last process segment in the latest message stays running.
    const view = render(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        events={[
          event("u-split", "user-message", turnId),
          firstRunningTool,
          updateSummary,
          secondRunningTool,
        ]}
      />,
    );
    let toggles = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("[data-process-state]"),
    );
    expect(toggles).toHaveLength(2);
    expect(toggles[0]).toHaveAttribute("data-process-state", "ended");
    expect(toggles[0]).toHaveTextContent("执行过程");
    expect(toggles[1]).toHaveAttribute("data-process-state", "running");
    expect(toggles[1]).toHaveAccessibleName("读取 packages/session-ui/src/session-transcript.tsx");

    // K6: When activeTurnId matches this turn, an earlier process segment with an active tool stays running alongside the latest segment.
    view.rerender(
      <SessionTranscript
        {...props}
        locale="zh-CN"
        labels={{ ...props.labels, process: "执行过程", tools: "次工具调用" }}
        activeTurnId={turnId}
        events={[
          event("u-split", "user-message", turnId),
          firstRunningTool,
          updateSummary,
          secondDoneTool,
        ]}
      />,
    );
    toggles = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("[data-process-state]"),
    );
    expect(toggles).toHaveLength(2);
    expect(toggles[0]).toHaveAttribute("data-process-state", "running");
    expect(toggles[0]).toHaveAccessibleName("运行 pnpm lint");
    expect(toggles[1]).toHaveAttribute("data-process-state", "running");
    expect(toggles[1]).toHaveAccessibleName("读取 packages/session-ui/src/session-transcript.tsx");
  });

  it.each([
    ["zh-CN", "显示更多", "收起"],
    ["zh-Hant", "顯示更多", "收合"],
    ["en-US", "Show more", "Collapse"],
    ["ja-JP", "もっと見る", "折りたたむ"],
  ] as const)(
    "collapses user messages over 10 rendered lines (not newline count) in %s, toggles %s / %s, and keeps assistant messages uncollapsed",
    async (locale, showMore, collapseLabel) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      const originalGetComputedStyle = window.getComputedStyle;
      vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
        const style = originalGetComputedStyle(element);
        if (element instanceof HTMLElement && element.hasAttribute("data-message-body")) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === "lineHeight") return "24px";
              if (prop === "fontSize") return "14px";
              const value = Reflect.get(target, prop);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return style;
      });

      const longSingleLineWithoutNewlines =
        "Single long paragraph without any newline characters that wraps past ten visual lines on screen.";
      const shortWithTwelveNewlines = Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join("\n");
      const longAssistantReply = "Long assistant reply that exceeds ten rendered lines.";

      let userLongHeight = 264; // 11 rendered lines at 24px -> collapses (> 240 + 2)
      const scrollHeightSpy = vi
        .spyOn(HTMLElement.prototype, "scrollHeight", "get")
        .mockImplementation(function (this: HTMLElement) {
          if (!this.hasAttribute("data-message-body")) return 0;
          const text = this.textContent ?? "";
          if (text.includes("Single long paragraph")) return userLongHeight;
          if (text.includes("L12")) return 240; // exactly 10 rendered lines -> stays open despite 12 \n
          if (text.includes("Long assistant reply")) return 360; // assistant -> never collapses
          return 48;
        });

      try {
        const { container } = render(
          <SessionTranscript
            {...props}
            locale={locale}
            events={[
              {
                ...event("u-long", "user-message", "turn-1"),
                content: longSingleLineWithoutNewlines,
              },
              {
                ...event("a-long", "agent-message", "turn-1"),
                content: longAssistantReply,
                message_phase: "final_answer",
                turn_meta: { outcome: "completed" },
              },
              {
                ...event("u-ten", "user-message", "turn-2"),
                content: shortWithTwelveNewlines,
              },
            ]}
          />,
        );

        const longUserBubble = container.querySelector('[data-event-id="u-long"]')!;
        const longBody = longUserBubble.querySelector("[data-message-body]")!;
        expect(longBody).toHaveAttribute("data-user-message-collapsed", "true");
        const toggle = within(longUserBubble as HTMLElement).getByRole("button", {
          name: showMore,
        });
        expect(toggle).toHaveAttribute("aria-expanded", "false");

        // Exactly 10 rendered lines does NOT collapse even with 12 newline-separated entries.
        const tenLineBubble = container.querySelector('[data-event-id="u-ten"]')!;
        expect(tenLineBubble.querySelector("[data-message-body]")).not.toHaveAttribute(
          "data-user-message-collapsed",
        );
        expect(
          within(tenLineBubble as HTMLElement).queryByRole("button", { name: showMore }),
        ).toBeNull();

        // Assistant message over 10 lines never collapses.
        const assistantBubble = container.querySelector('[data-event-id="a-long"]')!;
        expect(assistantBubble.querySelector("[data-message-body]")).not.toHaveAttribute(
          "data-user-message-collapsed",
        );

        // Copy button still copies full text while collapsed.
        const copyButton = within(longUserBubble.closest("article")!).getByRole("button", {
          name: /Copy|复制|複製|コピー/,
        });
        fireEvent.click(copyButton);
        await waitFor(() =>
          expect(writeText).toHaveBeenCalledExactlyOnceWith(longSingleLineWithoutNewlines),
        );

        // Expand -> label switches to collapseLabel.
        fireEvent.click(toggle);
        expect(longBody).toHaveAttribute("data-user-message-collapsed", "false");
        expect(toggle).toHaveTextContent(collapseLabel);
        expect(toggle).toHaveAttribute("aria-expanded", "true");

        // Collapse again.
        fireEvent.click(toggle);
        expect(longBody).toHaveAttribute("data-user-message-collapsed", "true");
        expect(toggle).toHaveTextContent(showMore);
        expect(toggle).toHaveAttribute("aria-expanded", "false");

        // Window widens so rendered height drops to 8 lines -> toggle disappears automatically.
        userLongHeight = 192;
        fireEvent(window, new Event("resize"));
        expect(longBody).not.toHaveAttribute("data-user-message-collapsed");
        expect(
          within(longUserBubble as HTMLElement).queryByRole("button", { name: showMore }),
        ).toBeNull();
      } finally {
        scrollHeightSpy.mockRestore();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );
});
