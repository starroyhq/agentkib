export const QUOTE_MAX_CHARS = 2000;

export type QuoteLayout = "desktop" | "web";
export type QuotePlatform = "macos" | "other";
export type QuoteMessageRole = "user" | "assistant";

export interface QuoteShortcutSpec {
  key: "l" | "q";
  code: "KeyL" | "KeyQ";
  primary: boolean;
  shift: boolean;
  alt: boolean;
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
 * and native menus). Paired Web uses Option/Alt+Shift+Q because browsers reserve Cmd/Ctrl+L
 * (location bar) as well as Cmd+Shift+L (Safari Show Sidebar) and Ctrl+Shift+L (Edge Paste
 * and Search), while Option/Alt+Shift+Q has no default binding across Safari, Chrome, Edge,
 * Firefox, or this Web app.
 */
export function quoteShortcutSpec(
  layout: QuoteLayout,
  _platform?: QuotePlatform,
): QuoteShortcutSpec {
  if (layout === "web") {
    return {
      key: "q",
      code: "KeyQ",
      primary: false,
      shift: true,
      alt: true,
    };
  }
  return {
    key: "l",
    code: "KeyL",
    primary: true,
    shift: false,
    alt: false,
  };
}

export function formatQuoteShortcut(
  layout: QuoteLayout,
  platform: QuotePlatform = detectQuotePlatform(),
): string {
  const spec = quoteShortcutSpec(layout, platform);
  if (layout === "web") {
    return platform === "macos" ? "⌥⇧Q" : "Alt+Shift+Q";
  }
  return platform === "macos" ? `⌘${spec.key.toUpperCase()}` : `Ctrl+${spec.key.toUpperCase()}`;
}

export function matchesQuoteShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"> & {
    code?: string;
  },
  layout: QuoteLayout,
  platform: QuotePlatform = detectQuotePlatform(),
): boolean {
  const spec = quoteShortcutSpec(layout, platform);
  if (spec.primary) {
    const primaryPressed =
      platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (!primaryPressed) return false;
  } else if (event.metaKey || event.ctrlKey) {
    return false;
  }
  if (event.altKey !== spec.alt || event.shiftKey !== spec.shift) return false;
  if (event.key.toLowerCase() === spec.key) return true;
  return spec.alt && event.code === spec.code;
}

const OPEN_MODAL_SELECTOR =
  ':is([aria-modal="true"], dialog[open], [data-slot="dialog-content"][data-open], [data-slot="alert-dialog-content"][data-open], [role="dialog"][data-open], [role="alertdialog"][data-open]):not([hidden], [inert], [data-closed])';

export function hasOpenQuoteBlockingModal(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(OPEN_MODAL_SELECTOR));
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
    element.classList.contains("session-code-block-error") ||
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

