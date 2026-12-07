// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, WebClient, type Access } from "@agentkib/web-client";
import { createSessionImageScope } from "@agentkib/session-ui";
import {
  InlineArtifactImageCache,
  inlineArtifactImageCache,
} from "../../../../../packages/session-ui/src/inline-artifact-image-cache";
import { loadInlineFileImage } from "../../../../../packages/session-ui/src/inline-file-image";

const ticketUrl = "https://preview.test/p/test/image.jpg";
const access: Access = {
  status: "approved",
  protocolVersion: 2,
  csrfToken: "csrf",
  bootId: "boot",
  experimentalEnabled: true,
  device: { id: "device", name: "Browser", send: true, approve: true, files: true },
};
let sequence: number;
const create = vi.fn(() => `blob:image-${++sequence}`);
const revoke = vi.fn();

beforeEach(() => {
  sequence = 0;
  create.mockClear();
  revoke.mockClear();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    },
  );
});
afterEach(() => {
  inlineArtifactImageCache.clear();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function imageResponse(
  revision: string,
  rewriteHeaders?: (headers: Headers) => void,
  body: BodyInit = new Uint8Array([1, 2, 3]),
) {
  const headers = new Headers({
    "Content-Type": "image/webp",
    "Content-Length": "3",
    ETag: `"${revision}"`,
  });
  rewriteHeaders?.(headers);
  return new Response(body, { headers });
}

function setup() {
  const client = new WebClient();
  const images = createSessionImageScope("web", {
    getImageSnapshot: () => ({ ready: true, identityKey: "account", indexEnabled: true }),
  });
  const stop = images.mountSessionImages(client);
  images.acceptSessionImageAccess(client, access);
  let revision = "rev-1";
  const request = vi.spyOn(client, "request").mockImplementation(async (path) => {
    if (path === "artifact-tickets") return { url: ticketUrl, kind: "image", revision };
    expect(path).toMatch(/^artifacts\/resolve\?/);
    return {
      artifact: {
        id: "artifact",
        name: "image.jpg",
        kind: "file",
        mime: "image/jpeg",
        size: 3,
        previewKind: "image",
        revision,
      },
    };
  });
  const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(async () =>
    imageResponse(revision),
  );
  vi.stubGlobal("fetch", fetch);
  function forSession(sessionId: string) {
    const scope = images.createSessionImageLoader(
      client,
      access,
      sessionId,
      true,
      () => true,
    ).inlineArtifactScope!;
    return (path = "image.jpg", signal = new AbortController().signal) =>
      loadInlineFileImage(client, "workspace", sessionId, path, signal, scope);
  }
  return {
    client,
    images,
    request,
    fetch,
    stop,
    setRevision: (next: string) => (revision = next),
    forSession,
    load: forSession("session"),
  };
}

it("reuses bytes across paths and readers of one revision and never re-uses the ticket URL", async () => {
  const { load, request, fetch, setRevision, stop } = setup();
  try {
    const [first, second] = await Promise.all([load(), load("alias/image.jpg")]);
    expect(first?.snapshot()).toBe("blob:image-1");
    expect(second?.snapshot()).toBe(first?.snapshot());
    expect((await load())?.snapshot()).toBe(first?.snapshot());
    expect(request.mock.calls.filter(([path]) => path === "artifact-tickets")).toHaveLength(1);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      ticketUrl,
      expect.objectContaining({ cache: "no-store", credentials: "omit", redirect: "error" }),
    );
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ size: 3, type: "image/webp" }));

    setRevision("rev-2");
    expect((await load())?.snapshot()).toBe("blob:image-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it.each(["file grant", "host", "logout"] as const)(
  "withdraws displayed bytes and rejects old reads after changing %s",
  async (boundary) => {
    const { client, images, load, stop } = setup();
    try {
      const image = (await load())!;
      const notify = vi.fn();
      const unsubscribe = image.subscribe(notify);
      if (boundary === "file grant") {
        images.acceptSessionImageAccess(client, {
          ...access,
          device: { ...access.device!, files: false },
        });
      } else if (boundary === "host") {
        const stopHost = images.mountSessionImages(
          new WebClient(undefined, "http://192.168.1.5:4488"),
        );
        stopHost();
      } else images.invalidateSessionImages(client);
      expect(image.snapshot()).toBeUndefined();
      expect(notify).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
      expect(await load()).toBeUndefined();
      unsubscribe();
    } finally {
      stop();
    }
  },
);

it.each([
  [401, "request_failed"],
  [403, "access_ended"],
  [403, "artifact_access_changed"],
  [403, "artifact_access_denied"],
] as const)("withdraws warm images on preview access failure %i %s", async (status, code) => {
  const { client, images, load, forSession, fetch, stop } = setup();
  try {
    const image = (await forSession("other-session")())!;
    fetch.mockResolvedValueOnce(Response.json({ code }, { status }));
    await expect(load()).rejects.toMatchObject({ status, code });
    expect(image.snapshot()).toBeUndefined();
    expect(images.sessionImageAccessState(client)).toBe("verifying");
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
  } finally {
    stop();
  }
});

it.each(["artifacts/resolve?", "artifact-tickets"])(
  "withdraws another session's displayed image when %s reports permission_denied",
  async (deniedRoute) => {
    const { client, images, load, forSession, request, fetch, stop } = setup();
    try {
      const image = (await forSession("other-session")())!;
      const notify = vi.fn();
      const unsubscribe = image.subscribe(notify);
      const requestNormally = request.getMockImplementation()!;
      request.mockImplementation(async (...args) => {
        if (args[0].startsWith(deniedRoute)) throw new ApiError(403, "permission_denied");
        return requestNormally(...args);
      });

      await expect(load()).rejects.toMatchObject({ status: 403, code: "permission_denied" });
      expect(image.snapshot()).toBeUndefined();
      expect(notify).toHaveBeenCalledOnce();
      expect(images.sessionImageAccessState(client)).toBe("verifying");
      expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
      expect(fetch).toHaveBeenCalledOnce();
      unsubscribe();
    } finally {
      stop();
    }
  },
);

it.each(["workspace_not_authorized", "session_workspace_mismatch", "artifact_sensitive_path"])(
  "keeps another session's displayed image when resolving a reference fails with %s",
  async (code) => {
    const { client, images, load, forSession, request, fetch, stop } = setup();
    try {
      const readOther = forSession("other-session");
      const image = (await readOther())!;
      const notify = vi.fn();
      const unsubscribe = image.subscribe(notify);
      request.mockRejectedValueOnce(new ApiError(403, code));
      await expect(load()).rejects.toMatchObject({ status: 403, code });
      expect(image.snapshot()).toBe("blob:image-1");
      expect(images.sessionImageAccessState(client)).toBe("verified");
      expect((await readOther())?.snapshot()).toBe(image.snapshot());
      expect(fetch).toHaveBeenCalledOnce();
      expect(notify).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
      unsubscribe();
    } finally {
      stop();
    }
  },
);

it.each([
  { omitted: ["ETag"] },
  { omitted: ["Content-Length"] },
  { omitted: ["ETag", "Content-Length"] },
])("accepts a preview when relay headers are absent: $omitted", async ({ omitted }) => {
  const { load, fetch, stop } = setup();
  try {
    fetch.mockResolvedValueOnce(
      imageResponse("rev-1", (headers) => {
        for (const name of omitted) headers.delete(name);
      }),
    );
    expect((await load())?.snapshot()).toBe("blob:image-1");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ size: 3, type: "image/webp" }));
  } finally {
    stop();
  }
});

