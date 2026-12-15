export const QUOTE_MAX_CHARS = 2000;

export type QuoteLayout = "desktop" | "web";
export type QuotePlatform = "macos" | "other";
export type QuoteMessageRole = "user" | "assistant";

export interface QuoteShortcutSpec {
  key: "l";
  primary: true;
  shift: boolean;
  alt: false;
}

export interface TranscriptQuoteSelection {
  text: string;
  role: QuoteMessageRole;
  timestamp?: string;
  inCodeBlock: boolean;
  rect: DOMRect;
}

export interface QuoteToolbarPosition {
  top: number;
  left: number;
  placement: "above" | "below";
}

const quoteCopy = {
  "zh-CN": {
    quote: "引用",
    quoteSelection: "引用选中内容",
    you: "你",
    assistant: "助手",
    truncatedSuffix: "…（已截断）",
  },
  "zh-Hant": {
    quote: "引用",
    quoteSelection: "引用選取內容",
    you: "你",
    assistant: "助手",
    truncatedSuffix: "…（已截斷）",
  },
  "en-US": {
    quote: "Quote",
    quoteSelection: "Quote selection",
    you: "You",
    assistant: "Assistant",
    truncatedSuffix: "… (truncated)",
  },
  "ja-JP": {
    quote: "引用",
    quoteSelection: "選択範囲を引用",
    you: "あなた",
    assistant: "アシスタント",
    truncatedSuffix: "…（省略）",
  },
} as const;

export function transcriptQuoteCopy(locale: string) {
  if (locale === "zh-Hant") return quoteCopy["zh-Hant"];
  if (locale.startsWith("zh")) return quoteCopy["zh-CN"];
  if (locale.startsWith("ja")) return quoteCopy["ja-JP"];
  return quoteCopy["en-US"];
}

export function detectQuotePlatform(): QuotePlatform {
  if (typeof document !== "undefined") {
    const declared = document.documentElement.dataset.platform;
    if (declared === "macos") return "macos";
    if (declared === "windows" || declared === "linux") return "other";
  }
  if (typeof navigator !== "undefined" && /Mac|iPad|iPhone|iPod/.test(navigator.platform)) {
    return "macos";
  }
  return "other";
}

/**
 * Desktop uses Cmd/Ctrl+L (verified free of conflict across all registered desktop shortcuts
 * and native menus). Paired Web uses Cmd/Ctrl+Shift+L because browsers reserve Cmd/Ctrl+L
 * for focusing the location bar.
 */
export function quoteShortcutSpec(
  layout: QuoteLayout,
  _platform?: QuotePlatform,
): QuoteShortcutSpec {
  return {
    key: "l",
    primary: true,
    shift: layout === "web",
    alt: false,
  };
}

export function formatQuoteShortcut(
  layout: QuoteLayout,
  platform: QuotePlatform = detectQuotePlatform(),
): string {
  const spec = quoteShortcutSpec(layout, platform);
  if (platform === "macos") return spec.shift ? "⌘⇧L" : "⌘L";
  return spec.shift ? "Ctrl+Shift+L" : "Ctrl+L";
}

export function matchesQuoteShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  layout: QuoteLayout,
  platform: QuotePlatform = detectQuotePlatform(),
): boolean {
  const spec = quoteShortcutSpec(layout, platform);
  const primaryPressed =
    platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primaryPressed || event.altKey || event.shiftKey !== spec.shift) return false;
  return event.key.toLowerCase() === spec.key;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as HTMLElement;
  if (element.isContentEditable) return true;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)) return true;
  return (
    typeof element.closest === "function" && Boolean(element.closest('[contenteditable="true"]'))
  );
}

const BLOCK_TAGS = new Set([
  "ARTICLE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HR",
  "LI",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "THEAD",
  "TR",
  "UL",
]);

function isIgnoredChrome(element: Element): boolean {
  return (
    element.classList.contains("session-code-block-toolbar") ||
    element.classList.contains("session-code-block-fold") ||
    element.classList.contains("session-code-block-fade") ||
    element.classList.contains("sr-only") ||
    element.getAttribute("aria-hidden") === "true" ||
    element.getAttribute("data-quote-ignore") === "true"
  );
}