function hasIgnoredChromeAncestor(element: Element | null, boundary?: Node | null): boolean {
  let current: Element | null = element;
  while (current) {
    if (isIgnoredChrome(current)) return true;
    if (boundary && current === boundary) break;
    current = current.parentElement;
  }
  return false;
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

interface TextChunk {
  verbatim: boolean;
  text: string;
}

function appendChunk(chunks: TextChunk[], text: string, verbatim: boolean): void {
  if (!text) return;
  const last = chunks[chunks.length - 1];
  if (last && last.verbatim === verbatim) {
    last.text += text;
  } else {
    chunks.push({ verbatim, text });
  }
}

function appendBlockBreak(chunks: TextChunk[]): void {
  if (!chunks.length) return;
  const last = chunks[chunks.length - 1]!;
  if (!last.text.endsWith("\n")) {
    appendChunk(chunks, "\n", false);
  }
}

function nodeOverlapsRange(range: Range, node: Node): boolean {
  if (!node.parentNode) return true;
  const nodeRange = document.createRange();
  nodeRange.selectNode(node);
  return (
    range.compareBoundaryPoints(Range.START_TO_END, nodeRange) > 0 &&
    range.compareBoundaryPoints(Range.END_TO_START, nodeRange) < 0
  );
}

function sliceTextNodeByRange(textNode: Text, range: Range): string | null {
  if (range.startContainer === textNode && range.endContainer === textNode) {
    return textNode.data.slice(range.startOffset, range.endOffset);
  }
  if (range.startContainer === textNode) {
    return textNode.data.slice(range.startOffset);
  }
  if (range.endContainer === textNode) {
    return textNode.data.slice(0, range.endOffset);
  }
  if (!textNode.parentNode) return null;
  const nodeRange = document.createRange();
  nodeRange.selectNode(textNode);
  if (
    range.compareBoundaryPoints(Range.START_TO_START, nodeRange) <= 0 &&
    range.compareBoundaryPoints(Range.END_TO_END, nodeRange) >= 0
  ) {
    return textNode.data;
  }
  return null;
}

type MeasureSelectedText = (node: Text, start: number, end: number) => void;

function collectRangeNodeText(
  node: Node,
  range: Range,
  chunks: TextChunk[],
  verbatim: boolean,
  isRoot: boolean,
  measureText?: MeasureSelectedText,
): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node as Text;
    const sliced = sliceTextNodeByRange(text, range);
    if (!sliced) return;
    if (measureText && sliced.trim()) {
      const start = range.startContainer === text ? range.startOffset : 0;
      measureText(text, start, start + sliced.length);
    }
    const raw = normalizeNewlines(sliced);
    if (!raw) return;
    if (verbatim) {
      appendChunk(chunks, raw, true);
    } else if (!/^\n+$/.test(raw) || chunks.length > 0) {
      appendChunk(chunks, raw, false);
    }
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const element = node as Element;
  if (isIgnoredChrome(element)) return;
  if (!isRoot && !nodeOverlapsRange(range, element)) return;

  const tag = element.tagName;
  if (tag === "BR") {
    appendChunk(chunks, "\n", verbatim);
    return;
  }

  const nextVerbatim = verbatim || tag === "PRE";
  const isBlock = !verbatim && BLOCK_TAGS.has(tag);
  if (isBlock) appendBlockBreak(chunks);

  if (
    (tag === "TD" || tag === "TH") &&
    element.previousElementSibling &&
    chunks.length > 0 &&
    !chunks[chunks.length - 1]!.text.endsWith("\n")
  ) {
    appendChunk(chunks, "\t", verbatim);
  }

  const beforeChunks = chunks.length;
  const beforeLastLength = beforeChunks > 0 ? chunks[beforeChunks - 1]!.text.length : 0;
  for (const child of Array.from(element.childNodes)) {
    collectRangeNodeText(child, range, chunks, nextVerbatim, false, measureText);
  }
  const addedContent =
    chunks.length > beforeChunks ||
    (beforeChunks > 0 && chunks[beforeChunks - 1]!.text.length > beforeLastLength);
  if (isBlock && addedContent) {
    appendBlockBreak(chunks);
  }
}

