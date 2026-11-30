import { MAX_MARKDOWN_LENGTH } from "./markdown-guard";
import { parseMarkdownTree, type ParsedMarkdown } from "./markdown-parse";

// Production Chromium 158 on M3 Max, 8 samples per 256-code-unit shape.
// Dense/ragged tables, lists, delimiters and literal text took at most 4.3 ms
// to parse. The first isolated parse of the dense table took 7.9 ms.
export const MAX_SYNC_MARKDOWN_LENGTH = 256;
export const MARKDOWN_WORKER_TIMEOUT_MS = 1_000;
const MAX_CACHED_SOURCES = 128;
const MAX_CACHED_WEIGHT = 4 * 1024 * 1024;

type Snapshot = ParsedMarkdown | null | undefined;
type Listener = () => void;
type MarkdownSource = {
  getSnapshot: () => Snapshot;
  subscribe: (listen: Listener) => () => void;
};
type SourceEntry = {
  source: MarkdownSource;
  text: string;
  literal: boolean;
  value: Snapshot;
  listeners: Set<Listener>;
};
export type MarkdownWorkerRequest = { id: number; text: string; literal: boolean };
export type MarkdownWorkerReply = { id: number; value: ParsedMarkdown | null };

const byMode = [new Map<string, SourceEntry>(), new Map<string, SourceEntry>()] as const;
const idle = new Map<SourceEntry, number>();
let idleWeight = 0;

const queue = new Set<SourceEntry>();
let worker: Worker | undefined;
let active:
  | { id: number; entry: SourceEntry; deadline: number; timeout: ReturnType<typeof setTimeout> }
  | undefined;
let lastRequestId = 0;
let drainScheduled = false;

const plain: MarkdownSource = { getSnapshot: () => null, subscribe: () => () => {} };

function sourceIndex(literal: boolean) {
  return byMode[literal ? 1 : 0];
}

function canonicalSource(entry: SourceEntry) {
  return sourceIndex(entry.literal).get(entry.text) ?? entry;
}

function removeIdle(entry: SourceEntry) {
  idleWeight -= idle.get(entry) ?? 0;
  idle.delete(entry);
}

function retainIdle(entry: SourceEntry) {
  removeIdle(entry);
  const weight = entry.text.length * 2 + (entry.value?.weight ?? 0);
  idleWeight += weight;
  idle.set(entry, weight);
  while (idle.size > MAX_CACHED_SOURCES || idleWeight > MAX_CACHED_WEIGHT) {
    const oldest = idle.keys().next().value!;
    removeIdle(oldest);
    const index = sourceIndex(oldest.literal);
    if (index.get(oldest.text) === oldest) index.delete(oldest.text);
  }
}

function scheduleDrain() {
  if (active || drainScheduled || !queue.size) return;
  drainScheduled = true;
  queueMicrotask(() => {
    drainScheduled = false;
    drain();
  });
}

function disconnectWorker() {
  const old = worker;
  worker = undefined;
  old?.terminate();
}

function finish(value: ParsedMarkdown | null) {
  const job = active;
  if (!job) return;
  active = undefined;
  clearTimeout(job.timeout);
  job.entry.value = value;
  if (job.entry.listeners.size === 0) retainIdle(job.entry);
  else for (const listen of [...job.entry.listeners]) listen();
  scheduleDrain();
}

function startWorker() {
  const child = new Worker(new URL("./markdown-worker.ts", import.meta.url), { type: "module" });
  worker = child;
  child.onmessage = ({ data }: MessageEvent<MarkdownWorkerReply>) => {
    if (worker !== child || !active || data?.id !== active.id) return;
    if (performance.now() >= active.deadline) {
      disconnectWorker();
      finish(null);
    } else finish(data.value);
  };
  function failure() {
    if (worker !== child) return;
    disconnectWorker();
    finish(null);
  }
  child.onerror = failure;
  child.onmessageerror = failure;
  return child;
}

function drain() {
  if (active) return;
  const entry = queue.values().next().value;
  if (!entry) return;
  queue.delete(entry);
  const id = ++lastRequestId;
  const deadline = performance.now() + MARKDOWN_WORKER_TIMEOUT_MS;
  const timeout = setTimeout(() => {
    if (active?.id !== id) return;
    disconnectWorker();
    finish(null);
  }, MARKDOWN_WORKER_TIMEOUT_MS);
  active = { id, entry, deadline, timeout };
  try {
    const request: MarkdownWorkerRequest = { id, text: entry.text, literal: entry.literal };
    (worker ?? startWorker()).postMessage(request);
  } catch {
    // Unsupported workers and worker load/transport failures leave the message as text.
    disconnectWorker();
    finish(null);
  }
}

function unsubscribe(entry: SourceEntry, listen: Listener) {
  entry.listeners.delete(listen);
  if (entry.listeners.size) return;
  queue.delete(entry);
  // Keep the bounded in-flight parse alive while deltas arrive. Repeated
  // unmounts must not rebuild the Worker for each replacement of a stream row.
  if (active?.entry !== entry) retainIdle(entry);
}

function subscribe(entry: SourceEntry, listen: Listener) {
  const index = sourceIndex(entry.literal);
  if (!index.has(entry.text)) index.set(entry.text, entry);
  removeIdle(entry);
  entry.listeners.add(listen);
  if (entry.value === undefined && active?.entry !== entry) {
    queue.add(entry);
    scheduleDrain();
  }
  return () => unsubscribe(entry, listen);
}

function parseShortMarkdown(text: string, literal: boolean) {
  try {
    return parseMarkdownTree(text, literal);
  } catch {
    return null;
  }
}

/** The handle keeps a mounted message stable even when the idle cache evicts other messages. */
export function getMarkdownTree(text: string, literal: boolean): MarkdownSource {
  if (text.length > MAX_MARKDOWN_LENGTH) return plain;
  const index = sourceIndex(literal);
  let entry = index.get(text);
  if (!entry) {
    const source = {
      getSnapshot: () => canonicalSource(created).value,
      subscribe: (listen: Listener) => subscribe(canonicalSource(created), listen),
    };
    const created: SourceEntry = {
      source,
      text,
      literal,
      value:
        text.length <= MAX_SYNC_MARKDOWN_LENGTH ? parseShortMarkdown(text, literal) : undefined,
      listeners: new Set(),
    };
    index.set(text, created);
    entry = created;
  }
  if (!entry.listeners.size) retainIdle(entry);
  return entry.source;
}
