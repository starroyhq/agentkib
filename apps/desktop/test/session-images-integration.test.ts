// @vitest-environment node
import { SessionTranscript } from "@agentkib/session-ui";
import { act, render } from "@testing-library/react";
import { JSDOM } from "jsdom";
import { resolveObjectURL } from "node:buffer";
import { EventEmitter } from "node:events";
import { createElement } from "react";
import { RUNTIME_METHODS, type SessionSubscription } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  statSync,
  utimesSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { CodexFollowerBridge } from "../../../packages/backend/src/agents/codex/codex-follower-bridge";
import { CodexRuntimePreflight } from "../../../packages/backend/src/agents/codex/codex-runtime-preflight";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import type { Commands } from "../../../packages/backend/src/commands";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { BACKEND_INITIALIZE } from "../../../packages/backend/src/migration";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import type {
  ConversationEvent,
  ConversationEventPage,
} from "../../../packages/backend/src/session-events";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { SessionSnapshotHistory } from "../../../packages/backend/src/session-snapshot-history";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import type { ConversationHub } from "../electron/main/conversation-hub";
import { registerConversationIpc } from "../electron/main/ipc/conversation";
import { AttachmentStore } from "../electron/main/web/attachments";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import { WebAccessService } from "../electron/main/web/service";
import {
  createDesktopConversationAdapter,
  type DesktopConversationBridge,
} from "../src/core/conversation-bridge";
import { WebClient } from "@agentkib/web-client";

const { ipcHandlers } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      ipcHandlers.set(name, handler),
  },
}));

// A real one-pixel PNG, not a MIME label attached to arbitrary text bytes.
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwaPgPAALDAcBv0mA2AAAAAElFTkSuQmCC";
const answerPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC";
// A generated 32 × 32 VP9 clip for the real media reader.
const webm =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIrEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggIV7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAXgAAAAAAABZUrmvXrgEAAAAAAABO14EBc8WIbQL+60+EtS6cgQAitZyDdW5kiIEAhoVWX1ZQOYOBASPjg4QCYloA4JCwgSC6gSCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/5zc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PZY8CLY8WIbQL+60+EtS5nyKRFo4dFTkNPREVSRIeXTGF2YzYzLjEuMTAyIGxpYnZweC12cDlnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjEyMDAwMDAwMAAfQ7Z12+eBAKOsgQAAgIJJg0IAAfAB9gA4JBwYSgAAMHAAAHBwf9Hgb///6rCD//9HZxzzSACjk4EAKACGAECSnABQAAADIAAAQ0Cjk4EAUACGAECSnABO4AADIAAAQ0AcU7trkbuPs4EAt4r3gQHxggG18IED";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-image-read-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"),
    home = path.join(root, "codex");
  mkdirSync(workspace);
  mkdirSync(path.join(home, "sessions"), { recursive: true });
  const nativeIds = [randomUUID(), randomUUID()];
  const transcripts = nativeIds.map((id) => path.join(home, "sessions", `${id}.jsonl`));
  for (const [index, id] of nativeIds.entries()) {
    const rows = [
      { type: "session_meta", payload: { id, cwd: workspace, source: "cli" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: `turn-${index}` } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          id: `message-${index}`,
          content: [
            { type: "input_text", text: `Synthetic image ${index}` },
            { type: "input_image", image_url: `data:image/png;base64,${png}` },
          ],
        },
      },
    ];
    writeFileSync(transcripts[index]!, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  }
  const native = new DatabaseSync(path.join(home, "state_1.sqlite"));
  native.exec(
    "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER)",
  );
  for (const [index, id] of nativeIds.entries())
    native
      .prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)")
      .run(id, transcripts[index]!, workspace, `Image ${index}`, "cli", 0);
  native.close();
  const environment = {
    CODEX_HOME: home,
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    HOME: root,
    PATH: "",
  };
  const store = new BackendStore(path.join(root, "agentkib.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Synthetic",
    "healthy",
    new Date().toISOString(),
  );
  store.sessions.sync(
    "workspace",
    "codex",
    new CodexSessions(environment).list(workspace).sessions.map((source) => source.session),
  );
  const ids = nativeIds.map((id) => store.sessions.id("codex", id));
  const readers = new SessionReaders(store.sessions, {} as Commands, environment, {
    profiles: async () => [],
  });
  cleanups.push(() => readers.close());
  let generation = 0n;
  const read = new WebReadRequests(store, readers, root, () => generation, environment);
  cleanups.push(() => read.closeAsync());
  const start = vi
    .spyOn(CodexAppServerSession, "start")
    .mockRejectedValue(new Error("must-not-start-writer"));
  const follower = vi
    .spyOn(CodexFollowerBridge, "connect")
    .mockRejectedValue(new Error("must-not-connect-follower"));
  const preflight = vi
    .spyOn(CodexRuntimePreflight.prototype, "check")
    .mockRejectedValue(new Error("must-not-probe-cli"));
  const events = async (sessionId = ids[0]!) =>
    (await read.request({ operation: "events", sessionId, limit: 50 })) as ConversationEventPage;
  const image = (imageId: string, sessionId = ids[0]!) =>
    read.request({ operation: "session-image", sessionId, imageId });
  return {
    root,
    workspace,
    home,
    environment,
    store,
    readers,
    read,
    ids,
    nativeIds,
    transcripts,
    events,
    image,
    start,
    follower,
    preflight,
    bump: () => {
      generation++;
    },
  };
}

