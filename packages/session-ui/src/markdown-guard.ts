export const MAX_MARKDOWN_LENGTH = 128 * 1024;
export const MAX_MARKDOWN_NESTING_DEPTH = 64;
export const MAX_PARAGRAPH_INLINE_DELIMITERS = 256;
export const MAX_PARAGRAPH_BRACKETS = 256;
export const MAX_PARAGRAPH_BACKTICK_RUNS = 256;
export const MAX_DOCUMENT_INLINE_DELIMITERS = 2_000;
export const MAX_MARKDOWN_AST_NODES = 10_000;

const UNICODE_PUNCTUATION = /\p{P}|\p{S}/u;

function isWhitespaceChar(ch: string | undefined): boolean {
  return (
    !ch || ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v"
  );
}

function isPunctuationChar(ch: string | undefined): boolean {
  return !!ch && UNICODE_PUNCTUATION.test(ch);
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isLineBreakCode(code: number): boolean {
  return (
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isUnsafeControlCode(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export function containsLineBreak(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isLineBreakCode(value.charCodeAt(i))) return true;
  }
  return false;
}

/**
 * Strips C0/C1 control characters, line separators, and bidi controls without trimming ordinary
 * spaces so valid POSIX paths (including paths ending with a space) stay intact.
 */
export function sanitizeLocalPathForCopy(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!isUnsafeControlCode(code)) out += value[i];
  }
  return out;
}

function parseHexByte(value: string, index: number): number {
  if (index + 2 >= value.length || value[index] !== "%") return -1;
  const hi = value.charCodeAt(index + 1);
  const lo = value.charCodeAt(index + 2);
  const hiVal =
    hi >= 48 && hi <= 57
      ? hi - 48
      : hi >= 65 && hi <= 70
        ? hi - 55
        : hi >= 97 && hi <= 102
          ? hi - 87
          : -1;
  const loVal =
    lo >= 48 && lo <= 57
      ? lo - 48
      : lo >= 65 && lo <= 70
        ? lo - 55
        : lo >= 97 && lo <= 102
          ? lo - 87
          : -1;
  return hiVal === -1 || loVal === -1 ? -1 : (hiVal << 4) | loVal;
}

/**
 * Decodes valid UTF-8 percent-encoded sequences into actual Unicode characters so line-break and
 * control checks operate on decoded characters instead of raw URI bytes (for example `久` =
 * `%E4%B9%85` ends with `%85` and is not U+0085 NEL). Malformed `%` escapes are left literal
 * without skipping valid percent sequences elsewhere in the path.
 */
function decodePercentEncoded(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    let out = "";
    for (let i = 0; i < raw.length;) {
      const b0 = parseHexByte(raw, i);
      if (b0 === -1) {
        out += raw[i];
        i += 1;
        continue;
      }
      if (b0 <= 0x7f) {
        out += String.fromCharCode(b0);
        i += 3;
        continue;
      }
      const seqBytes =
        b0 >= 0xc2 && b0 <= 0xdf
          ? 2
          : b0 >= 0xe0 && b0 <= 0xef
            ? 3
            : b0 >= 0xf0 && b0 <= 0xf4
              ? 4
              : 0;
      if (seqBytes > 0 && i + seqBytes * 3 <= raw.length) {
        try {
          out += decodeURIComponent(raw.slice(i, i + seqBytes * 3));
          i += seqBytes * 3;
          continue;
        } catch {
          // Malformed multi-byte sequence; fall through and keep literal '%'.
        }
      }
      out += raw[i];
      i += 1;
    }
    return out;
  }
}

/**
 * Extracts a safe local path from a Markdown link target. Line breaks are checked on actual
 * decoded Unicode characters so valid UTF-8 paths (such as `久.md` -> `%E4%B9%85.md`) stay intact
 * while literal or encoded line breaks are rejected and rendered as plain text.
 */
