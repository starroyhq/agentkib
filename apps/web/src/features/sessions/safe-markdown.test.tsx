import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_MARKDOWN_LENGTH,
  MessageBodyErrorBoundary,
  SafeMarkdown,
  SessionPlatformProvider,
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
          <SafeMarkdown text={text} locale="zh-CN" />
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
      "*".repeat(80) + "x" + "*".repeat(80),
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
      "[ls.md](file:///tmp/x%E2%80%A8whoami)",
      "[entity.md](src/x&#10;whoami)",
      "[rel.md](src/x%0Awhoami)",
      "[malformed.md](file:///tmp/%ZZ%0Awhoami)",
    ].join(" ");

    try {
      const { container } = render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SafeMarkdown text={text} locale="zh-CN" />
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

  it("strips control and bidi characters before display and clipboard copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const desktopPlatform = { kind: "desktop" } as unknown as SessionPlatform;

    try {
      expect(sanitizeLocalPathForCopy("/tmp/a\n\r\x1b[201~\x07\u202Eb.md")).toBe("/tmp/a[201~b.md");
      render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SafeMarkdown text="[notes](file:///tmp/a%1B[201~%07%E2%80%AEb.md)" locale="zh-CN" />
        </SessionPlatformProvider>,
      );
      const button = screen.getByRole("button", { name: "复制路径：/tmp/a[201~b.md" });
      fireEvent.click(button);
      await screen.findByRole("button", { name: "已复制路径" });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("/tmp/a[201~b.md");
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("renders local path chips as non-copyable text when allowLocalPathCopy is false even on desktop", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const desktopPlatform = { kind: "desktop" } as unknown as SessionPlatform;

    try {
      const { container } = render(
        <SessionPlatformProvider platform={desktopPlatform}>
          <SafeMarkdown
            text="See [guide](file:///Users/demo/docs/guide.md) and [notes](src/notes.md)"
            locale="zh-CN"
            allowLocalPathCopy={false}
          />
        </SessionPlatformProvider>,
      );
      expect(container.querySelectorAll("button")).toHaveLength(0);
      const chips = container.querySelectorAll("[data-local-path]");
      expect(chips).toHaveLength(2);
      expect(chips[0].tagName).toBe("SPAN");
      expect(chips[1].tagName).toBe("SPAN");
      fireEvent.click(chips[0]);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});
