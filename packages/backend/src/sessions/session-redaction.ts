import { homedir } from "node:os";

const maximumBytes = 256 * 1024 * 1024;

const sensitiveKeys = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "cookies",
  "setcookie",
  "apikey",
  "apikeys",
  "accesskey",
  "accesskeys",
  "accesskeyid",
  "privatekey",
  "privatekeys",
  "token",
  "tokens",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "tokenvalue",
  "secret",
  "secrets",
  "clientsecret",
  "apisecret",
  "webhooksecret",
  "password",
  "passwords",
  "passwordhash",
  "passwd",
  "passphrase",
  "credential",
  "credentials",
  "databaseurl",
  "dsn",
]);
const normalizeKey = (key: string) => key.replace(/[^a-z\d]/gi, "").toLowerCase();
export function isSensitiveSessionKey(key: string): boolean {
  return sensitiveKeys.has(normalizeKey(key));
}
function redactPrefixedCredentials(value: string, count: { value: number }): string {
  return value.replace(
    /(^|[^A-Za-z0-9_-])(sk-|ghp_|github_pat_|xoxb-|xoxp-)([A-Za-z0-9_-]{12,})/gi,
    (_match, boundary: string) => {
      count.value += 1;
      return `${boundary}[REDACTED]`;
    },
  );
}

function sanitizeLine(line: string, count: { value: number }): string {
  let output = line;
  output = output.replace(
    /(--(?:api[-_]?key|access[-_]?token|auth[-_]?token|password|secret|credential)(?:=|\s+))([^\s'"`]+)/gi,
    (_match, option: string) => {
      count.value += 1;
      return `${option}[REDACTED]`;
    },
  );
  const keyValue = /(^|[\s,{;])([A-Za-z][A-Za-z\d _-]{0,80})(\s*[:=]\s*)([^,;}]*)/g;
  output = output.replace(
    keyValue,
    (match, before: string, key: string, delimiter: string, raw: string) => {
      if (!isSensitiveSessionKey(key)) return match;
      const value = raw.trim();
      if (!value || value.startsWith("[REDACTED]")) return match;
      count.value += 1;
      return `${before}${key}${delimiter}[REDACTED]`;
    },
  );
  output = output.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, (_match, scheme: string) => {
    count.value += 1;
    return `${scheme} [REDACTED]`;
  });
  return redactPrefixedCredentials(output, count);
}

function sanitizeText(value: string, count: { value: number }): string {
  let output = value;
  const home = homedir();
  if (home && output.includes(home)) {
    const occurrences = output.split(home).length - 1;
    output = output.replaceAll(home, "$HOME");
    count.value += occurrences;
  }
  const lines: string[] = [];
  let privateKeyEnd: string | undefined;
  for (const line of output.split("\n")) {
    if (privateKeyEnd) {
      if (line.trim().toUpperCase() === privateKeyEnd) privateKeyEnd = undefined;
      continue;
    }
    const marker = line
      .trim()
      .toUpperCase()
      .match(/^-----BEGIN (.*PRIVATE KEY)-----$/);
    if (marker) {
      lines.push("[REDACTED PRIVATE KEY]");
      privateKeyEnd = `-----END ${marker[1]}-----`;
      count.value += 1;
      continue;
    }
    lines.push(sanitizeLine(line, count));
  }
  return lines.join("\n");
}

export function sanitizeSessionText(value: string, redactions: { value: number }): string {
  return sanitizeText(value, redactions);
}

function sanitizeJson(
  value: unknown,
  count: { value: number },
  key?: string,
  embedded = false,
  depth = 0,
): unknown {
  if (depth > 64) throw new Error("Session redaction exceeded the nesting limit");
  if (key && isSensitiveSessionKey(key)) {
    count.value += 1;
    return "[REDACTED]";
  }
  if (typeof value === "string") {
    if (embedded && /^\s*[[{]/.test(value)) {
      const parsed = nestedJson(value);
      if (parsed !== undefined) {
        const before = count.value;
        const cleaned = sanitizeJson(parsed, count, undefined, embedded, depth + 1);
        return before === count.value ? value : JSON.stringify(cleaned);
      }
    }
    return sanitizeText(value, count);
  }
  if (Array.isArray(value))
    return value.map((item) => sanitizeJson(item, count, undefined, embedded, depth + 1));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([childKey, child]) => [
          childKey,
          sanitizeJson(child, count, childKey, embedded, depth + 1),
        ]),
    );
  return value;
}

export function sanitizeHandoffExport(content: string, format: "markdown" | "json"): string {
  if (Buffer.byteLength(content, "utf8") > maximumBytes)
    throw new Error("Handoff content exceeds 256 MiB");
  const redactions = { value: 0 };
  const sanitized =
    format === "markdown"
      ? sanitizeText(content, redactions)
      : `${JSON.stringify(sanitizeJson(JSON.parse(content), redactions), null, 2)}\n`;
  if (Buffer.byteLength(sanitized, "utf8") > maximumBytes)
    throw new Error("Handoff content exceeds 256 MiB");
  return sanitized;
}

function nestedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/** Tool result envelopes can contain serialized structured results inside text fields. */
export function sanitizeToolResult(text: string): string {
  const count = { value: 0 };
  const parsed = /^\s*[[{]/.test(text) ? nestedJson(text) : undefined;
  if (parsed === undefined) return sanitizeText(text, count);
  const cleaned = sanitizeJson(parsed, count, undefined, true);
  return count.value ? JSON.stringify(cleaned) : text;
}
