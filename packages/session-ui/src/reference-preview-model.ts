import type { ConversationEvent, HistoryRecordKind } from "@agentkib/web-client";
import { displayUserMessageText } from "./message-image-text";

export const REFERENCE_COLLAPSE_LINES = 4;
export const REFERENCE_COLLAPSE_CHARS = 240;
export const REFERENCE_RICH_COLLAPSE_LINES = 3;
export const REFERENCE_RICH_COLLAPSE_CHARS = 120;
export const REFERENCE_NESTED_FOLD_DEPTH = 3;
export const REFERENCE_HOVER_OPEN_DELAY_MS = 160;
export const REFERENCE_HOVER_CLOSE_DELAY_MS = 120;
export const REFERENCE_JUMP_HIGHLIGHT_MS = 1800;

export type ReferencePreviewKind = "quote" | "unattributed" | "cross-session";
export type HistoryReferenceOrigin = "unverified" | "same-session" | "cross-session";
export type QuoteSourceResolutionStatus = "matched" | "ambiguous" | "missing";

export interface QuoteAttribution {
  author: string;
  timestampLabel?: string;
}

export interface ParsedCrossSessionReference {
  rawHeader: string;
  title: string | null;
  agent?: string;
  recordKind?: HistoryRecordKind;
  toolName?: string;
  content: string;
  sourceSessionId?: string;
}

export type MessageContentBlock =
  | { kind: "markdown"; text: string }
  | { kind: "cross-session-reference"; reference: ParsedCrossSessionReference };

export interface ReferenceBodyMetrics {
  lineCount: number;
  charCount: number;
  hasCodeBlock: boolean;
  hasNestedQuote: boolean;
  collapsible: boolean;
}

export interface QuoteSourceCandidate {
  eventId: string;
  orderIndex: number;
  turnId?: string | null;
  role: "user" | "assistant";
  timestamp?: string;
  formattedTime?: string;
  plainText: string;
  nonQuotedPlainText: string;
}

export interface ResolvedQuoteSource {
  eventId: string;
  turnId?: string | null;
  role: "user" | "assistant";
  timestamp?: string;
}

export type QuoteSourceResolution =
  | { status: "matched"; source: ResolvedQuoteSource }
  | { status: "ambiguous" | "missing"; source: null };

const KNOWN_HISTORY_KINDS = new Set<HistoryRecordKind>([
  "user",
  "assistant",
  "tool-input",
  "tool-output",
]);

const USER_AUTHOR_LABELS = new Set(["你", "You", "あなた"]);

const TRUNCATION_SUFFIXES = ["…（已截断）", "…（已截斷）", "… (truncated)", "…（省略）"] as const;

const TIME_TOKEN_RE =
  /^(?:\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?|(?:上午|下午|凌晨|中午|晚上|早上|傍晚|午前|午後)\s*\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}:\d{2}(?::\d{2})?\s*(?:上午|下午)|[0-9]{4}[-/年]\d{1,2}[-/月]\d{1,2}(?:日)?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)$/;

const CROSS_SESSION_OPEN_RE = /^\[History reference:\s*(.+?)\]\s*$/;
const CROSS_SESSION_CLOSE_RE = /^\[\/History reference\]\s*$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;

function looksLikeTimestampLabel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 48) return false;
  return TIME_TOKEN_RE.test(trimmed);
}

/**
 * Parse a trailing Quote v1 attribution paragraph (`— Author` or `— Author · Time`).
 * Only matches Unicode em-dash (`—`) so ordinary prose or list lines are never reclassified.
 */
export function parseQuoteAttribution(line: string): QuoteAttribution | null {
  const trimmed = line.replace(/\r\n?/g, "\n").trim();
  if (!trimmed || trimmed.includes("\n")) return null;
  const match = /^\u2014\s+(.+)$/.exec(trimmed);
  if (!match) return null;
  const body = match[1]!.trim();
  if (!body) return null;

  const separator = " · ";
  const splitIndex = body.lastIndexOf(separator);
  if (splitIndex > 0) {
    const candidateAuthor = body.slice(0, splitIndex).trim();
    const candidateTime = body.slice(splitIndex + separator.length).trim();
    if (candidateAuthor && looksLikeTimestampLabel(candidateTime)) {
      return { author: candidateAuthor, timestampLabel: candidateTime };
    }
  }
  return { author: body };
}

