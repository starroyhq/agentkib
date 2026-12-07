import { Check, Copy } from "lucide-react";
import { fileReferencePath, looksLikeFilePath } from "@agentkib/conversation-state";
import { createContext, useContext, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { CodeBlock } from "./code-block";
import { useClipboardFeedback } from "./message-actions";
import { useOptionalSessionPlatform } from "./session-platform";
import { TranscriptFileLinks } from "./transcript-file-links";
import { InlineFileImageView, isInlineImageReference } from "./inline-file-image";

const TranscriptLocale = createContext<string | undefined>(undefined);
const InlineFileLinks = createContext(true);

const localPathCopy = {
  "zh-CN": {
    copy: (path: string) => `复制路径：${path}`,
    copied: "已复制路径",
    image: "图片",
  },
  "zh-Hant": {
    copy: (path: string) => `複製路徑：${path}`,
    copied: "已複製路徑",
    image: "圖片",
  },
  "en-US": {
    copy: (path: string) => `Copy path: ${path}`,
    copied: "Path copied",
    image: "Image",
  },
  "ja-JP": {
    copy: (path: string) => `パスをコピー: ${path}`,
    copied: "パスをコピーしました",
    image: "画像",
  },
} as const;

const sanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "file"],
    src: [...(defaultSchema.protocols?.src ?? []), "file"],
  },
};

function normalizeLocale(locale?: string): keyof typeof localPathCopy {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale?.startsWith("zh")) return "zh-CN";
  if (locale?.startsWith("ja")) return "ja-JP";
  return "en-US";
}

