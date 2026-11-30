import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArtifactPreview,
  MAX_MARKDOWN_LENGTH,
  MessageBodyErrorBoundary,
  SafeMarkdown,
  SessionPlatformProvider,
  SessionTranscript,
  WorkerReportCard,
  exceedsMarkdownLimits,
  sanitizeLocalPathForCopy,
  type SessionPlatform,
} from "@agentkib/session-ui";

// Replies CLI 2.1.311 wrote for bare commands, run offline against a local API stub. /context is
// shortened to two table rows.
const outputs = {
  model:
    "Current model: `Haiku 5.5`\nUsage: /model <name>. Available: sonnet, opus, haiku, fable, best, sonnet[1m], opus[1m], fable[1m], opusplan, default, or a full model ID.",
  rename: "Could not generate a name: no conversation context yet. Usage: /rename <name>",
  mcp: "No MCP servers are configured. Add one with `claude mcp add`.\nUsage: /mcp [reconnect|enable|disable [<server>|all]]. With no server name, applies to all.",
  usage:
    "Total cost:            $0.0000\nTotal duration (API):  0s\nTotal duration (wall): 0s\nTotal code changes:    0 lines added, 0 lines removed\nUsage:                 0 input, 0 output, 0 cache read, 0 cache write",
  context:
    "## Context Usage\n\n**Model:** claude-haiku-5-5  \n**Tokens:** 3.5k / 1m (0%)\n\n### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|----------|--------|------------|\n| System prompt | 1.3k | 0.1% |\n| Free space | 963.5k | 96.4% |",
};
const rendered = (text: string, literal: boolean) =>
  render(<SafeMarkdown text={text} literal={literal} />).container;

afterEach(cleanup);