/**
 * Parse the header inside `[History reference: {title} · {agent} · {kind}( · {toolName})?]`
 * from right to left so titles containing ` · ` remain intact.
 */
export function parseCrossSessionHeader(
  rawHeader: string,
): Omit<ParsedCrossSessionReference, "rawHeader" | "content"> {
  const trimmed = rawHeader.trim();
  const parts = trimmed.split(" · ").map((part) => part.trim());
  let kindIndex = -1;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (KNOWN_HISTORY_KINDS.has(parts[index] as HistoryRecordKind)) {
      kindIndex = index;
      break;
    }
  }

  if (kindIndex >= 2) {
    const rawTitle = parts
      .slice(0, kindIndex - 1)
      .join(" · ")
      .trim();
    const agent = parts[kindIndex - 1] || undefined;
    const recordKind = parts[kindIndex] as HistoryRecordKind;
    const toolName =
      kindIndex + 1 < parts.length
        ? parts
            .slice(kindIndex + 1)
            .join(" · ")
            .trim() || undefined
        : undefined;
    return {
      title: rawTitle && rawTitle !== "Untitled" ? rawTitle : null,
      agent,
      recordKind,
      toolName,
    };
  }

  if (kindIndex === 1) {
    const rawTitle = parts[0]!.trim();
    const recordKind = parts[1] as HistoryRecordKind;
    const toolName = parts.length > 2 ? parts.slice(2).join(" · ").trim() || undefined : undefined;
    return {
      title: rawTitle && rawTitle !== "Untitled" ? rawTitle : null,
      recordKind,
      toolName,
    };
  }

  return {
    title: trimmed && trimmed !== "Untitled" ? trimmed : null,
  };
}

function advanceFenceState(
  line: string,
  fence: { char: "`" | "~"; length: number } | null,
): { char: "`" | "~"; length: number } | null {
  if (!fence) {
    const open = FENCE_OPEN_RE.exec(line);
    if (!open) return null;
    const marker = open[1]!;
    const char = marker[0] as "`" | "~";
    // CommonMark: backtick info strings cannot contain backticks.
    if (char === "`" && line.slice(open[0].length).includes("`")) return null;
    return { char, length: marker.length };
  }
  const trimmed = line.trim();
  if (
    trimmed.length >= fence.length &&
    trimmed.startsWith(fence.char.repeat(fence.length)) &&
    new RegExp(`^\\${fence.char}+$`).test(trimmed)
  ) {
    return null;
  }
  return fence;
}

/**
 * Split message text into standard Markdown segments and serialized cross-session
 * `[History reference: ...]...[/History reference]` blocks while ignoring fences.
 */