function closestElement(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function closestMessageBody(node: Node | null, transcriptRoot: HTMLElement): HTMLElement | null {
  const element = closestElement(node);
  const body = element?.closest<HTMLElement>("[data-message-body]") ?? null;
  return body && transcriptRoot.contains(body) ? body : null;
}

function closestPreElement(node: Node | null, boundary: HTMLElement): HTMLElement | null {
  const element = closestElement(node);
  const pre = element?.closest<HTMLElement>("pre") ?? null;
  return pre && boundary.contains(pre) ? pre : null;
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function appendBlockBreak(parts: string[]): void {
  if (!parts.length) return;
  const last = parts[parts.length - 1]!;
  if (!last.endsWith("\n")) parts.push("\n");
}

function collectNodeText(node: Node, parts: string[], verbatim: boolean): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const raw = normalizeNewlines(node.textContent ?? "");
    if (!raw) return;
    if (verbatim) {
      parts.push(raw);
    } else if (!/^\n+$/.test(raw) || parts.length > 0) {
      parts.push(raw);
    }
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const element = node as Element;
  if (isIgnoredChrome(element)) return;

  const tag = element.tagName;
  if (tag === "BR") {
    parts.push("\n");
    return;
  }

  const nextVerbatim = verbatim || tag === "PRE";
  const isBlock = BLOCK_TAGS.has(tag);
  if (isBlock) appendBlockBreak(parts);

  if ((tag === "TD" || tag === "TH") && element.previousElementSibling) {
    parts.push("\t");
  }

  const beforeCount = parts.length;
  for (const child of Array.from(element.childNodes)) {
    collectNodeText(child, parts, nextVerbatim);
  }
  if (isBlock && parts.length > beforeCount) {
    appendBlockBreak(parts);
  }
}

export function extractRangeText(range: Range, inCodeBlock: boolean): string {
  const fragment = range.cloneContents();
  const parts: string[] = [];
  for (const child of Array.from(fragment.childNodes)) {
    collectNodeText(child, parts, inCodeBlock);
  }
  const joined = parts.join("");
  if (inCodeBlock) {
    return joined.replace(/^\n+|\n+$/g, "");
  }
  return joined
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "")
    .trim();
}

function measureSingleRange(range: Range): DOMRect | null {
  if (typeof range.getBoundingClientRect === "function") {
    const rect = range.getBoundingClientRect();
    if (rect && (rect.width > 0 || rect.height > 0)) return rect;
  }
  if (typeof range.getClientRects === "function") {
    const list = range.getClientRects();
    if (list && list.length > 0) return list[0]!;
  }
  return null;
}

function measureRangeRect(clipped: Range, original: Range): DOMRect | null {
  return measureSingleRange(clipped) ?? measureSingleRange(original);
}

function rangeIntersectsNode(range: Range, node: Node): boolean {
  if (typeof range.intersectsNode === "function") {
    return range.intersectsNode(node);
  }
  const nodeRange = document.createRange();
  nodeRange.selectNodeContents(node);
  return (
    range.compareBoundaryPoints(Range.END_TO_START, nodeRange) < 0 &&
    range.compareBoundaryPoints(Range.START_TO_END, nodeRange) > 0
  );
}

/**
 * Resolve a non-collapsed browser selection inside the transcript's message bubbles.
 * Cross-bubble selections are clipped to the first intersected bubble (v1 rule).
 */
