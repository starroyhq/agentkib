export const MAX_MARKDOWN_LENGTH = 1024 * 1024;
export const MAX_MARKDOWN_NESTING_DEPTH = 64;
export const MAX_MARKDOWN_AST_NODES = 10_000;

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
