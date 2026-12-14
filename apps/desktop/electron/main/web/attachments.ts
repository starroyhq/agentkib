import { acquirePortableFileLease } from "@agentkib/backend/managed-session-lock";
import type { readQueuedUploadCustody } from "@agentkib/backend/queued-upload-custody";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  REMOTE_ERROR_CODES,
  SESSION_ATTACHMENT_LIMITS,
  SESSION_ATTACHMENT_RASTER_TYPES,
  SESSION_MESSAGE_LIMITS,
  sessionAttachmentMarkdown,
  sessionMessageFits,
  type ClaudeTerminalAttachmentInput,
  type RemoteErrorCode,
  type SessionAttachmentKinds,
} from "@agentkib/runtime-protocol";
import {
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  lstat,
  stat,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { constants, type BigIntStats } from "node:fs";
import { imageDimensions } from "./attachment-images";
import {
  removeTerminalAttachment,
  stageTerminalAttachment,
  terminalAttachmentPath,
  validTerminalCopy,
  type TerminalAttachmentCopy,
} from "./terminal-attachment-copy";

export class AttachmentError extends Error {
  constructor(
    readonly status: number,
    readonly code: RemoteErrorCode,
    readonly reason?: RemoteErrorCode,
  ) {
    super(code);
  }
}

const stagedFileChanged = () => new AttachmentError(409, REMOTE_ERROR_CODES.attachmentChanged);
const sameUploadFile = (before: BigIntStats, current: BigIntStats) =>
  current.isFile() &&
  before.dev === current.dev &&
  before.ino === current.ino &&
  before.size === current.size &&
  before.mtimeNs === current.mtimeNs &&
  before.ctimeNs === current.ctimeNs;

function stagedReadFailure(error: unknown): never {
  if (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")
  )
    throw new AttachmentError(
      500,
      REMOTE_ERROR_CODES.requestFailed,
      REMOTE_ERROR_CODES.attachmentChanged,
    );
  throw error;
}
export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  version: string;
  deviceId: string;
  sessionId: string;
  createdAt: number;
  sent: boolean;
  terminalCopy?: TerminalAttachmentCopy;
}
const STORE_LIMIT = 2 * 1024 * 1024 * 1024;
const uploadId = /^[a-f0-9-]{36}$/;
const CLAUDE_IMAGE_LIMIT = 4 * 1024 * 1024;
const CLAUDE_IMAGES_LIMIT = 12 * 1024 * 1024;
/**
 * How an executor takes the images in a message: Codex reads the file by path, Claude takes the
 * bytes in the message, and DeepSeek Harness's plugin reads the file and checks its digest before
 * handing DSH the bytes. ACP selects its blocks after the native capability handshake.
 * Other files keep a Markdown link to the host-owned copy.
 */
export type AttachmentFormat = "codex" | "claude" | "claude-terminal" | "dsh" | "acp" | "link";
interface AttachmentRequest {
  deviceId: string;
  sessionId: string;
  requestId: string;
  fingerprint: string;
  ids: string[];
  settled: boolean;
  terminalCwd?: string;
}
function terminalMessage(input: Record<string, unknown>[]): string {
  return input.map(({ text }) => text).join("\n\n");
}

// Desktop and paired Web can open the same store under different paths in one
// main process. Serialize the entire read/modify/publish operation, not just rename.
const libraries = new Map<string, Promise<void>>();
const missingLedgerPins = new Map<string, Set<string>>();
async function withLibrary<T>(directory: string, run: (library: string) => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await stat(directory, { bigint: true });
  const root = await realpath(directory);
  const key = info.ino ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : root;
  const result = (libraries.get(key) ?? Promise.resolve()).then(async () => {
    // The in-process queue is only for fairness. A different host process
    // must take the same lease, including during pruning and deletion.
    const deadline = performance.now() + 2_000;
    let release: () => void;
    for (;;) {
      try {
        release = acquirePortableFileLease(join(root, "store.lock"));
        break;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "session-managed-by-another-runtime")
          throw error;
        if (performance.now() >= deadline)
          throw new AttachmentError(409, REMOTE_ERROR_CODES.attachmentInUse);
        await delay(25);
      }
    }
    try {
      return await run(key);
    } finally {
      release();
    }
  });
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  libraries.set(key, tail);
  try {
    return await result;
  } finally {
    if (libraries.get(key) === tail) libraries.delete(key);
  }
}