export function extractRangeText(
  range: Range,
  inCodeBlock: boolean,
  boundary?: Node | null,
  measureText?: MeasureSelectedText,
): string {
  const root = range.commonAncestorContainer;
  if (hasIgnoredChromeAncestor(closestElement(root), boundary)) {
    return "";
  }
  const chunks: TextChunk[] = [];
  collectRangeNodeText(root, range, chunks, inCodeBlock, true, measureText);
  if (inCodeBlock) {
    return chunks.map((chunk) => chunk.text).join("");
  }
  const normalized = chunks.map((chunk) =>
    chunk.verbatim ? chunk : { verbatim: false, text: chunk.text.replace(/\n{3,}/g, "\n\n") },
  );
  while (normalized.length > 0 && !normalized[0]!.verbatim) {
    const trimmed = normalized[0]!.text.replace(/^\s+/, "");
    if (!trimmed) {
      normalized.shift();
    } else {
      normalized[0] = { verbatim: false, text: trimmed };
      break;
    }
  }
  while (normalized.length > 0 && !normalized[normalized.length - 1]!.verbatim) {
    const trimmed = normalized[normalized.length - 1]!.text.replace(/\s+$/, "");
    if (!trimmed) {
      normalized.pop();
    } else {
      normalized[normalized.length - 1] = { verbatim: false, text: trimmed };
      break;
    }
  }
  return normalized.map((chunk) => chunk.text).join("");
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

function findFirstBubbleForRange(range: Range, transcriptRoot: HTMLElement): HTMLElement | null {
  const startBubble = closestMessageBody(range.startContainer, transcriptRoot);
  if (startBubble) return startBubble;
  const bodies = transcriptRoot.querySelectorAll<HTMLElement>("[data-message-body]");
  for (const body of bodies) {
    if (rangeIntersectsNode(range, body)) {
      return body;
    }
  }
  return null;
}

function clipRangeToBubble(range: Range, bubbleRange: Range): Range | null {
  if (
    range.compareBoundaryPoints(Range.START_TO_END, bubbleRange) <= 0 ||
    range.compareBoundaryPoints(Range.END_TO_START, bubbleRange) >= 0
  ) {
    return null;
  }
  const startsBefore = range.compareBoundaryPoints(Range.START_TO_START, bubbleRange) < 0;
  const endsAfter = range.compareBoundaryPoints(Range.END_TO_END, bubbleRange) > 0;
  if (!startsBefore && !endsAfter) {
    return range.collapsed ? null : range;
  }
  const clipped = range.cloneRange();
  if (startsBefore) {
    clipped.setStart(bubbleRange.startContainer, bubbleRange.startOffset);
  }
  if (endsAfter) {
    clipped.setEnd(bubbleRange.endContainer, bubbleRange.endOffset);
  }
  return clipped.collapsed ? null : clipped;
}

function closestBlockElement(node: Node, boundary: HTMLElement): Element | null {
  let current = closestElement(node);
  while (current && current !== boundary) {
    if (BLOCK_TAGS.has(current.tagName)) return current;
    current = current.parentElement;
  }
  return null;
}

function hasVisibleGapBetween(first: Range, second: Range, boundary: HTMLElement): boolean {
  if (second.compareBoundaryPoints(Range.END_TO_START, first) <= 0) {
    return false;
  }
  const gap = document.createRange();
  gap.setStart(first.endContainer, first.endOffset);
  gap.setEnd(second.startContainer, second.startOffset);
  if (gap.collapsed) return false;

  if (
    closestPreElement(first.endContainer, boundary) !==
    closestPreElement(second.startContainer, boundary)
  ) {
    return true;
  }
  const chunks: TextChunk[] = [];
  collectRangeNodeText(gap.commonAncestorContainer, gap, chunks, true, true);
  if (chunks.some((chunk) => chunk.text.length > 0)) {
    return true;
  }
  return (
    closestBlockElement(first.endContainer, boundary) !==
    closestBlockElement(second.startContainer, boundary)
  );
}

function joinSelectedSegments(parts: readonly string[]): string {
  let combined = "";
  for (const part of parts) {
    if (!combined) {
      combined = part;
    } else if (combined.endsWith("\n") || part.startsWith("\n")) {
      combined += part;
    } else {
      combined += `\n${part}`;
    }
  }
  return combined;
}

/**
 * Resolve a non-collapsed browser selection inside the transcript's message bubbles.
 * Cross-bubble selections are clipped to the first intersected bubble (v1 rule).
 * Multi-range selections (e.g. Firefox Cmd/Ctrl-drag) evaluate every range inside that
 * bubble independently for text extraction and visible geometry without pulling unselected
 * text between disjoint ranges.
 */
export function resolveTranscriptQuoteSelection(
  selection: Selection | null,
  transcriptRoot: HTMLElement | null,
  viewport: HTMLElement | null = null,
): TranscriptQuoteSelection | null {
  if (
    !selection ||
    !transcriptRoot ||
    selection.rangeCount === 0 ||
    (selection.rangeCount === 1 && selection.isCollapsed)
  ) {
    return null;
  }

  const transcriptRanges: Range[] = [];
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (
      range.collapsed ||
      !transcriptRoot.contains(range.startContainer) ||
      !transcriptRoot.contains(range.endContainer)
    ) {
      continue;
    }
    transcriptRanges.push(range);
  }
  if (transcriptRanges.length === 0) return null;

  if (transcriptRanges.length > 1) {
    transcriptRanges.sort(
      (a, b) =>
        a.compareBoundaryPoints(Range.START_TO_START, b) ||
        a.compareBoundaryPoints(Range.END_TO_END, b),
    );
  }

  let firstBubble: HTMLElement | null = null;
  for (const range of transcriptRanges) {
    firstBubble = findFirstBubbleForRange(range, transcriptRoot);
    if (firstBubble) break;
  }
  if (!firstBubble) return null;

  const bubbleRange = document.createRange();
  bubbleRange.selectNodeContents(firstBubble);

  const bubbleRanges: Range[] = [];
  for (const range of transcriptRanges) {
    const clipped = clipRangeToBubble(range, bubbleRange);
    if (!clipped) continue;
    if (hasIgnoredChromeAncestor(closestElement(clipped.commonAncestorContainer), firstBubble)) {
      continue;
    }
    const previousRange = bubbleRanges[bubbleRanges.length - 1];
    if (previousRange && !hasVisibleGapBetween(previousRange, clipped, firstBubble)) {
      if (clipped.compareBoundaryPoints(Range.END_TO_END, previousRange) > 0) {
        previousRange.setEnd(clipped.endContainer, clipped.endOffset);
      }
      continue;
    }
    bubbleRanges.push(clipped === range ? clipped.cloneRange() : clipped);
  }
  if (bubbleRanges.length === 0) return null;

  const geometry = measureSelection(viewport);
  const parts: string[] = [];
  let allInCodeBlock = true;
  for (const targetRange of bubbleRanges) {
    const startPre = closestPreElement(targetRange.startContainer, firstBubble);
    const endPre = closestPreElement(targetRange.endContainer, firstBubble);
    const rangeInCodeBlock = Boolean(startPre && startPre === endPre);
    const partText = extractRangeText(
      targetRange,
      rangeInCodeBlock,
      firstBubble,
      geometry.forRange(targetRange),
    );
    if (!partText.trim()) continue;
    parts.push(partText);
    if (!rangeInCodeBlock) allInCodeBlock = false;
  }

  const rect = geometry.visibleRect();
  if (parts.length === 0 || !rect) return null;

  const text = joinSelectedSegments(parts);
  const role: QuoteMessageRole = firstBubble.dataset.quoteRole === "user" ? "user" : "assistant";
  const timestamp = firstBubble.dataset.quoteTimestamp || undefined;
  return {
    text,
    role,
    timestamp,
    inCodeBlock: allInCodeBlock,
    rect,
  };
}

