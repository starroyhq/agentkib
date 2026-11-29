export const MAX_MARKDOWN_LENGTH = 128 * 1024;
export const MAX_MARKDOWN_NESTING_DEPTH = 64;

const UNICODE_PUNCTUATION = /\p{P}|\p{S}/u;
const ENCODED_LINE_BREAK = /%(?:0[ad]|85|c2%85|e2%80%a[89])/i;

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
  return code === 0x0a || code === 0x0d || code === 0x85 || code === 0x2028 || code === 0x2029;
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
 * Strips C0/C1 control characters, line separators, and bidi controls before a local path is
 * exposed or written to the clipboard.
 */
export function sanitizeLocalPathForCopy(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!isUnsafeControlCode(code)) out += value[i];
  }
  return out.trim();
}

/**
 * Extracts a safe local path from a Markdown link target. Any target containing literal or encoded
 * line breaks is rejected so it is rendered as plain text rather than a path chip.
 */
export function extractSafeLocalPath(href: string | undefined): string | null {
  if (!href) return null;
  if (containsLineBreak(href)) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (ENCODED_LINE_BREAK.test(trimmed)) return null;

  let candidate: string;
  if (/^file:\/\//i.test(trimmed)) {
    const raw = trimmed.replace(/^file:\/\//i, "");
    try {
      candidate = decodeURIComponent(raw);
    } catch {
      candidate = raw;
    }
  } else {
    // Reject all other URI schemes (http, https, mailto, javascript, data, vbscript, etc.).
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
      return null;
    }
    candidate = trimmed;
  }

  if (containsLineBreak(candidate)) return null;
  const cleaned = sanitizeLocalPathForCopy(candidate);
  return cleaned || null;
}

/**
 * Linear-time pre-check before handing text to react-markdown / remark / rehype.
 * Catches oversized payloads and deeply nested blockquotes, lists, emphasis runs, or brackets
 * before recursive AST transforms or quadratic parser paths can freeze or overflow the stack.
 */
