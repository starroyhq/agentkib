import {
  REMOTE_ERROR_CODES,
  SESSION_ATTACHMENT_LIMITS,
  SESSION_ATTACHMENT_RASTER_TYPES,
  sessionAttachmentMarkdown,
  type ConversationSentAttachment,
} from "@agentkib/runtime-protocol";
import { createHmac, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { readText } from "./files";
import { isReparseOrSymlink } from "./native-files";
import { canonicalize } from "./paths";
import { sanitizeSessionText } from "./session-handoff";
import { MAX_SESSION_IMAGE_BYTES } from "./session-images";
import {
  readSentAttachmentImage,
  sentAttachmentFileAvailable,
  type SentAttachmentFile,
} from "./session-sent-attachment-files";
import { projectWorkerDispatches } from "./orchestration/worker-dispatch-projection";
import type { WorkerDispatchAdapter } from "./orchestration/worker-dispatch-proof";
import { projectWorkerReports } from "./worker-report-ledger";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MARKER_ID = /\/([a-f0-9-]{36})(?:\.[a-zA-Z0-9]{1,12})?\)$/;
const IMAGE_MARKER_LINE =
  /^\[Image [1-9]\d*: [^\]\r\n]+\](?:[ \t]+\[Image [1-9]\d*: [^\]\r\n]+\])*[ \t]*$/;
const IMAGE_MARKER_TOKEN = /\[Image ([1-9]\d*): ([^\]\r\n]+)\]/g;
const IMAGE_PREFIX = "sent-attachment-v1-";
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_REFERENCES = 4096;
const REFERENCE_TTL = 15 * 60 * 1000;
const indexItem = z.object({
  id: z.string().regex(UUID),
  sessionId: z.string().min(1).max(256),
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\x00-\x1f\\/]+$/),
  mime: z
    .string()
    .max(255)
    .regex(/^[\w.+-]+\/[\w.+-]+$/),
  size: z.number().int().positive().max(SESSION_ATTACHMENT_LIMITS.fileBytes),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  sent: z.literal(true),
  terminalCopy: z
    .object({
      cwd: z.string().max(4096),
      directory: z.string(),
      file: z.string(),
      dev: z.string().regex(/^\d+$/),
      ino: z.string().regex(/^\d+$/),
    })
    .optional(),
});
type IndexItem = z.infer<typeof indexItem>;
type Location = "host" | "terminal";
type Match = { root: string; item: IndexItem; location: Location; file: SentAttachmentFile };
type ImageReference = { match: Match; expiresAt: number };
type ImageMarkerToken = { number: number; rawPath: string };
type AnnotatedImageLine = {
  raw: string;
  lineEnding: string;
  inFence: boolean;
  isBlank: boolean;
  imageMarkers: ImageMarkerToken[] | null;
};
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function splitLinesWithEndings(text: string): Array<{ raw: string; lineEnding: string }> {
  const lines: Array<{ raw: string; lineEnding: string }> = [];
  let cursor = 0;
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
    lines.push({ raw: text.slice(cursor, end), lineEnding });
    cursor = end + lineEnding.length;
  }
  return lines;
}

function parseImageMarkersLine(raw: string): ImageMarkerToken[] | null {
  if (!IMAGE_MARKER_LINE.test(raw)) return null;
  const tokens: ImageMarkerToken[] = [];
  for (const match of raw.matchAll(IMAGE_MARKER_TOKEN)) {
    tokens.push({ number: Number(match[1]), rawPath: match[2]! });
  }
  return tokens.length ? tokens : null;
}

function expectedImageMarkerPaths(file: SentAttachmentFile): Set<string> {
  const fullPath = path.join(file.directory, file.filename);
  const fileUrl = pathToFileURL(fullPath).href;
  const redactedPath = sanitizeSessionText(fullPath, { value: 0 });
  const redactedUrl = sanitizeSessionText(fileUrl, { value: 0 });
  const candidates = new Set<string>([fullPath, fileUrl, redactedPath, redactedUrl]);
  if (process.platform === "win32") {
    candidates.add(fullPath.replaceAll("\\", "/"));
    candidates.add(redactedPath.replaceAll("\\", "/"));
  }
  return candidates;
}

