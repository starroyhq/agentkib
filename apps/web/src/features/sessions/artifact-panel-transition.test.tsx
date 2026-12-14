import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ArtifactPanel,
  ArtifactWorkspace,
  SessionArtifactBrowser,
  SessionActivitiesProvider,
  type SessionArtifactBrowserProps,
  SessionPlatformProvider,
} from "@agentkib/session-ui";
import { WebClient } from "@agentkib/web-client";
import { webSessionPlatform } from "@/features/conversation/session-platform";

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, "animate");
});

it("does not reserve a resizable column when the file sheet closes before its first mount", () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  function Reader() {
    const [open, setOpen] = useState(true);
    useLayoutEffect(() => setOpen(false), []);
    return (
      <ArtifactWorkspace
        browser={
          <ArtifactPanel open={open} labelledBy="title" onClose={() => setOpen(false)}>
            <h2 id="title">Files</h2>
          </ArtifactPanel>
        }
      >
        Conversation
      </ArtifactWorkspace>
    );
  }
  const { container } = render(
    <SessionPlatformProvider platform={webSessionPlatform}>
      <Reader />
    </SessionPlatformProvider>,
  );
  expect(container.querySelector('[data-slot="sheet-content"]')).toBeNull();
  expect(container.querySelector("#conversation-files")).toBeNull();
  expect(container.querySelector('[data-slot="resizable-handle"]')).toBeNull();
});

function mockDockMotion(reduced = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      query === "(min-width: 1280px)" || (reduced && query === "(prefers-reduced-motion: reduce)"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const slides: {
    element: HTMLElement;
    timing: KeyframeAnimationOptions;
    frames: PropertyIndexedKeyframes;
    onfinish: (() => void) | null;
    cancel: () => void;
    finish: () => void;
  }[] = [];
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value: function (
      this: HTMLElement,
      frames: PropertyIndexedKeyframes,
      timing: KeyframeAnimationOptions,
    ) {
      const motion = {
        element: this,
        frames,
        timing,
        onfinish: null,
        cancel: vi.fn(),
        finish: vi.fn(),
      };
      slides.push(motion);
      return motion;
    },
  });
  return slides;
}

it.each([
  [1114, false],
  [1176, true],
] as const)(
  "reserves room for the opening 360px file panel before the first resize at %ipx",
  (width, stays) => {
    const slides = mockDockMotion();
    const widths = vi
      .spyOn(Element.prototype, "clientWidth", "get")
      .mockImplementation(function (this: Element) {
        return this.id === "conversation" || this.hasAttribute("data-group") ? width : 0;
      });
    const session = {
      client: new WebClient(),
      locale: "en-US",
      selected: "parent",
      access: {
        status: "approved",
        protocolVersion: 2,
        bootId: "test",
        csrfToken: "fixture",
        experimentalEnabled: true,
      },
      current: {
        id: "parent",
        workspace_id: "workspace",
        availability: "readable",
        agent: "codex",
        sidechain: false,
        archived: false,
      },
      live: {
        sessionId: "parent",
        revision: 1,
        status: "idle",
        sendEnabled: true,
        approvals: [],
        activities: [{ id: "task", title: "Research", kind: "subagent", status: "running" }],
      },
    } satisfies ComponentProps<typeof SessionActivitiesProvider>["session"];
    const view = (open: boolean) => (
      <SessionPlatformProvider platform={webSessionPlatform}>
        <SessionActivitiesProvider session={session}>
          <ArtifactWorkspace
            browser={
              <ArtifactPanel open={open} labelledBy="files-heading" onClose={() => {}}>
                <h2 id="files-heading">Files</h2>
              </ArtifactPanel>
            }
          >
            Conversation
          </ArtifactWorkspace>
        </SessionActivitiesProvider>
      </SessionPlatformProvider>
    );
    try {
      const { rerender } = render(view(false));
      const list = screen.getByRole("complementary", { name: "Session activities" });
      rerender(view(true));
      expect(slides).toHaveLength(1);
      expect(list.isConnected).toBe(stays);
      expect(screen.queryByRole("dialog", { name: "Session activities" })).toBeNull();
    } finally {
      widths.mockRestore();
    }
  },
);