export function exceedsMarkdownLimits(
  text: string,
  maxLength = MAX_MARKDOWN_LENGTH,
  maxDepth = MAX_MARKDOWN_NESTING_DEPTH,
): boolean {
  if (text.length > maxLength) return true;

  const listIndents: number[] = [];
  let lastQuoteDepth = 0;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let fenceIndent = 0;
  let bracketDepth = 0;
  let emphasisDepth = 0;
  let codeSpanTicks = 0;

  let lineStart = 0;
  const len = text.length;
  while (lineStart <= len) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = len;
    const rawEnd =
      lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;

    let i = lineStart;
    let col = 0;
    while (i < rawEnd && (text[i] === " " || text[i] === "\t")) {
      col += text[i] === "\t" ? 4 - (col % 4) : 1;
      i += 1;
    }
    const leadingIndent = col;

    // Inside a fenced code block: only look for a matching closing fence.
    if (fenceChar !== null) {
      let f = i;
      let fCol = col;
      while (f < rawEnd && text[f] === ">") {
        f += 1;
        fCol += 1;
        while (f < rawEnd && (text[f] === " " || text[f] === "\t")) {
          fCol += text[f] === "\t" ? 4 - (fCol % 4) : 1;
          f += 1;
        }
      }
      if (fCol <= fenceIndent + 3 && f < rawEnd && text[f] === fenceChar) {
        let count = 0;
        let k = f;
        while (k < rawEnd && text[k] === fenceChar) {
          count += 1;
          k += 1;
        }
        while (k < rawEnd && (text[k] === " " || text[k] === "\t")) k += 1;
        if (count >= fenceLen && k === rawEnd) {
          fenceChar = null;
          fenceLen = 0;
          fenceIndent = 0;
        }
      }
      lineStart = lineEnd + 1;
      if (lineEnd === len) break;
      continue;
    }

    // Blank line resets paragraph-scoped inline state.
    if (i >= rawEnd) {
      bracketDepth = 0;
      emphasisDepth = 0;
      codeSpanTicks = 0;
      lineStart = lineEnd + 1;
      if (lineEnd === len) break;
      continue;
    }

    // Scan consecutive block container markers (blockquotes and list items).
    let quoteDepth = 0;
    let inlineListDepth = 0;
    let firstListIndent = -1;

    while (i < rawEnd) {
      while (i < rawEnd && (text[i] === " " || text[i] === "\t")) {
        col += text[i] === "\t" ? 4 - (col % 4) : 1;
        i += 1;
      }
      if (i >= rawEnd) break;
      const ch = text[i];

      if (ch === ">") {
        quoteDepth += 1;
        i += 1;
        col += 1;
        if (i < rawEnd && text[i] === " ") {
          i += 1;
          col += 1;
        }
        if (quoteDepth + inlineListDepth + listIndents.length > maxDepth) return true;
        continue;
      }

      if (ch === "-" || ch === "*" || ch === "+") {
        const next = i + 1 < rawEnd ? text[i + 1] : undefined;
        if (next === " " || next === "\t" || next === undefined) {
          if (firstListIndent === -1) firstListIndent = col;
          inlineListDepth += 1;
          i += 1;
          col += 1;
          if (i < rawEnd && (text[i] === " " || text[i] === "\t")) {
            col += text[i] === "\t" ? 4 - (col % 4) : 1;
            i += 1;
          }
          if (quoteDepth + inlineListDepth + listIndents.length > maxDepth) return true;
          continue;
        }
      }

      // Ordered list marker: 1..9 digits followed by '.' or ')' and whitespace/EOL.
      const code = ch.charCodeAt(0);
      if (code >= 48 && code <= 57) {
        let d = i;
        while (d < rawEnd && d - i < 9) {
          const dc = text.charCodeAt(d);
          if (dc < 48 || dc > 57) break;
          d += 1;
        }
        if (d > i && d < rawEnd && (text[d] === "." || text[d] === ")")) {
          const afterPunct = d + 1 < rawEnd ? text[d + 1] : undefined;
          if (afterPunct === " " || afterPunct === "\t" || afterPunct === undefined) {
            if (firstListIndent === -1) firstListIndent = col;
            inlineListDepth += 1;
            col += d + 1 - i;
            i = d + 1;
            if (i < rawEnd && (text[i] === " " || text[i] === "\t")) {
              col += text[i] === "\t" ? 4 - (col % 4) : 1;
              i += 1;
            }
            if (quoteDepth + inlineListDepth + listIndents.length > maxDepth) return true;
            continue;
          }
        }
      }

      break;
    }

    if (quoteDepth !== lastQuoteDepth) {
      listIndents.length = 0;
      lastQuoteDepth = quoteDepth;
    }
    if (inlineListDepth > 0) {
      while (listIndents.length > 0 && listIndents[listIndents.length - 1] >= firstListIndent) {
        listIndents.pop();
      }
      listIndents.push(firstListIndent);
      if (quoteDepth + listIndents.length + (inlineListDepth - 1) > maxDepth) return true;
    } else {
      while (listIndents.length > 0 && listIndents[listIndents.length - 1] >= col) {
        listIndents.pop();
      }
      if (quoteDepth + listIndents.length > maxDepth) return true;
    }

    // Check for opening code fence (only outside indented code blocks).
    if (i < rawEnd && (text[i] === "`" || text[i] === "~")) {
      const marker = text[i] as "`" | "~";
      let count = 0;
      let k = i;
      while (k < rawEnd && text[k] === marker) {
        count += 1;
        k += 1;
      }
      if (count >= 3) {
        let validFence = true;
        if (marker === "`") {
          for (let j = k; j < rawEnd; j += 1) {
            if (text[j] === "`") {
              validFence = false;
              break;
            }
          }
        }
        if (validFence) {
          fenceChar = marker;
          fenceLen = count;
          fenceIndent = col;
          bracketDepth = 0;
          emphasisDepth = 0;
          codeSpanTicks = 0;
          lineStart = lineEnd + 1;
          if (lineEnd === len) break;
          continue;
        }
      }
    }

    // Indented code block outside lists/blockquotes has no inline nesting.
    if (quoteDepth === 0 && listIndents.length === 0 && leadingIndent >= 4) {
      lineStart = lineEnd + 1;
      if (lineEnd === len) break;
      continue;
    }

    // Inline nesting scan (brackets, emphasis, strikethrough) outside code spans.
    for (let k = i; k < rawEnd; k += 1) {
      const ch = text[k];
      if (ch === "`") {
        let ticks = 0;
        while (k + ticks < rawEnd && text[k + ticks] === "`") ticks += 1;
        if (codeSpanTicks === 0) codeSpanTicks = ticks;
        else if (codeSpanTicks === ticks) codeSpanTicks = 0;
        k += ticks - 1;
        continue;
      }
      if (codeSpanTicks > 0) continue;
      if (ch === "\\") {
        k += 1;
        continue;
      }
      if (ch === "[") {
        bracketDepth += 1;
        if (bracketDepth > maxDepth) return true;
        continue;
      }
      if (ch === "]") {
        if (bracketDepth > 0) bracketDepth -= 1;
        continue;
      }
      if (ch === "*" || ch === "_" || ch === "~") {
        const runStart = k;
        while (k + 1 < rawEnd && text[k + 1] === ch) k += 1;
        const runLen = k - runStart + 1;
        const prev = runStart > i ? text[runStart - 1] : undefined;
        const next = k + 1 < rawEnd ? text[k + 1] : undefined;
        if (ch === "_" && isAsciiWordChar(prev) && isAsciiWordChar(next)) continue;

        const prevSpace = isWhitespaceChar(prev);
        const nextSpace = isWhitespaceChar(next);
        const prevPunct = isPunctuationChar(prev);
        const nextPunct = isPunctuationChar(next);
        const leftFlanking = !nextSpace && (!nextPunct || prevSpace || prevPunct);
        const rightFlanking = !prevSpace && (!prevPunct || nextSpace || nextPunct);
        const weight = ch === "~" ? 1 : runLen;

        if (leftFlanking && !rightFlanking) {
          emphasisDepth += weight;
          if (emphasisDepth > maxDepth) return true;
        } else if (rightFlanking && !leftFlanking) {
          emphasisDepth = Math.max(0, emphasisDepth - weight);
        } else if (leftFlanking && rightFlanking && ch === "*" && runLen > maxDepth) {
          return true;
        }
      }
    }

    lineStart = lineEnd + 1;
    if (lineEnd === len) break;
  }

  return false;
}