/**
 * Strip leading/trailing `[Image N: <path>]` lines only when every boundary marker numbers
 * `1..k` sequentially and matches the exact verified path (including upload UUID) of the
 * corresponding image attachment projected for this event. Unverified markers remain verbatim.
 */
function stripVerifiedImageMarkers(text: string, projectedImages: readonly Match[]): string {
  const rawLines = splitLinesWithEndings(text);
  if (!rawLines.length) return text;

  let activeFence: { char: "`" | "~"; length: number } | null = null;
  const lines: AnnotatedImageLine[] = rawLines.map(({ raw, lineEnding }) => {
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
    return { raw, lineEnding, inFence, isBlank, imageMarkers };
  });

  const hasBareCrNeighbor = (index: number) =>
    lines[index]!.lineEnding === "\r" || (index > 0 && lines[index - 1]!.lineEnding === "\r");
  const isStrippableMarker = (index: number) =>
    lines[index]!.imageMarkers !== null && !hasBareCrNeighbor(index);
  const isSkippableBlank = (index: number) => lines[index]!.isBlank && !hasBareCrNeighbor(index);

  let firstBody = 0;
  while (
    firstBody < lines.length &&
    (isSkippableBlank(firstBody) || isStrippableMarker(firstBody))
  ) {
    firstBody += 1;
  }

  let lastBody = lines.length - 1;
  if (firstBody < lines.length) {
    while (lastBody >= firstBody && (isSkippableBlank(lastBody) || isStrippableMarker(lastBody))) {
      lastBody -= 1;
    }
  } else {
    lastBody = -1;
  }

  const boundaryImageIndices: number[] = [];
  const boundaryImageMarkers: ImageMarkerToken[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (index >= firstBody && index <= lastBody) continue;
    const line = lines[index]!;
    if (line.imageMarkers !== null) {
      boundaryImageIndices.push(index);
      boundaryImageMarkers.push(...line.imageMarkers);
    }
  }

  if (boundaryImageMarkers.length !== projectedImages.length) return text;
  const expectedPaths = projectedImages.map((match) => expectedImageMarkerPaths(match.file));
  const verified = boundaryImageMarkers.every(
    (marker, index) => marker.number === index + 1 && expectedPaths[index]!.has(marker.rawPath),
  );
  if (!verified) return text;

  const removed = new Set<number>(boundaryImageIndices);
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
  const kept: AnnotatedImageLine[] = [];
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

function hostDirectories(dataDir: string, environment: NodeJS.ProcessEnv): string[] {
  const roots = new Set([path.join(dataDir, "attachments")]);
  try {
    const configured: unknown = JSON.parse(environment.AGENTKIB_HOST_ATTACHMENTS_DIRS ?? "[]");
    if (Array.isArray(configured) && configured.length <= 4) {
      for (const directory of configured) {
        if (typeof directory !== "string" || !path.isAbsolute(directory)) continue;
        roots.add(directory);
        const web = path.dirname(directory);
        // Shared desktop runtimes receive the trusted Web stores from both app profiles.
        if (path.basename(web) === "web" && path.basename(directory) === "attachments")
          roots.add(path.join(path.dirname(web), "web-lan", "attachments"));
      }
    }
  } catch {}
  return [...roots];
}

function attachmentFile(
  root: string,
  item: IndexItem,
  location: Location,
): SentAttachmentFile | undefined {
  const base = { size: item.size, digest: item.version, mimeType: item.mime };
  if (location === "host") return { ...base, directory: root, filename: item.id };
  const copy = item.terminalCopy;
  if (
    !copy ||
    !path.isAbsolute(copy.cwd) ||
    copy.cwd.includes("\0") ||
    copy.cwd.split(path.sep).includes("..") ||
    (process.platform === "win32" && /^[\\/]{2}/.test(copy.cwd)) ||
    !copy.directory.startsWith(".agentkib-attachment-") ||
    !UUID.test(copy.directory.slice(".agentkib-attachment-".length)) ||
    !copy.file.startsWith(item.id) ||
    (copy.file !== item.id && !/^\.[a-z0-9]{1,12}$/i.test(copy.file.slice(item.id.length)))
  )
    return;
  return {
    ...base,
    directory: path.join(copy.cwd, copy.directory),
    filename: copy.file,
    directoryIdentity: { dev: copy.dev, ino: copy.ino },
  };
}

/** Derive paths exclusively from the host's existing sent-upload index. */
export class SessionSentAttachments {
  readonly #directories: readonly string[];
  readonly #index = new Map<
    string,
    { revision: string; sessions: Map<string, Map<string, IndexItem>> }
  >();
  readonly #references = new Map<string, ImageReference>();
  readonly #key = randomBytes(32);

  constructor(
    private readonly dataDir: string,
    environment: NodeJS.ProcessEnv,
    readonly workerDispatchAdapter?: WorkerDispatchAdapter,
  ) {
    this.#directories = hostDirectories(dataDir, environment);
  }

  #manifest(root: string) {
    const index = path.join(root, "index.json");
    const revision = () => {
      const info = lstatSync(index, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n || isReparseOrSymlink(index, info))
        throw new Error("Invalid attachment index");
      return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    };
    try {
      const current = revision();
      const cached = this.#index.get(root);
      if (cached?.revision === current) return cached.sessions;
      const rows: unknown = JSON.parse(readText(index, MAX_INDEX_BYTES));
      if (!Array.isArray(rows) || revision() !== current) return;
      const sessions = new Map<string, Map<string, IndexItem>>();
      for (const row of rows) {
        const parsed = indexItem.safeParse(row);
        if (!parsed.success) continue;
        const item = parsed.data;
        const entries = sessions.get(item.sessionId) ?? new Map();
        entries.set(item.id, item);
        sessions.set(item.sessionId, entries);
      }
      this.#index.set(root, { revision: current, sessions });
      return sessions;
    } catch {
      this.#index.delete(root);
    }
  }

  #sessionIndexes(sessionId: string) {
    const indexes = new Map<string, Map<string, IndexItem>>();
    for (const directory of this.#directories) {
      let root: string;
      try {
        if (isReparseOrSymlink(directory)) continue;
        root = canonicalize(directory);
      } catch {
        continue;
      }
      const entries = this.#manifest(root)?.get(sessionId);
      if (entries) indexes.set(root, entries);
    }
    return indexes;
  }

  #match(
    line: string,
    id: string,
    indexes: ReadonlyMap<string, ReadonlyMap<string, IndexItem>>,
  ): Match | undefined {
    for (const [root, entries] of indexes) {
      const item = entries.get(id);
      if (!item) continue;
      for (const location of ["host", "terminal"] as const) {
        const file = attachmentFile(root, item, location);
        if (!file) continue;
        const expected = sessionAttachmentMarkdown(
          item.name,
          pathToFileURL(path.join(file.directory, file.filename)).href,
        );
        // Some native transcript readers already redact the actual home into $HOME.
        if (line === expected || line === sanitizeSessionText(expected, { value: 0 }))
          return { root, item, location, file };
      }
    }
  }

  #imageId(match: Match): string {
    const token =
      IMAGE_PREFIX +
      createHmac("sha256", this.#key)
        .update(JSON.stringify([match.item.sessionId, match.root, match.item.id, match.file]))
        .digest("base64url");
    this.#references.delete(token);
    this.#references.set(token, { match, expiresAt: Date.now() + REFERENCE_TTL });
    if (this.#references.size > MAX_REFERENCES)
      this.#references.delete(this.#references.keys().next().value!);
    return token;
  }

  image(params: Record<string, unknown>) {
    const { operation, sessionId, imageId } = params;
    if (
      operation !== "session-image" ||
      typeof imageId !== "string" ||
      !imageId.startsWith(IMAGE_PREFIX)
    )
      return;
    const reference = this.#references.get(imageId);
    if (
      !reference ||
      reference.expiresAt <= Date.now() ||
      reference.match.item.sessionId !== sessionId
    )
      throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
    const { match } = reference;
    const current = this.#manifest(match.root)?.get(match.item.sessionId)?.get(match.item.id);
    const file = current && attachmentFile(match.root, current, match.location);
    if (!file || JSON.stringify(file) !== JSON.stringify(match.file))
      throw new Error(REMOTE_ERROR_CODES.sessionImageChanged);
    return readSentAttachmentImage(file);
  }

  project<T>(sessionId: unknown, value: T): T {
    if (typeof sessionId !== "string" || !record(value)) return value;
    let indexes: ReadonlyMap<string, ReadonlyMap<string, IndexItem>> | undefined;
    const item = (event: unknown) => {
      if (
        !record(event) ||
        event.kind !== "user-message" ||
        typeof event.content !== "string" ||
        !event.content.includes("User attached file [")
      )
        return event;
      const attachments: ConversationSentAttachment[] = [];
      const projectedImages: Match[] = [];
      const content = event.content.split(/\r?\n/).filter((line) => {
        if (
          attachments.length >= SESSION_ATTACHMENT_LIMITS.count ||
          !line.startsWith("User attached file [")
        )
          return true;
        // The raw suffix is only an index key. The whole marker must match a path from the manifest.
        const id = MARKER_ID.exec(line)?.[1];
        if (!id || !UUID.test(id)) return true;
        indexes ??= this.#sessionIndexes(sessionId);
        const found = this.#match(line, id, indexes);
        if (!found) return true;
        const { file, item: source } = found;
        const image = SESSION_ATTACHMENT_RASTER_TYPES.includes(file.mimeType);
        const available =
          (!image || file.size <= MAX_SESSION_IMAGE_BYTES) && sentAttachmentFileAvailable(file);
        attachments.push({
          name: source.name,
          kind: image ? "image" : "file",
          mimeType: file.mimeType,
          size: file.size,
          available,
          ...(image && available && { imageId: this.#imageId(found) }),
        });
        if (image) projectedImages.push(found);
        return false;
      });
      if (!attachments.length) return event;
      const withoutAttachmentLines = content.join("\n").replace(/^\n+|\n+$/g, "");
      const projectedText =
        projectedImages.length && withoutAttachmentLines.includes("[Image ")
          ? stripVerifiedImageMarkers(withoutAttachmentLines, projectedImages)
          : withoutAttachmentLines;
      return {
        ...event,
        content: projectedText || null,
        attachment_count:
          (typeof event.attachment_count === "number" ? event.attachment_count : 0) +
          attachments.length,
        attachments,
      };
    };
    if (Array.isArray(value.events)) return { ...value, events: value.events.map(item) };
    if (Array.isArray(value.items)) return { ...value, items: value.items.map(item) };
    return item(value) as T;
  }

  projectConversation<T>(sessionId: unknown, value: T): T {
    const reports = projectWorkerReports(this.dataDir, sessionId, value);
    const dispatches = projectWorkerDispatches(
      this.dataDir,
      sessionId,
      reports,
      this.workerDispatchAdapter,
    );
    return this.project(sessionId, dispatches);
  }

  response(request: Record<string, unknown> | undefined, result: unknown) {
    if (request?.operation === "events")
      return Promise.resolve(result).then((page) =>
        this.projectConversation(request.sessionId, page),
      );
    if (request?.operation === "desktop-events")
      return Promise.resolve(result).then((response) =>
        record(response) && response.handled === true
          ? { ...response, page: this.projectConversation(request.sessionId, response.page) }
          : response,
      );
  }
}
