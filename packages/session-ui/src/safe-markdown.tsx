import { Check, Copy } from "lucide-react";
import { createContext, memo, useContext, useMemo, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { CodeBlock } from "./code-block";
import {
  MAX_MARKDOWN_AST_NODES,
  MAX_MARKDOWN_NESTING_DEPTH,
  exceedsMarkdownLimits,
  extractSafeLocalPath,
  sanitizeLocalPathForCopy,
} from "./markdown-guard";
import { MessageBodyErrorBoundary, PlainTextMessageBody } from "./message-body-error-boundary";
import { useClipboardFeedback } from "./message-actions";
import { useOptionalSessionPlatform } from "./session-platform";

interface SafeMarkdownContextValue {
  locale?: string;
  allowLocalPathCopy: boolean;
}

const SafeMarkdownContext = createContext<SafeMarkdownContextValue>({
  allowLocalPathCopy: false,
});

const localPathCopy = {
  "zh-CN": {
    copy: (path: string) => `复制路径：${path}`,
    copied: "已复制路径",
  },
  "zh-Hant": {
    copy: (path: string) => `複製路徑：${path}`,
    copied: "已複製路徑",
  },
  "en-US": {
    copy: (path: string) => `Copy path: ${path}`,
    copied: "Path copied",
  },
  "ja-JP": {
    copy: (path: string) => `パスをコピー: ${path}`,
    copied: "パスをコピーしました",
  },
} as const;

const sanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "file"],
  },
};

function normalizeLocale(locale?: string): keyof typeof localPathCopy {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale?.startsWith("zh")) return "zh-CN";
  if (locale?.startsWith("ja")) return "ja-JP";
  return "en-US";
}

function LocalPathChip({ path, children }: { path: string; children: ReactNode }) {
  const { locale, allowLocalPathCopy } = useContext(SafeMarkdownContext);
  const platform = useOptionalSessionPlatform();
  const { feedback, copyText } = useClipboardFeedback();
  const words = localPathCopy[normalizeLocale(locale)];

  if (platform?.kind === "desktop" && allowLocalPathCopy) {
    return (
      <button
        type="button"
        className="aui-local-path"
        data-local-path={path}
        title={path}
        aria-label={feedback === "copied" ? words.copied : words.copy(path)}
        onClick={() => {
          const safePath = sanitizeLocalPathForCopy(path);
          if (safePath.trim()) void copyText(safePath);
        }}
      >
        <span>{children}</span>
        {feedback === "copied" ? (
          <Check
            aria-hidden="true"
            className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400"
          />
        ) : (
          <Copy aria-hidden="true" className="size-3 shrink-0 opacity-60" />
        )}
      </button>
    );
  }

  return (
    <span className="aui-local-path" data-local-path={path} title={path}>
      {children}
    </span>
  );
}

const MarkdownPre: NonNullable<Components["pre"]> = ({ node, children, ...props }) => {
  const { locale } = useContext(SafeMarkdownContext);
  const code = node?.children[0];
  if (
    locale === undefined ||
    node?.children.length !== 1 ||
    code?.type !== "element" ||
    code.tagName !== "code" ||
    !code.children.every((child) => child.type === "text")
  ) {
    return <pre {...props}>{children}</pre>;
  }

  const names = code.properties.className;
  const languageClass = Array.isArray(names)
    ? names.find((name): name is string => typeof name === "string" && name.startsWith("language-"))
    : undefined;
  // Markdown adds one final newline to each nonempty block. Preserve the source's own blank lines.
  const source = code.children
    .map((child) => child.value)
    .join("")
    .replace(/\n$/, "");
  return (
    <CodeBlock
      source={source}
      language={languageClass?.slice("language-".length)}
      locale={locale}
    />
  );
};

const markdownComponents: Components = {
  pre: MarkdownPre,
  table: ({ node: _node, children, ...props }) => (
    <div className="aui-table-scroll" data-markdown-table="" tabIndex={0}>
      <table {...props}>{children}</table>
    </div>
  ),
  img: ({ alt }) => (
    <span
      role="img"
      aria-label={alt || "Image omitted"}
      title={alt || "Image omitted"}
      className="inline rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
    >
      {alt || "Image omitted"}
    </span>
  ),
  a: ({ href, children }) => {
    if (href && /^https?:\/\//i.test(href)) {
      return (
        <a href={href} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      );
    }
    const localPath = extractSafeLocalPath(href);
    if (localPath) {
      return <LocalPathChip path={localPath}>{children}</LocalPathChip>;
    }
    return <span>{children}</span>;
  },
};