export function parseMessageContentBlocks(text: string): MessageContentBlock[] {
  if (!text.includes("[History reference:")) {
    return [{ kind: "markdown", text }];
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MessageContentBlock[] = [];
  const markdownLines: string[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;

  const flushMarkdown = () => {
    const joined = markdownLines.join("\n").replace(/^\n+|\n+$/g, "");
    markdownLines.length = 0;
    if (joined.trim()) {
      blocks.push({ kind: "markdown", text: joined });
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (fence) {
      markdownLines.push(line);
      fence = advanceFenceState(line, fence);
      continue;
    }

    const nextFence = advanceFenceState(line, null);
    if (nextFence) {
      markdownLines.push(line);
      fence = nextFence;
      continue;
    }

    const openMatch = CROSS_SESSION_OPEN_RE.exec(line);
    if (!openMatch) {
      markdownLines.push(line);
      continue;
    }

    let closeIndex = -1;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (CROSS_SESSION_CLOSE_RE.test(lines[cursor]!)) {
        closeIndex = cursor;
        break;
      }
    }

    if (closeIndex === -1) {
      markdownLines.push(line);
      continue;
    }

    flushMarkdown();
    const rawHeader = openMatch[1]!.trim();
    const content = lines.slice(index + 1, closeIndex).join("\n");
    blocks.push({
      kind: "cross-session-reference",
      reference: {
        rawHeader,
        ...parseCrossSessionHeader(rawHeader),
        content,
      },
    });
    index = closeIndex;
  }

  flushMarkdown();
  return blocks.length > 0 ? blocks : [{ kind: "markdown", text }];
}

export function measureReferenceBody(
  text: string,
  options: { hasCodeBlock?: boolean; hasNestedQuote?: boolean } = {},
): ReferenceBodyMetrics {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  const lineCount = normalized ? normalized.split("\n").length : 0;
  const charCount = [...normalized].length;
  const hasCodeBlock = Boolean(options.hasCodeBlock);
  const hasNestedQuote = Boolean(options.hasNestedQuote);
  const hasRichStructure = hasCodeBlock || hasNestedQuote;
  const collapsible =
    lineCount > REFERENCE_COLLAPSE_LINES ||
    charCount > REFERENCE_COLLAPSE_CHARS ||
    (hasRichStructure &&
      (lineCount > REFERENCE_RICH_COLLAPSE_LINES || charCount > REFERENCE_RICH_COLLAPSE_CHARS));

  return {
    lineCount,
    charCount,
    hasCodeBlock,
    hasNestedQuote,
    collapsible,
  };
}

function stripTruncationSuffix(value: string): string {
  let result = value.trim();
  for (const suffix of TRUNCATION_SUFFIXES) {
    if (result.endsWith(suffix)) {
      result = result.slice(0, -suffix.length).trimEnd();
      break;
    }
  }
  return result;
}

function stripMarkdownBlockquotes(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;
  for (const line of lines) {
    if (fence) {
      kept.push(line);
      fence = advanceFenceState(line, fence);
      continue;
    }
    const opened = advanceFenceState(line, null);
    if (opened) {
      kept.push(line);
      fence = opened;
      continue;
    }
    if (/^[ ]{0,3}>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

function stripAttributedBlockquotes(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (fence) {
      kept.push(line);
      fence = advanceFenceState(line, fence);
      index += 1;
      continue;
    }
    const opened = advanceFenceState(line, null);
    if (opened) {
      kept.push(line);
      fence = opened;
      index += 1;
      continue;
    }
    if (/^[ ]{0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^[ ]{0,3}>/.test(lines[index]!)) {
        quoteLines.push(lines[index]!.replace(/^[ ]{0,3}>[ ]?/, ""));
        index += 1;
      }
      const lastNonEmpty = [...quoteLines].reverse().find((item) => item.trim().length > 0);
      if (lastNonEmpty && parseQuoteAttribution(lastNonEmpty)) {
        continue;
      }
      kept.push(...quoteLines);
      continue;
    }
    kept.push(line);
    index += 1;
  }
  return kept.join("\n");
}

function normalizeMarkdownToSearchText(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, "\n")
    .replace(/^[ ]{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(/^[ ]{0,3}(?:>[ ]?)+/gm, "")
    .replace(/^[ ]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ ]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]+\)/g, "$1")
    .replace(/(`+)([^`\n]+)\1/g, "$2")
    .replace(/(\*{1,3}|~~)(?=\S)([^\n]+?)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)([^_\n]+?)\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeQuoteMatchText(value: string): string {
  return stripTruncationSuffix(value).replace(/\s+/g, " ").trim();
}

function formatCandidateTime(timestamp: string | undefined, locale: string): string | undefined {
  if (!timestamp) return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

export function resolveHistoryReferenceOrigin({
  sourceSessionId,
  currentSessionId,
}: {
  sourceSessionId?: string;
  currentSessionId?: string;
}): HistoryReferenceOrigin {
  const source = sourceSessionId?.trim();
  const current = currentSessionId?.trim();
  if (!source || !current) return "unverified";
  return source === current ? "same-session" : "cross-session";
}

export function buildQuoteSourceEventOrder(
  events: readonly ConversationEvent[],
): Map<string, number> {
  const order = new Map<string, number>();
  for (let index = 0; index < events.length; index += 1) {
    order.set(events[index]!.id, index);
  }
  return order;
}

export function buildQuoteSourceCandidates(
  events: readonly ConversationEvent[],
  locale: string,
): QuoteSourceCandidate[] {
  const candidates: QuoteSourceCandidate[] = [];
  for (let orderIndex = 0; orderIndex < events.length; orderIndex += 1) {
    const event = events[orderIndex]!;
    if (event.kind !== "user-message" && event.kind !== "agent-message") continue;
    if (event.questionnaire || event.worker_reports?.parts?.length) continue;
    const raw =
      event.kind === "user-message"
        ? displayUserMessageText(event.content ?? "", event.images ?? [])
        : (event.content ?? "");
    if (!raw.trim()) continue;

    const markdownOnly = parseMessageContentBlocks(raw)
      .filter((block): block is { kind: "markdown"; text: string } => block.kind === "markdown")
      .map((block) => block.text)
      .join("\n\n");
    const plainText = normalizeMarkdownToSearchText(stripAttributedBlockquotes(markdownOnly));
    const nonQuotedPlainText = normalizeMarkdownToSearchText(
      stripMarkdownBlockquotes(markdownOnly),
    );

    // Keep pure-quote and history-reference-only messages as non-searchable order anchors
    // so the unfiltered event sequence boundary is preserved even without an external order map.
    candidates.push({
      eventId: event.id,
      orderIndex,
      turnId: event.turn_id,
      role: event.kind === "user-message" ? "user" : "assistant",
      timestamp: event.timestamp,
      formattedTime: formatCandidateTime(event.timestamp, locale),
      plainText,
      nonQuotedPlainText,
    });
  }
  return candidates;
}

function toResolvedQuoteSource(candidate: QuoteSourceCandidate): ResolvedQuoteSource {
  return {
    eventId: candidate.eventId,
    turnId: candidate.turnId,
    role: candidate.role,
    timestamp: candidate.timestamp,
  };
}

export function resolveQuoteSourceResult({
  currentEventId,
  candidates,
  eventOrder,
  bodyText,
  author,
  timestampLabel,
}: {
  currentEventId?: string;
  candidates: readonly QuoteSourceCandidate[];
  eventOrder?: ReadonlyMap<string, number>;
  bodyText: string;
  author?: string;
  timestampLabel?: string;
}): QuoteSourceResolution {
  if (!author?.trim()) return { status: "missing", source: null };

  // Never open the whole window when the current message boundary is missing or unknown.
  if (!currentEventId) return { status: "ambiguous", source: null };
  const boundaryIndex = eventOrder
    ? eventOrder.get(currentEventId)
    : (() => {
        const idx = candidates.findIndex((candidate) => candidate.eventId === currentEventId);
        if (idx < 0) return undefined;
        const candidate = candidates[idx]!;
        return typeof candidate.orderIndex === "number" ? candidate.orderIndex : idx;
      })();
  if (boundaryIndex === undefined) return { status: "ambiguous", source: null };

  const preceding = candidates.filter((candidate, index) => {
    const candidateIndex = eventOrder
      ? (eventOrder.get(candidate.eventId) ??
        (typeof candidate.orderIndex === "number" ? candidate.orderIndex : undefined))
      : typeof candidate.orderIndex === "number"
        ? candidate.orderIndex
        : index;
    return candidateIndex !== undefined && candidateIndex < boundaryIndex;
  });
  if (preceding.length === 0) return { status: "missing", source: null };

  const expectedRole: "user" | "assistant" = USER_AUTHOR_LABELS.has(author.trim())
    ? "user"
    : "assistant";
  const roleScoped = preceding.filter((candidate) => candidate.role === expectedRole);
  if (roleScoped.length === 0) return { status: "missing", source: null };

  const needle = normalizeQuoteMatchText(bodyText);
  if (needle.length < 2) return { status: "ambiguous", source: null };

  const matchInField = (field: "nonQuotedPlainText" | "plainText") =>
    roleScoped.filter((candidate) => {
      const haystack = candidate[field];
      return haystack.length > 0 && haystack.includes(needle);
    });

  let matches = matchInField("nonQuotedPlainText");
  if (matches.length === 0) {
    matches = matchInField("plainText");
  }
  if (matches.length === 0) return { status: "missing", source: null };

  if (timestampLabel) {
    // Eliminate every candidate that explicitly conflicts with the attributed timestamp.
    const nonConflicting = matches.filter(
      (candidate) =>
        candidate.formattedTime === undefined || candidate.formattedTime === timestampLabel,
    );
    if (nonConflicting.length === 0) return { status: "missing", source: null };

    // Jump only when a single non-conflicting candidate is positively time-verified.
    const exactTimeMatches = nonConflicting.filter(
      (candidate) => candidate.formattedTime === timestampLabel,
    );
    if (nonConflicting.length !== 1 || exactTimeMatches.length !== 1) {
      return { status: "ambiguous", source: null };
    }
    return { status: "matched", source: toResolvedQuoteSource(exactTimeMatches[0]!) };
  }

  if (matches.length !== 1) return { status: "ambiguous", source: null };
  return { status: "matched", source: toResolvedQuoteSource(matches[0]!) };
}

export function resolveQuoteSource(
  params: Parameters<typeof resolveQuoteSourceResult>[0],
): ResolvedQuoteSource | null {
  return resolveQuoteSourceResult(params).source;
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const HAST_BLOCK_TAGS = new Set([
  "p",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "tr",
  "hr",
]);

function extractHastText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.type !== "element") return "";
  if (node.tagName === "br") return "\n";
  const children = node.children ?? [];
  const parts: string[] = [];
  for (const child of children) {
    const text = extractHastText(child);
    if (!text) continue;
    if (child.type === "element" && child.tagName && HAST_BLOCK_TAGS.has(child.tagName)) {
      if (parts.length > 0 && !parts[parts.length - 1]!.endsWith("\n")) {
        parts.push("\n");
      }
      parts.push(text.replace(/^\n+|\n+$/g, ""));
      parts.push("\n");
    } else {
      parts.push(text);
    }
  }
  return parts.join("");
}

function hasDescendantTag(node: HastNode, targetTag: string): boolean {
  for (const child of node.children ?? []) {
    if (child.type === "element") {
      if (child.tagName === targetTag || hasDescendantTag(child, targetTag)) return true;
    }
  }
  return false;
}

/**
 * Post-sanitization rehype plugin that annotates `<blockquote>` nodes with nesting depth,
 * parsed Quote v1 attribution metadata, and deterministic body collapse metrics.
 */
export function annotateReferenceBlockquotes() {
  return (tree: HastNode) => {
    const visit = (node: HastNode, quoteDepth: number) => {
      if (node.type === "element" && node.tagName === "blockquote") {
        const nextDepth = quoteDepth + 1;
        const children = node.children ?? [];
        const elementIndices: number[] = [];
        children.forEach((child, index) => {
          if (child.type === "element") elementIndices.push(index);
        });

        let attribution: QuoteAttribution | null = null;
        if (elementIndices.length >= 2) {
          const lastIndex = elementIndices[elementIndices.length - 1]!;
          const lastElement = children[lastIndex]!;
          if (lastElement.tagName === "p") {
            const parsed = parseQuoteAttribution(extractHastText(lastElement));
            if (parsed) {
              attribution = parsed;
              let cutFrom = lastIndex;
              while (
                cutFrom > 0 &&
                children[cutFrom - 1]!.type === "text" &&
                !(children[cutFrom - 1]!.value ?? "").trim()
              ) {
                cutFrom -= 1;
              }
              children.splice(cutFrom, lastIndex - cutFrom + 1);
            }
          }
        }

        const bodyText = extractHastText(node)
          .replace(/\r\n?/g, "\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        const metrics = measureReferenceBody(bodyText, {
          hasCodeBlock: hasDescendantTag(node, "pre"),
          hasNestedQuote: hasDescendantTag(node, "blockquote"),
        });

        node.properties = {
          ...(node.properties ?? {}),
          dataRefKind: attribution ? "quote" : "unattributed",
          dataRefDepth: nextDepth,
          ...(attribution ? { dataRefAuthor: attribution.author } : {}),
          ...(attribution?.timestampLabel ? { dataRefTime: attribution.timestampLabel } : {}),
          dataRefBodyText: bodyText,
          dataRefLineCount: metrics.lineCount,
          dataRefCharCount: metrics.charCount,
          dataRefHasCode: metrics.hasCodeBlock,
          dataRefHasNested: metrics.hasNestedQuote,
        };

        for (const child of children) {
          visit(child, nextDepth);
        }
        return;
      }

      for (const child of node.children ?? []) {
        visit(child, quoteDepth);
      }
    };

    visit(tree, 0);
  };
}
