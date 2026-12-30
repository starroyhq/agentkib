import { Check, Copy } from "lucide-react";
import { ContextMenu } from "@base-ui/react/context-menu";
import {
  fileReferenceLines,
  fileReferencePath,
  looksLikeFilePath,
  type FileReferenceLines,
} from "@agentkib/conversation-state";
import { createContext, Fragment, useContext, type MouseEvent, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { CodeBlock } from "./code-block";
import { useClipboardFeedback } from "./message-actions";
import {
  CrossSessionReferenceCard,
  ReferencePreviewCard,
  useReferencePreviewContext,
} from "./reference-preview-card";
import {
  annotateReferenceBlockquotes,
  measureReferenceBody,
  parseMessageContentBlocks,
  type ReferencePreviewKind,
} from "./reference-preview-model";
import { useOptionalSessionPlatform } from "./session-platform";
import { TranscriptFileLinks, transcriptWebUrl } from "./transcript-file-links";
import { livePreviewCopy } from "./conversation/sessions/live-preview-copy";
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
  lines,
  children,
}: {
  path: string;
  reference: string;
  lines?: FileReferenceLines;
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
            else if (lines) open(path, lines);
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

function WebLink({ url, children }: { url: URL; children: ReactNode }) {
  const actions = useContext(TranscriptFileLinks);
  const open = actions?.openWeb;
  const locale = useContext(TranscriptLocale);
  const platform = useOptionalSessionPlatform();
  const click = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!event.nativeEvent.isTrusted || event.defaultPrevented) return;
    if (event.button !== 0 && event.button !== 1) return;
    const alternate =
      typeof document !== "undefined" && document.documentElement.dataset.platform === "macos"
        ? event.metaKey
        : event.ctrlKey;
    if (open?.(url, event.button === 1 ? "external" : alternate ? "alternate" : "default"))
      event.preventDefault();
  };
  const anchor = (
    <a href={url.href} target="_blank" rel="noreferrer noopener" onClick={click} onAuxClick={click}>
      {children}
    </a>
  );
  if (platform?.kind !== "desktop" || !open) return anchor;
  const copy = livePreviewCopy(normalizeLocale(locale));
  const nativePopup = platform?.desktop?.popupActionMenu;
  if (nativePopup) {
    return (
      <a
        href={url.href}
        target="_blank"
        rel="noreferrer noopener"
        onClick={click}
        onAuxClick={click}
        onContextMenu={(event) => {
          event.preventDefault();
          const canCopy = Boolean(navigator.clipboard?.writeText);
          void nativePopup({
            x: event.clientX,
            y: event.clientY,
            items: [
              ...(actions?.canPreviewWeb
                ? [{ id: "panel", label: copy.openInPanel, symbol: "sidebar.right" }]
                : []),
              { id: "external", label: copy.external, symbol: "arrow.up.right.square" },
              ...(canCopy ? [{ id: "copy", label: copy.copyAddress, symbol: "doc.on.doc" }] : []),
            ],
          }).then((chosen) => {
            if (chosen === "panel") open(url, "panel");
            else if (chosen === "external") open(url, "external");
            else if (chosen === "copy") {
              void navigator.clipboard.writeText(url.href).catch(() => undefined);
            }
          });
        }}
      >
        {children}
      </a>
    );
  }
  const item = "cursor-default rounded px-2 py-1.5 outline-none data-highlighted:bg-accent";
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger render={anchor} />
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="z-[70]">
          <ContextMenu.Popup className="min-w-44 rounded-md border bg-popover p-1 text-xs shadow-md">
            {actions?.canPreviewWeb && (
              <ContextMenu.Item className={item} onClick={() => open(url, "panel")}>
                {copy.openInPanel}
              </ContextMenu.Item>
            )}
            <ContextMenu.Item className={item} onClick={() => open(url, "external")}>
              {copy.external}
            </ContextMenu.Item>
            {navigator.clipboard?.writeText && (
              <ContextMenu.Item
                className={item}
                onClick={() => void navigator.clipboard.writeText(url.href).catch(() => undefined)}
              >
                {copy.copyAddress}
              </ContextMenu.Item>
            )}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

