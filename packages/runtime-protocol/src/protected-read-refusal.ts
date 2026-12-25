const categories = [
  "revoked",
  "denied",
  "workspace-mismatch",
  "ineligible",
  "conflict",
  "released",
  "temporary",
] as const;
export type ReadRefusalCategory = (typeof categories)[number];

declare const refusalCode: unique symbol;
export type ReadRefusalCode = string & { readonly [refusalCode]: true };
export type ReadRefusal = Readonly<{ category: ReadRefusalCategory; code: ReadRefusalCode }>;

function asRefusalCode(value: unknown): ReadRefusalCode | undefined {
  if (
    typeof value === "string" &&
    value.length <= 128 &&
    /^[a-z]/.test(value) &&
    !/[^a-z0-9_-]/.test(value)
  )
    return value as ReadRefusalCode;
}

function isReadRefusalCategory(value: unknown): value is ReadRefusalCategory {
  return categories.some((category) => category === value);
}

/** The host marks a deliberate denial. Exception messages are never refusal codes. */
export class HostReadRefusal extends Error {
  readonly refusal: ReadRefusal;

  constructor(code: string, category: ReadRefusalCategory = "conflict") {
    const opaque = asRefusalCode(code);
    if (!opaque) throw new TypeError("Expected a protocol refusal code");
    super(opaque);
    this.refusal = { category, code: opaque };
  }

  rpcData(): { detail: ReadRefusalCode; readRefusal: ReadRefusal } {
    return { detail: this.refusal.code, readRefusal: this.refusal };
  }
}

export function decodeReadRefusal(data: unknown): ReadRefusal | undefined {
  if (!data || typeof data !== "object" || !("readRefusal" in data)) return;
  const refusal = data.readRefusal;
  if (!refusal || typeof refusal !== "object" || !("code" in refusal)) return;
  const code = asRefusalCode(refusal.code);
  if (!code) return;
  const category =
    "category" in refusal && isReadRefusalCategory(refusal.category)
      ? refusal.category
      : "conflict";
  return { category, code };
}