function renderDock({ reduced = false, releaseOnClose = false, record = false } = {}) {
  const slides = mockDockMotion(reduced);
  const view = (open: boolean, content = "Loading", serial = 0) => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <ArtifactWorkspace
        browser={
          <ArtifactPanel
            key={serial}
            alternate={record && open ? <div>Activity history</div> : undefined}
            open={open}
            releaseOnClose={releaseOnClose}
            labelledBy="title"
            onClose={() => {}}
          >
            <h2 id="title">Files</h2>
            <p>{content}</p>
          </ArtifactPanel>
        }
      >
        Conversation
      </ArtifactWorkspace>
    </SessionPlatformProvider>
  );
  const { rerender, container } = render(view(false));
  container.setAttribute("data-session-panel-shell", "");
  return {
    shell: container,
    slides,
    update: (open: boolean, content?: string, serial?: number) =>
      rerender(view(open, content, serial)),
    column: () => container.querySelector("#conversation-files"),
  };
}

it("moves the dock once, even if the file list arrives mid-slide, and keeps it until exit finishes", () => {
  const { slides, update, column } = renderDock();
  update(true);
  expect(slides).toHaveLength(1);
  expect(slides[0].element).toBe(column());
  expect(slides[0].timing).toMatchObject({
    duration: 260,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
  });
  expect(slides[0].frames).toMatchObject({
    maxWidth: ["0px", "360px"],
    "--artifact-slide-width": ["360px", "360px"],
  });
  expect(screen.getByText("Loading")).toBeVisible();
  update(true, "report.txt");
  expect(screen.getByText("report.txt")).toBeVisible();
  expect(slides).toHaveLength(1);
  act(() => slides[0].onfinish?.());
  update(false, "Empty");
  expect(slides).toHaveLength(2);
  expect(screen.getByText("report.txt")).toBeVisible();
  expect(slides[1].element).toBe(column());
  expect(slides[1].timing).toEqual(slides[0].timing);
  expect(slides[1].frames.maxWidth).toEqual(["360px", "0px"]);
  act(() => slides[1].onfinish?.());
  expect(column()).toBeNull();
});

it("tracks the measured column on the toolbar until the closing frame and clears it on exit", () => {
  const listeners = new Map<ResizeObserver, (width: number) => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class extends ResizeObserver {
      constructor(readonly notify: ResizeObserverCallback) {
        super(notify);
      }
      override observe(target: Element) {
        if (target.id !== "conversation-files") return;
        listeners.set(this, (width) => {
          const size = [{ inlineSize: width, blockSize: 800 }];
          this.notify(
            [
              {
                target,
                contentRect: new DOMRect(0, 0, width, 800),
                borderBoxSize: size,
                contentBoxSize: size,
                devicePixelContentBoxSize: size,
              },
            ],
            this,
          );
        });
      }
      override disconnect() {
        listeners.delete(this);
      }
    },
  );
  const resize = (width: number) => act(() => listeners.forEach((notify) => notify(width)));
  const { slides, update, shell } = renderDock();
  expect(shell).not.toHaveAttribute("data-right-panel-docked");
  update(true);
  expect(shell).toHaveAttribute("data-right-panel-docked");
  act(() => slides[0].onfinish?.());
  resize(497.5);
  expect(shell.style.getPropertyValue("--right-panel-width")).toBe("497.5px");
  update(false);
  resize(182);
  expect(shell.style.getPropertyValue("--right-panel-width")).toBe("182px");
  expect(shell).toHaveAttribute("data-right-panel-docked");
  act(() => slides[1].onfinish?.());
  expect(shell).not.toHaveAttribute("data-right-panel-docked");
  expect(shell.style.getPropertyValue("--right-panel-width")).toBe("");
});

it("leaves 420px for conversation even during a constrained dock slide", () => {
  const { slides, update } = renderDock();
  const width = vi
    .spyOn(Element.prototype, "clientWidth", "get")
    .mockImplementation(function (this: Element) {
      if (this.hasAttribute("data-group")) return 761;
      return this.getAttribute("data-slot") === "resizable-handle" ? 1 : 0;
    });
  try {
    update(true);
    expect(slides[0].frames.maxWidth).toEqual(["0px", "340px"]);
  } finally {
    width.mockRestore();
  }
});