function clipsOverflow(value: string): boolean {
  return value === "hidden" || value === "auto" || value === "scroll" || value === "clip";
}

function computeVisibleClipRect(
  anchorNode: Node | null,
  viewport: HTMLElement | null,
  windowWidth: number,
  windowHeight: number,
): DOMRect | null {
  let left = 0;
  let top = 0;
  let right = windowWidth;
  let bottom = windowHeight;
  let sawViewport = false;

  const intersectBoth = (rect: DOMRect) => {
    left = Math.max(left, rect.left);
    right = Math.min(right, rect.right);
    top = Math.max(top, rect.top);
    bottom = Math.min(bottom, rect.bottom);
  };

  let current: Element | null = closestElement(anchorNode);
  while (current && current !== document.body && current !== document.documentElement) {
    if (viewport && current === viewport) {
      sawViewport = true;
      const rect = current.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) intersectBoth(rect);
    } else if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(current);
      const clipX = clipsOverflow(style.overflowX || style.overflow);
      const clipY = clipsOverflow(style.overflowY || style.overflow);
      if (clipX || clipY) {
        const rect = current.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          if (clipX) {
            left = Math.max(left, rect.left);
            right = Math.min(right, rect.right);
          }
          if (clipY) {
            top = Math.max(top, rect.top);
            bottom = Math.min(bottom, rect.bottom);
          }
        }
      }
    }
    current = current.parentElement;
  }

  if (viewport && !sawViewport) {
    const rect = viewport.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) intersectBoth(rect);
  }

  if (right <= left || bottom <= top) return null;
  return {
    x: left,
    y: top,
    top,
    left,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  } as DOMRect;
}