async function claudeFixture() {
  const f = fixture();
  const project = path.join(f.root, "claude", "projects", "fixture");
  mkdirSync(project, { recursive: true });
  const nativeId = randomUUID();
  const sessionId = f.store.sessions.id("claude-code", nativeId);
  const file = path.join(project, `${nativeId}.jsonl`);
  const image = (data: string) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  });
  const questions = [
    {
      question: "What did you see?",
      header: "Picture",
      multiSelect: false,
      options: [{ label: "A square", description: "One square" }],
    },
  ];
  const toolId = "toolu_question";
  const rows = [
    {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: "Inspect this image" }, image(png)],
      },
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: toolId, name: "AskUserQuestion", input: { questions } }],
      },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolId,
            content: 'The user answered: "What did you see?"="A dot (Image attached)"',
          },
          image(answerPng),
        ],
      },
      toolUseResult: {
        questions,
        answers: { "What did you see?": "A dot (Image attached)" },
        annotations: {},
      },
      imagePasteIds: [68],
    },
  ];
  writeFileSync(
    file,
    rows
      .map((row) =>
        JSON.stringify({
          sessionId: nativeId,
          uuid: randomUUID(),
          cwd: f.workspace,
          timestamp: "2026-11-24T00:00:00Z",
          ...row,
        }),
      )
      .join("\n") + "\n",
  );
  f.store.sessions.sync(
    "workspace",
    "claude-code",
    (await f.readers.list("claude-code", f.workspace)).sessions,
  );
  expect(f.store.sessions.get(sessionId)).toBeTruthy();
  return {
    root: f.root,
    workspace: f.workspace,
    environment: f.environment,
    sessionId,
    nativeId,
    file,
    readEvents: () => f.readers.claudeEventsForSession(sessionId, null, 50, false),
    image: (id: string) => f.image(id, sessionId),
    hasImageReferences: (ids: readonly string[]) => f.readers.hasImageReferences(ids),
  };
}

async function sessionRuntime(f: Pick<ReturnType<typeof fixture>, "root" | "environment">) {
  writeFileSync(
    path.join(f.root, "preferences.json"),
    JSON.stringify({ session_content_search_enabled: false }),
  );
  vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
  vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
  const backend = new TypeScriptBackend({
    ...f.environment,
    USERPROFILE: f.root,
    DSH_HOME: path.join(f.root, "dsh"),
    AGENTKIB_HOST_ATTACHMENTS_DIRS: "[]",
  });
  cleanups.push(() => backend.closeAsync());
  const request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const response = await backend.handleAsync({
      jsonrpc: "2.0",
      id: randomUUID(),
      method,
      params,
    });
    if (response.error) throw new RuntimeRequestError(response.error);
    return response.result as T;
  };
  await request(BACKEND_INITIALIZE, { dataDir: f.root });
  return {
    host: <T>(fields: Record<string, unknown>) =>
      request<T>(RUNTIME_METHODS.sessionRequest, { host: { request: fields } }),
    subscribe: (sessionId: string) =>
      request<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, { sessionId }),
  };
}

