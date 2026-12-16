import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WebClient,
  SEND_WHILE_RUNNING_CHANGED,
  type Access,
  type ConversationCatalog,
  type ConversationEventPage,
  type Live,
} from "@agentkib/web-client";
import { RouterProvider } from "@tanstack/react-router";
import { WebApplication, makeRouter } from "@/router";
import { dictionaries, type Locale } from "@/features/conversation/i18n";
import { catalogCopyForSurface, followUpPreferenceObservation } from "@agentkib/session-ui";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { useSessionController } from "@/features/conversation/web-session-controller";
import { TestSseConnection } from "@/sse-test-fixture";

class CatalogConnection extends TestSseConnection {
  static instances: CatalogConnection[] = [];
  static directoryRequest = deferred<CatalogConnection>();
  constructor(
    readonly path: string,
    signal?: AbortSignal | null,
  ) {
    super(signal);
    CatalogConnection.instances.push(this);
    if (!new URL(path, "http://localhost").searchParams.has("sessionId"))
      CatalogConnection.directoryRequest.resolve(this);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const catalog: ConversationCatalog = {
  indexEnabled: true,
  workspaces: [{ id: "project", name: "Project", path: "/work/project" }],
  sessions: [
    {
      id: "first",
      workspace_id: "project",
      agent: "claude-code",
      title: "First session",
      availability: "readable",
      archived: false,
      sidechain: false,
    },
    {
      id: "other",
      workspace_id: "project",
      agent: "codex",
      title: "Other session",
      availability: "readable",
      archived: false,
      sidechain: false,
    },
  ],
};
const emptyCatalog: ConversationCatalog = { ...catalog, sessions: [] };
const history: ConversationEventPage = {
  events: [
    {
      id: "history",
      kind: "agent-message",
      content: "Readable history",
      attachment_count: 0,
      truncated: false,
    },
  ],
  warnings: [],
};

function fixture(
  locale: Locale = "zh-CN",
  pathname = "/sessions",
  firstStreamHandshake?: Promise<void>,
) {
  const state = {
    access: {
      status: "approved",
      protocolVersion: 2,
      csrfToken: "csrf",
      bootId: "boot",
      experimentalEnabled: true,
      device: { id: "browser", name: "Browser", send: true, approve: true },
    } satisfies Access as Access,
  };
  const readCatalog = vi.fn<() => Promise<Response>>();
  const readHistory = vi.fn((_id: string) => history);
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/access")) return Response.json(state.access);
    if (path.endsWith("/catalog")) return (await readCatalog()).clone();
    if (path.includes("/stream?")) {
      const connection = new CatalogConnection(path, init?.signal);
      if (CatalogConnection.instances.length === 1) await firstStreamHandshake;
      return connection.response;
    }
    if (path.includes("/events?"))
      return Response.json(
        readHistory(new URL(path, "http://localhost").searchParams.get("sessionId")!),
      );
    if (path.includes("/live?"))
      return Response.json({
        sessionId: new URL(path, "http://localhost").searchParams.get("sessionId")!,
        revision: 1,
        status: "idle",
        sendEnabled: true,
        approvals: [],
        questions: [],
      } satisfies Live);
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetcher);
  const first = deferred<Response>();
  readCatalog.mockReturnValue(first.promise);
  const router = makeRouter({ initialLocale: locale }, true);
  if (pathname === "/sessions") render(<WebApplication initialLocale={locale} />);
  else {
    router.history.replace(pathname);
    render(<RouterProvider router={router} />);
  }
  return { state, readCatalog, readHistory, fetcher, first, router };
}

function directoryStream() {
  const source = CatalogConnection.instances.find(
    (stream) => !new URL(stream.path, "http://localhost").searchParams.has("sessionId"),
  );
  if (!source) throw new Error("Directory observation has not started");
  return source;
}

beforeEach(() => {
  sessionStorage.clear();
  CatalogConnection.directoryRequest = deferred<CatalogConnection>();
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => {
  cleanup();
  CatalogConnection.instances = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("catalog loading through the real Web application and session provider", () => {
  it("does not present a partial first empty snapshot as a confirmed empty directory", async () => {
    const host = fixture();
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
    await act(async () =>
      host.first.resolve(
        Response.json({
          ...emptyCatalog,
          complete: false,
          incompleteSources: [{ workspaceId: "project", agent: "claude-code" }],
        }),
      ),
    );
    expect(
      await screen.findByRole("status", { name: dictionaries["zh-CN"].loading }),
    ).toBeVisible();
    expect(screen.queryByText(dictionaries["zh-CN"].empty)).not.toBeInTheDocument();
    host.readCatalog.mockResolvedValue(Response.json({ ...emptyCatalog, complete: true }));
    act(() => directoryStream().emit("catalog-invalidated"));
    expect(await screen.findByText(dictionaries["zh-CN"].empty)).toBeVisible();
  });

  it("subscribes to the scoped catalog patch and updates row status without a new request", async () => {
    const host = fixture("en-US");
    await act(async () => host.first.resolve(Response.json(catalog)));
    const first = await screen.findByRole("button", { name: /First session/ });
    const source = await CatalogConnection.directoryRequest.promise;
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
    expect(new URL(source.path, "http://localhost").searchParams.get("catalogPatch")).toBe("2");
    await act(async () =>
      source.emit("catalog-invalidated", {
        catalogPatch: {
          updates: [
            { sessionId: "first", workspaceId: "project", continuation: { status: "running" } },
            { sessionId: "private", workspaceId: "unpaired", continuation: { status: "running" } },
          ],
        },
      }),
    );
    expect(first).toHaveAccessibleName(/First session.*Running/i);
    expect(screen.queryByRole("button", { name: /private/ })).not.toBeInTheDocument();
    expect(host.readCatalog).toHaveBeenCalledTimes(2);
  });

  it("adds, renames and removes only in-scope rows from the stream", async () => {
    const host = fixture("en-US");
    await act(async () => host.first.resolve(Response.json(catalog)));
    expect(await screen.findByRole("button", { name: /First session/ })).toBeVisible();
    const source = await CatalogConnection.directoryRequest.promise;
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
    const added = (id: string, workspaceId: string, title: string) => ({
      sessionId: id,
      workspaceId,
      auxiliary: false,
      row: { ...catalog.sessions[0], id, workspace_id: workspaceId, title },
    });
    await act(async () =>
      source.emit("catalog-invalidated", {
        catalogPatch: {
          updates: [
            { sessionId: "first", workspaceId: "project", title: "Renamed session" },
            { sessionId: "other", workspaceId: "project", removed: true, auxiliary: false },
            added("added", "project", "Added session"),
            added("private", "unpaired", "Private session"),
          ],
        },
      }),
    );
    expect(screen.getByRole("button", { name: /Renamed session/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /Added session/ })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /First session|Other session|Private session/ }),
    ).toBeNull();
    expect(host.readCatalog).toHaveBeenCalledTimes(2);
  });

  it("preserves the selected source on a partial live catalog while removing a completed source", async () => {
    const host = fixture();
    await act(async () => host.first.resolve(Response.json(catalog)));
    fireEvent.click(await screen.findByRole("button", { name: /First session/ }));
    const historyNode = await screen.findByText("Readable history");
    const first = screen.getByRole("button", { name: /First session/ });
    host.readCatalog.mockResolvedValue(
      Response.json({
        ...emptyCatalog,
        complete: false,
        incompleteSources: [{ workspaceId: "project", agent: "claude-code" }],
      }),
    );
    act(() => directoryStream().emit("catalog-invalidated"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Other session/ })).toBeNull());
    expect(screen.getByRole("button", { name: /First session/ })).toBe(first);
    expect(first).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("Readable history")).toBe(historyNode);
    host.readCatalog.mockResolvedValue(Response.json({ ...emptyCatalog, complete: true }));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_001);
    act(() => directoryStream().emit("catalog-invalidated"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /First session/ })).toBeNull());
  });

  it.each([undefined, []])(
    "keeps unknown partial missing rows without replaying writes (%s)",
    async (incompleteSources) => {
      const host = fixture();
      await act(async () => host.first.resolve(Response.json(catalog)));
      const first = await screen.findByRole("button", { name: /First session/ });
      host.readCatalog.mockResolvedValue(
        Response.json({ ...emptyCatalog, complete: false, incompleteSources }),
      );
      act(() => directoryStream().emit("catalog-invalidated"));
      await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("button", { name: /First session/ })).toBe(first);
      expect(host.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    },
  );

  it("re-reads a stale catalog at most three times and retains a loaded reader", async () => {
    const host = fixture();
    await act(async () => host.first.resolve(Response.json(catalog)));
    fireEvent.click(await screen.findByRole("button", { name: /First session/ }));
    const historyNode = await screen.findByText("Readable history");
    const before = host.readCatalog.mock.calls.length;
    host.readCatalog.mockImplementation(async () =>
      Response.json({ error: "catalog_stale" }, { status: 409 }),
    );
    act(() => directoryStream().emit("catalog-invalidated"));
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(before + 3));
    expect(screen.getByText("Readable history")).toBe(historyNode);
    expect(screen.getByRole("button", { name: /First session/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(host.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "shows %s loading until the first accepted snapshot, then the real empty result",
    async (locale) => {
      const host = fixture(locale);
      const t = dictionaries[locale];
      await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
      expect(await screen.findByRole("status", { name: t.loading })).toBeVisible();
      expect(screen.queryByText(t.empty)).not.toBeInTheDocument();
      expect(
        screen.queryByText(catalogCopyForSurface(locale, "web").missing),
      ).not.toBeInTheDocument();

      await act(async () => host.first.resolve(Response.json(emptyCatalog)));
      expect(await screen.findByText(t.empty)).toBeVisible();
      expect(screen.queryByText(t.loading)).not.toBeInTheDocument();
      expect(host.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    },
  );

  it("shows a legacy-host upgrade notice only after the completed response omits workspaces", async () => {
    const host = fixture();
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
    expect(
      screen.queryByText(catalogCopyForSurface("zh-CN", "web").missing),
    ).not.toBeInTheDocument();
    await act(async () =>
      host.first.resolve(Response.json({ indexEnabled: true, sessions: catalog.sessions })),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      catalogCopyForSurface("zh-CN", "web").missing,
    );
    expect(screen.queryByText(dictionaries["zh-CN"].empty)).not.toBeInTheDocument();
  });

  it("preserves an explicitly disabled index instead of calling it an empty catalog", async () => {
    const host = fixture();
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
    await act(async () =>
      host.first.resolve(Response.json({ ...emptyCatalog, indexEnabled: false })),
    );
    expect(await screen.findByText(dictionaries["zh-CN"].indexDisabled)).toBeVisible();
    expect(screen.queryByText(dictionaries["zh-CN"].empty)).not.toBeInTheDocument();
    expect(
      screen.queryByText(catalogCopyForSurface("zh-CN", "web").missing),
    ).not.toBeInTheDocument();
  });

  it("waits for a delayed first catalog before opening a readable session deep link", async () => {
    const host = fixture("zh-CN", "/sessions/first");
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
    expect(screen.queryByText(dictionaries["zh-CN"].empty)).not.toBeInTheDocument();
    expect(
      screen.queryByText(catalogCopyForSurface("zh-CN", "web").missing),
    ).not.toBeInTheDocument();
    expect(host.fetcher.mock.calls.some(([input]) => String(input).includes("/events?"))).toBe(
      false,
    );
    await act(async () => host.first.resolve(Response.json(catalog)));
    expect(await screen.findByText("Readable history")).toBeVisible();
    expect(screen.getByRole("button", { name: /First session/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(host.router.state.location.pathname).toBe("/sessions/first");
    expect(host.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("opens the Worker report target in the Web route and renders its history", async () => {
    const host = fixture("en-US", "/sessions/first");
    host.readHistory.mockImplementation((id) =>
      id === "other"
        ? {
            ...history,
            events: [
              { ...history.events[0], id: "worker-history", content: "Worker native history" },
            ],
          }
        : {
            ...history,
            events: [
              ...history.events,
              {
                id: "worker-report",
                kind: "user-message",
                content: "A Worker finished the task",
                attachment_count: 0,
                truncated: false,
                worker_reports: {
                  reportId: "report",
                  parts: [
                    {
                      kind: "turn-ended",
                      workerSessionId: "other",
                      workerName: "worker-1",
                      agent: "codex",
                      occurredAt: "2026-12-02T12:00:00Z",
                      requiresUser: false,
                      outcome: "completed",
                    },
                  ],
                },
              },
            ],
          },
    );
    await act(async () => host.first.resolve(Response.json(catalog)));
    const open = await screen.findByRole("button", { name: "View session" });
    fireEvent.click(open);

    await waitFor(() => expect(host.router.state.location.pathname).toBe("/sessions/other"));
    expect(await screen.findByText("Worker native history")).toBeVisible();
    expect(screen.getByRole("button", { name: /Other session/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("keeps an initial failure distinct from empty or legacy data and retries through the existing action", async () => {
    const host = fixture();
    const t = dictionaries["zh-CN"];
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
    await act(async () => host.first.reject(new TypeError("network unavailable")));
    expect(await screen.findByRole("alert")).toHaveTextContent(t.error);
    expect(screen.queryByText(t.loading)).not.toBeInTheDocument();
    expect(screen.queryByText(t.empty)).not.toBeInTheDocument();
    expect(
      screen.queryByText(catalogCopyForSurface("zh-CN", "web").missing),
    ).not.toBeInTheDocument();

    const retry = deferred<Response>();
    host.readCatalog.mockReturnValue(retry.promise);
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("status", { name: t.loading })).toBeVisible();
    expect(screen.queryByText(t.empty)).not.toBeInTheDocument();
    await act(async () => retry.resolve(Response.json(catalog)));
    expect(await screen.findByRole("button", { name: /First session/ })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(host.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("retains cached rows, search and selection during refresh and a failed refresh", async () => {
    const host = fixture();
    const t = dictionaries["zh-CN"];
    await act(async () => host.first.resolve(Response.json(catalog)));
    fireEvent.click(await screen.findByRole("button", { name: /First session/ }));
    await screen.findByText("Readable history");
    const search = screen.getByRole("textbox", { name: t.search });
    fireEvent.change(search, { target: { value: "First" } });
    const selected = screen.getByRole("button", { name: /First session/ });
    expect(selected).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: /Other session/ })).not.toBeInTheDocument();

    const refresh = deferred<Response>();
    host.readCatalog.mockReturnValue(refresh.promise);
    fireEvent.focus(window);
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: /First session/ })).toBe(selected);
    expect(selected).toBeEnabled();
    expect(selected).toHaveAttribute("aria-current", "page");
    expect(search).toHaveValue("First");
    expect(screen.queryByText(t.empty)).not.toBeInTheDocument();

    await act(async () => refresh.reject(new TypeError("refresh unavailable")));
    expect(await screen.findByRole("alert")).toHaveTextContent(t.error);
    expect(screen.getByRole("button", { name: /First session/ })).toBe(selected);
    expect(selected).toHaveAttribute("aria-current", "page");
    expect(search).toHaveValue("First");
    expect(screen.queryByText(t.empty)).not.toBeInTheDocument();

    const retry = deferred<Response>();
    host.readCatalog.mockReturnValue(retry.promise);
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("button", { name: /First session/ })).toBe(selected);
    await act(async () => retry.resolve(Response.json(catalog)));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /First session/ })).toBe(selected);
    expect(selected).toHaveAttribute("aria-current", "page");
    expect(search).toHaveValue("First");
    expect(host.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("keeps the newer accepted result when a superseded initial request completes later", async () => {
    const handshake = deferred<void>();
    const host = fixture("zh-CN", "/sessions", handshake.promise);
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
    const newer = deferred<Response>();
    host.readCatalog.mockReturnValue(newer.promise);
    const directory = await waitFor(directoryStream);
    directory.emit("catalog-invalidated");
    await act(async () => handshake.resolve());
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
    await act(async () => newer.resolve(Response.json(emptyCatalog)));
    expect(await screen.findByText(dictionaries["zh-CN"].empty)).toBeVisible();
    await act(async () => host.first.resolve(Response.json(catalog)));
    expect(screen.getByText(dictionaries["zh-CN"].empty)).toBeVisible();
    expect(screen.queryByRole("button", { name: /First session/ })).not.toBeInTheDocument();
  });

  it("keeps the accepted directory usable when selecting a session invalidates an in-flight refresh", async () => {
    const host = fixture();
    const t = dictionaries["zh-CN"];
    await act(async () => host.first.resolve(Response.json(catalog)));
    const first = await screen.findByRole("button", { name: /First session/ });
    const refresh = deferred<Response>();
    host.readCatalog.mockReturnValue(refresh.promise);
    fireEvent.focus(window);
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
    fireEvent.click(first);
    expect(await screen.findByText("Readable history")).toBeVisible();
    await act(async () => refresh.resolve(Response.json(emptyCatalog)));
    expect(screen.getByRole("button", { name: /First session/ })).toBe(first);
    expect(first).toHaveAttribute("aria-current", "page");
    expect(screen.queryByText(t.empty)).not.toBeInTheDocument();
    expect(
      screen.queryByText(catalogCopyForSurface("zh-CN", "web").missing),
    ).not.toBeInTheDocument();
    expect(host.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("does not publish an old boot's result while the new authorized catalog is pending", async () => {
    const handshake = deferred<void>();
    const host = fixture("zh-CN", "/sessions", handshake.promise);
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledOnce());
    const next = deferred<Response>();
    host.readCatalog.mockReturnValue(next.promise);
    const directory = await waitFor(directoryStream);
    host.state.access = { ...host.state.access, bootId: "replacement-boot" };
    directory.emit("access-changed");
    await act(async () => handshake.resolve());
    await waitFor(() => expect(CatalogConnection.instances).toHaveLength(2));
    await waitFor(() => expect(host.readCatalog).toHaveBeenCalledTimes(2));
    await act(async () => host.first.resolve(Response.json(catalog)));
    expect(
      await screen.findByRole("status", { name: dictionaries["zh-CN"].loading }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /First session/ })).not.toBeInTheDocument();
    expect(screen.queryByText(dictionaries["zh-CN"].empty)).not.toBeInTheDocument();
    await act(async () => next.resolve(Response.json(emptyCatalog)));
    expect(await screen.findByText(dictionaries["zh-CN"].empty)).toBeVisible();
  });
});

describe("catalog reads and leaving a conversation", () => {
  function controllerFixture(firstDirectoryHandshake?: Promise<Response>) {
    const first = deferred<Response>();
    const readHistory = vi.fn<() => Promise<Response>>().mockResolvedValue(Response.json(history));
    const access: Access = {
      status: "approved",
      protocolVersion: 2,
      csrfToken: "csrf",
      bootId: "boot",
      experimentalEnabled: true,
      device: { id: "browser", name: "Browser", send: true, approve: true },
    };
    const readAccess = vi.fn(async () => Response.json(access));
    let directoryRequests = 0;
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/access")) return readAccess();
      if (path.endsWith("/catalog")) return (await first.promise).clone();
      if (path.includes("/stream?")) {
        const directory = !new URL(path, "http://localhost").searchParams.has("sessionId");
        if (directory && ++directoryRequests === 1 && firstDirectoryHandshake)
          return firstDirectoryHandshake;
        return new CatalogConnection(path, init?.signal).response;
      }
      if (path.includes("/events?")) return readHistory();
      if (path.includes("/live?"))
        return Response.json({
          sessionId: "first",
          revision: 1,
          status: "idle",
          sendEnabled: true,
          approvals: [],
          questions: [],
        } satisfies Live);
      return Response.json({});
    });
    const client = new WebClient(transport);
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    return { first, readAccess, readHistory, transport, view, client };
  }

  it("leaves a ready directory stream in charge of rereads after a detail invalidation", async () => {
    const host = controllerFixture();
    const directory = await CatalogConnection.directoryRequest.promise;
    const catalogRequests = () =>
      host.transport.mock.calls.filter(([input]) => String(input).endsWith("/catalog"));
    await act(async () => {
      directory.emit("session-ready", { cursor: "epoch:1" });
      host.first.resolve(Response.json(catalog));
    });
    await waitFor(() => expect(host.view.result.current.catalogStatus).toBe("ready"));
    const before = catalogRequests().length;
    expect(before).toBeGreaterThan(0);
    act(() => publishSessionInvalidation(host.client, "first", ["history", "catalog", "receipts"]));
    expect(catalogRequests()).toHaveLength(before);
    await act(async () => directory.emit("catalog-invalidated"));
    expect(catalogRequests()).toHaveLength(before + 1);
  });

  it("invalidates follow-up evidence on directory loss and accepts only a ready reconnection", async () => {
    const host = controllerFixture();
    const directory = await CatalogConnection.directoryRequest.promise;
    const source = followUpPreferenceObservation(host.client).source;
    const changed = vi.fn(() => source.observed());
    const unsubscribe = source.onSendWhileRunningChanged(changed);
    try {
      expect(source.observed()).toBe(false);
      await act(async () => {
        directory.emit("session-ready", { cursor: "epoch:1" });
        host.first.resolve(Response.json(catalog));
      });
      expect(changed.mock.results.map(({ value }) => value)).toEqual([true]);

      const reconnected = deferred<CatalogConnection>();
      CatalogConnection.directoryRequest = reconnected;
      vi.useFakeTimers();
      await act(async () => directory.disconnect());
      expect(changed.mock.results.map(({ value }) => value)).toEqual([true, false]);
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      const next = await reconnected.promise;
      expect(next).not.toBe(directory);
      await act(async () => {
        next.emit(SEND_WHILE_RUNNING_CHANGED);
        next.emit("session-ready", { cursor: "" });
      });
      expect(source.observed()).toBe(false);
      expect(changed).toHaveBeenCalledTimes(2);
      await act(async () => next.emit("session-ready", { cursor: "epoch:2" }));
      expect(changed.mock.results.map(({ value }) => value)).toEqual([true, false, true]);
      await act(async () => next.emit(SEND_WHILE_RUNNING_CHANGED));
      expect(changed.mock.results.map(({ value }) => value)).toEqual([true, false, true, true]);
    } finally {
      vi.useRealTimers();
      unsubscribe();
    }
  });

  it("keeps access after a scoped stream refusal and retries once through refresh", async () => {
    const handshake = deferred<Response>();
    const host = controllerFixture(handshake.promise);
    await act(async () => host.first.resolve(Response.json(catalog)));
    await waitFor(() => expect(host.view.result.current.catalogStatus).toBe("ready"));
    host.readAccess.mockClear();

    await act(async () => {
      handshake.resolve(Response.json({ error: "workspace_not_authorized" }, { status: 403 }));
    });
    expect(host.readAccess).toHaveBeenCalledOnce();
    expect(host.view.result.current.access?.status).toBe("approved");
    expect(host.view.result.current.sessions).toEqual(catalog.sessions);
    expect(host.view.result.current.error).toBe(true);

    await act(async () => host.view.result.current.refresh(true));
    const directory = await CatalogConnection.directoryRequest.promise;
    expect(host.view.result.current.error).toBe(true);
    await act(async () => {
      directory.emit("session-ready", { cursor: "epoch:1" });
      directory.emit("catalog-invalidated", {
        catalogPatch: {
          updates: [{ sessionId: "first", workspaceId: "project", title: "Refreshed session" }],
        },
      });
    });
    expect(host.view.result.current.error).toBe(false);
    expect(host.view.result.current.sessions[0]?.title).toBe("Refreshed session");
    expect(
      host.transport.mock.calls.filter(([input]) => String(input).includes("/stream?")),
    ).toHaveLength(2);
  });

  it("still clears transient panels with no selected session while accepting the pending catalog", async () => {
    const host = controllerFixture();
    await waitFor(() =>
      expect(host.transport.mock.calls.some(([input]) => String(input).endsWith("/catalog"))).toBe(
        true,
      ),
    );
    act(() => {
      host.view.result.current.setModal("preferences");
      host.view.result.current.setHistorySearchOpen(true);
    });
    act(() => host.view.result.current.leaveSession());
    expect(host.view.result.current.modal).toBeUndefined();
    expect(host.view.result.current.historySearchOpen).toBe(false);
    expect(host.view.result.current.catalogStatus).toBe("loading");
    await act(async () => host.first.resolve(Response.json(catalog)));
    await waitFor(() => expect(host.view.result.current.catalogStatus).toBe("ready"));
    expect(host.view.result.current.sessions).toEqual(catalog.sessions);
  });

  it("continues invalidating a selected session's pending history when returning to the directory", async () => {
    const host = controllerFixture();
    await act(async () => host.first.resolve(Response.json(catalog)));
    await waitFor(() => expect(host.view.result.current.catalogStatus).toBe("ready"));
    const delayed = deferred<Response>();
    host.readHistory.mockReturnValue(delayed.promise);
    let choose!: Promise<void>;
    act(() => {
      choose = host.view.result.current.choose("first");
    });
    await waitFor(() => expect(host.readHistory).toHaveBeenCalledOnce());
    act(() => {
      host.view.result.current.setModal("preferences");
      host.view.result.current.setHistorySearchOpen(true);
    });
    act(() => host.view.result.current.leaveSession());
    await act(async () => {
      delayed.resolve(Response.json(history));
      await choose;
    });
    expect(host.view.result.current.selected).toBe("");
    expect(host.view.result.current.page).toBeUndefined();
    expect(host.view.result.current.live).toBeUndefined();
    expect(host.view.result.current.modal).toBeUndefined();
    expect(host.view.result.current.historySearchOpen).toBe(false);
    expect(host.view.result.current.controlReady).toBe(false);
    expect(host.view.result.current.catalogStatus).toBe("ready");
    expect(host.view.result.current.sessions).toEqual(catalog.sessions);
    expect(host.transport.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });
});