function pathToCopy(reference: string): string {
  if (!/^file:\/\//i.test(reference)) return reference;
  const path = reference.slice("file://".length);
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function LocalPathChip({
  path,
  reference,
  children,
}: {
  path: string;
  reference: string;
  children: ReactNode;
}) {
  const locale = useContext(TranscriptLocale);
  const { open, reveal } = useContext(TranscriptFileLinks) ?? {};
  const platform = useOptionalSessionPlatform();
  const { feedback, copyText } = useClipboardFeedback();
  const words = localPathCopy[normalizeLocale(locale)];
  const displayedPath = pathToCopy(reference);
  const copyButton = platform?.kind === "desktop" && (
    <button
      type="button"
      className={open ? "shrink-0 rounded-sm p-0.5 hover:bg-accent" : "aui-local-path"}
      data-local-path={open ? undefined : displayedPath}
      title={open ? words.copy(displayedPath) : displayedPath}
      aria-label={feedback === "copied" ? words.copied : words.copy(displayedPath)}
      onClick={() => void copyText(displayedPath)}
    >
      {!open && <span>{children}</span>}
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
  if (open) {
    return (
      <span className="aui-local-path gap-1" data-local-path={displayedPath}>
        <button
          type="button"
          className="min-w-0 hover:underline"
          title={displayedPath}
          onClick={(event) => {
            if (reveal && (event.metaKey || event.ctrlKey)) reveal(path);
            else open(path);
          }}
        >
          {children}
        </button>
        {copyButton}
      </span>
    );
  }
  return (
    copyButton || (
      <span className="aui-local-path" data-local-path={displayedPath} title={displayedPath}>
        {children}
      </span>
    )
  );
}

const MarkdownCode: NonNullable<Components["code"]> = ({ node: _node, children, ...props }) => {
  const inline = useContext(InlineFileLinks);
  if (
    inline &&
    typeof children === "string" &&
    !children.includes("\n") &&
    looksLikeFilePath(children)
  ) {
    const path = fileReferencePath(children);
    if (path)
      return (
        <LocalPathChip path={path} reference={children}>
          {children}
        </LocalPathChip>
      );
  }
  return <code {...props}>{children}</code>;
};

const MarkdownImage: NonNullable<Components["img"]> = ({ alt, src, node }) => {
  const links = useContext(TranscriptFileLinks);
  const inlineImage = links?.inlineImage;
  const locale = useContext(TranscriptLocale);
  const label = alt || localPathCopy[normalizeLocale(locale)].image;
  const path = src && fileReferencePath(src);
  if (src && path) {
    const chip = (
      <LocalPathChip path={path} reference={src}>
        {label}
      </LocalPathChip>
    );
    if (
      inlineImage &&
      node?.properties.inlineArtifactImage === true &&
      isInlineImageReference(path)
    )
      return (
        <InlineFileImageView
          key={JSON.stringify([inlineImage.scope, path])}
          source={inlineImage}
          path={path}
          alt={label}
          chip={chip}
          onOpen={() => links?.open(path)}
        />
      );
    return chip;
  }
  return (
    <span
      role="img"
      aria-label={label}
      className="inline rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
    >
      {label}
    </span>
  );
};

const MarkdownPre: NonNullable<Components["pre"]> = ({ node, children, ...props }) => {
  const locale = useContext(TranscriptLocale);
  const code = node?.children[0];
  if (
    locale === undefined ||
    node?.children.length !== 1 ||
    code?.type !== "element" ||
    code.tagName !== "code" ||
    !code.children.every((child) => child.type === "text")
  ) {
    return (
      <pre {...props}>
        <InlineFileLinks value={false}>{children}</InlineFileLinks>
      </pre>
    );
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
  code: MarkdownCode,
  img: MarkdownImage,
  a: ({ href, children }) => {
    const label = <InlineFileLinks value={false}>{children}</InlineFileLinks>;
    if (href && /^https?:\/\//i.test(href)) {
      return (
        <a href={href} target="_blank" rel="noreferrer noopener">
          {label}
        </a>
      );
    }
    const path = href && fileReferencePath(href);
    if (href && path)
      return (
        <LocalPathChip path={path} reference={href}>
          {label}
        </LocalPathChip>
      );
    return <span>{label}</span>;
  },
};

/** A Markdown tree node, as far as `remarkLiteral` reads it. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
}
// Nodes whose children are blocks: an HTML block there becomes a paragraph of its text.
const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

/**
 * For text Claude Code wrote itself: HTML shows as written, so a usage line keeps `<name>`
 * rather than losing it to the sanitizer, and each line break stays one. Code, tables and
 * headings still render.
 */
function remarkLiteral() {
  return (tree: MarkdownNode) => keepAsWritten(tree);
}
function keepAsWritten(node: MarkdownNode): void {
  if (!node.children) return;
  node.children = node.children.map((child) => {
    if (child.type !== "html") return child;
    const text = { type: "text", value: child.value ?? "" };
    return FLOW_PARENTS.has(node.type) ? { type: "paragraph", children: [text] } : text;
  });
  for (const child of node.children) keepAsWritten(child);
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

type MarkdownElement = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownElement[];
};

function markInlineImageReferences() {
  return (tree: MarkdownElement) => {
    let count = 0;
    const visit = (node: MarkdownElement) => {
      if (
        node.type === "element" &&
        node.tagName === "img" &&
        typeof node.properties?.src === "string" &&
        isInlineImageReference(node.properties.src)
      ) {
        node.properties.inlineArtifactImage = ++count <= 6;
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

const remarkPlugins = [remarkGfm];
const literalRemarkPlugins = [remarkGfm, remarkLiteral];

function safeUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (fileReferencePath(trimmed)) return trimmed;
  return "";
}

/**
 * Markdown with raw HTML, scripts and remote images removed. `literal` is for text Claude Code
 * wrote itself (`cli_output`), such as a local command's output.
 */
export function SafeMarkdown({
  text,
  literal = false,
  locale,
}: {
  text: string;
  literal?: boolean;
  locale?: string;
}) {
  return (
    <TranscriptLocale.Provider value={locale}>
      <Markdown
        remarkPlugins={literal ? literalRemarkPlugins : remarkPlugins}
        rehypePlugins={[[rehypeSanitize, sanitizeSchema], markInlineImageReferences]}
        urlTransform={safeUrlTransform}
        components={markdownComponents}
      >
        {text}
      </Markdown>
    </TranscriptLocale.Provider>
  );
}