export function resolveTranscriptQuoteSelection(
  selection: Selection | null,
  transcriptRoot: HTMLElement | null,
): TranscriptQuoteSelection | null {
  if (!selection || !transcriptRoot || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (
    !transcriptRoot.contains(range.startContainer) ||
    !transcriptRoot.contains(range.endContainer)
  ) {
    return null;
  }

  const startBubble = closestMessageBody(range.startContainer, transcriptRoot);
  const endBubble = closestMessageBody(range.endContainer, transcriptRoot);
  let firstBubble = startBubble;
  if (!firstBubble && endBubble) {
    const bodies = transcriptRoot.querySelectorAll<HTMLElement>("[data-message-body]");
    for (const body of bodies) {
      if (rangeIntersectsNode(range, body)) {
        firstBubble = body;
        break;
      }
    }
  }
  if (!firstBubble) return null;

  const needsClip = startBubble !== firstBubble || endBubble !== firstBubble;
  const targetRange = needsClip ? range.cloneRange() : range;
  if (needsClip) {
    const bubbleRange = document.createRange();
    bubbleRange.selectNodeContents(firstBubble);
    if (targetRange.compareBoundaryPoints(Range.START_TO_START, bubbleRange) < 0) {
      targetRange.setStart(bubbleRange.startContainer, bubbleRange.startOffset);
    }
    if (targetRange.compareBoundaryPoints(Range.END_TO_END, bubbleRange) > 0) {
      targetRange.setEnd(bubbleRange.endContainer, bubbleRange.endOffset);
    }
  }

  const startPre = closestPreElement(targetRange.startContainer, firstBubble);
  const endPre = closestPreElement(targetRange.endContainer, firstBubble);
  const inCodeBlock = Boolean(startPre && startPre === endPre);
  const text = extractRangeText(targetRange, inCodeBlock);
  if (!text.trim()) return null;

  const rect = measureRangeRect(targetRange, range);
  if (!rect) return null;

  const role: QuoteMessageRole = firstBubble.dataset.quoteRole === "user" ? "user" : "assistant";
  const timestamp = firstBubble.dataset.quoteTimestamp || undefined;
  return { text, role, timestamp, inCodeBlock, rect };
}

export function computeQuoteToolbarPosition(
  selectionRect: DOMRect,
  viewportRect: DOMRect | null,
  windowWidth: number,
  windowHeight: number,
): QuoteToolbarPosition | null {
  if (viewportRect) {
    if (
      selectionRect.bottom <= viewportRect.top ||
      selectionRect.top >= viewportRect.bottom ||
      selectionRect.right <= viewportRect.left ||
      selectionRect.left >= viewportRect.right
    ) {
      return null;
    }
  }

  const gap = 8;
  const toolbarHeight = 36;
  const edgePadding = 76;
  const boundTop = viewportRect ? viewportRect.top : 0;
  const boundBottom = viewportRect ? viewportRect.bottom : windowHeight;
  const boundLeft = viewportRect ? viewportRect.left : 0;
  const boundRight = viewportRect ? viewportRect.right : windowWidth;

  const fitsAbove = selectionRect.top - boundTop >= toolbarHeight + gap + 4;
  const placement: "above" | "below" = fitsAbove ? "above" : "below";
  const top = fitsAbove
    ? selectionRect.top - gap
    : Math.min(selectionRect.bottom + gap, Math.max(boundTop + gap, boundBottom - toolbarHeight));
  const rawCenter = selectionRect.left + selectionRect.width / 2;
  const minLeft = boundLeft + edgePadding;
  const maxLeft = Math.max(minLeft, boundRight - edgePadding);
  const left = Math.min(maxLeft, Math.max(minLeft, rawCenter));
  return { top, left, placement };
}

function formatQuoteTime(timestamp: string | undefined, locale: string): string | undefined {
  if (!timestamp) return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

export function formatTranscriptQuote({
  text,
  role,
  agentLabel,
  timestamp,
  locale,
}: {
  text: string;
  role: QuoteMessageRole;
  agentLabel?: string;
  timestamp?: string;
  locale: string;
}): string {
  const words = transcriptQuoteCopy(locale);
  const codePoints = Array.from(normalizeNewlines(text));
  const body =
    codePoints.length > QUOTE_MAX_CHARS
      ? `${codePoints.slice(0, QUOTE_MAX_CHARS).join("")}${words.truncatedSuffix}`
      : codePoints.join("");
  const quotedLines = body
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const author =
    role === "user" ? words.you : agentLabel?.trim() ? agentLabel.trim() : words.assistant;
  const time = formatQuoteTime(timestamp, locale);
  const attribution = time ? `— ${author} · ${time}` : `— ${author}`;
  return `${quotedLines}\n>\n> ${attribution}`;
}

export function insertQuoteIntoDraft(
  currentDraft: string,
  quoteBlock: string,
  selection: { start: number; end: number } | null,
): { text: string; caret: number } {
  if (!currentDraft.trim()) {
    const text = `${quoteBlock}\n\n`;
    return { text, caret: text.length };
  }
  const start = selection
    ? Math.max(0, Math.min(selection.start, currentDraft.length))
    : currentDraft.length;
  const end = selection
    ? Math.max(start, Math.min(selection.end, currentDraft.length))
    : currentDraft.length;
  const before = currentDraft.slice(0, start);
  const after = currentDraft.slice(end);

  const prefix =
    before.length === 0 ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const suffix =
    after.length === 0
      ? "\n\n"
      : after.startsWith("\n\n")
        ? ""
        : after.startsWith("\n")
          ? "\n"
          : "\n\n";

  const text = `${before}${prefix}${quoteBlock}${suffix}${after}`;
  const caret = before.length + prefix.length + quoteBlock.length + suffix.length;
  return { text, caret };
}