it("releases the dock immediately without motion when reduced motion is enabled", () => {
  const { slides, update, column } = renderDock({ reduced: true });
  update(true, "report.txt");
  expect(screen.getByText("report.txt")).toBeVisible();
  update(false);
  expect(slides).toHaveLength(0);
  expect(column()).toBeNull();
});

it("cancels an unfinished exit on reopen and never animates an update to its contents", () => {
  const { slides, update, column } = renderDock();
  update(true);
  update(false);
  expect(slides[0].cancel).toHaveBeenCalled();
  update(true, "new.txt");
  expect(slides[1].cancel).toHaveBeenCalled();
  expect(slides[1].onfinish).toBeNull();
  act(() => slides[2].onfinish?.());
  update(true, "ready");
  expect(slides).toHaveLength(3);
  expect(column()).toContainElement(screen.getByText("ready"));
});

it("releases a live web preview immediately instead of retaining it during the file slide", () => {
  const { update } = renderDock({ releaseOnClose: true });
  update(true, "Web preview");
  expect(screen.getByText("Web preview")).toBeVisible();
  update(false, "Closed");
  expect(screen.queryByText("Web preview")).toBeNull();
});

it("opens from a transcript file once and does not replay when the file or session changes", () => {
  const { slides, update, column } = renderDock();
  update(true, "A.txt", 1);
  expect(slides).toHaveLength(1);
  act(() => slides[0].onfinish?.());
  update(true, "B.txt", 2);
  expect(column()).toContainElement(screen.getByText("B.txt"));
  expect(slides).toHaveLength(1);
  update(false, "Other session", 3);
  expect(column()).toBeNull();
  expect(slides).toHaveLength(1);
});

it("does not slide a docked activity record inside the moving column", () => {
  const { slides, update, column } = renderDock({ record: true });
  update(true);
  const sheet = screen.getByText("Activity history").closest('[data-slot="sheet-content"]');
  expect(sheet).toBeVisible();
  expect(sheet?.className).not.toMatch(/slide-(in|out)|animate-(in|out)/);
  expect(slides).toHaveLength(1);
  expect(slides[0].element).toBe(column());
});

it("lets the same preview slide out when closing clears its transcript reference", async () => {
  const slides = mockDockMotion();
  const request = vi
    .fn()
    .mockResolvedValueOnce({ workspaces: [{ id: "workspace", name: "Project" }] })
    .mockResolvedValueOnce({
      artifact: {
        id: "report",
        name: "report.txt",
        kind: "file",
        mime: "text/plain",
        size: 8,
        previewKind: "text",
        revision: "one",
      },
    })
    .mockResolvedValueOnce({ text: "Contents" });
  const session = {
    client: { request },
    access: { device: { files: true } },
    selected: "A",
    current: { workspace_id: "workspace" },
    locale: "en-US",
  } as unknown as SessionArtifactBrowserProps["session"];
  const view = (open: boolean) => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <ArtifactWorkspace
        browser={
          <SessionArtifactBrowser
            session={session}
            open={open}
            showTrigger={false}
            reference={open ? { path: "report.txt", serial: 1 } : undefined}
          />
        }
      >
        Conversation
      </ArtifactWorkspace>
    </SessionPlatformProvider>
  );
  const { rerender } = render(view(false));
  rerender(view(true));
  const preview = await screen.findByText("Contents");
  expect(slides).toHaveLength(1);
  act(() => slides[0].onfinish?.());
  rerender(view(false));
  expect(slides).toHaveLength(2);
  expect(preview).toBeVisible();
  act(() => slides[1].onfinish?.());
  expect(preview).not.toBeInTheDocument();
});

it("hands off a moving column to its own resize handle, never to a content click", () => {
  const { slides, update, column } = renderDock();
  update(true);
  fireEvent.pointerDown(screen.getByText("Loading"), { button: 0 });
  expect(slides[0].finish).not.toHaveBeenCalled();
  const handle = screen.getByRole("separator", { hidden: true });
  expect(handle).toBe(column()?.previousElementSibling);
  fireEvent.pointerDown(handle, { button: 0 });
  expect(slides[0].finish).toHaveBeenCalledOnce();
  act(() => slides[0].onfinish?.());
  fireEvent.pointerDown(handle, { button: 0 });
  expect(slides[0].finish).toHaveBeenCalledOnce();
});