async function videoFixture(afterMediaRead?: (media: unknown) => Promise<void>) {
  const f = fixture();
  const sessionId = f.ids[0]!;
  const bytes = Buffer.from(webm, "base64");
  const store = new AttachmentStore(path.join(f.root, "attachments"));
  const owner = { deviceId: "fixture-device", sessionId };
  const upload = await store.upload(
    Readable.from([bytes]),
    owner,
    "Clip.webm",
    "video/webm",
    () => {},
  );
  const input = await store.input(owner.deviceId, sessionId, [upload.id], "Review this clip");
  appendFileSync(
    f.transcripts[0]!,
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        id: "with-sent-video",
        content: input.map(({ text }) => ({ type: "input_text", text })),
      },
    }) + "\n",
  );
  const { host } = await sessionRuntime(f);
  const staticDir = path.join(f.root, "static");
  mkdirSync(staticDir);
  writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>Media fixture</title>");
  const service = new WebAccessService({
    dataDir: path.join(f.root, "web"),
    staticDir,
    sessionRequest: async (params) => {
      const { request } = (params as { host: { request: Record<string, unknown> } }).host;
      const result = await host(request);
      if (request.operation === "session-media") await afterMediaRead?.(result);
      return result;
    },
    workspaceRequest: async () => [{ id: "workspace", name: "Synthetic", path: f.workspace }],
  });
  cleanups.push(() => service.dispose());
  await service.initialize();
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const { localUrl: origin } = await service.request({
    operation: "configure",
    enabled: true,
    port: address.port,
    experimentalEnabled: false,
    externalOrigin: "",
    allowedWorkspaceIds: ["workspace"],
  });
  const access = await fetch(origin + "/api/web/v1/access");
  const cookie = access.headers.getSetCookie()[0]!.split(";")[0]!;
  const { csrfToken } = await access.json();
  const { code } = await service.request({ operation: "generate-code", access: "full" });
  const pair = await fetch(origin + "/api/web/v1/pair", {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Video fixture", code: code?.value }),
  });
  const pairing = await pair.json();
  expect(pairing).toMatchObject({ status: "approved", device: { id: expect.any(String) } });
  const revoke = () => service.request({ operation: "revoke", id: pairing.device.id });
  const pairedCookie = pair.headers.getSetCookie()[0]?.split(";")[0] ?? cookie;
  const pairedFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Cookie", pairedCookie);
    headers.set("Origin", origin);
    return fetch(new URL(String(input), origin), { ...init, headers });
  };
  const sender = Object.assign(new EventEmitter(), {
    id: 1,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  registerConversationIpc({
    service,
    hub: new EventEmitter() as ConversationHub,
    assertTrustedRenderer: () => {},
  });
  cleanups.push(() => {
    sender.emit("destroyed");
    ipcHandlers.clear();
  });
  const event = { sender, senderFrame: {} };
  const invoke = ipcHandlers.get("agentkib:conversation:request");
  if (!invoke) throw new Error("missing conversation IPC request handler");
  const request: DesktopConversationBridge["request"] = async (path, body, requestId) =>
    (await invoke(event, path, body, requestId)) as Awaited<
      ReturnType<DesktopConversationBridge["request"]>
    >;
  const desktopBridge = createDesktopConversationAdapter(
    () => ({ request }) as DesktopConversationBridge,
  );
  return {
    ...f,
    bytes,
    upload,
    sessionId,
    origin,
    pairedFetch,
    revoke,
    navigateDesktop: () =>
      sender.emit("did-start-navigation", {}, "app://bundle/index.html", false, true),
    desktop: new WebClient(undefined, undefined, desktopBridge),
    web: new WebClient(pairedFetch),
  };
}

describe("sent video through the authenticated session runtime", () => {
  it.each(["desktop", "web"] as const)("loads the projected attachment in %s", async (surface) => {
    const f = await videoFixture();
    const client = f[surface];
    const page = await client.events(f.sessionId);
    const attachment = page.events.find(({ attachments }) => attachments?.length)?.attachments?.[0];
    expect(attachment).toMatchObject({
      name: "Clip.webm",
      available: true,
      mediaId: expect.stringMatching(/^sent-media-v1-/),
    });
    if (!attachment?.mediaId) throw new Error("missing projected media reference");
    const dom = new JSDOM("<!doctype html><body></body>", { url: f.origin });
    cleanups.push(() => dom.window.close());
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("getComputedStyle", dom.window.getComputedStyle);
    const mediaLoader = vi.fn((mediaId: string, size: number, signal: AbortSignal) =>
      client.sessionMedia(f.sessionId, mediaId, size, signal),
    );
    const view = render(
      createElement(SessionTranscript, {
        sessionId: f.sessionId,
        events: page.events,
        locale: "en-US",
        earlierLabel: "Earlier",
        labels: {
          process: "Process",
          tools: "tools",
          failed: "failed",
          incomplete: "incomplete",
          details: "Details",
          attachments: "attachments",
          truncated: "truncated",
          unknownTool: "Tool",
        },
        mediaLoader,
      }),
    );
    cleanups.push(() => view.unmount());
    expect(mediaLoader).toHaveBeenCalledExactlyOnceWith(
      attachment.mediaId,
      attachment.size,
      expect.any(AbortSignal),
    );
    const delivery = mediaLoader.mock.results[0]?.value;
    await act(async () => {
      await expect(delivery).resolves.toEqual({
        mimeType: "video/webm",
        bytes: Uint8Array.from(f.bytes).buffer,
      });
    });
    const video = view.container.querySelector<HTMLVideoElement>("video");
    expect(video?.getAttribute("aria-label")).toBe("Clip.webm");
    if (!video) throw new Error("missing video player");
    const objectUrl = video.src;
    const blob = resolveObjectURL(objectUrl);
    expect(blob?.type).toBe("video/webm");
    expect(Buffer.from((await blob?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(f.bytes);
    view.unmount();
    expect(resolveObjectURL(objectUrl)).toBeUndefined();
    await expect(
      client.sessionMedia(f.ids[1]!, attachment.mediaId, attachment.size),
    ).rejects.toMatchObject({
      status: 404,
      code: "session-media-unavailable",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it.each(["stable", "navigated"] as const)(
    "checks desktop media delivery after the real host read on a %s main frame",
    async (frame) => {
      const hostRead = Promise.withResolvers<unknown>();
      const release = Promise.withResolvers<void>();
      const f = await videoFixture((media) => {
        hostRead.resolve(media);
        return release.promise;
      });
      const page = await f.desktop.events(f.sessionId);
      const attachment = page.events.find(({ attachments }) => attachments?.length)
        ?.attachments?.[0];
      if (!attachment?.mediaId) throw new Error("missing projected media reference");

      const delivery = f.desktop.sessionMedia(f.sessionId, attachment.mediaId, attachment.size);
      const observed = delivery.then(
        (media) => ({ bytes: Buffer.from(media.bytes) }),
        (error: unknown) => ({ refusal: error instanceof Error ? error.message : error }),
      );
      try {
        // Pause after the real host found and read the projected file, before the local response
        // hands off those bytes to the requesting renderer.
        const result = await Promise.race([hostRead.promise, observed]);
        expect(result).toMatchObject({
          mimeType: "video/webm",
          base64: f.bytes.toString("base64"),
        });
        if (frame === "navigated") f.navigateDesktop();
      } finally {
        release.resolve();
        await observed;
      }
      expect(await observed).toEqual(
        frame === "navigated" ? { refusal: "access_ended" } : { bytes: f.bytes },
      );
    },
  );

  it("serves a single authenticated range and rejects a malformed range", async () => {
    const f = await videoFixture();
    const page = await f.web.events(f.sessionId);
    const mediaId = page.events.find(({ attachments }) => attachments?.length)?.attachments?.[0]
      ?.mediaId;
    if (!mediaId) throw new Error("missing projected media reference");
    const url =
      "/api/web/v1/session-media?" + new URLSearchParams({ sessionId: f.sessionId, mediaId });
    const unauthorized = await fetch(f.origin + url);
    expect(unauthorized.status).toBe(401);

    const complete = await f.pairedFetch(url);
    expect(complete.status).toBe(200);
    expect(complete.headers.get("Content-Range")).toBeNull();
    expect(Buffer.from(await complete.arrayBuffer())).toEqual(f.bytes);

    const partial = await f.pairedFetch(url, { headers: { Range: "bytes=0-0" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Type")).toBe("video/webm");
    expect(partial.headers.get("Accept-Ranges")).toBe("bytes");
    expect(partial.headers.get("Content-Range")).toBe(`bytes 0-0/${f.bytes.length}`);
    expect(partial.headers.get("Content-Length")).toBe("1");
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(f.bytes.subarray(0, 1));

    const multiple = await f.pairedFetch(url, { headers: { Range: "bytes=0-0,2-3" } });
    expect(multiple.status).toBe(416);
    expect(await multiple.json()).toEqual({ error: "session-media-range-invalid" });

    await f.revoke();
    const revoked = await f.pairedFetch(url, { headers: { Range: "bytes=0-0" } });
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("Content-Range")).toBeNull();
  });

  it.each(["replaced inode", "changed timestamp"] as const)(
    "refuses a previously issued reference after a %s",
    async (change) => {
      const f = await videoFixture();
      const page = await f.web.events(f.sessionId);
      const mediaId = page.events.find(({ attachments }) => attachments?.length)?.attachments?.[0]
        ?.mediaId;
      if (!mediaId) throw new Error("missing projected media reference");
      const file = path.join(f.root, "attachments", f.upload.id);
      const before = statSync(file);
      if (change === "replaced inode") {
        writeFileSync(file + ".replacement", f.bytes);
        renameSync(file + ".replacement", file);
        expect(statSync(file).ino).not.toBe(before.ino);
      } else {
        utimesSync(file, before.atime, new Date(before.mtimeMs - 60_000));
        expect(statSync(file).mtimeMs).not.toBe(before.mtimeMs);
      }
      await expect(f.web.sessionMedia(f.sessionId, mediaId, f.bytes.length)).rejects.toMatchObject({
        status: 409,
        code: "session-media-changed",
      });
    },
  );

  it("allows local video Blob URLs under the served page's CSP", async () => {
    const { origin } = await videoFixture();
    const response = await fetch(origin);
    expect(response.status).toBe(200);
    const policy = response.headers.get("Content-Security-Policy");
    expect(policy).toMatch(/(?:^|; )media-src [^;]*blob:/);
    expect(policy).toContain("script-src 'self';");
  });
});

describe("sent attachments through the real session runtime", () => {
  it("projects a Claude terminal upload into an image alongside unchanged native images", async () => {
    const f = await claudeFixture();
    const store = new AttachmentStore(path.join(f.root, "attachments"));
    const owner = { deviceId: "fixture-device", sessionId: f.sessionId };
    const upload = await store.upload(
      Readable.from([Buffer.from(png, "base64")]),
      owner,
      "Screenshot.png",
      "image/png",
      () => {},
    );
    const message = await store.inputForTerminal(
      owner.deviceId,
      owner.sessionId,
      [upload.id],
      "Review this screenshot",
      f.workspace,
      randomUUID(),
    );
    appendFileSync(
      f.file,
      JSON.stringify({
        type: "user",
        uuid: randomUUID(),
        sessionId: f.nativeId,
        cwd: f.workspace,
        timestamp: "2026-11-24T00:00:01Z",
        message: { role: "user", content: message.text },
      }) + "\n",
    );
    const { host: request, subscribe } = await sessionRuntime(f);
    const page = await request<ConversationEventPage>({
      operation: "events",
      sessionId: f.sessionId,
      limit: 50,
    });
    const event = page.events.find((row) => row.attachments?.length)!;
    expect(event).toMatchObject({
      kind: "user-message",
      content: "Review this screenshot",
      attachments: [
        {
          name: "Screenshot.png",
          kind: "image",
          mimeType: "image/png",
          size: upload.size,
          available: true,
          imageId: expect.any(String),
        },
      ],
    });
    expect(JSON.stringify(event)).not.toContain(f.workspace);
    expect(JSON.stringify(event)).not.toContain(png);
    const image = (imageId: string | undefined) =>
      request({ operation: "session-image", sessionId: f.sessionId, imageId });
    expect(await image(event.attachments![0]!.imageId)).toEqual({
      mimeType: "image/png",
      base64: png,
    });
    const native = page.events.find((row) => row.content === "Inspect this image");
    expect(native?.attachments).toBeUndefined();
    expect(await image(native?.images?.[0]?.id)).toEqual({ mimeType: "image/png", base64: png });

    const snapshot = async () => {
      const subscription = await subscribe(f.sessionId);
      const payload = subscription.events.find(({ type }) => type === "snapshot")?.payload;
      const items = payload?.items as ConversationEvent[] | undefined;
      return items?.find(({ id }) => id === event.id);
    };
    expect(await snapshot()).toMatchObject({
      content: event.content,
      attachments: event.attachments,
    });
    const marker = message.text.split("\n").at(-1)!;
    unlinkSync(fileURLToPath(marker.slice(marker.lastIndexOf("](file:") + 2, -1)));
    const missing = await snapshot();
    expect(missing).toMatchObject({
      content: event.content,
      attachments: [{ name: upload.name, available: false }],
    });
    expect(missing?.attachments?.[0]?.imageId).toBeUndefined();
  });

  it("projects a Codex host file on both the web and indexed desktop event reads", async () => {
    const f = fixture();
    const store = new AttachmentStore(path.join(f.root, "attachments"));
    const owner = { deviceId: "fixture-device", sessionId: f.ids[0]! };
    const upload = await store.upload(
      Readable.from([Buffer.from("offline notes")]),
      owner,
      "Notes [draft].txt",
      "text/plain",
      () => {},
    );
    const input = await store.input(
      owner.deviceId,
      owner.sessionId,
      [upload.id],
      "Read these notes",
    );
    appendFileSync(
      f.transcripts[0]!,
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          id: "with-sent-file",
          content: input.map(({ text }) => ({ type: "input_text", text })),
        },
      }) + "\n",
    );
    const { host: request } = await sessionRuntime(f);
    const session = { sessionId: owner.sessionId, limit: 50 };
    const web = await request<ConversationEventPage>({ operation: "events", ...session });
    const desktop = await request<{ handled: boolean; page: ConversationEventPage }>({
      operation: "desktop-events",
      ...session,
    });
    expect(desktop.handled).toBe(true);
    for (const page of [web, desktop.page]) {
      const event = page.events.find((row) => row.attachments?.length);
      expect(event?.content).toBe("Read these notes");
      expect(event?.attachments).toEqual([
        {
          name: "Notes [draft].txt",
          kind: "file",
          mimeType: "text/plain",
          size: upload.size,
          available: true,
        },
      ]);
    }
    expect(f.start).not.toHaveBeenCalled();
  });
});

describe("native message images through the read-only WebRead boundary", () => {
  it("reads Claude ordinary and answer images using opaque media references", async () => {
    const f = await claudeFixture();
    const page = await f.readEvents();
    const messages = page.events.filter((event) => event.images?.length);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.content).toBe("Inspect this image");
    expect(JSON.stringify(page)).not.toContain(png);
    expect(JSON.stringify(page)).not.toContain(answerPng);
    expect(await f.image(messages[0]!.images![0]!.id)).toEqual({
      mimeType: "image/png",
      base64: png,
    });
    expect(await f.image(messages[1]!.images![0]!.id)).toEqual({
      mimeType: "image/png",
      base64: answerPng,
    });
  });

  it("refreshes Claude answer images when an unchanged history snapshot outlives their references", async () => {
    const f = await claudeFixture();
    const cache = new SessionSnapshotHistory(f.hasImageReferences);
    const version = async () => "verified-source";
    const load = vi.fn(async () => ({ items: (await f.readEvents()).events, completeItems: true }));
    const answerImage = (items: ConversationEventPage["events"]) =>
      items.filter((event) => event.images?.length).at(-1)!.images![0]!.id;
    const read = () => cache.read("claude", version, load);
    const first = answerImage((await read()).items as ConversationEventPage["events"]);
    expect(await f.image(first)).toEqual({ mimeType: "image/png", base64: answerPng });
    expect(answerImage((await read()).items as ConversationEventPage["events"])).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);

    const now = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(now + 16 * 60_000);
    const refreshed = answerImage((await read()).items as ConversationEventPage["events"]);
    expect(await f.image(refreshed)).toEqual({ mimeType: "image/png", base64: answerPng });
    expect(refreshed).not.toBe(first);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("serves verified bytes separately from stable event references, without acquiring execution ownership", async () => {
    const f = fixture();
    const first = await f.events();
    const message = first.events.find((event) => event.kind === "user-message")!;
    expect(message).toMatchObject({
      content: "Synthetic image 0",
      images: [{ id: expect.stringMatching(/^session-image-v1-/), mimeType: "image/png" }],
    });
    expect(JSON.stringify(first)).not.toContain(png);
    expect(JSON.stringify(first)).not.toContain(f.home);
    const id = message.images![0]!.id;
    expect(await f.image(id)).toEqual({ mimeType: "image/png", base64: png });
    expect(
      (await f.events()).events.find((event) => event.kind === "user-message")?.images,
    ).toEqual(message.images);
    appendFileSync(
      f.transcripts[0]!,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Later body" },
      }) + "\n",
    );
    expect(
      (await f.events()).events.find((event) => event.kind === "user-message")?.images,
    ).toEqual(message.images);
    expect(await f.image(id)).toEqual({ mimeType: "image/png", base64: png });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.follower).not.toHaveBeenCalled();
    expect(f.preflight).not.toHaveBeenCalled();
  });

  it("does not accept another session's reference even when the actual image bytes match", async () => {
    const f = fixture();
    const id = (await f.events()).events.find((event) => event.images?.length)?.images![0]!.id!;
    await f.events(f.ids[1]);
    await expect(f.image(id, f.ids[1])).rejects.toThrow("session-image-unavailable");
  });

  it("rejects a response after index generation changes during the read", async () => {
    const f = fixture();
    const id = (await f.events()).events.find((event) => event.images?.length)?.images![0]!.id!;
    const original = f.readers.image.bind(f.readers);
    vi.spyOn(f.readers, "image").mockImplementation(async (...args) => {
      const result = await original(...args);
      f.bump();
      return result;
    });
    await expect(f.image(id)).rejects.toThrow("session-image-unavailable");
  });

  it("rejects when indexing is disabled before or during a read", async () => {
    const f = fixture();
    const id = (await f.events()).events.find((event) => event.images?.length)?.images![0]!.id!;
    const original = f.readers.image.bind(f.readers);
    const image = vi.spyOn(f.readers, "image").mockImplementation(async (...args) => {
      const result = await original(...args);
      writeFileSync(
        path.join(f.root, "preferences.json"),
        JSON.stringify({ session_index_enabled: false }),
      );
      return result;
    });
    await expect(f.image(id)).rejects.toThrow("session-image-unavailable");
    image.mockClear();
    await expect(f.image(id)).rejects.toThrow("session-image-unavailable");
    expect(image).not.toHaveBeenCalled();
  });

  it("rejects when the registered workspace is replaced during image resolution", async () => {
    const f = fixture();
    const id = (await f.events()).events.find((event) => event.images?.length)?.images![0]!.id!;
    const original = f.readers.resolve.bind(f.readers);
    let calls = 0;
    vi.spyOn(f.readers, "resolve").mockImplementation(async (...args) => {
      if (++calls === 2)
        f.store.sql.run("UPDATE workspaces SET canonical_path=? WHERE id=?", f.home, "workspace");
      return original(...args);
    });
    await expect(f.image(id)).rejects.toThrow();
  });

  it("uses the verified native history for a disconnected managed alias", async () => {
    const f = fixture();
    saveManagedRecord(f.root, {
      id: "managed-session",
      workspace_id: "workspace",
      workspace: f.workspace,
      home: f.home,
      native_id: f.nativeIds[0],
      title: "Synthetic managed",
      created_at: new Date().toISOString(),
      policy_id: "workspace-write-on-request",
      released: false,
      adopted: false,
      snapshot: { revision: 1 },
    });
    const page = await f.events("managed-session");
    const id = page.events.find((event) => event.images?.length)?.images![0]!.id!;
    expect(id).toMatch(/^session-image-v1-/);
    expect(await f.image(id, "managed-session")).toEqual({ mimeType: "image/png", base64: png });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("rejects client-supplied paths or bytes instead of expanding image-read authority", async () => {
    const f = fixture();
    await expect(
      f.read.request({
        operation: "session-image",
        sessionId: f.ids[0],
        imageId: "invalid",
        path: f.transcripts[0],
      }),
    ).rejects.toThrow();
    await expect(f.image(f.transcripts[0]!)).rejects.toThrow("session-image-invalid");
  });
});
