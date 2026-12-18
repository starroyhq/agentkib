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
    (match: string, option: string, secret: string) => {
      if (secret === "[REDACTED]") return match;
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

export function protectPublicText(value: string, count: { value: number }, home?: string): string {
  let output = value;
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

type Redactions = { value: number };
const maxDepth = 256;
const beginsJson = /^\s*[[{]/;

function parseStructured(value: string): unknown {
  if (!beginsJson.test(value)) return undefined;
  try {
    return JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function protectValue(
  value: unknown,
  count: Redactions,
  home: string | undefined,
  depth: number,
  key?: string,
): unknown {
  if (depth > maxDepth) throw new Error("Public content exceeds the redaction depth limit");
  if (key && isSensitiveSessionKey(key)) {
    if (value !== "[REDACTED]") count.value++;
    return "[REDACTED]";
  }
  if (typeof value === "string") {
    const nested = parseStructured(value);
    if (nested === undefined) return protectPublicText(value, count, home);
    const before = count.value;
    const result = protectValue(nested, count, home, depth + 1);
    return before === count.value ? value : JSON.stringify(result);
  }
  if (Array.isArray(value)) return value.map((item) => protectValue(item, count, home, depth + 1));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([childKey, child]) => [
          childKey,
          protectValue(child, count, home, depth + 1, childKey),
        ]),
    );
  return value;
}

/** Protect nested JSON strings as structure. A failed walk cannot produce public text. */
export function protectPublicValue(value: unknown, count: Redactions, home?: string): unknown {
  return protectValue(value, count, home, 0);
}

/** Public output after semantic projection, before any shortening or range calculation. */
export function protectPublicContent(
  value: string,
  { home, indent }: { home?: string; indent?: number } = {},
): { text: string; redacted: boolean } {
  const count = { value: 0 };
  const structure = parseStructured(value);
  const text =
    structure === undefined
      ? protectPublicText(value, count, home)
      : JSON.stringify(protectPublicValue(structure, count, home), null, indent);
  return { text: !indent && !count.value ? value : text, redacted: count.value > 0 };
}