it("accepts a weak ETag carrying the same revision", async () => {
  const { load, fetch, stop } = setup();
  try {
    fetch.mockResolvedValueOnce(
      imageResponse("rev-1", (headers) => headers.set("ETag", 'W/"rev-1"')),
    );
    expect((await load())?.snapshot()).toBe("blob:image-1");
  } finally {
    stop();
  }
});

it.each([
  ["ETag", '"wrong-revision"'],
  ["ETag", 'W/"wrong-revision"'],
  ["ETag", ""],
  ["Content-Length", "4"],
  ["Content-Length", ""],
  ["Content-Type", "text/html"],
])("rejects and does not cache a preview with %s set to %j", async (name, value) => {
  const { load, fetch, stop } = setup();
  try {
    fetch.mockResolvedValueOnce(imageResponse("rev-1", (headers) => headers.set(name, value)));
    await expect(load()).rejects.toThrow("invalid-image-response");
    expect(create).not.toHaveBeenCalled();
    expect((await load())?.snapshot()).toBe("blob:image-1");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it("checks the actual byte count when Content-Length is omitted", async () => {
  const { load, fetch, stop } = setup();
  try {
    fetch.mockResolvedValueOnce(
      imageResponse("rev-1", (headers) => headers.delete("Content-Length"), new Uint8Array([1, 2])),
    );
    await expect(load()).rejects.toThrow("invalid-image-size");
    expect(create).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("stops reading as soon as the preview exceeds the expected byte count", async () => {
  const { load, fetch, stop } = setup();
  try {
    const response = imageResponse("rev-1", undefined, new Uint8Array([1, 2, 3, 4]));
    const body = response.body!;
    const reader = body.getReader();
    vi.spyOn(body, "getReader").mockReturnValue(reader);
    const read = vi.spyOn(reader, "read");
    const cancel = vi.spyOn(reader, "cancel");
    fetch.mockResolvedValueOnce(response);
    await expect(load()).rejects.toThrow("invalid-image-size");
    expect(read).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("aborts the transfer when the last reader leaves", async () => {
  const { load, fetch, stop } = setup();
  const reader = new AbortController();
  const started = deferred<AbortSignal>();
  const transfer = deferred<Response>();
  fetch.mockImplementation(async (_url, { signal }) => {
    const active = signal!;
    active.addEventListener("abort", () => transfer.reject(active.reason), { once: true });
    started.resolve(active);
    return transfer.promise;
  });
  try {
    const pending = load("image.jpg", reader.signal);
    const active = await started.promise;
    reader.abort();
    expect(await pending).toBeUndefined();
    expect(active.aborted).toBe(true);
    expect(create).not.toHaveBeenCalled();
  } finally {
    transfer.resolve(imageResponse("rev-1"));
    stop();
  }
});

it("holds the two preview slots until their downloads finish", async () => {
  const { forSession, fetch, stop } = setup();
  const bothStarted = deferred<void>();
  const finish = deferred<void>();
  fetch.mockImplementation(async () => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        await finish.promise;
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
    });
    if (fetch.mock.calls.length === 2) bothStarted.resolve();
    return imageResponse("rev-1", undefined, body);
  });
  const loads = Promise.all(["first", "second", "third"].map((session) => forSession(session)()));
  try {
    await bothStarted.promise;
    // Let the third request finish its resolve and ticket microtasks.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(2);
    finish.resolve();
    expect((await loads).map((image) => image?.snapshot())).toEqual([
      "blob:image-1",
      "blob:image-2",
      "blob:image-3",
    ]);
  } finally {
    finish.resolve();
    await loads;
    stop();
  }
});

it("evicts the least recently used image among entries with no readers", async () => {
  const cache = new InlineArtifactImageCache(5);
  const download = () => Promise.resolve(new Blob(["ab"]));
  const load = async (id: string) => {
    const reader = new AbortController();
    const image = await cache.load("scope", id, "rev", reader.signal, download);
    reader.abort();
    return image;
  };
  const first = await load("first");
  const second = await load("second");
  await load("first");
  await load("third");
  expect(first?.snapshot()).toBe("blob:image-1");
  expect(second?.snapshot()).toBeUndefined();
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-2");
  cache.clear();
});

it("keeps displayed images over budget and can evict them after they unmount", async () => {
  const cache = new InlineArtifactImageCache(5);
  const signal = new AbortController().signal;
  const download = () => Promise.resolve(new Blob(["ab"]));
  const load = async (id: string) => (await cache.load("scope", id, "rev", signal, download))!;
  const notify = vi.fn();
  const first = await load("first");
  const unmountFirst = first.subscribe(notify);
  const second = await load("second");
  second.subscribe(notify);
  const third = await load("third");
  third.subscribe(notify);

  expect([first, second, third].map((image) => image.snapshot())).toEqual([
    "blob:image-1",
    "blob:image-2",
    "blob:image-3",
  ]);
  expect(notify).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();

  unmountFirst();
  expect(first.snapshot()).toBe("blob:image-1");
  const fourth = await load("fourth");
  expect(first.snapshot()).toBeUndefined();
  expect([second, third, fourth].map((image) => image.snapshot())).toEqual([
    "blob:image-2",
    "blob:image-3",
    "blob:image-4",
  ]);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
  cache.clear();
  expect([second, third, fourth].map((image) => image.snapshot())).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledWith("blob:image-4");
});

it("does not evict the completed download while its reader is waiting", async () => {
  const cache = new InlineArtifactImageCache(3);
  const transfer = deferred<Blob>();
  const recentReader = new AbortController();
  const pending = cache.load(
    "scope",
    "slow",
    "rev",
    new AbortController().signal,
    () => transfer.promise,
  );
  const recent = await cache.load(
    "scope",
    "recent",
    "rev",
    recentReader.signal,
    async () => new Blob(["ab"]),
  );
  expect(recent?.snapshot()).toBe("blob:image-1");
  recentReader.abort();

  transfer.resolve(new Blob(["ab"]));
  const completed = await pending;
  expect(completed?.snapshot()).toBe("blob:image-2");
  expect(recent?.snapshot()).toBeUndefined();
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
  cache.clear();
});

it.each(["download", "cache hit"])(
  "keeps a %s from result to subscription while another image finishes",
  async (source) => {
    const cache = new InlineArtifactImageCache(5);
    const load = async (id: string, bytes: string, signal = new AbortController().signal) =>
      (await cache.load("scope", id, "rev", signal, async () => new Blob([bytes])))!;
    (await load("displayed", "abcd")).subscribe(vi.fn());
    if (source === "cache hit") {
      const preload = new AbortController();
      await load("handoff", "a", preload.signal);
      preload.abort();
    }
    const reader = new AbortController();
    const handoff = await load("handoff", "a", reader.signal);
    const other = await load("other", "b");
    expect(handoff.snapshot()).toBe("blob:image-2");
    expect(other.snapshot()).toBe("blob:image-3");
    expect(revoke).not.toHaveBeenCalled();

    const unsubscribe = handoff.subscribe(vi.fn());
    reader.abort();
    await load("while displayed", "c");
    expect(handoff.snapshot()).toBe("blob:image-2");

    unsubscribe();
    await load("after unmount", "d");
    expect(handoff.snapshot()).toBeUndefined();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-2");
    cache.clear();
  },
);

it("keeps a shared download reserved for each reader until that reader subscribes or aborts", async () => {
  const cache = new InlineArtifactImageCache(3);
  const first = new AbortController();
  const second = new AbortController();
  const download = vi.fn(async () => new Blob(["ab"]));
  const load = async (id: string, signal = new AbortController().signal) =>
    (await cache.load("scope", id, "rev", signal, download))!;
  const [shown, waiting] = await Promise.all([
    load("shared", first.signal),
    load("shared", second.signal),
  ]);
  expect(download).toHaveBeenCalledOnce();
  shown.subscribe(vi.fn())();
  shown.subscribe(vi.fn())();
  first.abort();
  const other = await load("other");
  expect(other.snapshot()).toBe("blob:image-2");
  expect(waiting.snapshot()).toBe("blob:image-1");

  second.abort();
  await load("next");
  expect(waiting.snapshot()).toBeUndefined();
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
  cache.clear();
});

it("releases an image when its scope becomes invalid before it is handed to the view", async () => {
  const { client, stop } = setup();
  const cache = new InlineArtifactImageCache(3);
  const reader = new AbortController();
  let current = true;
  let snapshot: (() => string | undefined) | undefined;
  const load = vi
    .spyOn(inlineArtifactImageCache, "load")
    .mockImplementationOnce(async (...args) => {
      const image = await cache.load(...args);
      snapshot = image?.snapshot;
      current = false;
      return image;
    });
  try {
    await expect(
      loadInlineFileImage(client, "workspace", "session", "image.jpg", reader.signal, {
        key: "scope",
        isCurrent: () => current,
        invalidate: vi.fn(),
      }),
    ).resolves.toBeUndefined();
    expect(reader.signal.aborted).toBe(false);
    expect(snapshot?.()).toBe("blob:image-1");

    await cache.load(
      "other",
      "next",
      "rev",
      new AbortController().signal,
      async () => new Blob(["a"]),
    );
    expect(snapshot?.()).toBeUndefined();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
  } finally {
    load.mockRestore();
    cache.clear();
    stop();
  }
});

it.each(["clear", "discard"])(
  "%s revokes a delivered image before its readers subscribe",
  async (operation) => {
    const cache = new InlineArtifactImageCache(3);
    const download = vi.fn(async () => new Blob(["ab"]));
    const load = async () =>
      (await cache.load("scope", "shared", "rev", new AbortController().signal, download))!;
    const first = await load();
    const second = await load();
    expect(download).toHaveBeenCalledOnce();
    expect(first.snapshot()).toBe("blob:image-1");
    expect(second.snapshot()).toBe("blob:image-1");

    if (operation === "clear") cache.clear("scope");
    else first.discard();
    expect(first.snapshot()).toBeUndefined();
    expect(second.snapshot()).toBeUndefined();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
    expect((await load()).snapshot()).toBe("blob:image-2");
    expect(download).toHaveBeenCalledTimes(2);
    cache.clear();
  },
);

it("does not store a late download from a cleared scope", async () => {
  const cache = new InlineArtifactImageCache();
  const signal = new AbortController().signal;
  let finishDownload!: (blob: Blob) => void;
  const download = new Promise<Blob>((resolve) => (finishDownload = resolve));
  let reportStart!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => (reportStart = resolve));
  const load = cache.load("scope", "image", "rev", signal, (transfer) => {
    reportStart(transfer);
    return download;
  });
  const transfer = await started;
  cache.clear("scope");
  expect(transfer.aborted).toBe(true);
  finishDownload(new Blob(["late"]));
  expect(await load).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
});
