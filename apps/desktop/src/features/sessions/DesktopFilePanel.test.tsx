// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WebClient, type ConversationCatalog } from "@agentkib/web-client";
import {
  createDesktopConversationAdapter,
  type DesktopConversationBridge,
  type DesktopConversationResponse,
} from "@/core/conversation-bridge";
import { deferred } from "@/test/deferred";
import { EmbeddedConversation } from "./conversation/desktop-embedded-conversation";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the dock on the selected session during a slow read-only switch and ignores late files on return", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(min-width: 1280px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const catalog: ConversationCatalog = {
    indexEnabled: true,
    sessions: ["first", "second"].map((id) => ({
      id,
      agent: id === "second" ? "antigravity" : "codex",
      workspace_id: id,
      availability: "readable",
      archived: false,
      sidechain: false,
    })),
  };
  const history = deferred<DesktopConversationResponse>();
  const listing = deferred<DesktopConversationResponse>();
  const requested = deferred<string | null>();
  const ok = (body: unknown) => ({ status: 200, body });
  const files = (name: string) =>
    ok({
      artifacts: [
        {
          id: name,
          name,
          kind: "file",
          mime: "text/plain",
          size: 2,
          revision: name,
          previewKind: "text",
        },
      ],
    });
  let name = "first.txt";
  const secondHistory = deferred<void>();
  const bridge: DesktopConversationBridge = {
    async request(path) {
      const url = new URL(path, "https://desktop.invalid/");
      const sessionId = url.searchParams.get("sessionId");
      switch (url.pathname) {
        case "/access":
          return ok({
            protocolVersion: 2,
            status: "approved",
            csrfToken: "local",
            bootId: "boot",
            device: { id: "desktop", name: "Desktop", send: false, approve: false, files: true },
          });
        case "/catalog":
          return ok(catalog);
        case "/events":
          if (sessionId === "second") {
            secondHistory.resolve();
            return history.promise;
          }
          return ok({
            events: [
              { id: "start", kind: "agent-message", content: "First history", attachment_count: 0 },
            ],
            next_cursor: null,
            warnings: [],
          });
        case "/live":
          return ok({
            sessionId,
            status: "idle",
            revision: 0,
            sendEnabled: false,
            approvals: [],
            questions: [],
          });
        case "/files/workspaces":
          return ok({ workspaces: catalog.sessions.map(({ id }) => ({ id, name: id })) });
        case "/artifacts":
          if (sessionId === "second") {
            requested.resolve(url.searchParams.get("workspaceId"));
            return listing.promise;
          }
          return files(name);
        default:
          return ok({});
      }
    },
    upload: async () => ({ status: 400, body: {} }),
    subscribe: async () => ({ subscriptionId: "local", events: [] }),
    acknowledge: async () => {},
    unsubscribe: async () => {},
    onEvent: () => () => {},
    onUnavailable: () => () => {},
    onControlChanged: () => () => {},
  };
  const client = new WebClient(
    undefined,
    { type: "same-origin" },
    createDesktopConversationAdapter(() => bridge),
  );
  const props = { client, readInitialCatalog: () => catalog, onSessionChange: vi.fn() };
  const view = (id: string) => (
    <>
      <header data-session-window-session={id}>
        <div data-session-window-files-slot />
      </header>
      <EmbeddedConversation {...props} sessionId={id} locale="en-US" />
    </>
  );
  const rendered = render(view("first"));
  await screen.findByText("First history");
  const button = () => screen.getByRole("button", { name: "Files & artifacts" });
  fireEvent.click(button());
  expect(await screen.findByRole("button", { name: "first.txt" })).toBeVisible();
  rendered.rerender(view("second"));
  await act(async () => secondHistory.promise);
  expect(button()).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("complementary", { name: "Files & artifacts" })).toBeVisible();
  expect(screen.queryByText("first.txt")).toBeNull();
  expect(await requested.promise).toBe("second");
  name = "current.txt";
  rendered.rerender(view("first"));
  expect(await screen.findByRole("button", { name: "current.txt" })).toBeVisible();
  await act(async () => {
    listing.resolve(files("obsolete.txt"));
    history.resolve(ok({ events: [], next_cursor: null, warnings: [] }));
    await Promise.all([listing.promise, history.promise]);
  });
  expect(screen.queryByText("obsolete.txt")).toBeNull();
  expect(screen.getByRole("button", { name: "current.txt" })).toBeVisible();
});
