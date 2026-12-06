import type { FileHandle } from "node:fs/promises";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
const IMAGE_HEADER_LIMIT = 1024 * 1024;
const MAX_SIDE = 16_384;
const MAX_PIXELS = 100_000_000;

type RasterMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
type RasterVerification =
  | { status: "invalid" }
  | { status: "oversized" }
  | { status: "valid"; mime: RasterMime };
const IMAGE_EXTENSIONS = new Map<string, RasterMime>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

export function isArtifactRasterExtension(extension: string): boolean {
  return IMAGE_EXTENSIONS.has(extension);
}

async function readPrefix(handle: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await handle.read(buffer, filled, size - filled, filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

type Size = readonly [width: number, height: number];

function jpegSize(bytes: Buffer): Size | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length)
      return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (JPEG_SOF.has(marker) && length >= 8)
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    offset += length;
  }
}

function webpSize(bytes: Buffer): Size | undefined {
  if (
    bytes.length < 25 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WEBP"
  )
    return;
  const chunk = bytes.toString("latin1", 12, 16);
  const size = bytes.readUInt32LE(16);
  if (chunk === "VP8X" && size === 10 && bytes.length >= 30)
    return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  if (chunk === "VP8L" && size >= 5 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    if (bits >>> 29 === 0) return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (
    chunk === "VP8 " &&
    size >= 10 &&
    bytes.length >= 30 &&
    (bytes[20]! & 1) === 0 &&
    bytes[23] === 0x9d &&
    bytes[24] === 1 &&
    bytes[25] === 0x2a
  )
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
}

function rasterMime(bytes: Buffer): RasterMime | undefined {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "image/gif";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
    return "image/webp";
}

function imageSize(mime: RasterMime, bytes: Buffer): Size | undefined {
  switch (mime) {
    case "image/png":
      if (
        bytes.length >= 33 &&
        bytes.readUInt32BE(8) === 13 &&
        bytes.toString("latin1", 12, 16) === "IHDR"
      )
        return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
      return;
    case "image/gif":
      if (bytes.length >= 13) return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
      return;
    case "image/jpeg":
      return jpegSize(bytes);
    case "image/webp":
      return webpSize(bytes);
  }
}

/** Previews inspect the bytes. Opening in a native app also supplies the expected extension. */
export async function verifyArtifactRaster(
  handle: FileHandle,
  expectedExtension?: string,
): Promise<RasterVerification> {
  const prefix = await readPrefix(handle, 33);
  const mime = rasterMime(prefix);
  if (
    !mime ||
    (expectedExtension !== undefined && IMAGE_EXTENSIONS.get(expectedExtension) !== mime)
  )
    return { status: "invalid" };
  const size = imageSize(
    mime,
    mime === "image/jpeg" ? await readPrefix(handle, IMAGE_HEADER_LIMIT) : prefix,
  );
  if (!size || !size[0] || !size[1]) return { status: "invalid" };
  const [width, height] = size;
  return width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS
    ? { status: "oversized" }
    : { status: "valid", mime };
}

export async function hasPdfHeader(handle: FileHandle): Promise<boolean> {
  // Opening delegates MIME detection to the system, so require the PDF header on its first line.
  return /^%PDF-[12]\.\d(?:[\r\n])/.test((await readPrefix(handle, 10)).toString("latin1"));
}
