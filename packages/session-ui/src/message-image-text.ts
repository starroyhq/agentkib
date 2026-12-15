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

const ACP_IMAGE_MARKER_LINE =
  /^\[Image [1-9]\d*: (?:file:\/\/|\/|~\/|\$HOME\/|[A-Za-z]:[\\/])[^\]\r\n]+\](?:[ \t]+\[Image [1-9]\d*: (?:file:\/\/|\/|~\/|\$HOME\/|[A-Za-z]:[\\/])[^\]\r\n]+\])*[ \t]*$/;
const ACP_IMAGE_MARKER_NUMBER =
  /\[Image ([1-9]\d*): (?:file:\/\/|\/|~\/|\$HOME\/|[A-Za-z]:[\\/])[^\]\r\n]+\]/g;
const ACP_ATTACHED_FILE_LINE =
  /^User attached file \[((?:\\.|[^\\\]\r\n])+)\]\(file:\/\/[^\s()\r\n]+\)[ \t]*$/;

interface AnnotatedLine {
  raw: string;
  lineEnding: string;
  inFence: boolean;
  isBlank: boolean;
  imageNumbers: number[] | null;
  attachedFileName: string | null;
}

function splitLinesWithEndings(text: string): Array<{ raw: string; lineEnding: string }> {
  const lines: Array<{ raw: string; lineEnding: string }> = [];
  const pattern = /([^\r\n]*)(\r\n|\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match[0] === "" && match.index === text.length) break;
    lines.push({ raw: match[1]!, lineEnding: match[2]! });
    if (match[2] === "") break;
  }
  return lines;
}

function parseImageMarkersLine(raw: string): number[] | null {
  if (!ACP_IMAGE_MARKER_LINE.test(raw)) return null;
  return [...raw.matchAll(ACP_IMAGE_MARKER_NUMBER)].map((match) => Number(match[1]));
}

function parseAttachedFileLine(raw: string): string | null {
  const match = ACP_ATTACHED_FILE_LINE.exec(raw);
  if (!match) return null;
  return match[1]!.replace(/\\([\\[\]])/g, "$1");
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

/**
 * Strip ACP/Devin transport-layer image annotations (`[Image N: <path>]` and
 * `User attached file [<name>](file://...)`) when they sit at the leading/trailing boundaries
 * outside code fences, number strictly 1..N, and match the message's structured `images`.
 */
function withoutAcpImageAnnotations(text: string, images: readonly MessageImage[]): string {
  const rawLines = splitLinesWithEndings(text);
  if (!rawLines.length) return text;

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
    const imageNumbers = !inFence && !isBlank ? parseImageMarkersLine(raw) : null;
    const attachedFileName =
      !inFence && !isBlank && !imageNumbers ? parseAttachedFileLine(raw) : null;
    return { raw, lineEnding, inFence, isBlank, imageNumbers, attachedFileName };
  });

  const isMarker = (line: AnnotatedLine) =>
    line.imageNumbers !== null || line.attachedFileName !== null;

  let firstBody = 0;
  while (firstBody < lines.length && (lines[firstBody]!.isBlank || isMarker(lines[firstBody]!))) {
    firstBody += 1;
  }

  let lastBody = lines.length - 1;
  if (firstBody < lines.length) {
    while (lastBody >= firstBody && (lines[lastBody]!.isBlank || isMarker(lines[lastBody]!))) {
      lastBody -= 1;
    }
  } else {
    lastBody = -1;
  }

  const boundaryImageIndices: number[] = [];
  const boundaryImageNumbers: number[] = [];
  const boundaryAttachedIndices: number[] = [];
  const boundaryAttachedNames: string[] = [];

  for (let index = 0; index < lines.length; index++) {
    if (index >= firstBody && index <= lastBody) continue;
    const line = lines[index]!;
    if (line.imageNumbers !== null) {
      boundaryImageIndices.push(index);
      boundaryImageNumbers.push(...line.imageNumbers);
    } else if (line.attachedFileName !== null) {
      boundaryAttachedIndices.push(index);
      boundaryAttachedNames.push(line.attachedFileName);
    }
  }

  const stripImageLines =
    boundaryImageNumbers.length === images.length &&
    boundaryImageNumbers.every((number, index) => number === index + 1);
  const stripAttachedLines =
    boundaryAttachedNames.length === images.length &&
    boundaryAttachedNames.every(
      (name, index) => !images[index]?.name || images[index].name === name,
    );

  if (!stripImageLines && !stripAttachedLines) return text;

  const removed = new Set<number>();
  if (stripImageLines) {
    for (const index of boundaryImageIndices) removed.add(index);
  }
  if (stripAttachedLines) {
    for (const index of boundaryAttachedIndices) removed.add(index);
  }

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
    const withoutCodexTags = withoutTrailingImageTags(text, images.length);
    if (withoutCodexTags !== text) return withoutCodexTags;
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