export function extractSafeLocalPath(href: string | undefined): string | null {
  if (!href) return null;
  if (containsLineBreak(href)) return null;
  const leadingTrimmed = href.trimStart();
  if (!leadingTrimmed || leadingTrimmed.startsWith("#")) return null;

  let rawPath: string;
  if (/^file:\/\//i.test(leadingTrimmed)) {
    rawPath = leadingTrimmed.replace(/^file:\/\//i, "");
  } else {
    // Reject all other URI schemes (http, https, mailto, javascript, data, vbscript, etc.).
    if (/^[a-z][a-z0-9+.-]*:/i.test(leadingTrimmed) && !/^[A-Za-z]:[\\/]/.test(leadingTrimmed)) {
      return null;
    }
    rawPath = href;
  }

  const candidate = decodePercentEncoded(rawPath);
  if (containsLineBreak(candidate)) return null;
  const cleaned = sanitizeLocalPathForCopy(candidate);
  return cleaned.trim() ? cleaned : null;
}

type BlockContainer = { kind: "blockquote" } | { kind: "list"; contentIndent: number };

interface InlineBudget {
  documentDelimiters: number;
}

function advanceColumn(col: number, ch: string): number {
  return ch === "\t" ? col + (4 - (col % 4)) : col + 1;
}

function isThematicBreak(line: string, start: number): boolean {
  if (start >= line.length) return false;
  const marker = line[start];
  if (marker !== "-" && marker !== "*" && marker !== "_") return false;
  let count = 0;
  for (let i = start; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === marker) count += 1;
    else if (ch !== " " && ch !== "\t") return false;
  }
  return count >= 3;
}

function isAtxHeading(line: string, start: number): { contentStart: number } | null {
  if (start >= line.length || line[start] !== "#") return null;
  let i = start;
  while (i < line.length && line[i] === "#" && i - start < 7) i += 1;
  const hashes = i - start;
  if (hashes < 1 || hashes > 6) return null;
  if (i < line.length && line[i] !== " " && line[i] !== "\t") return null;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return { contentStart: i };
}

function matchCodeFenceOpen(line: string, start: number): { char: "`" | "~"; len: number } | null {
  if (start >= line.length) return null;
  const marker = line[start];
  if (marker !== "`" && marker !== "~") return null;
  let i = start;
  while (i < line.length && line[i] === marker) i += 1;
  const len = i - start;
  if (len < 3) return null;
  if (marker === "`") {
    for (let j = i; j < line.length; j += 1) {
      if (line[j] === "`") return null;
    }
  }
  return { char: marker, len };
}

function isCodeFenceClose(line: string, start: number, char: "`" | "~", minLen: number): boolean {
  if (start >= line.length || line[start] !== char) return false;
  let i = start;
  while (i < line.length && line[i] === char) i += 1;
  if (i - start < minLen) return false;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i === line.length;
}

function matchListMarker(
  line: string,
  start: number,
  col: number,
  interruptingParagraph: boolean,
): { nextIndex: number; nextCol: number; contentIndent: number } | null {
  if (start >= line.length) return null;
  const ch = line[start];
  let markerEnd = -1;
  let markerColEnd = col;
  let isOrderedOne = false;

  if (ch === "-" || ch === "*" || ch === "+") {
    markerEnd = start + 1;
    markerColEnd = col + 1;
  } else {
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) {
      let d = start;
      while (d < line.length && d - start < 9) {
        const dc = line.charCodeAt(d);
        if (dc < 48 || dc > 57) break;
        d += 1;
      }
      if (d > start && d < line.length && (line[d] === "." || line[d] === ")")) {
        isOrderedOne = d === start + 1 && line[start] === "1";
        markerEnd = d + 1;
        markerColEnd = col + (markerEnd - start);
      }
    }
  }
  if (markerEnd === -1) return null;
  if (markerEnd < line.length && line[markerEnd] !== " " && line[markerEnd] !== "\t") return null;

  let i = markerEnd;
  let c = markerColEnd;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) {
    c = advanceColumn(c, line[i]);
    i += 1;
  }
  const blankAfterMarker = i === line.length;
  // CommonMark §5.2: an empty list item or ordered list not starting at 1 cannot interrupt a paragraph.
  if (interruptingParagraph) {
    if (blankAfterMarker) return null;
    if (ch !== "-" && ch !== "*" && ch !== "+" && !isOrderedOne) return null;
  }
  const padding = c - markerColEnd;
  const effectivePadding = blankAfterMarker || padding > 4 ? 1 : padding;
  const contentIndent = markerColEnd + effectivePadding;

  // Advance index/col only to the start of item content (at most effectivePadding columns).
  let contentIndex = markerEnd;
  let contentCol = markerColEnd;
  while (contentIndex < line.length && contentCol < contentIndent) {
    const step = line[contentIndex];
    if (step !== " " && step !== "\t") break;
    const nextC = advanceColumn(contentCol, step);
    if (nextC > contentIndent) break;
    contentCol = nextC;
    contentIndex += 1;
  }
  return { nextIndex: contentIndex, nextCol: contentCol, contentIndent };
}

