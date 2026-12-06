import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ApiError,
  type ArtifactEntry,
  type ArtifactTicket,
  type WebClient,
} from "@agentkib/web-client";
import type { InlineFileImage } from "./transcript-file-links";

const MAX_BYTES = 15 * 1024 * 1024;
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

export async function loadInlineFileImage(
  client: WebClient,
  workspaceId: string,
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const query = new URLSearchParams({ workspaceId, sessionId, reference: path });
  for (let attempt = 0; attempt < 2; attempt++) {
    const { artifact } = await client.request<{ artifact: ArtifactEntry | null }>(
      `artifacts/resolve?${query}`,
      undefined,
      signal,
    );
    if (
      !artifact ||
      artifact.kind !== "file" ||
      artifact.previewKind !== "image" ||
      !RASTER.test(artifact.name) ||
      artifact.size <= 0 ||
      artifact.size > MAX_BYTES
    )
      return;
    try {
      const { url, kind, revision } = await withTicketSlot(signal, () =>
        client.request<ArtifactTicket>(
          "artifact-tickets",
          {
            workspaceId,
            artifactId: artifact.id,
            expectedRevision: artifact.revision,
            ttlMs: TICKET_TTL,
          },
          signal,
        ),
      );
      if (kind !== "image" || revision !== artifact.revision) continue;
      const target = URL.parse(url);
      if (target && ["agentkib-artifact:", "http:", "https:"].includes(target.protocol))
        return target.href;
    } catch (error) {
      if (!(error instanceof ApiError) || attempt) throw error;
      if (error.status === 429) await afterTicketBusy(signal);
      else if (error.status !== 409) throw error;
    }
  }
}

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
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const element = target.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const abort = new AbortController();
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void source.load(path, abort.signal).then(
        (url) => {
          if (!abort.signal.aborted) setUrl(url);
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
            onError={() => setUrl(undefined)}
            className="max-h-64 max-w-full rounded-md object-contain"
          />
        </button>
      ) : (
        chip
      )}
    </span>
  );
}
