import { describe, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  bindHistoryDelivery,
  requireHistoryDelivery,
} from "../../../packages/backend/src/sessions/history-delivery";
import {
  SessionSnapshotHistory,
  snapshotHistoryFromNativePage,
  snapshotHistoryFromPage,
} from "../../../packages/backend/src/session-snapshot-history";

const history = (text: string) => ({
  items: [{ id: "message", content: text }],
  completeItems: true,
});

describe("snapshot history completeness", () => {
  const scope = "s".repeat(22);
  const empty = { events: [], next_cursor: null, block_source_scope: scope };

  it.each([
    "TRANSCRIPT_DAMAGED_LINES",
    "TRANSCRIPT_OVERSIZED_LINES",
    "TRANSCRIPT_ASSOCIATION_WINDOW",
    "TRANSCRIPT_SCAN_BUDGET",
  ])("retains the source without claiming complete history after %s", (warning) => {
    const { items } = history("readable row");
    const page = { ...empty, events: items, warnings: [warning] };
    expect(snapshotHistoryFromPage(page, "", "synthetic")).toEqual({
      items,
      completeItems: false,
      blockSourceScope: scope,
    });
  });

  it("keeps a clean scoped empty page authoritative despite unrelated warnings", () => {
    for (const warnings of [[], ["UNRELATED_WARNING"]]) {
      expect(snapshotHistoryFromPage({ ...empty, warnings }, "", "synthetic")).toEqual({
        items: [],
        completeItems: true,
        blockSourceScope: scope,
      });
    }
  });

  it("keeps native stream pages independent of managed ledger projection", () => {
    const page = {
      ...empty,
      events: [{ id: "native", content: "reply", worker_report_request_id: "request" }],
    };
    expect(snapshotHistoryFromNativePage(page)).toEqual({
      items: page.events,
      completeItems: true,
      blockSourceScope: scope,
    });
  });
});