function measureSelection(viewport: HTMLElement | null) {
  const fragment = document.createRange();
  const clips = new Map<Element, DOMRect | null>();
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  return {
    forRange(selection: Range): MeasureSelectedText {
      return (text: Text, start: number, end: number) => {
        const parent = text.parentElement;
        if (!parent) return;
        if (!clips.has(parent)) {
          clips.set(
            parent,
            computeVisibleClipRect(parent, viewport, window.innerWidth, window.innerHeight),
          );
        }
        const clip = clips.get(parent);
        if (!clip) return;

        // A range over elements includes their boxes. Measure only the selected text
        // so neither element boxes nor gaps between rendered fragments count as visible.
        const range =
          selection.startContainer === text && selection.endContainer === text
            ? selection
            : fragment;
        if (range === fragment) {
          range.setStart(text, start);
          range.setEnd(text, end);
        }
        for (const rect of range.getClientRects()) {
          const visibleLeft = Math.max(rect.left, clip.left);
          const visibleTop = Math.max(rect.top, clip.top);
          const visibleRight = Math.min(rect.right, clip.right);
          const visibleBottom = Math.min(rect.bottom, clip.bottom);
          if (visibleLeft >= visibleRight || visibleTop >= visibleBottom) continue;
          left = Math.min(left, visibleLeft);
          top = Math.min(top, visibleTop);
          right = Math.max(right, visibleRight);
          bottom = Math.max(bottom, visibleBottom);
        }
      };
    },
    visibleRect() {
      return right > left && bottom > top
        ? new DOMRect(left, top, right - left, bottom - top)
        : null;
    },
  };
}

export function computeQuoteToolbarPosition(
  selectionRect: DOMRect,
  viewportRect: DOMRect | null,
  windowWidth: number,
  windowHeight: number,
): QuoteToolbarPosition {
  const gap = 8;
  const toolbarHeight = 36;
  const edgePadding = 76;
  const hasViewportBounds = Boolean(
    viewportRect && (viewportRect.width > 0 || viewportRect.height > 0),
  );
  const boundTop = hasViewportBounds ? viewportRect!.top : 0;
  const boundBottom = hasViewportBounds ? viewportRect!.bottom : windowHeight;
  const boundLeft = hasViewportBounds ? viewportRect!.left : 0;
  const boundRight = hasViewportBounds ? viewportRect!.right : windowWidth;

  const fitsAbove = selectionRect.top - boundTop >= toolbarHeight + gap + 4;
  const placement: "above" | "below" = fitsAbove ? "above" : "below";
  const top = fitsAbove
    ? selectionRect.top - gap
    : Math.min(selectionRect.bottom + gap, Math.max(boundTop + gap, boundBottom - toolbarHeight));
  const rawCenter = (selectionRect.left + selectionRect.right) / 2;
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
  const caret = Math.min(text.length, before.length + prefix.length + quoteBlock.length + 2);
  return { text, caret };
}