const MarkdownCode: NonNullable<Components["code"]> = ({ node: _node, children, ...props }) => {
  const inline = useContext(InlineFileLinks);
  if (inline && typeof children === "string" && !children.includes("\n")) {
    const local = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?:[/?#].*)?$/i.test(children);
    const url = transcriptWebUrl(local ? `http://${children}` : children);
    if (url)
      return (
        <WebLink url={url}>
          <code {...props}>{children}</code>
        </WebLink>
      );
  }
  if (
    inline &&
    typeof children === "string" &&
    !children.includes("\n") &&
    looksLikeFilePath(children)
  ) {
    const path = fileReferencePath(children);
    if (path)
      return (
        <LocalPathChip path={path} reference={children} lines={fileReferenceLines(children)}>
          {children}
        </LocalPathChip>
      );
  }
  return <code {...props}>{children}</code>;
};

const MarkdownImage: NonNullable<Components["img"]> = ({ alt, src, node }) => {
  const { open, inlineImage } = useContext(TranscriptFileLinks) ?? {};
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
      open &&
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
          onOpen={() => open(path)}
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

const MarkdownBlockquote: NonNullable<Components["blockquote"]> = ({ node, children }) => {
  const locale = useContext(TranscriptLocale);
  const props = node?.properties ?? {};
  const rawKind = props.dataRefKind;
  const kind: ReferencePreviewKind = rawKind === "quote" ? "quote" : "unattributed";
  const depth = typeof props.dataRefDepth === "number" ? props.dataRefDepth : 1;
  const author = typeof props.dataRefAuthor === "string" ? props.dataRefAuthor : undefined;
  const timestampLabel = typeof props.dataRefTime === "string" ? props.dataRefTime : undefined;
  const bodyText = typeof props.dataRefBodyText === "string" ? props.dataRefBodyText : "";
  const lineCount = typeof props.dataRefLineCount === "number" ? props.dataRefLineCount : undefined;
  const charCount = typeof props.dataRefCharCount === "number" ? props.dataRefCharCount : undefined;
  const hasCodeBlock = props.dataRefHasCode === true;
  const hasNestedQuote = props.dataRefHasNested === true;
  const computed = measureReferenceBody(bodyText, { hasCodeBlock, hasNestedQuote });
  const metrics =
    lineCount !== undefined && charCount !== undefined
      ? { ...computed, lineCount, charCount }
      : computed;

  return (
    <ReferencePreviewCard
      kind={kind}
      depth={depth}
      locale={locale}
      author={author}
      timestampLabel={timestampLabel}
      bodyText={bodyText}
      metrics={metrics}
    >
      {children}
    </ReferencePreviewCard>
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
    const url = href && transcriptWebUrl(href);
    if (url) return <WebLink url={url}>{label}</WebLink>;
    const path = href && fileReferencePath(href);
    if (href && path)
      return (
        <LocalPathChip path={path} reference={href} lines={fileReferenceLines(href)}>
          {label}
        </LocalPathChip>
      );
    return <span>{label}</span>;
  },
};

const referenceMarkdownComponents: Components = {
  ...markdownComponents,
  blockquote: MarkdownBlockquote,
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
const baseRehypePlugins = [
  [rehypeSanitize, sanitizeSchema],
  markInlineImageReferences,
] as unknown as NonNullable<Parameters<typeof Markdown>[0]["rehypePlugins"]>;
const referenceRehypePlugins = [
  [rehypeSanitize, sanitizeSchema],
  markInlineImageReferences,
  annotateReferenceBlockquotes,
] as unknown as NonNullable<Parameters<typeof Markdown>[0]["rehypePlugins"]>;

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
  referencePreview,
}: {
  text: string;
  literal?: boolean;
  locale?: string;
  referencePreview?: boolean;
}) {
  const referenceContext = useReferencePreviewContext();
  const activeReferencePreview =
    !literal && (referencePreview ?? referenceContext?.enabled ?? false);
  const plugins = activeReferencePreview ? referenceRehypePlugins : baseRehypePlugins;
  const components = activeReferencePreview ? referenceMarkdownComponents : markdownComponents;
  const segments = activeReferencePreview ? parseMessageContentBlocks(text) : null;

  return (
    <TranscriptLocale.Provider value={locale}>
      {segments && segments.some((segment) => segment.kind === "cross-session-reference") ? (
        segments.map((segment, index) => (
          <Fragment key={index}>
            {segment.kind === "cross-session-reference" ? (
              <CrossSessionReferenceCard reference={segment.reference} locale={locale} />
            ) : (
              <Markdown
                remarkPlugins={remarkPlugins}
                rehypePlugins={plugins}
                urlTransform={safeUrlTransform}
                components={components}
              >
                {segment.text}
              </Markdown>
            )}
          </Fragment>
        ))
      ) : (
        <Markdown
          remarkPlugins={literal ? literalRemarkPlugins : remarkPlugins}
          rehypePlugins={plugins}
          urlTransform={safeUrlTransform}
          components={components}
        >
          {text}
        </Markdown>
      )}
    </TranscriptLocale.Provider>
  );
}
