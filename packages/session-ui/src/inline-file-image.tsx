import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ApiError,
  decodeApiError,
  type ArtifactEntry,
  type ArtifactTicket,
  type WebClient,
} from "@agentkib/web-client";
import { inlineArtifactImageCache, type InlineArtifactImage } from "./inline-artifact-image-cache";
import type { MessageImageLoader } from "./message-image-cache";
import type { InlineFileImage } from "./transcript-file-links";

const MAX_BYTES = 15 * 1024 * 1024;
const MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const RASTER = /\.(?:png|jpe?g|webp|gif)$/i;
const TICKET_TTL = 60_000;
const TICKET_WAIT = 1000;
let preparing = 0;
const waiting = new Set<() => void>();

export function isInlineImageReference(path: string): boolean {
  return !/^[a-z][a-z\d+.-]+:/i.test(path) && RASTER.test(path);
}

function waitForSlot(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const release = () => {
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      waiting.delete(release);
      reject(signal.reason);
    };
    signal.throwIfAborted();
    waiting.add(release);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function withTicketSlot<T>(signal: AbortSignal, issue: () => Promise<T>): Promise<T> {
  while (preparing >= 2) await waitForSlot(signal);
  signal.throwIfAborted();
  preparing++;
  try {
    return await issue();
  } finally {
    preparing--;
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next();
    }
  }
}

function afterTicketBusy(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, TICKET_WAIT);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function downloadImage(
  client: WebClient,
  workspaceId: string,
  artifact: ArtifactEntry,
  signal: AbortSignal,
): Promise<Blob> {
  signal.throwIfAborted();
  const { url, kind, revision } = await client.request<ArtifactTicket>(
    "artifact-tickets",
    {
      workspaceId,
      artifactId: artifact.id,
      expectedRevision: artifact.revision,
      ttlMs: TICKET_TTL,
    },
    signal,
  );
  if (kind !== "image" || revision !== artifact.revision)
    throw new ApiError(409, "artifact_changed");
  const target = new URL(url);
  if (
    !["http:", "https:"].includes(target.protocol) &&
    !(target.protocol === "agentkib-artifact:" && target.host === "preview")
  )
    throw new Error("invalid-image-ticket");

  const response = await fetch(target.href, {
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  if (!response.ok)
    throw decodeApiError(response.status, await response.json().catch(() => undefined));
  const type = response.headers.get("Content-Type") ?? "";
  // Relays can omit these headers or forward the same revision as a weak ETag.
  const etag = response.headers.get("ETag")?.replace(/^W\//, "");
  const length = response.headers.get("Content-Length");
  if (
    !MIME_TYPES.has(type) ||
    (etag !== undefined && etag !== `"${artifact.revision}"`) ||
    (length !== null && Number(length) !== artifact.size) ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error("invalid-image-response");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > artifact.size) throw new Error("invalid-image-size");
      chunks.push(new Uint8Array(value));
    }
    if (bytes !== artifact.size) throw new Error("invalid-image-size");
    return new Blob(chunks, { type });
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function loadInlineFileImage(
  client: WebClient,
  workspaceId: string,
  sessionId: string,
  path: string,
  signal: AbortSignal,
  scope: NonNullable<MessageImageLoader["inlineArtifactScope"]>,
): Promise<InlineArtifactImage | undefined> {
  const query = new URLSearchParams({ workspaceId, sessionId, reference: path });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal.aborted || !scope.isCurrent()) return;
    try {
      const { artifact } = await client.request<{ artifact: ArtifactEntry | null }>(
        `artifacts/resolve?${query}`,
        undefined,
        signal,
      );
      if (
        signal.aborted ||
        !scope.isCurrent() ||
        !artifact ||
        artifact.kind !== "file" ||
        artifact.previewKind !== "image" ||
        !RASTER.test(artifact.name) ||
        artifact.size <= 0 ||
        artifact.size > MAX_BYTES
      )
        return;
      const image = await inlineArtifactImageCache.load(
        scope.key,
        artifact.id,
        artifact.revision,
        signal,
        (transfer) =>
          withTicketSlot(transfer, () => downloadImage(client, workspaceId, artifact, transfer)),
      );
      if (!signal.aborted && scope.isCurrent()) return image;
      image?.release();
      return;
    } catch (error) {
      if (signal.aborted || !scope.isCurrent()) return;
      if (!(error instanceof ApiError)) throw error;
      if (
        error.status === 401 ||
        error.code === "access_ended" ||
        error.code === "permission_denied" ||
        error.code === "artifact_access_changed" ||
        error.code === "artifact_access_denied"
      )
        scope.invalidate();
      if (attempt) throw error;
      if (error.status === 429) await afterTicketBusy(signal);
      else if (error.status !== 409) throw error;
    }
  }
}

const unsubscribe = () => () => undefined;
const emptySnapshot = () => undefined;

export function InlineFileImageView({
  source,
  path,
  alt,
  chip,
  onOpen,
}: {
  source: InlineFileImage;
  path: string;
  alt: string;
  chip: ReactNode;
  onOpen: () => void;
}) {
  const target = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<InlineArtifactImage>();
  const url = useSyncExternalStore(
    image?.subscribe ?? unsubscribe,
    image?.snapshot ?? emptySnapshot,
    emptySnapshot,
  );
  useEffect(() => {
    const element = target.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const abort = new AbortController();
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void source.load(path, abort.signal).then(
        (loaded) => {
          if (!abort.signal.aborted) setImage(loaded);
        },
        () => undefined,
      );
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      abort.abort();
    };
  }, [path, source]);
  return (
    <span ref={target} className="inline-block max-w-full align-bottom">
      {url ? (
        <button type="button" onClick={onOpen} className="max-w-full">
          <img
            src={url}
            alt={alt}
            referrerPolicy="no-referrer"
            onError={image?.discard}
            className="max-h-64 max-w-full rounded-md object-contain"
          />
        </button>
      ) : (
        chip
      )}
    </span>
  );
}
