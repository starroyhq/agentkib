type Range = { start: number; end: number };

function skipWhitespace(text: string, start: number): number {
  let index = start;
  while (/[ \t\r\n]/.test(text[index] ?? "")) index++;
  return index;
}

function endOfString(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if (text[index] === '"') return index + 1;
  }
  throw new Error("Invalid MCP JSON config");
}

function endOfValue(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return endOfString(text, start);
  if (first === "{" || first === "[") {
    let depth = 1;
    for (let index = start + 1; index < text.length; index++) {
      const value = text[index];
      if (value === '"') index = endOfString(text, index) - 1;
      else if (value === "{" || value === "[") depth++;
      else if ((value === "}" || value === "]") && --depth === 0) return index + 1;
    }
    throw new Error("Invalid MCP JSON config");
  }
  let end = start;
  while (end < text.length && !/[,\]}\t\r\n ]/.test(text[end]!)) end++;
  return end;
}

function serverRanges(text: string): Range[] {
  let cursor = skipWhitespace(text, skipWhitespace(text, 0) + 1);
  let arrayStart: number | undefined;
  while (text[cursor] === '"') {
    const keyEnd = endOfString(text, cursor);
    const name: unknown = JSON.parse(text.slice(cursor, keyEnd));
    const start = skipWhitespace(text, skipWhitespace(text, keyEnd) + 1);
    if (name === "servers") arrayStart = start;
    cursor = skipWhitespace(text, endOfValue(text, start));
    if (text[cursor] !== ",") break;
    cursor = skipWhitespace(text, cursor + 1);
  }
  if (arrayStart === undefined || text[arrayStart] !== "[")
    throw new Error("MCP server list changed");
  cursor = skipWhitespace(text, arrayStart + 1);
  const ranges: Range[] = [];
  while (text[cursor] !== "]") {
    const end = endOfValue(text, cursor);
    ranges.push({ start: cursor, end });
    cursor = skipWhitespace(text, end);
    if (text[cursor] === "]") break;
    if (text[cursor] !== ",") throw new Error("MCP server list changed");
    cursor = skipWhitespace(text, cursor + 1);
  }
  return ranges;
}

/** Splice an already validated document so untouched rows retain their exact text. */
export function editMcpConfigRow(text: string, index: number | undefined, entry: string | null) {
  const ranges = serverRanges(text);
  if (index === undefined) {
    const last = ranges.at(-1);
    if (!last || entry === null) throw new Error("MCP server list changed");
    return text.slice(0, last.end) + "," + entry + text.slice(last.end);
  }
  const range = ranges[index];
  if (!range) throw new Error("MCP server list changed");
  if (entry !== null) return text.slice(0, range.start) + entry + text.slice(range.end);
  const previous = ranges[index - 1];
  const next = ranges[index + 1];
  const comma = next
    ? skipWhitespace(text, range.end)
    : previous
      ? skipWhitespace(text, previous.end)
      : undefined;
  if (comma === undefined) return text.slice(0, range.start) + text.slice(range.end);
  if (text[comma] !== ",") throw new Error("MCP server list changed");
  return next
    ? text.slice(0, range.start) + text.slice(range.end, comma) + text.slice(comma + 1)
    : text.slice(0, comma) + text.slice(comma + 1, range.start) + text.slice(range.end);
}