/** A Markdown tree node, as far as `remarkLiteral` and the AST budget guard read it. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
}
// Nodes whose children are blocks: an HTML block there becomes a paragraph of its text.
const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
const MAX_MARKDOWN_AST_DEPTH = MAX_MARKDOWN_NESTING_DEPTH * 2 + 16;

/**
 * Iterative second-line AST guard before recursive rehype-sanitize / React rendering runs.
 * Aborts cleanly into MessageBodyErrorBoundary's plain-text view if depth or node count spikes.
 */
function remarkAstBudgetGuard() {
  return (tree: MarkdownNode) => {
    const stack: Array<{ node: MarkdownNode; depth: number }> = [{ node: tree, depth: 0 }];
    let visited = 0;
    while (stack.length > 0) {
      const current = stack.pop()!;
      visited += 1;
      if (current.depth > MAX_MARKDOWN_AST_DEPTH || visited > MAX_MARKDOWN_AST_NODES) {
        throw new RangeError("Markdown AST budget exceeded");
      }
      const children = current.node.children;
      if (!children) continue;
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: children[i], depth: current.depth + 1 });
      }
    }
  };
}

/**
 * For text Claude Code wrote itself: HTML shows as written, so a usage line keeps `<name>`
 * rather than losing it to the sanitizer, and each line break stays one. Code, tables and
 * headings still render.
 */
function remarkLiteral() {
  return (tree: MarkdownNode) => keepAsWritten(tree);
}
function keepAsWritten(root: MarkdownNode): void {
  const stack: MarkdownNode[] = [root];
  const order: MarkdownNode[] = [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!node.children) continue;
    node.children = node.children.map((child) => {
      if (child.type !== "html") return child;
      const text = { type: "text", value: child.value ?? "" };
      return FLOW_PARENTS.has(node.type) ? { type: "paragraph", children: [text] } : text;
    });
    order.push(node);
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      stack.push(node.children[i]);
    }
  }
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const node = order[i];
    if (!node.children) continue;
    node.children = node.children.flatMap((child) =>
      child.type === "text" && child.value?.includes("\n")
        ? child.value
            .split("\n")
            .flatMap((line, index) => [
              ...(index ? [{ type: "break" }] : []),
              { type: "text", value: line },
            ])
        : [child],
    );
  }
}

const remarkPlugins = [remarkGfm, remarkAstBudgetGuard];
const literalRemarkPlugins = [remarkGfm, remarkAstBudgetGuard, remarkLiteral];

function safeUrlTransform(url: string): string {
  const leadingTrimmed = url.trimStart();
  if (/^https?:\/\//i.test(leadingTrimmed)) return url.trim();
  if (extractSafeLocalPath(url)) return url;
  return "";
}

export interface SafeMarkdownProps {
  text: string;
  literal?: boolean;
  locale?: string;
  allowLocalPathCopy?: boolean;
}

/**
 * Markdown with raw HTML, scripts and remote images removed. `literal` is for text Claude Code
 * wrote itself (`cli_output`), such as a local command's output.
 */
export const SafeMarkdown = memo(function SafeMarkdown({
  text,
  literal = false,
  locale,
  allowLocalPathCopy = false,
}: SafeMarkdownProps) {
  const contextValue = useMemo(
    () => ({ locale, allowLocalPathCopy }),
    [locale, allowLocalPathCopy],
  );
  if (exceedsMarkdownLimits(text)) {
    return <PlainTextMessageBody text={text} />;
  }
  return (
    <MessageBodyErrorBoundary text={text} resetKey={literal ? "literal" : "markdown"}>
      <SafeMarkdownContext.Provider value={contextValue}>
        <Markdown
          remarkPlugins={literal ? literalRemarkPlugins : remarkPlugins}
          rehypePlugins={[[rehypeSanitize, sanitizeSchema]]}
          urlTransform={safeUrlTransform}
          components={markdownComponents}
        >
          {text}
        </Markdown>
      </SafeMarkdownContext.Provider>
    </MessageBodyErrorBoundary>
  );
});
