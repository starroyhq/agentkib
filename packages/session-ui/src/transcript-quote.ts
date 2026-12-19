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

export interface QuoteContentSegment {
  kind: "text" | "code";
  text: string;
}

export interface QuoteBoundRangeSnapshot {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
}

export interface QuoteBoundTextNode {
  node: Text;
  data: string;
}

export interface TranscriptQuoteBinding {
  body: HTMLElement;
  eventId?: string;
  contentVersion?: string;
  text: string;
  ranges: readonly QuoteBoundRangeSnapshot[];
  textNodes: readonly QuoteBoundTextNode[];
}

export interface TranscriptQuoteSelection {
  text: string;
  segments: readonly QuoteContentSegment[];
  role: QuoteMessageRole;
  timestamp?: string;
  inCodeBlock: boolean;
  rect: DOMRect;
  binding: TranscriptQuoteBinding;
}

export interface QuoteToolbarPosition {
  top: number;
  left: number;
  placement: "above" | "below";
}

export interface QuoteDraftEditPlan {
  text: string;
  caret: number;
  replaceStart: number;
  replaceEnd: number;
  inserted: string;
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

/** Deterministic content fingerprint attached to `[data-message-body]` for mutation binding. */
export function quoteContentVersion(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + index;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `v1:${content.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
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

function isSignificantNode(node: Node): boolean {
  if (node.nodeType === Node.COMMENT_NODE) return false;
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").trim().length > 0;
  return node.nodeType === Node.ELEMENT_NODE;
}

function peelEdgeToMessageBody(
  node: Node | null,
  edge: "first" | "last",
  transcriptRoot: HTMLElement,
): HTMLElement | null {
  let current: Node | null = node;
  while (current) {
    if (current.nodeType !== Node.ELEMENT_NODE) return null;
    const element = current as Element;
    if (element.matches("[data-message-body]") && transcriptRoot.contains(element)) {
      return element as HTMLElement;
    }
    if (isIgnoredChrome(element) || element.tagName === "TIME" || element.tagName === "BUTTON") {
      return null;
    }
    const children = Array.from(element.childNodes).filter(isSignificantNode);
    if (children.length === 0) return null;
    current = edge === "first" ? children[0]! : children[children.length - 1]!;
  }
  return null;
}

/**
 * Determine whether a Range boundary `(container, offset)` sits at a valid quotable
 * message-body boundary (never inside timestamps, process chrome, attachments, or
 * excluded code-block UI), while still accepting browser-normalized element boundaries
 * flush with the opening or closing edge of `[data-message-body]`.
 */
function resolveQuotableBoundaryBody(
  container: Node,
  offset: number,
  side: "start" | "end",
  transcriptRoot: HTMLElement,
): HTMLElement | null {
  if (!transcriptRoot.contains(container)) return null;

  if (container.nodeType === Node.TEXT_NODE) {
    const body = closestMessageBody(container, transcriptRoot);
    if (!body) return null;
    return hasIgnoredChromeAncestor(container.parentElement, body) ? null : body;
  }

  if (container.nodeType !== Node.ELEMENT_NODE) return null;
  const element = container as Element;
  const body = closestMessageBody(element, transcriptRoot);
  if (body) {
    if (hasIgnoredChromeAncestor(element, body)) return null;
    if (side === "start" && offset < element.childNodes.length) {
      const nextChild = element.childNodes[offset];
      if (nextChild?.nodeType === Node.ELEMENT_NODE && isIgnoredChrome(nextChild as Element)) {
        return null;
      }
    }
    if (side === "end" && offset > 0) {
      const prevChild = element.childNodes[offset - 1];
      if (prevChild?.nodeType === Node.ELEMENT_NODE && isIgnoredChrome(prevChild as Element)) {
        return null;
      }
    }
    return body;
  }

  if (side === "start") {
    if (offset < element.childNodes.length) {
      return peelEdgeToMessageBody(element.childNodes[offset]!, "first", transcriptRoot);
    }
    if (offset > 0) {
      return peelEdgeToMessageBody(element.childNodes[offset - 1]!, "last", transcriptRoot);
    }
    return null;
  }

  if (offset > 0) {
    return peelEdgeToMessageBody(element.childNodes[offset - 1]!, "last", transcriptRoot);
  }
  return peelEdgeToMessageBody(element, "first", transcriptRoot);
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
type RecordBoundTextNode = (node: Text) => void;

function collectRangeNodeText(
  node: Node,
  range: Range,
  chunks: TextChunk[],
  verbatim: boolean,
  isRoot: boolean,
  measureText?: MeasureSelectedText,
  recordTextNode?: RecordBoundTextNode,
): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node as Text;
    const sliced = sliceTextNodeByRange(text, range);
    if (!sliced) return;
    recordTextNode?.(text);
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
    collectRangeNodeText(child, range, chunks, nextVerbatim, false, measureText, recordTextNode);
  }
  const addedContent =
    chunks.length > beforeChunks ||
    (beforeChunks > 0 && chunks[beforeChunks - 1]!.text.length > beforeLastLength);
  if (isBlock && addedContent) {
    appendBlockBreak(chunks);
  }
}

function chunksToSegments(
  chunks: readonly TextChunk[],
  inCodeBlock: boolean,
): QuoteContentSegment[] {
  if (inCodeBlock) {
    const code = chunks.map((chunk) => chunk.text).join("");
    return code ? [{ kind: "code", text: code }] : [];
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

  const segments: QuoteContentSegment[] = [];
  for (let index = 0; index < normalized.length; index += 1) {
    const chunk = normalized[index]!;
    if (chunk.verbatim) {
      if (!chunk.text) continue;
      segments.push({ kind: "code", text: chunk.text });
      continue;
    }
    let text = chunk.text;
    const prevIsCode = index > 0 && normalized[index - 1]!.verbatim;
    const nextIsCode = index < normalized.length - 1 && normalized[index + 1]!.verbatim;
    if (prevIsCode) text = text.replace(/^\n+/, "");
    if (nextIsCode) text = text.replace(/\n+$/, "");
    if (!text) continue;
    const last = segments[segments.length - 1];
    if (last && last.kind === "text") {
      last.text += text;
    } else {
      segments.push({ kind: "text", text });
    }
  }
  return segments;
}

function extractRangeSegments(
  range: Range,
  inCodeBlock: boolean,
  boundary?: Node | null,
  measureText?: MeasureSelectedText,
  recordTextNode?: RecordBoundTextNode,
): QuoteContentSegment[] {
  const root = range.commonAncestorContainer;
  if (hasIgnoredChromeAncestor(closestElement(root), boundary)) {
    return [];
  }
  const chunks: TextChunk[] = [];
  collectRangeNodeText(root, range, chunks, inCodeBlock, true, measureText, recordTextNode);
  return chunksToSegments(chunks, inCodeBlock);
}

export function extractRangeText(
  range: Range,
  inCodeBlock: boolean,
  boundary?: Node | null,
  measureText?: MeasureSelectedText,
): string {
  const segments = extractRangeSegments(range, inCodeBlock, boundary, measureText);
  return joinSegmentTexts(segments);
}

function joinSegmentTexts(segments: readonly QuoteContentSegment[]): string {
  let combined = "";
  for (const segment of segments) {
    if (!segment.text) continue;
    if (!combined) {
      combined = segment.text;
    } else if (combined.endsWith("\n\n") || segment.text.startsWith("\n\n")) {
      combined += segment.text;
    } else if (combined.endsWith("\n") || segment.text.startsWith("\n")) {
      combined += `\n${segment.text}`;
    } else {
      combined += `\n\n${segment.text}`;
    }
  }
  return combined;
}

function mergeRangeSegments(
  rangeSegmentsList: readonly (readonly QuoteContentSegment[])[],
): QuoteContentSegment[] {
  const merged: QuoteContentSegment[] = [];
  for (const rangeSegments of rangeSegmentsList) {
    for (const segment of rangeSegments) {
      if (!segment.text) continue;
      const last = merged[merged.length - 1];
      if (last && last.kind === segment.kind) {
        if (last.text.endsWith("\n") || segment.text.startsWith("\n")) {
          last.text += segment.text;
        } else {
          last.text += `\n${segment.text}`;
        }
      } else {
        merged.push({ ...segment });
      }
    }
  }
  return merged;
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

export function hasBoundBodyMutated(binding: TranscriptQuoteBinding): boolean {
  if (!binding.body.isConnected) return true;
  const currentEventId = binding.body.dataset.quoteEventId || undefined;
  const currentVersion = binding.body.dataset.quoteContentVersion || undefined;
  if (currentEventId !== binding.eventId || currentVersion !== binding.contentVersion) {
    return true;
  }
  for (const entry of binding.textNodes) {
    if (!entry.node.isConnected || !binding.body.contains(entry.node)) return true;
    if (entry.node.data !== entry.data) return true;
  }
  return false;
}

/**
 * Verify that a freshly resolved selection still refers to the exact same message body,
 * identity, DOM text nodes, endpoint offsets, and selected text as the original binding.
 * Streaming appends in untouched paragraphs or other bubbles pass only when every bound
 * text node and endpoint remains connected and byte-identical.
 */
export function matchesTranscriptQuoteBinding(
  binding: TranscriptQuoteBinding,
  fresh: TranscriptQuoteSelection | null,
): boolean {
  if (!fresh) return false;
  const next = fresh.binding;
  if (!binding.body.isConnected || next.body !== binding.body) return false;
  if (next.eventId !== binding.eventId) return false;
  if (next.text !== binding.text) return false;
  if (next.ranges.length !== binding.ranges.length) return false;
  for (let index = 0; index < binding.ranges.length; index += 1) {
    const prevRange = binding.ranges[index]!;
    const nextRange = next.ranges[index]!;
    if (
      prevRange.startContainer !== nextRange.startContainer ||
      prevRange.startOffset !== nextRange.startOffset ||
      prevRange.endContainer !== nextRange.endContainer ||
      prevRange.endOffset !== nextRange.endOffset ||
      !nextRange.startContainer.isConnected ||
      !nextRange.endContainer.isConnected
    ) {
      return false;
    }
  }
  if (next.textNodes.length !== binding.textNodes.length) return false;
  for (let index = 0; index < binding.textNodes.length; index += 1) {
    const prevNode = binding.textNodes[index]!;
    const nextNode = next.textNodes[index]!;
    if (
      prevNode.node !== nextNode.node ||
      prevNode.data !== nextNode.data ||
      !nextNode.node.isConnected ||
      !binding.body.contains(nextNode.node) ||
      nextNode.node.data !== prevNode.data
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve a non-collapsed browser selection inside the transcript's message bubbles.
 * Both endpoints of each candidate Range must sit on quotable message-body boundaries
 * (excluding timestamps, process chrome, attachments, and ignored code toolbars).
 * Cross-bubble selections clip to the first bubble in DOM order with a non-empty quotable
 * text intersection, while preserving offscreen rejection once that first bubble is locked.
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
    if (range.collapsed) continue;
    if (
      !resolveQuotableBoundaryBody(range.startContainer, range.startOffset, "start", transcriptRoot)
    ) {
      continue;
    }
    if (!resolveQuotableBoundaryBody(range.endContainer, range.endOffset, "end", transcriptRoot)) {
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

  const bodies = transcriptRoot.querySelectorAll<HTMLElement>("[data-message-body]");
  for (const candidateBubble of bodies) {
    if (!transcriptRanges.some((range) => rangeIntersectsNode(range, candidateBubble))) {
      continue;
    }

    const bubbleRange = document.createRange();
    bubbleRange.selectNodeContents(candidateBubble);

    const bubbleRanges: Range[] = [];
    for (const range of transcriptRanges) {
      const clipped = clipRangeToBubble(range, bubbleRange);
      if (!clipped) continue;
      if (
        hasIgnoredChromeAncestor(closestElement(clipped.commonAncestorContainer), candidateBubble)
      ) {
        continue;
      }
      const previousRange = bubbleRanges[bubbleRanges.length - 1];
      if (previousRange && !hasVisibleGapBetween(previousRange, clipped, candidateBubble)) {
        if (clipped.compareBoundaryPoints(Range.END_TO_END, previousRange) > 0) {
          previousRange.setEnd(clipped.endContainer, clipped.endOffset);
        }
        continue;
      }
      bubbleRanges.push(clipped === range ? clipped.cloneRange() : clipped);
    }
    if (bubbleRanges.length === 0) continue;

    const geometry = measureSelection(viewport);
    const rangeSegmentsList: QuoteContentSegment[][] = [];
    const seenTextNodes = new Set<Text>();
    const boundTextNodes: QuoteBoundTextNode[] = [];
    const recordTextNode: RecordBoundTextNode = (node) => {
      if (seenTextNodes.has(node)) return;
      seenTextNodes.add(node);
      boundTextNodes.push({ node, data: node.data });
    };

    let allInCodeBlock = true;
    for (const targetRange of bubbleRanges) {
      const startPre = closestPreElement(targetRange.startContainer, candidateBubble);
      const endPre = closestPreElement(targetRange.endContainer, candidateBubble);
      const rangeInCodeBlock = Boolean(startPre && startPre === endPre);
      const rangeSegments = extractRangeSegments(
        targetRange,
        rangeInCodeBlock,
        candidateBubble,
        geometry.forRange(targetRange),
        recordTextNode,
      );
      const rangeText = joinSegmentTexts(rangeSegments);
      if (!rangeText.trim()) continue;
      rangeSegmentsList.push(rangeSegments);
      if (!rangeInCodeBlock) allInCodeBlock = false;
    }

    // If this bubble only touched a structural boundary or ignored chrome (zero quotable chars),
    // continue scanning subsequent bubbles in DOM order.
    if (rangeSegmentsList.length === 0) continue;

    // Lock onto the first bubble with non-empty selected text: if its selected text is offscreen,
    // return null rather than silently switching to another bubble.
    const rect = geometry.visibleRect();
    if (!rect) return null;

    const segments = mergeRangeSegments(rangeSegmentsList);
    const text = joinSegmentTexts(segments);
    const role: QuoteMessageRole =
      candidateBubble.dataset.quoteRole === "user" ? "user" : "assistant";
    const timestamp = candidateBubble.dataset.quoteTimestamp || undefined;
    const binding: TranscriptQuoteBinding = {
      body: candidateBubble,
      eventId: candidateBubble.dataset.quoteEventId || undefined,
      contentVersion: candidateBubble.dataset.quoteContentVersion || undefined,
      text,
      ranges: bubbleRanges.map((item) => ({
        startContainer: item.startContainer,
        startOffset: item.startOffset,
        endContainer: item.endContainer,
        endOffset: item.endOffset,
      })),
      textNodes: boundTextNodes,
    };

    return {
      text,
      segments,
      role,
      timestamp,
      inCodeBlock: allInCodeBlock,
      rect,
      binding,
    };
  }

  return null;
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

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

function escapeAutolinkRemainder(value: string): string {
  return escapeMarkdownTextChunk(value)
    .replace(/@/g, "`@`")
    .replace(/\b(www)\./gi, "$1`.`");
}

function breakGfmAutolinkLiteral(autolink: string): string {
  // Split GFM autolink tokens at punctuation (`:`, `.`, `@`) using single-character inline code
  // spans so neither `remark-gfm`'s post-unescape autolink pass nor `SafeMarkdown`'s inline
  // code URL/path linkifier activates, while keeping exact literal `textContent`.
  if (/:\/\//.test(autolink)) {
    const colonIndex = autolink.indexOf("://");
    const scheme = escapeMarkdownTextChunk(autolink.slice(0, colonIndex));
    const rest = escapeAutolinkRemainder(autolink.slice(colonIndex + 1));
    return `${scheme}\`:\`${rest}`;
  }
  if (/^mailto:/i.test(autolink)) {
    const rest = escapeAutolinkRemainder(autolink.slice("mailto:".length));
    return `${autolink.slice(0, 6)}\`:\`${rest}`;
  }
  if (/^www\./i.test(autolink)) {
    return `${autolink.slice(0, 3)}\`.\`${escapeAutolinkRemainder(autolink.slice(4))}`;
  }
  const atIndex = autolink.indexOf("@");
  if (atIndex > 0) {
    return `${escapeMarkdownTextChunk(autolink.slice(0, atIndex))}\`@\`${escapeAutolinkRemainder(autolink.slice(atIndex + 1))}`;
  }
  return escapeMarkdownTextChunk(autolink);
}