type UploadScope = Pick<Attachment, "deviceId" | "sessionId">;
export type QueuedUploadCustodyReader = (
  pins: Parameters<typeof readQueuedUploadCustody>[1],
) => ReturnType<typeof readQueuedUploadCustody>;
const scopeKey = ({ deviceId, sessionId }: UploadScope) => JSON.stringify([deviceId, sessionId]);
const requestKey = (owner: UploadScope & { requestId: string }) =>
  JSON.stringify([owner.deviceId, owner.sessionId, owner.requestId]);

export class AttachmentStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly directory: string,
    private readonly readQueuedUploadCustody?: QueuedUploadCustodyReader,
  ) {}
  private async uploadCustody(requests: AttachmentRequest[], items: Attachment[], library: string) {
    const pending = this.readQueuedUploadCustody ? this.readQueuedUploadCustody(requests) : [];
    if (pending === null) return null;
    const unverified = new Set<string>();
    const protectedIds = new Set<string>();
    // A missing ledger may be a new installation or a torn restore. Absence cannot release files.
    let retainAll = pending === undefined;
    const completed = new Map<string, string>();
    const restored = new Set<string>();
    const malformedPins = new Set<string>();
    const pins = new Map<string, AttachmentRequest | null>();
    const pinOwners = new Map<string, string | null>();
    for (const request of requests) {
      const key = requestKey(request);
      const existingOwner = pinOwners.get(request.requestId);
      pinOwners.set(
        request.requestId,
        existingOwner === undefined || existingOwner === key ? key : null,
      );
      if (pins.has(key) || !request.ids.length || new Set(request.ids).size !== request.ids.length)
        malformedPins.add(key);
      pins.set(key, pins.has(key) ? null : request);
      if (!request.settled) for (const id of request.ids) protectedIds.add(id);
    }
    const indexed = new Map<string, Attachment | null>();
    for (const item of items) {
      if (indexed.has(item.id)) {
        indexed.set(item.id, null);
        protectedIds.add(item.id);
      } else indexed.set(item.id, item);
    }
    const unresolved = new Set<string>();
    for (const owner of pending ?? []) {
      const key = requestKey(owner);
      const scope = scopeKey(owner);
      const pinOwner = pinOwners.get(owner.requestId);
      if (pinOwner !== undefined && pinOwner !== key) {
        // This is a competing claim on the original request, even if the exact
        // owner-key lookup would find no pin at all.
        retainAll = true;
        unverified.add(scope);
        continue;
      }
      const pin = pins.get(key);
      if (owner.status === "non-upload") {
        if (pins.has(key)) {
          // This request was not proved outside the upload flow if it also has a file pin.
          retainAll = true;
          unverified.add(scope);
        }
        continue;
      }
      const completedTurn = owner.status === "completed" ? owner.turnId : undefined;
      const files = owner.files;
      // Only corroborated membership can narrow protection even when an index label has moved.
      const idsMatch =
        !!files?.length &&
        !!pin &&
        pin.ids.length === files.length &&
        files.every(({ id }, position) => id === pin.ids[position]);
      const completeGroup =
        !!files?.length &&
        !!pin &&
        (owner.fingerprint ? owner.fingerprint === pin.fingerprint : idsMatch);
      if (!completeGroup) retainAll = true;
      const absent = new Set<string>();
      if (completedTurn && files && pin?.settled) {
        for (const { id } of files) {
          if (indexed.has(id)) continue;
          try {
            await lstat(join(this.directory, id));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") absent.add(id);
          }
        }
      }
      const matches =
        completeGroup &&
        idsMatch &&
        pin &&
        files?.every(({ id, size, version, name, mime }) => {
          const item = indexed.get(id);
          return (
            absent.has(id) ||
            (!!item &&
              scopeKey(item) === scope &&
              item.size === size &&
              item.version === version &&
              item.name === name &&
              item.mime === mime &&
              (!pin.settled || item.sent))
          );
        });
      if (!completedTurn || !matches || !pin?.settled) {
        if (completeGroup && files) {
          // Keep original IDs even if the index moved them. A single malformed pin does not
          // have to hold every draft when the original set can still be located independently.
          for (const { id } of files) protectedIds.add(id);
          if (pin !== null) malformedPins.delete(key);
        }
      }
      if (matches && (!pin?.settled || completedTurn)) restored.add(key);
      if (completedTurn && matches) completed.set(key, completedTurn);
      else {
        unresolved.add(key);
        // A matched queue pin is enough to retain its files while work is waiting.
        // A turn with no verified original set holds the whole scope.
        if (owner.status !== "queued" || !matches || pin?.settled) unverified.add(scope);
      }
    }
    for (const key of unresolved) completed.delete(key);
    if (malformedPins.size) retainAll = true;
    // A newly initialized SQLite file is not recovery evidence for an observed missing ledger.
    // Keep this fence across AttachmentStore instances sharing the same physical library.
    if (items.length || requests.length) {
      if (pending === undefined && !missingLedgerPins.has(library))
        missingLedgerPins.set(library, new Set(pins.keys()));
      const missing = missingLedgerPins.get(library);
      if (missing) {
        if (!retainAll && missing.size && [...missing].every((key) => restored.has(key)))
          missingLedgerPins.delete(library);
        else retainAll = true;
      }
    }
    if (retainAll) completed.clear();
    const releases = (item: UploadScope & { id: string }) =>
      !retainAll && !protectedIds.has(item.id) && !unverified.has(scopeKey(item));
    return { unverified, releases, completed, indexed, retainAll };
  }
  private serialize<T>(run: (library: string) => Promise<T>): Promise<T> {
    const result = this.queue.then(() => withLibrary(this.directory, run));
    this.queue = result.catch(() => undefined);
    return result;
  }
  private async load(): Promise<Attachment[]> {
    let items: Attachment[];
    try {
      items = JSON.parse(await readFile(join(this.directory, "index.json"), "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new AttachmentError(
          500,
          REMOTE_ERROR_CODES.requestFailed,
          REMOTE_ERROR_CODES.attachmentIndexInvalid,
        );
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      items = [];
    }
    if (
      !Array.isArray(items) ||
      items.some(
        (item) =>
          !item ||
          typeof item.id !== "string" ||
          !uploadId.test(item.id) ||
          typeof item.name !== "string" ||
          typeof item.mime !== "string" ||
          typeof item.sent !== "boolean" ||
          !Number.isSafeInteger(item.createdAt) ||
          item.createdAt < 0 ||
          typeof item.deviceId !== "string" ||
          !item.deviceId ||
          typeof item.sessionId !== "string" ||
          !item.sessionId ||
          !Number.isSafeInteger(item.size) ||
          item.size < 0 ||
          !/^[a-f0-9]{64}$/.test(item.version) ||
          (item.terminalCopy !== undefined && !validTerminalCopy(item.terminalCopy, item.id)),
      )
    )
      throw new AttachmentError(503, REMOTE_ERROR_CODES.attachmentIndexInvalid);
    const retained = new Set(items.map((item) => item.id));
    const requests = await this.requests();
    if (requests.some((request) => !request.settled && request.ids.some((id) => !retained.has(id))))
      throw new AttachmentError(503, REMOTE_ERROR_CODES.attachmentIndexMissingReferences);
    return items;
  }

  private async storedBytes(items: Attachment[]) {
    const indexed = new Set(items.map(({ id }) => id));
    let bytes = items.reduce((sum, item) => sum + item.size, 0);
    // A UUID without an index entry has no proof that it was only an interrupted upload.
    for (const file of await readdir(this.directory, { withFileTypes: true })) {
      if (!file.isFile() || !uploadId.test(file.name) || indexed.has(file.name)) continue;
      try {
        const info = await lstat(join(this.directory, file.name));
        if (info.isFile()) bytes += info.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return bytes;
  }

  private save(items: Attachment[]) {
    return this.publish("index", items);
  }
  private async requests(): Promise<AttachmentRequest[]> {
    try {
      const document = JSON.parse(await readFile(join(this.directory, "requests.json"), "utf8"));
      if (!document || document.schemaVersion !== 1)
        throw new AttachmentError(503, REMOTE_ERROR_CODES.attachmentRequestsInvalid);
      const value: unknown = document.requests;
      if (
        !Array.isArray(value) ||
        value.some(
          (item) =>
            !item ||
            typeof item.deviceId !== "string" ||
            typeof item.sessionId !== "string" ||
            typeof item.requestId !== "string" ||
            !/^[a-f0-9]{64}$/.test(item.fingerprint) ||
            typeof item.settled !== "boolean" ||
            (item.terminalCwd !== undefined && typeof item.terminalCwd !== "string") ||
            !Array.isArray(item.ids) ||
            item.ids.some((id: unknown) => typeof id !== "string" || !uploadId.test(id)),
        )
      )
        throw new AttachmentError(503, REMOTE_ERROR_CODES.attachmentRequestsInvalid);
      return value;
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new AttachmentError(
          500,
          REMOTE_ERROR_CODES.requestFailed,
          REMOTE_ERROR_CODES.attachmentRequestsInvalid,
        );
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  private saveRequests(requests: AttachmentRequest[]) {
    return this.publish("requests", { schemaVersion: 1, requests });
  }
  private async publish(name: "index" | "requests", document: unknown) {
    const temporary = join(this.directory, `${name}.tmp`);
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(JSON.stringify(document));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, join(this.directory, `${name}.json`));
    if (process.platform !== "win32") {
      const directory = await open(this.directory, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  }
  private async prune(items: Attachment[], library: string) {
    const expired = items.filter((item) => !item.sent && Date.now() - item.createdAt >= 86_400_000);
    if (!expired.length) return items;
    const requests = await this.requests();
    const custody = await this.uploadCustody(requests, items, library);
    const removed = await this.deleteReleasedUploads(items, expired, custody, library);
    return removed.size ? items.filter((item) => !removed.has(item)) : items;
  }
  /** All callers hold the same physical library lock as upload, pinning and settlement. */
  private async deleteReleasedUploads(
    items: Attachment[],
    candidates: Attachment[],
    custody: Awaited<ReturnType<AttachmentStore["uploadCustody"]>>,
    library: string,
    captured?: ReadonlyMap<string, { item: Attachment; info: BigIntStats }>,
  ) {
    const removed = new Set<Attachment>();
    if (!custody) return removed;
    const verified = new Map<Attachment, { path: string; info: BigIntStats }>();
    for (const item of candidates) {
      if (custody.indexed.get(item.id) !== item || !custody.releases(item)) continue;
      try {
        const { path, info } = await this.readStagedUpload(item);
        if (captured) {
          const before = captured.get(item.id);
          if (
            !before ||
            before.item.deviceId !== item.deviceId ||
            before.item.sessionId !== item.sessionId ||
            before.item.createdAt !== item.createdAt ||
            before.item.version !== item.version ||
            !sameUploadFile(before.info, info)
          )
            continue;
        }
        verified.set(item, { path, info });
      } catch (error) {
        if (!(error instanceof AttachmentError) && !(error instanceof Error && "code" in error))
          throw error;
      }
    }
    if (!verified.size) return removed;
    // Hashing can take time. Check all owners again before the index changes.
    const current = await this.uploadCustody(await this.requests(), items, library);
    for (const item of verified.keys()) if (!current?.releases(item)) verified.delete(item);
    if (!verified.size) return removed;
    // Save the index before unlink. An interrupted unlink leaves an unindexed, retained file.
    await this.save(items.filter((item) => !verified.has(item)));
    try {
      for (const [item, { path, info }] of verified) {
        try {
          if (item.terminalCopy) await removeTerminalAttachment(item.terminalCopy, item);
          if (!sameUploadFile(info, await lstat(path, { bigint: true }).catch(stagedReadFailure)))
            continue;
          await rm(path);
          removed.add(item);
        } catch (error) {
          if (
            !(error instanceof AttachmentError) &&
            (error as NodeJS.ErrnoException).code !== "ENOENT"
          )
            throw error;
        }
      }
    } finally {
      if (removed.size !== verified.size)
        await this.save(items.filter((item) => !removed.has(item)));
    }
    return removed;
  }
  static public(item: Attachment) {
    const { id, name, mime, size, version, sent, createdAt } = item;
    return { id, name, mime, size, version, sent, createdAt };
  }
  upload(
    source: AsyncIterable<Uint8Array>,
    owner: { deviceId: string; sessionId: string },
    name: string,
    mime: string,
    check: () => void,
  ) {
    return this.serialize(async (library) => {
      if (!name || name.length > 255 || /[\x00-\x1f\\/]/.test(name) || [".", ".."].includes(name))
        throw new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachmentName);
      if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime))
        throw new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachmentType);
      const items = await this.prune(await this.load(), library);
      const used = await this.storedBytes(items);
      const id = randomUUID();
      const path = join(this.directory, id);
      const handle = await open(path, "wx", 0o600);
      const hash = createHash("sha256");
      let size = 0;
      let publishing = false;
      try {
        for await (const chunk of source) {
          check();
          size += chunk.byteLength;
          if (size > SESSION_ATTACHMENT_LIMITS.fileBytes)
            throw new AttachmentError(413, REMOTE_ERROR_CODES.attachmentTooLarge);
          if (used + size > STORE_LIMIT)
            throw new AttachmentError(507, REMOTE_ERROR_CODES.attachmentStorageFull);
          hash.update(chunk);
          await handle.writeFile(chunk);
        }
        check();
        if (!size) throw new AttachmentError(400, REMOTE_ERROR_CODES.attachmentEmpty);
        await handle.sync();
        await handle.close();
        const item: Attachment = {
          id,
          name,
          mime,
          size,
          version: hash.digest("hex"),
          ...owner,
          createdAt: Date.now(),
          sent: false,
        };
        publishing = true;
        await this.save([...items, item]);
        return AttachmentStore.public(item);
      } catch (error) {
        await handle.close().catch(() => undefined);
        // Once publication starts, the index may already name this file even if sync fails.
        if (!publishing) await rm(path, { force: true });
        throw error;
      }
    });
  }
  list(deviceId: string, sessionId: string) {
    return this.serialize(async (library) =>
      (await this.prune(await this.load(), library))
        .filter((item) => item.deviceId === deviceId && item.sessionId === sessionId)
        .map(AttachmentStore.public),
    );
  }
  remove(deviceId: string, sessionId: string, id: string, version: string) {
    return this.serialize(async (library) => {
      const items = await this.load();
      const item = items.find(
        (item) =>
          item.id === id &&
          item.deviceId === deviceId &&
          item.sessionId === sessionId &&
          item.version === version,
      );
      if (!item) throw new AttachmentError(404, REMOTE_ERROR_CODES.attachmentNotFound);
      const requests = await this.requests();
      const custody = await this.uploadCustody(requests, items, library);
      const removed = await this.deleteReleasedUploads(items, [item], custody, library);
      if (!removed.size) throw new AttachmentError(409, REMOTE_ERROR_CODES.attachmentInUse);
    });
  }
  /**
   * Capture this deletion's uploads and request records before dispatch. A restored
   * conversation can reuse the session ID and take new uploads before confirmation.
   */
  captureSessionRemoval(sessionId: string, signal?: AbortSignal) {
    return this.serialize(async () => {
      signal?.throwIfAborted();
      const captured = new Map<string, { item: Attachment; info: BigIntStats }>();
      for (const item of await this.load()) {
        if (item.sessionId !== sessionId) continue;
        try {
          const info = await lstat(join(this.directory, item.id), { bigint: true });
          if (info.isFile()) captured.set(item.id, { item, info });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      signal?.throwIfAborted();
      const capturedKey = ({ deviceId, requestId, fingerprint, ids }: AttachmentRequest) =>
        JSON.stringify([deviceId, requestId, fingerprint, ids]);
      const keys = new Set(
        (await this.requests())
          .filter((request) => request.sessionId === sessionId)
          .map(capturedKey),
      );
      return () =>
        this.serialize(async (library) => {
          const items = await this.load();
          const requests = await this.requests();
          const custody = await this.uploadCustody(requests, items, library);
          if (!custody || custody.retainAll) return 0;
          const keptRequests = new Set(
            requests.filter(
              (request) =>
                !request.settled ||
                request.sessionId !== sessionId ||
                !keys.has(capturedKey(request)) ||
                custody.unverified.has(scopeKey(request)) ||
                request.ids.some((id) => !custody.releases({ ...request, id })),
            ),
          );
          const retained = new Set([...keptRequests].flatMap((request) => request.ids));
          const removed = await this.deleteReleasedUploads(
            items,
            items.filter((item) => item.sessionId === sessionId && !retained.has(item.id)),
            custody,
            library,
            captured,
          );
          if (!removed.size) return 0;
          // Drop withdrawn pins after the whole group has been removed.
          const removedIds = new Set([...removed].map(({ id }) => id));
          const remaining = requests.filter(
            // The runtime can still retain the completed reference list after local removal.
            (request) =>
              custody.completed.has(requestKey(request)) ||
              keptRequests.has(request) ||
              request.ids.some((id) => !removedIds.has(id)),
          );
          if (remaining.length !== requests.length) await this.saveRequests(remaining);
          return removed.size;
        });
    });
  }
  /** Mark before dispatch: unknown execution outcomes retain referenced files. */
  input(
    deviceId: string,
    sessionId: string,
    ids: unknown,
    text: string,
    format: AttachmentFormat = "codex",
    limitBytes: number = SESSION_MESSAGE_LIMITS.bytes,
  ) {
    return this.prepareInput(deviceId, sessionId, ids, text, format, { limitBytes });
  }
  /** Persist references before dispatch; an unknown outcome must never be settled. */
  inputForAgent(
    deviceId: string,
    sessionId: string,
    ids: unknown,
    text: string,
    agent: AttachmentFormat,
    requestId: string,
    limitBytes: number = SESSION_MESSAGE_LIMITS.bytes,
    queueKinds?: SessionAttachmentKinds,
  ) {
    if (!requestId || requestId.length > 256)
      return Promise.reject(new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachmentRequest));
    return this.prepareInput(deviceId, sessionId, ids, text, agent, {
      requestId,
      limitBytes,
      queueKinds,
    });
  }
  /** The cwd comes from the Runtime's verified bridge binding, never from a client payload. */
  async inputForTerminal(
    deviceId: string,
    sessionId: string,
    ids: unknown,
    text: string,
    cwd: string,
    requestId: string,
    limitBytes: number = SESSION_MESSAGE_LIMITS.bytes,
  ): Promise<ClaudeTerminalAttachmentInput> {
    if (!requestId || requestId.length > 256)
      throw new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachmentRequest);
    const input = await this.prepareInput(deviceId, sessionId, ids, text, "claude-terminal", {
      requestId,
      terminalCwd: cwd,
      limitBytes,
    });
    return { type: "claude-terminal-attachments", cwd, text: terminalMessage(input) };
  }
  /** Host-only recovery inventory; listing alone never releases references. */
  async pendingSessions() {
    // Startup must not create stores (or recreate a profile during shutdown).
    // A concurrent new pin schedules another pass after its atomic publish.
    try {
      await lstat(join(this.directory, "requests.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return this.serialize(async () => [
      ...new Set(
        (await this.requests())
          .filter((request) => !request.settled)
          .map((request) => request.sessionId),
      ),
    ]);
  }
  pendingRequests(sessionId: string, target?: { deviceId: string; attachmentId: string }) {
    return this.serialize(async () =>
      (await this.requests())
        .filter(
          (request) =>
            request.sessionId === sessionId &&
            !request.settled &&
            (!target ||
              (request.deviceId === target.deviceId && request.ids.includes(target.attachmentId))),
        )
        .map(({ deviceId, requestId }) => ({ deviceId, requestId })),
    );
  }
  /** A settled binding still prevents a retry from dropping the original attachments. */
  requestState(deviceId: string, sessionId: string, requestId: string) {
    return this.serialize(async () => {
      const binding = (await this.requests()).find(
        (request) =>
          request.deviceId === deviceId &&
          request.sessionId === sessionId &&
          request.requestId === requestId,
      );
      if (binding) return binding.settled ? "settled" : "pending";
    });
  }
  /** Validate a replay against the original input even after terminal attachment deletion. */
  verifyReplay(
    deviceId: string,
    sessionId: string,
    ids: unknown,
    text: string,
    agent: AttachmentFormat,
    requestId: string,
  ): Promise<boolean> {
    return this.serialize(async () => {
      const original = (await this.requests()).find(
        (request) =>
          request.deviceId === deviceId &&
          request.sessionId === sessionId &&
          request.requestId === requestId,
      );
      if (!original) return false;
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({ ids, text, agent }))
        .digest("hex");
      if (original.fingerprint !== fingerprint)
        throw new AttachmentError(409, REMOTE_ERROR_CODES.attachmentRequestConflict);
      return true;
    });
  }
  /** A completed dispatch can now depend on the on-disk history instead of a live pin. */
  async settle(deviceId: string, sessionId: string, requestId: string) {
    await this.finishRequest(deviceId, sessionId, requestId, true);
  }
  settleQueued(deviceId: string, sessionId: string, requestId: string, turnId: string) {
    return this.finishRequest(deviceId, sessionId, requestId, true, turnId);
  }
  /** Only for a proven withdrawal or final refusal. Retain drafts and any earlier history. */
  async settleUndispatched(deviceId: string, sessionId: string, requestId: string) {
    await this.finishRequest(deviceId, sessionId, requestId, false);
  }
  private finishRequest(
    deviceId: string,
    sessionId: string,
    requestId: string,
    dispatched: boolean,
    queuedTurnId?: string,
  ) {
    return this.serialize(async (library) => {
      const requests = await this.requests();
      const pin = requests.find(
        (request) =>
          request.deviceId === deviceId &&
          request.sessionId === sessionId &&
          request.requestId === requestId,
      );
      if (!pin || pin.settled) return !!pin;
      if (dispatched) {
        // Publish history first. A crash between files leaves a recoverable pin,
        // never a settled request whose history is eligible for draft pruning.
        const items = await this.load();
        if (
          queuedTurnId !== undefined &&
          (await this.uploadCustody(requests, items, library))?.completed.get(requestKey(pin)) !==
            queuedTurnId
        )
          return false;
        const ids = new Set(pin.ids);
        const matches = items.filter(
          (item) => ids.has(item.id) && item.deviceId === deviceId && item.sessionId === sessionId,
        );
        if (matches.length !== ids.size)
          throw new AttachmentError(503, REMOTE_ERROR_CODES.attachmentIndexMissingReferences);
        if (queuedTurnId !== undefined && !(await this.verifyQueuedOriginals(matches)))
          return false;
        if (matches.some((item) => !item.sent)) {
          for (const item of matches) item.sent = true;
          await this.save(items);
        }
      }
      pin.settled = true;
      await this.saveRequests(requests);
      return true;
    });
  }
  private async verifyQueuedOriginals(files: Attachment[]): Promise<boolean> {
    const verified: { path: string; info: BigIntStats }[] = [];
    try {
      for (const file of files) {
        const { path, info } = await this.readStagedUpload(file);
        verified.push({ path, info });
      }
      // Recheck the entire group after hashing. An earlier path may have changed while reading a later file.
      for (const { path, info } of verified) {
        if (!sameUploadFile(info, await lstat(path, { bigint: true }).catch(stagedReadFailure)))
          return false;
      }
      return true;
    } catch (error) {
      if (error instanceof AttachmentError) return false;
      throw error;
    }
  }
  private async readStagedUpload({ id, size, version }: Attachment) {
    const path = join(this.directory, id);
    const info = await lstat(path, { bigint: true }).catch(stagedReadFailure);
    if (!info.isFile() || size > SESSION_ATTACHMENT_LIMITS.fileBytes || info.size !== BigInt(size))
      throw stagedFileChanged();
    const canonicalPath = await realpath(path).catch(stagedReadFailure);
    if (dirname(canonicalPath) !== (await realpath(this.directory))) throw stagedFileChanged();
    const handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    ).catch(stagedReadFailure);
    try {
      if (!sameUploadFile(info, await handle.stat({ bigint: true }))) throw stagedFileChanged();
      // An external writer could grow the file after stat. Keep the read within the declared size.
      const bytes = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (!bytesRead) throw stagedFileChanged();
        offset += bytesRead;
      }
      if (
        !sameUploadFile(info, await handle.stat({ bigint: true })) ||
        createHash("sha256").update(bytes).digest("hex") !== version ||
        !sameUploadFile(info, await lstat(path, { bigint: true }).catch(stagedReadFailure))
      )
        throw stagedFileChanged();
      return { path, canonicalPath, bytes, info };
    } finally {
      await handle.close();
    }
  }
  private prepareInput(
    deviceId: string,
    sessionId: string,
    ids: unknown,
    text: string,
    agent: AttachmentFormat,
    {
      requestId,
      terminalCwd,
      limitBytes,
      queueKinds,
    }: {
      requestId?: string;
      terminalCwd?: string;
      limitBytes: number;
      queueKinds?: SessionAttachmentKinds;
    },
  ) {
    return this.serialize(async (library) => {
      if (agent === "claude-terminal" && terminalCwd === undefined)
        throw new AttachmentError(409, REMOTE_ERROR_CODES.attachmentWorkspaceUnavailable);
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > SESSION_ATTACHMENT_LIMITS.count ||
        ids.some((id) => typeof id !== "string") ||
        new Set(ids).size !== ids.length
      )
        throw new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachments);
      const items = await this.prune(await this.load(), library);
      const requests = await this.requests();
      if (
        (await this.uploadCustody(requests, items, library))?.unverified.has(
          scopeKey({ deviceId, sessionId }),
        ) !== false
      )
        throw new AttachmentError(503, REMOTE_ERROR_CODES.attachmentRequestsInvalid);
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({ ids, text, agent }))
        .digest("hex");
      const existing = requestId
        ? requests.find(
            (request) =>
              request.deviceId === deviceId &&
              request.sessionId === sessionId &&
              request.requestId === requestId,
          )
        : undefined;
      if (
        existing &&
        (existing.fingerprint !== fingerprint || existing.terminalCwd !== terminalCwd)
      )
        throw new AttachmentError(409, REMOTE_ERROR_CODES.attachmentRequestConflict);
      if (existing?.settled)
        throw new AttachmentError(409, REMOTE_ERROR_CODES.attachmentRequestSettled);
      if (existing && queueKinds) throw new AttachmentError(409, REMOTE_ERROR_CODES.outcomeUnknown);
      const selected = ids.map((id) =>
        items.find(
          (item) => item.id === id && item.deviceId === deviceId && item.sessionId === sessionId,
        ),
      );
      if (selected.some((item) => !item))
        throw new AttachmentError(404, REMOTE_ERROR_CODES.attachmentNotFound);
      const files = selected as Attachment[];
      if (files.reduce((sum, item) => sum + item.size, 0) > SESSION_ATTACHMENT_LIMITS.messageBytes)
        throw new AttachmentError(413, REMOTE_ERROR_CODES.attachmentsTooLarge);
      const input: Record<string, unknown>[] = text.trim()
        ? [agent === "codex" ? { type: "text", text, text_elements: [] } : { type: "text", text }]
        : [];
      let imageBytes = 0;
      const staged = new Map<Attachment, TerminalAttachmentCopy>();
      try {
        for (const item of files) {
          const { canonicalPath, bytes } = await this.readStagedUpload(item);
          if (terminalCwd !== undefined) {
            let workspaceFile: string;
            try {
              if (item.terminalCopy) {
                workspaceFile = await terminalAttachmentPath(item.terminalCopy, item, terminalCwd);
              } else {
                const prepared = await stageTerminalAttachment(terminalCwd, item, bytes);
                staged.set(item, prepared.copy);
                workspaceFile = prepared.path;
              }
            } catch (error) {
              throw new AttachmentError(
                409,
                error instanceof Error &&
                  error.message === REMOTE_ERROR_CODES.attachmentWorkspaceChanged
                  ? REMOTE_ERROR_CODES.attachmentWorkspaceChanged
                  : REMOTE_ERROR_CODES.attachmentWorkspaceUnavailable,
              );
            }
            input.push({
              type: "text",
              text: sessionAttachmentMarkdown(item.name, pathToFileURL(workspaceFile).href),
            });
            continue;
          }
          const image = agent === "codex" ? null : imageDimensions(bytes);
          if (agent === "acp") {
            // File links can also carry images when native image input wasn't negotiated.
            if (
              queueKinds &&
              !queueKinds.files &&
              !(queueKinds.image && SESSION_ATTACHMENT_RASTER_TYPES.includes(item.mime))
            )
              throw new AttachmentError(409, REMOTE_ERROR_CODES.attachmentsUnavailable);
            if (SESSION_ATTACHMENT_RASTER_TYPES.includes(item.mime) && image?.mime !== item.mime)
              throw new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachmentImage);
            const { id, name, mime, size, version } = item;
            input.push({ type: "acpAttachment", id, name, mime, size, version });
          } else if (
            agent === "claude" &&
            (SESSION_ATTACHMENT_RASTER_TYPES.includes(item.mime) || image)
          ) {
            if (
              !image ||
              image.mime !== item.mime ||
              !image.width ||
              !image.height ||
              image.width > 8000 ||
              image.height > 8000
            )
              throw new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachmentImage);
            imageBytes += bytes.length;
            if (bytes.length > CLAUDE_IMAGE_LIMIT || imageBytes > CLAUDE_IMAGES_LIMIT)
              throw new AttachmentError(413, REMOTE_ERROR_CODES.claudeImagesTooLarge);
            input.push({
              type: "image",
              source: { type: "base64", media_type: image.mime, data: bytes.toString("base64") },
            });
          } else if (agent === "codex" && SESSION_ATTACHMENT_RASTER_TYPES.includes(item.mime))
            input.push({ type: "localImage", path: canonicalPath });
          else if (agent === "dsh" && SESSION_ATTACHMENT_RASTER_TYPES.includes(item.mime)) {
            if (image?.mime !== item.mime)
              throw new AttachmentError(400, REMOTE_ERROR_CODES.invalidAttachmentImage);
            input.push({
              type: "image",
              path: canonicalPath,
              sha256: item.version,
              size: item.size,
              mediaType: item.mime,
              name: item.name,
            });
          } else
            input.push({
              type: "text",
              text: sessionAttachmentMarkdown(item.name, pathToFileURL(canonicalPath).href),
              ...(agent === "codex" ? { text_elements: [] } : {}),
            });
        }
        const expanded =
          terminalCwd !== undefined
            ? terminalMessage(input)
            : input
                .filter(({ type }) => type === "text")
                .map(({ text }) => text)
                .join("");
        if (!sessionMessageFits(expanded, limitBytes))
          throw new AttachmentError(413, REMOTE_ERROR_CODES.attachmentsTooLarge);
        if (terminalCwd !== undefined) {
          // Record the workspace copies before the request pin. If pinning fails,
          // retry can safely reuse the already tracked copies.
          await this.save(
            items.map((item) => {
              const copy = staged.get(item);
              return files.includes(item)
                ? { ...item, sent: true, ...(copy ? { terminalCopy: copy } : {}) }
                : item;
            }),
          );
          staged.clear();
        }
        if (requestId && !existing)
          await this.saveRequests([
            ...requests,
            {
              deviceId,
              sessionId,
              requestId,
              fingerprint,
              ids: files.map((file) => file.id),
              settled: false,
              ...(terminalCwd !== undefined ? { terminalCwd } : {}),
            },
          ]);
        // ACP queue pins survive aging on their own. A withdrawn entry must
        // not turn an unsent draft into a permanently retained history file.
        if (terminalCwd === undefined && !(agent === "acp" && requestId))
          await this.save(
            items.map((item) => (files.includes(item) ? { ...item, sent: true } : item)),
          );
        return input;
      } finally {
        for (const [item, copy] of staged) await removeTerminalAttachment(copy, item);
      }
    });
  }
}
