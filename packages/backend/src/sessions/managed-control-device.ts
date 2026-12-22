export const validClaudeDeviceId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_:-]{1,256}$/.test(value);