const GFM_AUTOLINK_LITERAL_RE =
  /(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s<>()[\]]+|mailto:[^\s<>()[\]]+|\bwww\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+[^\s<>()[\]]*|[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)/gi;

function escapeMarkdownTextChunk(chunk: string): string {
  return chunk
    .replace(/\\/g, "\\\\")
    .replace(/([<>`~[\]*_|#])/g, "\\$1")
    .replace(/!\\\[/g, "\\!\\[")
    .replace(/&(?=(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);)/g, "\\&");
}

/**
 * Escape CommonMark and GFM metacharacters so quoted prose renders literally under
 * SafeMarkdown without re-activating headings, code fences, links, images, autolinks,
 * lists, tables, or raw HTML stripping.
 */
function escapeMarkdownLiteral(value: string): string {
  return value
    .split("\n")
    .map((line) => {
      if (!line) return "";
      let result = "";
      let lastIndex = 0;
      GFM_AUTOLINK_LITERAL_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = GFM_AUTOLINK_LITERAL_RE.exec(line)) !== null) {
        if (match.index > lastIndex) {
          result += escapeMarkdownTextChunk(line.slice(lastIndex, match.index));
        }
        result += breakGfmAutolinkLiteral(match[0]);
        lastIndex = match.index + match[0].length;
      }
      if (lastIndex < line.length) {
        result += escapeMarkdownTextChunk(line.slice(lastIndex));
      }
      result = result
        .replace(/^([ \t]*)([-+=])(?=[ \t]|$|\2)/g, "$1\\$2")
        .replace(/^([ \t]*\d{1,9})([.)])(?=[ \t]|$)/g, "$1\\$2");
      if (/^(?: {4,}|\t)/.test(result)) {
        result = result.startsWith("\t")
          ? `\u00a0   ${result.slice(1)}`
          : `\u00a0${result.slice(1)}`;
      }
      return result;
    })
    .join("\n");
}

function longestCharRun(value: string, char: "`" | "~"): number {
  let longest = 0;
  let current = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === char) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}

function serializeFencedCodeLiteral(code: string): string {
  const maxTicks = longestCharRun(code, "`");
  const maxTildes = longestCharRun(code, "~");
  const fence =
    maxTicks === 0
      ? "```"
      : maxTildes === 0
        ? "~~~"
        : maxTicks <= maxTildes
          ? "`".repeat(Math.max(3, maxTicks + 1))
          : "~".repeat(Math.max(3, maxTildes + 1));
  return `${fence}\n${code}\n${fence}`;
}

function truncateSegmentsBeforeSerialize(
  segments: readonly QuoteContentSegment[],
  maxChars: number,
): { segments: QuoteContentSegment[]; truncated: boolean } {
  let remaining = maxChars;
  let truncated = false;
  const output: QuoteContentSegment[] = [];

  for (const segment of segments) {
    const normalized = normalizeNewlines(segment.text);
    const codePoints = Array.from(normalized);
    if (remaining <= 0) {
      if (codePoints.length > 0) truncated = true;
      break;
    }
    if (codePoints.length <= remaining) {
      output.push({ kind: segment.kind, text: normalized });
      remaining -= codePoints.length;
    } else {
      output.push({ kind: segment.kind, text: codePoints.slice(0, remaining).join("") });
      remaining = 0;
      truncated = true;
      break;
    }
  }

  return { segments: output, truncated };
}

export function formatTranscriptQuote({
  text,
  segments,
  inCodeBlock = false,
  role,
  agentLabel,
  timestamp,
  locale,
}: {
  text: string;
  segments?: readonly QuoteContentSegment[];
  inCodeBlock?: boolean;
  role: QuoteMessageRole;
  agentLabel?: string;
  timestamp?: string;
  locale: string;
}): string {
  const words = transcriptQuoteCopy(locale);
  const sourceSegments: readonly QuoteContentSegment[] =
    segments && segments.length > 0 ? segments : [{ kind: inCodeBlock ? "code" : "text", text }];

  // Always truncate BEFORE escaping/fencing so boundary markers are never split.
  const { segments: bounded, truncated } = truncateSegmentsBeforeSerialize(
    sourceSegments,
    QUOTE_MAX_CHARS,
  );

  const renderedBlocks = bounded.map((segment, index) => {
    const isLast = index === bounded.length - 1;
    if (segment.kind === "code") {
      const codeBody =
        truncated && isLast ? `${segment.text}${words.truncatedSuffix}` : segment.text;
      return serializeFencedCodeLiteral(codeBody);
    }
    const escapedText = escapeMarkdownLiteral(segment.text);
    return truncated && isLast ? `${escapedText}${words.truncatedSuffix}` : escapedText;
  });

  const body = renderedBlocks.join("\n\n");
  const quotedLines = body
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");

  const rawAuthor =
    role === "user" ? words.you : sanitizeSingleLine(agentLabel ?? "") || words.assistant;
  const safeAuthor = escapeMarkdownLiteral(sanitizeSingleLine(rawAuthor));
  const rawTime = formatQuoteTime(timestamp, locale);
  const safeTime = rawTime ? escapeMarkdownLiteral(sanitizeSingleLine(rawTime)) : undefined;
  const attribution = safeTime ? `— ${safeAuthor} · ${safeTime}` : `— ${safeAuthor}`;
  return `${quotedLines}\n>\n> ${attribution}`;
}

export function planQuoteDraftEdit(
  currentDraft: string,
  quoteBlock: string,
  selection: { start: number; end: number } | null,
): QuoteDraftEditPlan {
  if (!currentDraft.trim()) {
    const inserted = `${quoteBlock}\n\n`;
    return {
      text: inserted,
      caret: inserted.length,
      replaceStart: 0,
      replaceEnd: currentDraft.length,
      inserted,
    };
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

  const inserted = `${prefix}${quoteBlock}${suffix}`;
  const text = `${before}${inserted}${after}`;
  const caret = Math.min(text.length, before.length + prefix.length + quoteBlock.length + 2);
  return {
    text,
    caret,
    replaceStart: start,
    replaceEnd: end,
    inserted,
  };
}

export function insertQuoteIntoDraft(
  currentDraft: string,
  quoteBlock: string,
  selection: { start: number; end: number } | null,
): { text: string; caret: number } {
  const { text, caret } = planQuoteDraftEdit(currentDraft, quoteBlock, selection);
  return { text, caret };
}