function splitTableRowCells(line: string): string[] | null {
  if (!line.includes("|")) return null;
  const cells: string[] = [];
  let current = "";
  let codeSpanTicks = 0;

  // Pre-index backtick runs so unclosed backticks inside a table row don't swallow pipe separators.
  const backticks = indexBacktickRuns(line);
  const cursors = new Map<number, number>();

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (codeSpanTicks === 0 && ch === "\\") {
      current += ch;
      if (i + 1 < line.length) {
        current += line[i + 1];
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
      if (codeSpanTicks === 0) {
        const closePos = findClosingBacktickRun(backticks, cursors, ticks, i);
        if (closePos !== -1) {
          current += line.slice(i, closePos + ticks);
          i = closePos + ticks - 1;
          continue;
        }
      }
      current += line.slice(i, i + ticks);
      i += ticks - 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current);

  if (cells.length > 0 && cells[0].trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.length > 0 ? cells : null;
}

function isGfmTableDelimiterRow(line: string): number {
  const cells = splitTableRowCells(line);
  if (!cells || cells.length === 0) return 0;
  for (const rawCell of cells) {
    const cell = rawCell.trim();
    if (!cell || !/^:?-+:?$/.test(cell)) return 0;
  }
  return cells.length;
}

function indexBacktickRuns(content: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "\\") {
      i += 1;
      continue;
    }
    if (content[i] !== "`") continue;
    const start = i;
    while (i + 1 < content.length && content[i + 1] === "`") i += 1;
    const len = i - start + 1;
    let list = runs.get(len);
    if (!list) {
      list = [];
      runs.set(len, list);
    }
    list.push(start);
  }
  return runs;
}

function findClosingBacktickRun(
  runs: Map<number, number[]>,
  cursors: Map<number, number>,
  tickLen: number,
  openPos: number,
): number {
  const list = runs.get(tickLen);
  if (!list) return -1;
  let cursor = cursors.get(tickLen) ?? 0;
  while (cursor < list.length && list[cursor] <= openPos) cursor += 1;
  cursors.set(tickLen, cursor);
  return cursor < list.length ? list[cursor] : -1;
}

