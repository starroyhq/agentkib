// Claude Code 2.1.334 marks completed, user-visible updates inside the
// signature envelope. "updates", duration and nonempty text also occur on
// private thinking. Only the explicit narration discriminator is evidence.
const MAX_SIGNATURE_CHARS = 64 * 1024;

function bytesField(bytes: Uint8Array, field: number): Uint8Array | undefined {
  let offset = 0;
  let result: Uint8Array | undefined;
  const varint = (maxBytes: number): number => {
    let value = 0;
    for (let index = 0; index < maxBytes && offset < bytes.length; index++) {
      const byte = bytes[offset++]!;
      value += (byte & 0x7f) * 2 ** (7 * index);
      if (byte < 0x80) return value;
    }
    return -1;
  };
  while (offset < bytes.length) {
    const tag = varint(5);
    if (tag < 8 || tag > 0xffffffff) return;
    const number = tag >>> 3;
    const wire = tag & 7;
    if (number === field && (wire !== 2 || result)) return;
    if (wire === 0) {
      if (varint(10) < 0) return;
      continue;
    }
    const size = wire === 1 ? 8 : wire === 2 ? varint(5) : wire === 5 ? 4 : -1;
    if (size < 0 || size > bytes.length - offset) return;
    if (number === field) result = bytes.subarray(offset, offset + size);
    offset += size;
  }
  return result;
}

const narration = Buffer.from("narration");

export function claudeVisibleUpdate(block: unknown): string | undefined {
  if (!block || typeof block !== "object") return;
  const { type, thinking, signature } = block as Record<string, unknown>;
  if (
    type !== "thinking" ||
    typeof thinking !== "string" ||
    typeof signature !== "string" ||
    signature.length > MAX_SIGNATURE_CHARS ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)
  )
    return;
  const envelope = Buffer.from(signature, "base64");
  const canonical = envelope.toString("base64");
  if (signature !== canonical && signature !== canonical.replace(/=+$/, "")) return;
  const signedData = bytesField(envelope, 2);
  const metadata = signedData && bytesField(signedData, 1);
  const kind = metadata && bytesField(metadata, 8);
  if (kind && narration.equals(kind) && thinking.trim()) return thinking;
}