describe("conversation code blocks", () => {
  it("highlights fenced code, keeps wrap during streaming, and copies the original text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const source = "  printf '%s\\n' '<script>'  \n  # keep indentation\n";
    const message = "Inline `printf`\n\n```bash\n" + source;

    try {
      const { container, rerender } = render(<SafeMarkdown text={message} locale="zh-Hant" />);
      expect(screen.getByText("Bash")).toBeVisible();
      const body = container.querySelector("pre");
      expect(body).toHaveAttribute("data-wrap", "true");
      expect(body?.querySelector('[data-syntax="string"]')?.textContent).toBe("'%s\\n'");
      expect(body?.querySelector("script")).toBeNull();
      expect(container.querySelector("p > code")?.textContent).toBe("printf");
      const wrap = screen.getByRole("button", { name: "自動換行" });
      expect(wrap).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(wrap);
      expect(wrap).toHaveAttribute("aria-pressed", "false");
      expect(body).toHaveAttribute("data-wrap", "false");

      rerender(<SafeMarkdown text={message + "\n```"} locale="zh-Hant" />);
      expect(screen.getByRole("button", { name: "自動換行" })).toBe(wrap);
      expect(body?.textContent).toBe(source);
      fireEvent.click(screen.getByRole("button", { name: "複製程式碼" }));
      await screen.findByText("已複製");
      expect(writeText).toHaveBeenCalledExactlyOnceWith(source);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("labels untyped blocks and renders unsupported languages as ordinary code", () => {
    const text = "```\n请查看长路径\n```\n\n```example\n<name>\n```";
    const { container } = render(<SafeMarkdown text={text} locale="zh-CN" literal />);
    expect(screen.getByText("纯文本")).toBeVisible();
    expect(screen.getByText("example")).toBeVisible();
    expect(container.querySelectorAll("pre code")).toHaveLength(2);
    expect(container.querySelector("pre .language-example")?.textContent).toBe("<name>");
    expect(container.querySelector("[data-syntax]")).toBeNull();
  });

  it("folds fenced code blocks longer than 30 lines and toggles expansion", () => {
    const lines = Array.from({ length: 35 }, (_, idx) => `const line${idx + 1} = ${idx + 1};`).join(
      "\n",
    );
    const { container } = render(
      <SafeMarkdown text={`\`\`\`ts\n${lines}\n\`\`\``} locale="zh-CN" />,
    );
    expect(container.querySelector('[data-code-collapsed="true"]')).not.toBeNull();
    const toggle = screen.getByRole("button", { name: "展开全部（35 行）" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(container.querySelector('[data-code-collapsed="true"]')).toBeNull();
    expect(screen.getByRole("button", { name: "收起代码" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("renders local and relative Markdown links as monospace chips and copies on desktop without navigating", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const text = [
      "See [notes](src/notes.md#L12) and [guide](file:///Users/demo/docs/guide.md)",
      "and [docs](https://example.test/docs) and [bad](javascript:alert(1)).",
    ].join(" ");

    try {
      const webView = render(<SafeMarkdown text={text} locale="zh-CN" />);
      expect(webView.container.querySelectorAll("a")).toHaveLength(1);
      expect(webView.container.querySelector("a")).toHaveAttribute(
        "href",
        "https://example.test/docs",
      );
      const chips = webView.container.querySelectorAll("[data-local-path]");
      expect(chips).toHaveLength(2);
      expect(chips[0].tagName).toBe("SPAN");
      expect(chips[0]).toHaveAttribute("title", "src/notes.md#L12");
      expect(chips[1]).toHaveAttribute("title", "/Users/demo/docs/guide.md");
      expect(webView.container.querySelector('[data-local-path*="javascript"]')).toBeNull();
      cleanup();

      const desktopPlatform = { kind: "desktop" } as unknown as SessionPlatform;
      render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SafeMarkdown text={text} locale="zh-CN" allowLocalPathCopy />
        </SessionPlatformProvider>,
      );
      const copyButton = screen.getByRole("button", { name: "复制路径：src/notes.md#L12" });
      fireEvent.click(copyButton);
      await screen.findByRole("button", { name: "已复制路径" });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("src/notes.md#L12");
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});

describe("Markdown for text Claude Code wrote itself", () => {
  it("keeps the placeholders of a usage line", () => {
    expect(rendered(outputs.rename, true).textContent).toBe(outputs.rename);
    const mcp = rendered(outputs.mcp, true);
    expect(mcp.querySelector("code")?.textContent).toBe("claude mcp add");
    expect(mcp.textContent).toBe(outputs.mcp.replaceAll("`", ""));
    // As a model's reply the sanitizer drops `<name>`, which is why the output is marked.
    const reply = rendered(outputs.rename, false).textContent;
    expect(reply).toContain("Usage: /rename");
    expect(reply).not.toContain("<name>");
  });

  it("keeps each line on its own line", () => {
    const output = rendered(outputs.usage, true);
    expect(output.querySelectorAll("p")).toHaveLength(1);
    expect(output.querySelectorAll("br")).toHaveLength(4);
    expect(output.textContent).toBe(outputs.usage);
    expect(rendered(outputs.usage, false).querySelectorAll("br")).toHaveLength(0);
  });

  it("still renders code, headings and tables, with one break per line", () => {
    const model = rendered(outputs.model, true);
    expect(model.querySelector("code")?.textContent).toBe("Haiku 5.5");
    expect(model.querySelectorAll("br")).toHaveLength(1);
    expect(model.textContent).toContain("Usage: /model <name>. Available: sonnet,");
    const context = rendered(outputs.context, true);
    expect(context.querySelector("h2")?.textContent).toBe("Context Usage");
    expect(context.querySelector("h3")?.textContent).toBe("Estimated usage by category");
    expect(context.querySelector("[data-markdown-table].aui-table-scroll > table")).not.toBeNull();
    expect(context.querySelectorAll("tbody tr")).toHaveLength(2);
    // The Markdown hard break after the model stays one break.
    const summary = context.querySelector("p")!;
    expect([...summary.querySelectorAll("strong")].map((item) => item.textContent)).toEqual([
      "Model:",
      "Tokens:",
    ]);
    expect(summary.querySelectorAll("br")).toHaveLength(1);
  });

  it("shows HTML as text and never renders it", () => {
    const text = [
      '<img src="https://example.test/pixel" onerror="alert(1)">',
      "<script>window.evil = true</script>",
      "Usage: /goal <condition>",
    ].join("\n");
    const output = rendered(text, true);
    expect(output.querySelector("img, script")).toBeNull();
    expect(output.textContent).toBe(text);
    // The lines form an HTML block, which reads as one paragraph.
    expect(output.querySelectorAll("p")).toHaveLength(1);
    expect(output.querySelectorAll("p > br")).toHaveLength(2);
    // Inside a list or quote too.
    const nested = rendered("> <name>\n\n- <first>\n- second <arg>", true);
    expect(nested.querySelector("blockquote")?.textContent?.trim()).toBe("<name>");
    expect([...nested.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "<first>",
      "second <arg>",
    ]);
  });
});

class PageErrorBoundary extends Component<{ children: ReactNode }, { caught: boolean }> {
  state = { caught: false };
  static getDerivedStateFromError() {
    return { caught: true };
  }
  render() {
    return this.state.caught ? <div data-page-error="true">PAGE_ERROR</div> : this.props.children;
  }
}

function ThrowingChild({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) throw new Error("render boom");
  return <p>Healthy body</p>;
}

describe("SafeMarkdown render guards and message-level error boundary", () => {
  it.each([1_000, 10_000, 100_000])(
    "renders deeply nested blockquotes and lists (n=%i) as plain text without throwing or adding notices",
    (depth) => {
      const payloads = [">".repeat(depth) + " x", "- ".repeat(depth) + "x"];
      for (const payload of payloads) {
        const { container, unmount } = render(
          <PageErrorBoundary>
            <SafeMarkdown text="**Before**" locale="zh-CN" />
            <SafeMarkdown text={payload} locale="zh-CN" />
            <SafeMarkdown text="**After**" locale="zh-CN" />
          </PageErrorBoundary>,
        );
        expect(container.querySelector("[data-page-error]")).toBeNull();
        expect(container.querySelectorAll("strong")).toHaveLength(2);
        const plainBody = container.querySelector("[data-markdown-plain-text]");
        expect(plainBody).not.toBeNull();
        expect(plainBody?.textContent).toBe(payload);
        unmount();
      }
    },
  );

  it("falls back to plain text for oversized inputs and additional deep nesting shapes without false positives", () => {
    const oversized = "a".repeat(MAX_MARKDOWN_LENGTH + 1);
    const oversizedView = render(<SafeMarkdown text={oversized} locale="zh-CN" />);
    expect(oversizedView.container.querySelector("[data-markdown-plain-text]")?.textContent).toBe(
      oversized,
    );
    cleanup();

    const pathological = [
      Array.from({ length: 80 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n"),
      "1. ".repeat(80) + "x",
      "*".repeat(130) + "x" + "*".repeat(130),
      "[".repeat(80) + "x" + "](https://example.test)".repeat(80),
    ];
    for (const payload of pathological) {
      const { container, unmount } = render(<SafeMarkdown text={payload} locale="zh-CN" />);
      expect(container.querySelector("[data-markdown-plain-text]")?.textContent).toBe(payload);
      unmount();
    }

    // Normal Markdown structures must continue rendering as rich Markdown.
    const normal = [
      Array.from({ length: 50 }, (_, i) => `**item_${i}_name**`).join(", "),
      "",
      "***",
      "",
      Array.from({ length: 100 }, (_, i) => `- row ${i}`).join("\n"),
      "",
      "```markdown",
      ">".repeat(200) + " inside fenced code",
      "```",
    ].join("\n");
    const normalView = render(<SafeMarkdown text={normal} locale="zh-CN" />);
    expect(normalView.container.querySelector("[data-markdown-plain-text]")).toBeNull();
    expect(normalView.container.querySelectorAll("strong")).toHaveLength(50);
    expect(normalView.container.querySelectorAll("li")).toHaveLength(100);
    expect(normalView.container.querySelector("pre")).not.toBeNull();
  });

  it("matches parser line endings, container ownership, code spans, indented code, tables, and sibling lists", () => {
    // 1. Spaced horizontal rule (70 spaced hyphens) with heading and bold summary stays rich Markdown.
    const spacedRule = `# Meeting notes\n\n${"- ".repeat(70).trimEnd()}\n\n**Summary**`;
    expect(exceedsMarkdownLimits(spacedRule)).toBe(false);
    const ruleView = render(<SafeMarkdown text={spacedRule} locale="zh-CN" />);
    expect(ruleView.container.querySelector("[data-markdown-plain-text]")).toBeNull();
    expect(ruleView.container.querySelector("h1")?.textContent).toBe("Meeting notes");
    expect(ruleView.container.querySelector("hr")).not.toBeNull();
    expect(ruleView.container.querySelector("strong")?.textContent).toBe("Summary");
    cleanup();

    // 2. Indented code block containing > prompt markers stays rich Markdown.
    const indentedCode = `# Prompt example\n\n    ${">".repeat(70)} prompt\n\n**Summary**`;
    expect(exceedsMarkdownLimits(indentedCode)).toBe(false);
    const codeView = render(<SafeMarkdown text={indentedCode} locale="zh-CN" />);
    expect(codeView.container.querySelector("[data-markdown-plain-text]")).toBeNull();
    expect(codeView.container.querySelector("h1")?.textContent).toBe("Prompt example");
    expect(codeView.container.querySelector("pre code")?.textContent).toContain(">>>");
    expect(codeView.container.querySelector("strong")?.textContent).toBe("Summary");
    cleanup();

    // 3. 65-row GFM keybinding table with unclosed [ inside cells does not accumulate brackets across rows.
    const keyRows = Array.from({ length: 65 }, (_, idx) => `| [ | Row ${idx + 1} |`).join("\n");
    const gfmTable = `| Key | Action |\n| --- | --- |\n${keyRows}`;
    expect(exceedsMarkdownLimits(gfmTable)).toBe(false);
    const tableView = render(<SafeMarkdown text={gfmTable} locale="zh-CN" />);
    expect(tableView.container.querySelector("[data-markdown-plain-text]")).toBeNull();
    expect(tableView.container.querySelectorAll("tbody tr")).toHaveLength(65);
    cleanup();

    // 4. Flat sibling list items and sibling nested items pop before counting.
    const siblingList = "- a\n- b\n- c";
    expect(exceedsMarkdownLimits(siblingList, MAX_MARKDOWN_LENGTH, 1)).toBe(false);
    expect(exceedsMarkdownLimits("- p\n  - a\n  - b", MAX_MARKDOWN_LENGTH, 2)).toBe(false);
    const listView = render(<SafeMarkdown text={siblingList} locale="zh-CN" />);
    expect(listView.container.querySelector("[data-markdown-plain-text]")).toBeNull();
    expect(listView.container.querySelectorAll("li")).toHaveLength(3);
    cleanup();

    // Paired pathological counterexamples must all be caught:
    // - Nested blockquote and sublist inside a list item (depth 3 > maxDepth 2)
    expect(exceedsMarkdownLimits("- a\n  > - b", MAX_MARKDOWN_LENGTH, 2)).toBe(true);
    // - Indented code showing triple backticks does NOT open a fenced code block (depth 3 > maxDepth 2)
    expect(exceedsMarkdownLimits("    ```\n> > > hi", MAX_MARKDOWN_LENGTH, 2)).toBe(true);
    // - Lone CR nested list
    expect(exceedsMarkdownLimits("- a\r  - b", MAX_MARKDOWN_LENGTH, 1)).toBe(true);
    // - Standalone unclosed backtick does not mask following emphasis nesting
    expect(exceedsMarkdownLimits("foo ` **__bar__**", MAX_MARKDOWN_LENGTH, 1)).toBe(true);
    // - Properly closed code span IS skipped
    expect(exceedsMarkdownLimits("foo `**__bar__**` baz", MAX_MARKDOWN_LENGTH, 1)).toBe(false);
    // - Fenced code block inside a blockquote closes when the blockquote ends
    expect(exceedsMarkdownLimits("> ```\n> code\n\n> > > deep", MAX_MARKDOWN_LENGTH, 2)).toBe(true);
    expect(exceedsMarkdownLimits("> ```\n> code\n\n**__nested__**", MAX_MARKDOWN_LENGTH, 1)).toBe(
      true,
    );
    expect(exceedsMarkdownLimits("> ```\n> code\n**__nested__**", MAX_MARKDOWN_LENGTH, 1)).toBe(
      true,
    );
    // - Indented continuation of an open paragraph is NOT an indented code block
    expect(exceedsMarkdownLimits("hello\n    **__nested__**", MAX_MARKDOWN_LENGTH, 1)).toBe(true);

    // Hard workload budget bounds quadratic emphasis/bracket backtracking payloads.
    const backtrackingPayloads = [
      "a*".repeat(10_000),
      "a**a*".repeat(5_000),
      "*a ".repeat(5_000) + "a*".repeat(5_000),
      "[a](".repeat(5_000),
      "`a ".repeat(5_000),
      Array.from({ length: 80 }, (_, idx) => `${"  ".repeat(idx)}- x`).join("\r"),
    ];
    for (const payload of backtrackingPayloads) {
      expect(exceedsMarkdownLimits(payload)).toBe(true);
      const { container, unmount } = render(<SafeMarkdown text={payload} locale="zh-CN" />);
      expect(container.querySelector("[data-markdown-plain-text]")?.textContent).toBe(payload);
      unmount();
    }
  });

  it("isolates a render exception to plain text without explanatory notices and recovers when text changes", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { container, rerender } = render(
        <PageErrorBoundary>
          <p>Sibling message</p>
          <MessageBodyErrorBoundary text="Raw message body">
            <ThrowingChild shouldThrow />
          </MessageBodyErrorBoundary>
        </PageErrorBoundary>,
      );
      expect(container.querySelector("[data-page-error]")).toBeNull();
      expect(screen.getByText("Sibling message")).toBeVisible();
      const plain = container.querySelector("[data-markdown-plain-text]");
      expect(plain).not.toBeNull();
      expect(plain?.textContent).toBe("Raw message body");

      rerender(
        <PageErrorBoundary>
          <p>Sibling message</p>
          <MessageBodyErrorBoundary text="Recovered body">
            <ThrowingChild shouldThrow={false} />
          </MessageBodyErrorBoundary>
        </PageErrorBoundary>,
      );
      expect(container.querySelector("[data-markdown-plain-text]")).toBeNull();
      expect(screen.getByText("Healthy body")).toBeVisible();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("SafeMarkdown local path chip sanitization and remote gating", () => {
  it("rejects file and relative links containing encoded or literal newlines and never copies newlines", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const desktopPlatform = { kind: "desktop" } as unknown as SessionPlatform;
    const text = [
      "[README.md](file:///tmp/x%0Acurl%20evil%20%7C%20sh%0A)",
      "[cr.md](file:///tmp/x%0Dwhoami)",
      "[nel.md](file:///tmp/x%C2%85whoami)",
      "[rel-nel.md](src/x%C2%85whoami)",
      "[ls.md](file:///tmp/x%E2%80%A8whoami)",
      "[ps.md](file:///tmp/x%E2%80%A9whoami)",
      "[entity.md](src/x&#10;whoami)",
      "[rel.md](src/x%0Awhoami)",
      "[vt.md](file:///tmp/x%0Bwhoami)",
      "[ff.md](file:///tmp/x%0Cwhoami)",
      "[blank.md](file://%20%20)",
      "[malformed.md](file:///tmp/%ZZ%0Awhoami)",
      "[malformed-nel.md](file:///tmp/%ZZ%C2%85whoami)",
    ].join(" ");

    try {
      const { container } = render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SafeMarkdown text={text} locale="zh-CN" allowLocalPathCopy />
        </SessionPlatformProvider>,
      );
      expect(container.querySelectorAll("button")).toHaveLength(0);
      expect(container.querySelectorAll("[data-local-path]")).toHaveLength(0);
      fireEvent.click(screen.getByText("README.md"));
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("strips control and bidi characters while preserving trailing spaces on valid POSIX paths and UTF-8 filenames like 久.md", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const desktopPlatform = { kind: "desktop" } as unknown as SessionPlatform;

    try {
      expect(sanitizeLocalPathForCopy("/tmp/a\n\r\x1b[201~\x07\u202Eb.md")).toBe("/tmp/a[201~b.md");
      expect(sanitizeLocalPathForCopy("/tmp/meeting notes ")).toBe("/tmp/meeting notes ");
      render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SafeMarkdown
            text="[notes](file:///tmp/a%1B[201~%07%E2%80%AEb.md) [meeting notes](file:///tmp/meeting%20notes%20) [久.md](久.md) [abs-jiu](/tmp/久.md) [file-jiu](file:///tmp/久.md) [关于.md](关于.md)"
            locale="zh-CN"
            allowLocalPathCopy
          />
        </SessionPlatformProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "复制路径：/tmp/a[201~b.md" }));
      await screen.findByRole("button", { name: "已复制路径" });
      expect(writeText).toHaveBeenCalledWith("/tmp/a[201~b.md");

      const trailingSpaceButton = screen.getByRole("button", {
        name: "复制路径：/tmp/meeting notes",
      });
      expect(trailingSpaceButton).toHaveAttribute("data-local-path", "/tmp/meeting notes ");
      expect(trailingSpaceButton).toHaveAttribute("title", "/tmp/meeting notes ");
      fireEvent.click(trailingSpaceButton);
      expect(writeText).toHaveBeenLastCalledWith("/tmp/meeting notes ");

      // Standard UTF-8 for `久` is `%E4%B9%85` (trailing byte `%85`); must NOT be misclassified as NEL.
      const relJiuButton = screen.getByRole("button", { name: "复制路径：久.md" });
      expect(relJiuButton).toHaveAttribute("data-local-path", "久.md");
      fireEvent.click(relJiuButton);
      expect(writeText).toHaveBeenLastCalledWith("久.md");

      const absJiuButtons = screen.getAllByRole("button", { name: "复制路径：/tmp/久.md" });
      expect(absJiuButtons).toHaveLength(2);
      fireEvent.click(absJiuButtons[0]);
      expect(writeText).toHaveBeenLastCalledWith("/tmp/久.md");
      fireEvent.click(absJiuButtons[1]);
      expect(writeText).toHaveBeenLastCalledWith("/tmp/久.md");

      const guanYuButton = screen.getByRole("button", { name: "复制路径：关于.md" });
      fireEvent.click(guanYuButton);
      expect(writeText).toHaveBeenLastCalledWith("关于.md");
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("defaults local path copy to disabled across SafeMarkdown, SessionTranscript, WorkerReportCard, and ArtifactPreview", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const desktopPlatform = { kind: "desktop" } as unknown as SessionPlatform;

    try {
      const mdView = render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SafeMarkdown
            text="See [guide](file:///Users/demo/docs/guide.md) and [notes](src/notes.md)"
            locale="zh-CN"
          />
        </SessionPlatformProvider>,
      );
      expect(mdView.container.querySelectorAll("button")).toHaveLength(0);
      const chips = mdView.container.querySelectorAll("[data-local-path]");
      expect(chips).toHaveLength(2);
      expect(chips[0].tagName).toBe("SPAN");
      expect(chips[1].tagName).toBe("SPAN");
      fireEvent.click(chips[0]);
      expect(writeText).not.toHaveBeenCalled();
      cleanup();

      const transcriptView = render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SessionTranscript
            events={[
              {
                id: "m1",
                kind: "agent-message",
                content: "Check [notes](docs/notes.md)",
                attachment_count: 0,
                truncated: false,
              },
            ]}
            labels={{
              process: "执行过程",
              tools: "次工具调用",
              failed: "失败",
              attachments: "附件",
              truncated: "已截断",
              unknownTool: "工具",
            }}
            locale="zh-CN"
            earlierLabel="更早"
          />
        </SessionPlatformProvider>,
      );
      expect(
        transcriptView.container.querySelector('[data-local-path="docs/notes.md"]')?.tagName,
      ).toBe("SPAN");
      cleanup();

      const workerView = render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <WorkerReportCard
            entry={{
              key: "rep:0",
              eventId: "e1",
              reportId: "rep",
              part: {
                kind: "turn-ended",
                outcome: "completed",
                workerSessionId: "w1",
                workerName: "Worker",
                agent: "claude-code",
                occurredAt: "2026-09-07T03:04:05Z",
                requiresUser: false,
                reply: "Read [notes](docs/notes.md)",
              },
            }}
            locale="zh-CN"
          />
        </SessionPlatformProvider>,
      );
      expect(workerView.container.querySelector('[data-local-path="docs/notes.md"]')?.tagName).toBe(
        "SPAN",
      );
      cleanup();

      const artifactView = render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <ArtifactPreview
            entry={{
              id: "art-1",
              name: "notes.md",
              kind: "file",
              mime: "text/markdown",
              previewKind: "text",
              size: 32,
              modifiedAt: "2026-09-07T03:04:05Z",
              revision: "rev-1",
            }}
            text="See [notes](docs/notes.md)"
          />
        </SessionPlatformProvider>,
      );
      expect(
        artifactView.container.querySelector('[data-local-path="docs/notes.md"]')?.tagName,
      ).toBe("SPAN");
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});
