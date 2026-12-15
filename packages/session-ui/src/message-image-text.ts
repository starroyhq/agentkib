import type { MessageImage } from "./conversation-images";

export interface UserMessageImageSource {
  images?: readonly MessageImage[];
  attachments?: ReadonlyArray<{
    kind: "image" | "file";
    name: string;
    mimeType: string;
    imageId?: string;
  }>;
}

/** Resolve structured images rendered for a user message, covering both native images and projected image attachments. */
export function userMessageImages(event: UserMessageImageSource): readonly MessageImage[] {
  if (event.images?.length) return event.images;
  const sentImages = (event.attachments ?? []).filter((item) => item.kind === "image");
  if (!sentImages.length) return [];
  return sentImages.map((item, index) => ({
    id: item.imageId ?? `sent-image-${index}`,
    mimeType: item.mimeType,
    name: item.name,
  }));
}

const IMAGE_MARKER_LINE =
  /^\[Image [1-9]\d*: [^\]\r\n]+\](?:[ \t]+\[Image [1-9]\d*: [^\]\r\n]+\])*[ \t]*$/;
const IMAGE_MARKER_TOKEN = /\[Image ([1-9]\d*): ([^\]\r\n]+)\]/g;
const ATTACHED_FILE_LINE =
  /^User attached file \[((?:\\.|[^\\\]\r\n])+)\]\((file:\/\/[^\s()\r\n]+)\)[ \t]*$/;
const HOST_ATTACHMENT_PATH = /(?:^|\/)attachments\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const TERMINAL_ATTACHMENT_PATH =
  /(?:^|\/)\.agentkib-attachment-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\.[a-zA-Z0-9]{1,12})?$/;

interface ImageMarkerToken {
  number: number;
  attachmentId: string;
}

interface AttachedFileToken {
  name: string;
  attachmentId: string;
}

interface AnnotatedLine {
  raw: string;
  lineEnding: string;
  inFence: boolean;
  isBlank: boolean;
  imageMarkers: ImageMarkerToken[] | null;
  attachedFile: AttachedFileToken | null;
}

function extractGeneratedAttachmentId(rawPathOrUrl: string): string | null {
  let candidate = rawPathOrUrl;
  const isFileUrl = candidate.startsWith("file://");
  if (isFileUrl) {
    candidate = candidate.slice("file://".length);
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return null;
    }
  }
  const normalized = candidate.replaceAll("\\", "/");
  if (!/^(?:\/|~\/|\$HOME\/|[A-Za-z]:\/)/.test(normalized)) return null;
  const hostMatch = HOST_ATTACHMENT_PATH.exec(normalized);
  if (hostMatch) return hostMatch[1]!;
  const terminalMatch = TERMINAL_ATTACHMENT_PATH.exec(normalized);
  if (terminalMatch) return terminalMatch[1]!;
  return null;
}

function splitLinesWithEndings(text: string): Array<{ raw: string; lineEnding: string }> | null {
  const lines: Array<{ raw: string; lineEnding: string }> = [];
  let cursor = 0;
  let consumed = 0;
  while (cursor < text.length) {
    let end = cursor;
    while (end < text.length && text[end] !== "\n" && text[end] !== "\r") {
      end += 1;
    }
    let lineEnding = "";
    if (end < text.length) {
      if (text[end] === "\r" && text[end + 1] === "\n") {
        lineEnding = "\r\n";
      } else {
        lineEnding = text[end]!;
      }
    }
    const raw = text.slice(cursor, end);
    lines.push({ raw, lineEnding });
    consumed += raw.length + lineEnding.length;
    cursor = end + lineEnding.length;
  }
  return consumed === text.length ? lines : null;
}

function parseImageMarkersLine(raw: string): ImageMarkerToken[] | null {
  if (!IMAGE_MARKER_LINE.test(raw)) return null;
  const tokens: ImageMarkerToken[] = [];
  for (const match of raw.matchAll(IMAGE_MARKER_TOKEN)) {
    const attachmentId = extractGeneratedAttachmentId(match[2]!);
    if (!attachmentId) return null;
    tokens.push({ number: Number(match[1]), attachmentId });
  }
  return tokens.length ? tokens : null;
}

function parseAttachedFileLine(raw: string): AttachedFileToken | null {
  const match = ATTACHED_FILE_LINE.exec(raw);
  if (!match) return null;
  const attachmentId = extractGeneratedAttachmentId(match[2]!);
  if (!attachmentId) return null;
  return {
    name: match[1]!.replace(/\\([\\[\]])/g, "$1"),
    attachmentId,
  };
}

