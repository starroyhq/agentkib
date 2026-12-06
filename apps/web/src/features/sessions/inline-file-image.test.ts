// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebClient, type Access } from "@agentkib/web-client";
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

function imageResponse(revision: string) {
  return new Response(new Uint8Array([1, 2, 3]), {
    headers: {
      "Content-Type": "image/webp",
      "Content-Length": "3",
      ETag: `"${revision}"`,
    },
  });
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
  const fetch = vi.fn(async () => imageResponse(revision));
  vi.stubGlobal("fetch", fetch);
  const scope = images.createSessionImageLoader(
    client,
    access,
    "session",
    true,
    () => true,
  ).inlineArtifactScope!;
  return {
    client,
    images,
    request,
    fetch,
    stop,
    setRevision: (next: string) => (revision = next),
    load: (path = "image.jpg") =>
      loadInlineFileImage(
        client,
        "workspace",
        "session",
        path,
        new AbortController().signal,
        scope,
      ),
  };
}

it("reuses bytes across paths and readers of one revision and never re-uses the ticket URL", async () => {
  const { load, request, fetch, setRevision, stop } = setup();
  try {
    const [first, second] = await Promise.all([load(), load("alias/image.jpg")]);
    expect(first?.snapshot()).toBe("blob:image-1");
    expect(second).toBe(first);
    expect(await load()).toBe(first);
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

it("withdraws warm images when preview content reports that artifact authority changed", async () => {
  const { load, fetch, setRevision, stop } = setup();
  try {
    const image = (await load())!;
    setRevision("rev-2");
    fetch.mockResolvedValueOnce(
      Response.json({ code: "artifact_access_changed" }, { status: 403 }),
    );
    await expect(load()).rejects.toMatchObject({ code: "artifact_access_changed" });
    expect(image.snapshot()).toBeUndefined();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-1");
  } finally {
    stop();
  }
});

it("evicts the least recently used bytes and notifies its mounted readers", async () => {
  const cache = new InlineArtifactImageCache(5);
  const signal = new AbortController().signal;
  const download = () => Promise.resolve(new Blob(["ab"]));
  const load = (id: string) => cache.load("scope", id, "rev", signal, download);
  const first = await load("first");
  const second = await load("second");
  const notify = vi.fn();
  second?.subscribe(notify);
  await load("first");
  await load("third");
  expect(first?.snapshot()).toBe("blob:image-1");
  expect(second?.snapshot()).toBeUndefined();
  expect(notify).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-2");
  cache.clear();
});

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