describe("unchanged stream history", () => {
  it("checks the original page after the version read and refuses an invalidated projection", async () => {
    const cache = new SessionSnapshotHistory();
    const enteredVersionRead = Promise.withResolvers<void>();
    const finishVersionRead = Promise.withResolvers<string>();
    const version = vi.fn(async () => "same-metadata");
    version
      .mockImplementationOnce(async () => "same-metadata")
      .mockImplementationOnce(() => {
        enteredVersionRead.resolve();
        return finishVersionRead.promise;
      });
    let invalidated = false;
    const page = bindHistoryDelivery({ events: history("old page").items }, () => {
      if (invalidated) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    });
    const load = vi.fn(async () => snapshotHistoryFromNativePage(page));
    const pending = cache.read("session", version, load);
    await enteredVersionRead.promise;
    invalidated = true;
    finishVersionRead.resolve("same-metadata");
    await expect(pending).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);

    load.mockImplementation(async () => history("new page"));
    expect(await cache.read("session", version, load)).toEqual(history("new page"));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("preserves the original page's check across cache clones and reloads on proof loss", async () => {
    const cache = new SessionSnapshotHistory();
    const version = async () => "same-metadata";
    let invalidated = false;
    const page = bindHistoryDelivery({ events: history("old page").items }, () => {
      if (invalidated) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    });
    const load = vi.fn(async () => snapshotHistoryFromNativePage(page));
    await cache.read("session", version, load);
    const cached = await cache.read("session", version, load);
    expect(cached.items).toEqual(page.events);
    expect(load).toHaveBeenCalledTimes(1);
    invalidated = true;
    expect(() => requireHistoryDelivery(cached)).toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
    load.mockImplementation(async () => history("new page"));
    expect(await cache.read("session", version, load)).toEqual(history("new page"));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("drops indexed history when ownership changes to an uncached source", async () => {
    const cache = new SessionSnapshotHistory();
    const load = vi.fn(async () => history("indexed"));
    await cache.read("session", async () => "indexed-version", load);
    load.mockImplementation(async () => history("managed"));
    expect(await cache.read("session", async () => null, load)).toEqual(history("managed"));
    await cache.read("session", async () => null, load);
    load.mockImplementation(async () => history("indexed again"));
    expect(await cache.read("session", async () => "indexed-version", load)).toEqual(
      history("indexed again"),
    );
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("checks the current source each poll while avoiding repeated history parsing", async () => {
    const cache = new SessionSnapshotHistory();
    const version = vi.fn(async () => "verified-source-1");
    const load = vi.fn(async () => history("first"));
    for (let poll = 0; poll < 20; poll++)
      expect(await cache.read("session", version, load)).toEqual(history("first"));
    expect(load).toHaveBeenCalledTimes(1);
    expect(version).toHaveBeenCalledTimes(21);
  });

  it("reloads an appended or replaced source immediately", async () => {
    const cache = new SessionSnapshotHistory();
    let source = "first";
    const version = async () => source;
    const load = vi.fn(async () => history(source));
    await cache.read("session", version, load);
    source = "appended";
    expect(await cache.read("session", version, load)).toEqual(history("appended"));
    source = "replaced";
    expect(await cache.read("session", version, load)).toEqual(history("replaced"));
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("reloads when a structured projection changes without a native append", async () => {
    let projection = "before";
    const cache = new SessionSnapshotHistory(undefined, () => projection);
    const load = vi.fn(async () => history(projection));
    const version = async () => "same-native-version";
    await cache.read("session", version, load);
    projection = "after";
    expect(await cache.read("session", version, load)).toEqual(history("after"));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("fails closed when current identity verification fails instead of returning cached history", async () => {
    const cache = new SessionSnapshotHistory();
    const load = vi.fn(async () => history("old"));
    await cache.read("session", async () => "same", load);
    await expect(
      cache.read(
        "session",
        async () => {
          throw new Error("session-unavailable");
        },
        load,
      ),
    ).rejects.toThrow("session-unavailable");
    await cache.read("session", async () => "same", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not cache a source that changes while reading", async () => {
    const cache = new SessionSnapshotHistory();
    let source = "before";
    const load = vi.fn(async () => {
      source = "after";
      return history("snapshot before append");
    });
    await cache.read("session", async () => source, load);
    await cache.read("session", async () => source, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not let invalidated in-flight history repopulate the cache", async () => {
    const cache = new SessionSnapshotHistory();
    const load = vi.fn(async () => {
      cache.invalidate("session");
      return history("old");
    });
    await cache.read("session", async () => "same", load);
    await cache.read("session", async () => "same", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("cannot replace a fresh cache entry with a read that timed out", async () => {
    const cache = new SessionSnapshotHistory();
    const abort = new AbortController();
    let release!: (value: ReturnType<typeof history>) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const loadOld = () =>
      new Promise<ReturnType<typeof history>>((resolve) => {
        release = resolve;
        entered();
      });
    const version = async () => "same";
    const old = cache.read("session", version, loadOld, abort.signal);
    const rejected = expect(old).rejects.toThrow("read deadline");
    await started;
    abort.abort(new Error("read deadline"));
    const loadFresh = vi.fn(async () => history("fresh"));
    await cache.read("session", version, loadFresh);
    release(history("old"));
    await rejected;
    expect(await cache.read("session", version, loadFresh)).toEqual(history("fresh"));
    expect(loadFresh).toHaveBeenCalledOnce();
  });

  it("keeps sessions and returned mutations isolated", async () => {
    const cache = new SessionSnapshotHistory();
    const version = async () => "same";
    const first = await cache.read("one", version, async () => history("one"));
    first.items[0]!.content = "mutated";
    const second = await cache.read("two", version, async () => history("two"));
    second.items.length = 0;
    const hit = await cache.read("one", version, async () => history("unexpected"));
    hit.items.length = 0;
    expect(await cache.read("one", version, async () => history("unexpected"))).toEqual(
      history("one"),
    );
    expect(await cache.read("two", version, async () => history("unexpected"))).toEqual(
      history("two"),
    );
  });

  it("retries failed reads and clears all entries on runtime invalidation", async () => {
    const cache = new SessionSnapshotHistory();
    const version = async () => "same";
    const failed = vi.fn(async () => {
      throw new Error("TRANSCRIPT_UNREADABLE");
    });
    await expect(cache.read("one", version, failed)).rejects.toThrow("TRANSCRIPT_UNREADABLE");
    const load = vi.fn(async () => history("recovered"));
    await cache.read("one", version, load);
    await cache.read("two", version, load);
    cache.invalidate();
    await cache.read("one", version, load);
    await cache.read("two", version, load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("bounds cached sessions and skips oversized history", async () => {
    const cache = new SessionSnapshotHistory();
    const version = async () => "same";
    const load = vi.fn(async () => history("small"));
    for (let n = 0; n < 33; n++) await cache.read(String(n), version, load);
    await cache.read("0", version, load);
    expect(load).toHaveBeenCalledTimes(34);
    const oversized = vi.fn(async () => history("x".repeat(8 * 1024 * 1024)));
    await cache.read("large", version, oversized);
    await cache.read("large", version, oversized);
    expect(oversized).toHaveBeenCalledTimes(2);
  });
});