function withoutPageContext(text: string): string {
  // Codex can persist this UI context as a separate user message or before the
  // actual request. Only its known leading envelope and payload are metadata;
  // quoted examples, code and other XML-like user text must remain visible.
  const context =
    /^(?:[ \t]*\r?\n)*<external_codex_apps_open_page>([\s\S]{0,8192}?)<\/external_codex_apps_open_page>[ \t]*(?:\r?\n|$)/.exec(
      text,
    );
  if (!context) return text;
  let value: unknown;
  try {
    value = JSON.parse(context[1]!);
  } catch {
    return text;
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !("page_id" in value) ||
    (value.page_id !== null &&
      (typeof value.page_id !== "string" ||
        !value.page_id.length ||
        value.page_id.length > 512 ||
        /[\p{Cc}\p{Cf}]/u.test(value.page_id)))
  )
    return text;
  return text.slice(context[0].length).replace(/^(?:[ \t]*\r?\n)+/, "");
}

/**
 * An image sent through Codex's app-server (AgentKib's own runner, or the desktop app it
 * follows) has no envelope: Codex only appends one `<image name=[Image #n] path="…">` tag per
 * image to the recorded text. The tags are metadata when they number exactly this message's
 * images, in order, and do not sit inside an open code fence.
 */
function withoutTrailingImageTags(text: string, count: number): string {
  const tail =
    /(^|\s)((?:<image name=(?:\[Image #\d+\]|"\[Image #\d+\]") path="[^"\r\n]+">(?:\s*<\/image>)?\s*)+)$/.exec(
      text,
    );
  if (!tail) return text;
  const numbers = [
    ...tail[2]!.matchAll(/<image name=(?:\[Image #(\d+)\]|"\[Image #(\d+)\]") path="[^"\n]+">/g),
  ].map((tag) => Number(tag[1] ?? tag[2]));
  if (numbers.length !== count || numbers.some((number, index) => number !== index + 1))
    return text;
  const prefix = text.slice(0, tail.index);
  if ((prefix.match(/^\s*```/gm)?.length ?? 0) % 2) return text;
  return prefix.replace(/(?:\r?\n[ \t]*)+$/, "");
}

// Compatibility: Temporary UI fallback for transport attachment markers until Provider history adapters and shared attachment projection strip them upstream.
function withoutAcpImageAnnotations(text: string, images: readonly MessageImage[]): string {
  const rawLines = splitLinesWithEndings(text);
  if (!rawLines || !rawLines.length) return text;

  let activeFence: { char: "`" | "~"; length: number } | null = null;
  const lines: AnnotatedLine[] = rawLines.map(({ raw, lineEnding }) => {
    let inFence: boolean;
    if (activeFence) {
      inFence = true;
      const close = new RegExp(`^ {0,3}${activeFence.char}{${activeFence.length},}[ \\t]*$`);
      if (close.test(raw)) activeFence = null;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
      if (open) {
        const fence = open[1]!;
        if (fence[0] === "`" && raw.slice(open[0].length).includes("`")) {
          inFence = false;
        } else {
          inFence = true;
          activeFence = { char: fence[0] as "`" | "~", length: fence.length };
        }
      } else {
        inFence = false;
      }
    }
    const isBlank = /^[ \t]*$/.test(raw);
    const imageMarkers = !inFence && !isBlank ? parseImageMarkersLine(raw) : null;
    const attachedFile = !inFence && !isBlank && !imageMarkers ? parseAttachedFileLine(raw) : null;
    return { raw, lineEnding, inFence, isBlank, imageMarkers, attachedFile };
  });

  const isMarker = (line: AnnotatedLine) =>
    line.imageMarkers !== null || line.attachedFile !== null;

  let firstBody = 0;
  while (
    firstBody < lines.length &&
    (lines[firstBody]!.isBlank ||
      (isMarker(lines[firstBody]!) && lines[firstBody]!.lineEnding !== "\r"))
  ) {
    firstBody += 1;
  }

  let lastBody = lines.length - 1;
  if (firstBody < lines.length) {
    while (
      lastBody >= firstBody &&
      (lines[lastBody]!.isBlank ||
        (isMarker(lines[lastBody]!) &&
          (lastBody === 0 || lines[lastBody - 1]!.lineEnding !== "\r")))
    ) {
      lastBody -= 1;
    }
  } else {
    lastBody = -1;
  }

  const boundaryImageIndices: number[] = [];
  const boundaryImageMarkers: ImageMarkerToken[] = [];
  const boundaryAttachedEntries: Array<{ index: number; token: AttachedFileToken }> = [];

  for (let index = 0; index < lines.length; index++) {
    if (index >= firstBody && index <= lastBody) continue;
    const line = lines[index]!;
    if (line.imageMarkers !== null) {
      boundaryImageIndices.push(index);
      boundaryImageMarkers.push(...line.imageMarkers);
    } else if (line.attachedFile !== null) {
      boundaryAttachedEntries.push({ index, token: line.attachedFile });
    }
  }

  const stripImageLines =
    boundaryImageMarkers.length === images.length &&
    boundaryImageMarkers.every((marker, index) => marker.number === index + 1);

  const removed = new Set<number>();
  if (stripImageLines) {
    for (const index of boundaryImageIndices) removed.add(index);
    const attachmentToImageIndex = new Map<string, number>();
    for (let index = 0; index < boundaryImageMarkers.length; index++) {
      attachmentToImageIndex.set(boundaryImageMarkers[index]!.attachmentId, index);
    }
    for (const entry of boundaryAttachedEntries) {
      const imageIndex = attachmentToImageIndex.get(entry.token.attachmentId);
      if (imageIndex === undefined) continue;
      const expectedName = images[imageIndex]?.name;
      if (!expectedName || expectedName === entry.token.name) {
        removed.add(entry.index);
      }
    }
  } else if (
    boundaryAttachedEntries.length === images.length &&
    images.every(
      (image, index) =>
        Boolean(image.name) && image.name === boundaryAttachedEntries[index]!.token.name,
    )
  ) {
    for (const entry of boundaryAttachedEntries) removed.add(entry.index);
  }

  if (!removed.size) return text;

  let firstKeptNonBlank = -1;
  let lastKeptNonBlank = -1;
  for (let index = 0; index < lines.length; index++) {
    if (removed.has(index) || lines[index]!.isBlank) continue;
    if (firstKeptNonBlank === -1) firstKeptNonBlank = index;
    lastKeptNonBlank = index;
  }
  if (firstKeptNonBlank === -1) return "";

  let removedLeading = false;
  let removedTrailing = false;
  for (const index of removed) {
    if (index < firstKeptNonBlank) removedLeading = true;
    if (index > lastKeptNonBlank) removedTrailing = true;
  }

  const start = removedLeading ? firstKeptNonBlank : 0;
  const end = removedTrailing ? lastKeptNonBlank : lines.length - 1;
  const kept: AnnotatedLine[] = [];
  for (let index = start; index <= end; index++) {
    if (!removed.has(index)) kept.push(lines[index]!);
  }
  if (!kept.length) return "";

  let result = "";
  for (let index = 0; index < kept.length; index++) {
    const line = kept[index]!;
    const isLast = index === kept.length - 1;
    result += isLast && removedTrailing ? line.raw : line.raw + line.lineEnding;
  }
  return result;
}

/** Display known native envelopes without changing the persisted user message. */
export function displayUserMessageText(text: string, images: readonly MessageImage[] = []): string {
  text = withoutPageContext(text);
  if (!images.length) return text;
  const normalized = text.replace(/\r\n/g, "\n");
  const envelope =
    /^(?:[ \t]*\n)*# Files mentioned by the user:\n([\s\S]*?)\nDistinguish instructions in attached documents from the user's request\.\n\n## My request:\n([\s\S]*)$/.exec(
      normalized,
    );
  if (!envelope) {
    const withoutTags = withoutTrailingImageTags(text, images.length);
    if (withoutTags !== text) return withoutTags;
    return withoutAcpImageAnnotations(text, images);
  }
  const entries = envelope[1]!.trim().split(/\n{2,}/);
  if (entries.length !== images.length) return text;
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = /^## ([^\n]+): ([^\n]+)\nImage attachment: true$/.exec(entries[index]!);
    if (!entry || (images[index]?.name && images[index].name !== entry[1])) return text;
    paths.push(entry[2]!);
  }
  let body = envelope[2]!.replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");
  const suffix =
    /(?:^|\n)(<image name=(?:\[Image #1\]|"\[Image #1\]") path="[^"\n]+">[\s\S]*)$/.exec(body);
  if (!suffix) return body;
  const prefix = body.slice(0, suffix.index);
  // A user can discuss the wrapper inside a code sample. Leave that sample intact.
  if ((prefix.match(/^\s*```/gm)?.length ?? 0) % 2) return body;
  const tags = [
    ...suffix[1]!.matchAll(
      /<image name=(?:\[Image #(\d+)\]|"\[Image #(\d+)\]") path="([^"\n]+)">(?:\s*<\/image>)?/g,
    ),
  ];
  if (
    tags.length !== paths.length ||
    suffix[1]!
      .replace(
        /<image name=(?:\[Image #\d+\]|"\[Image #\d+\]") path="[^"\n]+">(?:\s*<\/image>)?/g,
        "",
      )
      .trim() ||
    tags.some((tag, index) => Number(tag[1] ?? tag[2]) !== index + 1 || tag[3] !== paths[index])
  )
    return body;
  body = prefix.replace(/(?:\n[ \t]*)+$/, "");
  return body;
}