function scanInlineBlock(
  content: string,
  baseDepth: number,
  maxDepth: number,
  budget: InlineBudget,
): boolean {
  const runs = indexBacktickRuns(content);
  const cursors = new Map<number, number>();
  let totalBacktickRuns = 0;
  for (const list of runs.values()) {
    totalBacktickRuns += list.length;
    if (totalBacktickRuns > MAX_PARAGRAPH_BACKTICK_RUNS) return true;
  }

  let bracketDepth = 0;
  let emphasisDepth = 0;
  let blockBrackets = 0;
  let blockEmphasisRuns = 0;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < content.length && content[i + ticks] === "`") ticks += 1;
      const closePos = findClosingBacktickRun(runs, cursors, ticks, i);
      if (closePos !== -1) {
        i = closePos + ticks - 1;
      } else {
        i += ticks - 1;
      }
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      blockBrackets += 1;
      budget.documentDelimiters += 1;
      if (
        baseDepth + bracketDepth > maxDepth ||
        blockBrackets > MAX_PARAGRAPH_BRACKETS ||
        budget.documentDelimiters > MAX_DOCUMENT_INLINE_DELIMITERS
      ) {
        return true;
      }
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      blockBrackets += 1;
      budget.documentDelimiters += 1;
      if (
        blockBrackets > MAX_PARAGRAPH_BRACKETS ||
        budget.documentDelimiters > MAX_DOCUMENT_INLINE_DELIMITERS
      ) {
        return true;
      }
      continue;
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const runStart = i;
      while (i + 1 < content.length && content[i + 1] === ch) i += 1;
      const runLen = i - runStart + 1;
      const prev = runStart > 0 ? content[runStart - 1] : undefined;
      const next = i + 1 < content.length ? content[i + 1] : undefined;
      if (ch === "_" && isAsciiWordChar(prev) && isAsciiWordChar(next)) continue;

      const prevSpace = isWhitespaceChar(prev);
      const nextSpace = isWhitespaceChar(next);
      const prevPunct = isPunctuationChar(prev);
      const nextPunct = isPunctuationChar(next);
      const leftFlanking = !nextSpace && (!nextPunct || prevSpace || prevPunct);
      const rightFlanking = !prevSpace && (!prevPunct || nextSpace || nextPunct);

      if (leftFlanking || rightFlanking) {
        blockEmphasisRuns += 1;
        budget.documentDelimiters += 1;
        if (
          blockEmphasisRuns > MAX_PARAGRAPH_INLINE_DELIMITERS ||
          budget.documentDelimiters > MAX_DOCUMENT_INLINE_DELIMITERS
        ) {
          return true;
        }
      }

      const weight = ch === "~" ? 1 : Math.ceil(runLen / 2);
      if (leftFlanking && !rightFlanking) {
        emphasisDepth += weight;
        if (baseDepth + emphasisDepth > maxDepth) return true;
      } else if (rightFlanking && !leftFlanking) {
        emphasisDepth = Math.max(0, emphasisDepth - weight);
      } else if (leftFlanking && rightFlanking && ch === "*" && baseDepth + weight > maxDepth) {
        return true;
      }
    }
  }
  return false;
}

function scanParagraphLines(
  lines: readonly string[],
  baseDepth: number,
  maxDepth: number,
  budget: InlineBudget,
): boolean {
  if (lines.length === 0) return false;

  // Detect GFM tables so brackets and emphasis inside table cells do not accumulate across cells or rows.
  let tableHeaderIndex = -1;
  let tableCols = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const delimCols = isGfmTableDelimiterRow(lines[i]);
    if (delimCols > 0) {
      const headerCells = splitTableRowCells(lines[i - 1]);
      if (headerCells && headerCells.length === delimCols) {
        tableHeaderIndex = i - 1;
        tableCols = delimCols;
        break;
      }
    }
  }

  if (tableHeaderIndex !== -1) {
    if (tableHeaderIndex > 0) {
      if (
        scanInlineBlock(lines.slice(0, tableHeaderIndex).join("\n"), baseDepth, maxDepth, budget)
      ) {
        return true;
      }
    }
    const headerCells = splitTableRowCells(lines[tableHeaderIndex]) ?? [];
    for (const cell of headerCells) {
      if (scanInlineBlock(cell, baseDepth, maxDepth, budget)) return true;
    }
    for (let r = tableHeaderIndex + 2; r < lines.length; r += 1) {
      const cells = splitTableRowCells(lines[r]);
      if (!cells) {
        if (scanInlineBlock(lines.slice(r).join("\n"), baseDepth, maxDepth, budget)) return true;
        break;
      }
      const limit = Math.min(cells.length, tableCols);
      for (let c = 0; c < limit; c += 1) {
        if (scanInlineBlock(cells[c], baseDepth, maxDepth, budget)) return true;
      }
    }
    return false;
  }

  return scanInlineBlock(lines.join("\n"), baseDepth, maxDepth, budget);
}

function splitMarkdownLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines.push(text.slice(start, i));
      start = i + 1;
    } else if (code === 13) {
      lines.push(text.slice(start, i));
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i += 1;
      start = i + 1;
    }
  }
  lines.push(text.slice(start));
  return lines;
}

/**
 * Linear-time CommonMark/GFM-aligned pre-check before handing text to react-markdown / remark.
 * Guards against oversized payloads, deep block/inline nesting, and quadratic inline backtracking.
 */
export function exceedsMarkdownLimits(
  text: string,
  maxLength = MAX_MARKDOWN_LENGTH,
  maxDepth = MAX_MARKDOWN_NESTING_DEPTH,
): boolean {
  if (text.length > maxLength) return true;

  const lines = splitMarkdownLines(text);
  const containers: BlockContainer[] = [];
  let fence: { char: "`" | "~"; len: number; containerDepth: number } | null = null;
  let inParagraph = false;
  let paraBaseDepth = 0;
  let paraLines: string[] = [];
  const budget: InlineBudget = { documentDelimiters: 0 };

  const flushParagraph = (): boolean => {
    if (!inParagraph) return false;
    const exceeded = scanParagraphLines(paraLines, paraBaseDepth, maxDepth, budget);
    inParagraph = false;
    paraLines = [];
    return exceeded;
  };

  for (const line of lines) {
    let i = 0;
    let col = 0;
    let matched = 0;

    // 1. Match existing open block containers (blockquotes and list items).
    while (matched < containers.length) {
      const container = containers[matched];
      if (container.kind === "blockquote") {
        let j = i;
        let c = col;
        while (j < line.length && c - col < 3 && (line[j] === " " || line[j] === "\t")) {
          const nextC = advanceColumn(c, line[j]);
          if (nextC - col > 3) break;
          c = nextC;
          j += 1;
        }
        if (j < line.length && line[j] === ">") {
          j += 1;
          c += 1;
          if (j < line.length && line[j] === " ") {
            j += 1;
            c += 1;
          }
          i = j;
          col = c;
          matched += 1;
          continue;
        }
        break;
      }

      // List container: stays open across blank lines or lines indented >= contentIndent.
      let j = i;
      let c = col;
      while (j < line.length && (line[j] === " " || line[j] === "\t")) {
        const nextC = advanceColumn(c, line[j]);
        if (nextC > container.contentIndent) break;
        c = nextC;
        j += 1;
      }
      if (j === line.length) {
        // Blank line keeps list container open.
        i = j;
        col = c;
        matched += 1;
        continue;
      }
      if (c >= container.contentIndent) {
        i = j;
        col = c;
        matched += 1;
        continue;
      }
      // Check if remaining spaces reach contentIndent (e.g. tab crossing contentIndent).
      if (line[j] === "\t" && advanceColumn(c, "\t") >= container.contentIndent) {
        col = advanceColumn(c, "\t");
        i = j + 1;
        matched += 1;
        continue;
      }
      break;
    }

    // 2. If a fenced code block's enclosing container closed, the fence ends too.
    if (fence !== null && matched < fence.containerDepth) {
      fence = null;
    }

    const baseCol = col;
    let firstNonSpace = i;
    let firstNonSpaceCol = col;
    while (
      firstNonSpace < line.length &&
      (line[firstNonSpace] === " " || line[firstNonSpace] === "\t")
    ) {
      firstNonSpaceCol = advanceColumn(firstNonSpaceCol, line[firstNonSpace]);
      firstNonSpace += 1;
    }
    const relIndent = firstNonSpaceCol - baseCol;

    // 3. Inside an open fenced code block: only look for a matching closing fence.
    if (fence !== null) {
      if (relIndent <= 3 && isCodeFenceClose(line, firstNonSpace, fence.char, fence.len)) {
        fence = null;
      }
      continue;
    }

    // 4. Blank line closes any open paragraph.
    if (firstNonSpace >= line.length) {
      if (flushParagraph()) return true;
      containers.length = matched;
      continue;
    }

    // 5. Indented code block (only when NOT continuing a paragraph) vs indented paragraph continuation.
    if (relIndent >= 4) {
      if (inParagraph) {
        paraLines.push(line.slice(i));
        continue;
      }
      containers.length = matched;
      continue;
    }

    // 6. Check block-level leaf/container starters at relIndent <= 3.
    if (isThematicBreak(line, firstNonSpace)) {
      if (flushParagraph()) return true;
      containers.length = matched;
      continue;
    }

    const heading = isAtxHeading(line, firstNonSpace);
    if (heading) {
      if (flushParagraph()) return true;
      containers.length = matched;
      if (scanInlineBlock(line.slice(heading.contentStart), containers.length, maxDepth, budget)) {
        return true;
      }
      continue;
    }

    const openFence = matchCodeFenceOpen(line, firstNonSpace);
    if (openFence) {
      if (flushParagraph()) return true;
      containers.length = matched;
      fence = { ...openFence, containerDepth: containers.length };
      continue;
    }

    // Check if this line opens any new blockquote or list container.
    const startsQuote = line[firstNonSpace] === ">";
    const firstList = startsQuote
      ? null
      : matchListMarker(line, firstNonSpace, firstNonSpaceCol, inParagraph);

    if (startsQuote || firstList) {
      if (flushParagraph()) return true;
      // Pop closed sibling/outer containers BEFORE pushing new ones.
      containers.length = matched;

      let cursor = firstNonSpace;
      let cursorCol = firstNonSpaceCol;
      let localBaseCol = baseCol;
      let openedFence = false;
      let handledLeaf = false;

      while (cursor < line.length) {
        let ns = cursor;
        let nsCol = cursorCol;
        while (ns < line.length && (line[ns] === " " || line[ns] === "\t")) {
          nsCol = advanceColumn(nsCol, line[ns]);
          ns += 1;
        }
        if (ns >= line.length) {
          cursor = ns;
          cursorCol = nsCol;
          break;
        }
        const indentHere = nsCol - localBaseCol;
        if (indentHere >= 4) {
          // Indented code block inside the newly opened container.
          handledLeaf = true;
          break;
        }
        if (isThematicBreak(line, ns)) {
          handledLeaf = true;
          break;
        }
        if (line[ns] === ">") {
          containers.push({ kind: "blockquote" });
          if (containers.length > maxDepth) return true;
          cursor = ns + 1;
          cursorCol = nsCol + 1;
          if (cursor < line.length && line[cursor] === " ") {
            cursor += 1;
            cursorCol += 1;
          }
          localBaseCol = cursorCol;
          continue;
        }
        const list = matchListMarker(line, ns, nsCol, false);
        if (list) {
          containers.push({ kind: "list", contentIndent: list.contentIndent });
          if (containers.length > maxDepth) return true;
          cursor = list.nextIndex;
          cursorCol = list.nextCol;
          localBaseCol = list.contentIndent;
          continue;
        }
        const nestedHeading = isAtxHeading(line, ns);
        if (nestedHeading) {
          if (
            scanInlineBlock(
              line.slice(nestedHeading.contentStart),
              containers.length,
              maxDepth,
              budget,
            )
          ) {
            return true;
          }
          handledLeaf = true;
          break;
        }
        const nestedFence = matchCodeFenceOpen(line, ns);
        if (nestedFence) {
          fence = { ...nestedFence, containerDepth: containers.length };
          openedFence = true;
          break;
        }
        cursor = ns;
        cursorCol = nsCol;
        break;
      }

      if (!openedFence && !handledLeaf && cursor < line.length) {
        inParagraph = true;
        paraBaseDepth = containers.length;
        paraLines = [line.slice(cursor)];
      }
      continue;
    }

    // 7. Plain paragraph line (either starting a new paragraph or continuing the current one).
    if (!inParagraph) {
      containers.length = matched;
      inParagraph = true;
      paraBaseDepth = containers.length;
      paraLines = [line.slice(firstNonSpace)];
    } else {
      paraLines.push(line.slice(firstNonSpace));
    }
  }

  return flushParagraph();
}
