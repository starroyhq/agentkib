import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MarkdownWorkerReply,
  MarkdownWorkerRequest,
} from "../../../../../packages/session-ui/src/markdown-content";

const parseMarkdownTree = vi.hoisted(() => vi.fn());
vi.mock("../../../../../packages/session-ui/src/markdown-parse", () => ({ parseMarkdownTree }));

const parsed = {
  tree: { type: "root" as const, children: [] },
  weight: 10,
};

class FakeMarkdownWorker {
  static children: FakeMarkdownWorker[] = [];
  onmessage?: (event: { data: MarkdownWorkerReply }) => void;
  onerror?: () => void;
  onmessageerror?: () => void;
  postMessage = vi.fn<(message: MarkdownWorkerRequest) => void>();
  terminate = vi.fn();

  constructor() {
    FakeMarkdownWorker.children.push(this);
  }

  reply(value = parsed, request = this.postMessage.mock.lastCall![0]) {
    this.onmessage?.({ data: { id: request.id, value } });
  }
}

const load = () => import("../../../../../packages/session-ui/src/markdown-content");
const flushDrain = () => Promise.resolve();

beforeEach(() => {
  vi.resetModules();
  parseMarkdownTree.mockReset().mockReturnValue(parsed);
  FakeMarkdownWorker.children = [];
  vi.stubGlobal("Worker", FakeMarkdownWorker);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Markdown content", () => {
  it("reuses the synchronous tree across mounts and distinguishes literal mode", async () => {
    const { getMarkdownTree } = await load();
    const markdown = getMarkdownTree("**bold**", false);
    expect(markdown.getSnapshot()).toBe(parsed);
    const unmount = markdown.subscribe(vi.fn());
    unmount();
    expect(getMarkdownTree("**bold**", false)).toBe(markdown);
    expect(parseMarkdownTree).toHaveBeenCalledTimes(1);
    expect(getMarkdownTree("**bold**", true)).not.toBe(markdown);
    expect(parseMarkdownTree.mock.calls).toEqual([
      ["**bold**", false],
      ["**bold**", true],
    ]);
    expect(FakeMarkdownWorker.children).toHaveLength(0);
  });

  it("deduplicates one worker request across simultaneous and later mounts", async () => {
    const { getMarkdownTree, MAX_SYNC_MARKDOWN_LENGTH } = await load();
    const text = "text".repeat(MAX_SYNC_MARKDOWN_LENGTH);
    const source = getMarkdownTree(text, false);
    const callback = vi.fn();
    const remove = source.subscribe(callback);
    const removeOther = getMarkdownTree(text, false).subscribe(vi.fn());
    expect(source.getSnapshot()).toBeUndefined();
    expect(parseMarkdownTree).not.toHaveBeenCalled();

    await flushDrain();
    const child = FakeMarkdownWorker.children[0];
    expect(child.postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text, literal: false }),
    );
    child.reply();
    expect(callback).toHaveBeenCalledOnce();
    expect(source.getSnapshot()).toBe(parsed);
    remove();
    removeOther();
    const remount = getMarkdownTree(text, false);
    expect(remount.getSnapshot()).toBe(parsed);
    const unmount = remount.subscribe(vi.fn());
    await flushDrain();
    expect(child.postMessage).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("terminates a timed-out worker, caches plain text and starts the next source", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { getMarkdownTree, MAX_SYNC_MARKDOWN_LENGTH, MARKDOWN_WORKER_TIMEOUT_MS } = await load();
    const text = "a".repeat(MAX_SYNC_MARKDOWN_LENGTH + 1);
    const first = getMarkdownTree(text, false);
    const second = getMarkdownTree(text + "b", false);
    const firstChanged = vi.fn();
    const stopFirst = first.subscribe(firstChanged);
    const stopSecond = second.subscribe(vi.fn());
    await flushDrain();

    const initial = FakeMarkdownWorker.children[0];
    expect(initial.postMessage).toHaveBeenCalledOnce();
    expect(FakeMarkdownWorker.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MARKDOWN_WORKER_TIMEOUT_MS);
    await flushDrain();

    expect(initial.terminate).toHaveBeenCalledOnce();
    expect(firstChanged).toHaveBeenCalledOnce();
    expect(first.getSnapshot()).toBeNull();
    stopFirst();
    expect(getMarkdownTree(text, false).getSnapshot()).toBeNull();
    const recovery = FakeMarkdownWorker.children[1];
    expect(recovery.postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: text + "b" }),
    );
    initial.reply();
    expect(second.getSnapshot()).toBeUndefined();
    recovery.reply();
    expect(second.getSnapshot()).toBe(parsed);
    stopSecond();
  });

  it("shares the canonical job when a pre-commit handle was evicted", async () => {
    const { getMarkdownTree, MAX_SYNC_MARKDOWN_LENGTH } = await load();
    const text = "source".repeat(MAX_SYNC_MARKDOWN_LENGTH);
    const old = getMarkdownTree(text, false);
    for (let i = 0; i < 129; i++) getMarkdownTree(String(i), false);
    const current = getMarkdownTree(text, false);
    expect(current).not.toBe(old);
    const changed = vi.fn();
    const stopOld = old.subscribe(changed);
    const stopCurrent = current.subscribe(vi.fn());
    await flushDrain();

    const child = FakeMarkdownWorker.children[0];
    child.reply();
    await flushDrain();
    expect(child.postMessage).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
    expect(old.getSnapshot()).toBe(parsed);
    expect(current.getSnapshot()).toBe(parsed);
    stopOld();
    stopCurrent();
  });

  it("drops obsolete queued stream versions without restarting the worker", async () => {
    const { getMarkdownTree, MAX_SYNC_MARKDOWN_LENGTH } = await load();
    const text = "a".repeat(MAX_SYNC_MARKDOWN_LENGTH + 1);
    const first = getMarkdownTree(text, false);
    const discarded = getMarkdownTree(text + "skip", false);
    const latest = getMarkdownTree(text + "new", false);
    const oldChanged = vi.fn();
    const stopFirst = first.subscribe(oldChanged);
    const stopDiscarded = discarded.subscribe(vi.fn());
    await flushDrain();
    const initial = FakeMarkdownWorker.children[0];
    stopDiscarded();
    stopFirst();
    const stopLatest = latest.subscribe(vi.fn());
    await flushDrain();
    expect(FakeMarkdownWorker.children).toHaveLength(1);
    expect(initial.terminate).not.toHaveBeenCalled();
    expect(initial.postMessage).toHaveBeenCalledOnce();
    const oldJob = initial.postMessage.mock.lastCall![0];
    initial.reply();
    await flushDrain();
    expect(oldChanged).not.toHaveBeenCalled();
    expect(initial.postMessage).toHaveBeenCalledTimes(2);
    expect(initial.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: text + "new" }),
    );
    initial.reply(parsed, oldJob);
    expect(latest.getSnapshot()).toBeUndefined();
    initial.reply();
    expect(latest.getSnapshot()).toBe(parsed);
    stopLatest();
  });

  it("keeps long input as cached plain text if Worker is unavailable", async () => {
    vi.stubGlobal("Worker", undefined);
    const { getMarkdownTree, MAX_SYNC_MARKDOWN_LENGTH } = await load();
    const text = "a".repeat(MAX_SYNC_MARKDOWN_LENGTH + 1);
    const source = getMarkdownTree(text, true);
    const stop = source.subscribe(vi.fn());
    await flushDrain();
    expect(source.getSnapshot()).toBeNull();
    expect(parseMarkdownTree).not.toHaveBeenCalled();
    stop();
    expect(getMarkdownTree(text, true).getSnapshot()).toBeNull();
  });
});
