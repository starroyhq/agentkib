import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ArtifactPanel,
  ArtifactWorkspace,
  SessionActivitiesProvider,
  SessionActivityButton,
  SessionActivitySidebar,
  SessionArtifactBrowser,
  type SessionArtifactBrowserProps,
  SessionPanelToolbarEnd,
  SessionPlatformProvider,
} from "@agentkib/session-ui";
import { webSessionPlatform } from "@/features/conversation/session-platform";

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
    playState: string;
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
        playState: "running",
        pause: () => {
          motion.playState = "paused";
        },
        play: () => {
          motion.playState = "running";
        },
        cancel: vi.fn(() => {
          motion.playState = "idle";
        }),
        finish: vi.fn(),
      };
      slides.push(motion);
      return motion;
    },
  });
  return slides;
}

function renderDock({ reduced = false, releaseOnClose = false, record = false } = {}) {
  const slides = mockDockMotion(reduced);
  const view = (open: boolean, content = "Loading", serial = 0) => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <SessionPanelToolbarEnd>{!record && <button>Toggle files</button>}</SessionPanelToolbarEnd>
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

function observeDockWidths() {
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
  return (width: number) => act(() => listeners.forEach((notify) => notify(width)));
}

it.each([
  { reserved: 12, target: 360, record: true },
  { reserved: 150, target: 360, record: true },
  { reserved: 44, target: 360 },
  { reserved: 48, target: 320 },
  { reserved: 182, target: 360 },
  { reserved: 182, target: 320 },
])(
  "fades the divider over the visible travel of a $target px dock with $reserved px reserved",
  ({ reserved, target, record }) => {
    const resize = observeDockWidths();
    const { update, shell, slides } = renderDock({ record });
    update(true);
    if (record) {
      expect(screen.getByText("Activity history")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Toggle files" })).toBeNull();
    }
    const panel = slides[0].element;
    const space = shell.querySelector("[data-session-panel-divider]")!.parentElement!;
    vi.spyOn(space, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 1440 - reserved, 24),
    );
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(
      new DOMRect(1440 - target, 0, target, 800),
    );
    panel.style.setProperty("--artifact-slide-width", target + "px");
    const opacity = (width: number) => {
      resize(width);
      return parseFloat(shell.style.getPropertyValue("--right-panel-divider-opacity"));
    };
    expect(opacity(reserved - 1)).toBe(0);
    expect(opacity(reserved)).toBe(0);
    const firstVisible = opacity(reserved + 2);
    expect(firstVisible).toBeGreaterThan(0);
    expect(firstVisible).toBeLessThan(0.03);
    expect(opacity(reserved + (target - reserved) * 0.3)).toBeCloseTo(0.5);
    expect(opacity(reserved + (target - reserved) * 0.6)).toBeCloseTo(1);
    expect(opacity(target)).toBe(1);
    act(() => slides[0].onfinish?.());
    update(false);
    if (record) {
      // An invalidated record drops out immediately, without showing the file browser.
      expect(shell).not.toHaveAttribute("data-right-panel-docked");
      expect(shell.style.getPropertyValue("--right-panel-width")).toBe("");
      expect(shell.style.getPropertyValue("--right-panel-divider-opacity")).toBe("");
      return;
    }
    expect(opacity(reserved + (target - reserved) * 0.3)).toBeCloseTo(0.5);
    expect(opacity(reserved - 1)).toBe(0);
  },
);

it("tracks the measured column on the toolbar until the closing frame and clears it on exit", () => {
  const resize = observeDockWidths();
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

function renderRecordDock(reduced = false) {
  const resize = observeDockWidths();
  const slides = mockDockMotion(reduced);
  const session = {
    client: { connection: { type: "lan-http" }, request: vi.fn(() => new Promise(() => {})) },
    access: { status: "approved", device: { files: false } },
    selected: "same",
    current: {
      id: "same",
      agent: "claude-code",
      workspace_id: "workspace",
      availability: "readable",
    },
    locale: "en-US",
    live: {
      sessionId: "same",
      activities: ["Activity history", "Other record"].map((title, i) => ({
        id: "record-" + i,
        childId: "child-" + i,
        kind: "subagent",
        status: "completed",
        title,
      })),
    },
  } as unknown as SessionArtifactBrowserProps["session"];
  const view = (state = session) => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <SessionActivitiesProvider session={state}>
        <SessionPanelToolbarEnd>
          <SessionActivityButton
            Button={webSessionPlatform.components.Button}
            sessionId={state.selected}
            locale={state.locale}
            capabilities={{
              kinds: ["subagent"],
              canOpenSubagentHistory: true,
              canStopIndividually: false,
            }}
            live={state.live}
          />
        </SessionPanelToolbarEnd>
        <ArtifactWorkspace browser={<SessionActivitySidebar session={state} />}>
          Conversation
        </ArtifactWorkspace>
      </SessionActivitiesProvider>
    </SessionPlatformProvider>
  );
  const { container, rerender } = render(view());
  container.setAttribute("data-session-panel-shell", "");
  const open = (title: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Session activities" }));
    fireEvent.click(screen.getByRole("button", { name: "View history · " + title }));
  };
  const back = () => fireEvent.click(screen.getByRole("button", { name: "Back" }));
  return {
    slides,
    open,
    back,
    resize,
    column: () => container.querySelector<HTMLElement>("#conversation-files"),
    toolbarWidth: () => container.style.getPropertyValue("--right-panel-width"),
    leave: (reason: "revoke access" | "switch session") =>
      rerender(
        view(
          reason === "revoke access"
            ? { ...session, access: null }
            : { ...session, selected: "next" },
        ),
      ),
  };
}

it.each([false, true])(
  "returns from and reopens the same record without file access (reduced motion %s)",
  (reduced) => {
    const { slides, open, back, column, resize, toolbarWidth } = renderRecordDock(reduced);
    for (let visit = 0; visit < 2; visit++) {
      const index = visit * 2;
      open("Activity history");
      expect(screen.getByRole("heading", { name: "Activity history" })).toBeVisible();
      expect(slides).toHaveLength(reduced ? 0 : index + 1);
      if (!reduced) {
        expect(slides[index].element).toBe(column());
        expect(slides[index].frames.maxWidth).toEqual(["0px", "360px"]);
        act(() => slides[index].onfinish?.());
        resize(360);
      }

      open("Other record");
      expect(screen.getByRole("heading", { name: "Other record" })).toBeVisible();
      expect(slides).toHaveLength(reduced ? 0 : index + 1);

      back();
      if (!reduced) {
        const exit = slides[index + 1];
        expect(exit?.frames.maxWidth).toEqual(["360px", "0px"]);
        expect(exit.element).toBe(column());
        expect(exit.timing).toEqual(slides[index].timing);
        expect(toolbarWidth()).toBe("360px");
        resize(120);
        expect(toolbarWidth()).toBe("120px");
        expect(screen.getByText("Other record", { selector: "h3" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
        expect(screen.queryByRole("tab")).toBeNull();
        act(() => exit.onfinish?.());
      }
      expect(toolbarWidth()).toBe("");
      expect(column()).toBeNull();
      expect(screen.queryByText("Other record", { selector: "h3" })).toBeNull();
    }
  },
);

it.each(["revoke access", "switch session"] as const)(
  "reverses a record exit from its current width and clears it immediately on %s",
  (reason) => {
    const { slides, open, back, column, leave, resize, toolbarWidth } = renderRecordDock();
    open("Activity history");
    act(() => slides[0].onfinish?.());
    back();
    expect(slides).toHaveLength(2);
    column()!.style.maxWidth = "120px";
    open("Activity history");
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    expect(slides[1].cancel).toHaveBeenCalled();
    expect(slides[1].onfinish).toBeNull();
    expect(slides[2].frames.maxWidth).toEqual(["120px", "360px"]);
    column()!.style.removeProperty("max-width");
    act(() => slides[2].onfinish?.());
    back();
    resize(110);
    expect(toolbarWidth()).toBe("110px");

    leave(reason);
    expect(column()).toBeNull();
    expect(toolbarWidth()).toBe("");
    expect(slides).toHaveLength(4);
    expect(slides[3].cancel).toHaveBeenCalled();
    expect(screen.queryByText("Activity history", { selector: "h3" })).toBeNull();
  },
);

function renderLinkedDock() {
  const slides = mockDockMotion();
  const request = vi.fn(async (path: string) => {
    if (path === "files/workspaces") return { workspaces: [{ id: "workspace", name: "Project" }] };
    if (path.startsWith("artifacts?")) return { artifacts: [] };
    const query = new URLSearchParams(path.split("?")[1]);
    const name = query.get("reference");
    if (name)
      return {
        artifact: {
          id: name,
          name,
          kind: "file",
          mime: "text/plain",
          size: 8,
          previewKind: "text",
          revision: "one",
        },
      };
    if (path.startsWith("files/text?")) return { text: "Contents of " + query.get("artifactId") };
    throw new Error(path);
  });
  const session = {
    client: { request },
    access: { device: { files: true } },
    selected: "A",
    current: { workspace_id: "workspace" },
    locale: "en-US",
  } as unknown as SessionArtifactBrowserProps["session"];
  const view = (open: boolean, reference?: SessionArtifactBrowserProps["reference"]) => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <ArtifactWorkspace
        browser={
          <SessionArtifactBrowser
            session={session}
            open={open}
            showTrigger={false}
            reference={reference}
          />
        }
      >
        Conversation
      </ArtifactWorkspace>
    </SessionPlatformProvider>
  );
  const { container, rerender } = render(view(false));
  return {
    slides,
    show: (open: boolean, reference?: SessionArtifactBrowserProps["reference"]) =>
      rerender(view(open, reference)),
    column: () => container.querySelector<HTMLElement>("#conversation-files")!,
  };
}

const firstFile = { path: "report.txt", serial: 1 };
const nextFile = { path: "next.txt", serial: 2 };

it("lets the same preview slide out when closing clears its transcript reference", async () => {
  const { slides, show } = renderLinkedDock();
  show(true, firstFile);
  const preview = await screen.findByText("Contents of report.txt");
  expect(slides).toHaveLength(1);
  act(() => slides[0].onfinish?.());
  show(false);
  expect(slides).toHaveLength(2);
  expect(preview).toBeVisible();
  act(() => slides[1].onfinish?.());
  expect(preview).not.toBeInTheDocument();
});

it.each([
  ["toolbar", undefined],
  ["link", nextFile],
] as const)(
  "reverses a closing transcript preview at its current width from the %s",
  async (_, target) => {
    const { slides, show, column } = renderLinkedDock();
    show(true, firstFile);
    const preview = await screen.findByText("Contents of report.txt");
    act(() => slides[0].onfinish?.());
    show(false);
    expect(preview).toBeVisible();
    const original = column();
    original.style.maxWidth = "188.5px";
    show(true, target);
    expect(slides[2].frames.maxWidth).toEqual(["188.5px", "360px"]);
    expect(column()).toBe(original);
    expect(slides[1].onfinish).toBeNull();
    expect(preview).not.toBeInTheDocument();
    if (target) expect(await screen.findByText("Contents of next.txt")).toBeVisible();
    else expect(await screen.findByText("No files in this view")).toBeVisible();
  },
);

it("continues the same entrance when a second transcript file replaces the first", async () => {
  const { slides, show, column } = renderLinkedDock();
  show(true, firstFile);
  const preview = await screen.findByText("Contents of report.txt");
  const original = column();
  show(true, nextFile);
  expect(column()).toBe(original);
  expect(slides).toHaveLength(1);
  expect(slides[0].cancel).not.toHaveBeenCalled();
  expect(preview).not.toBeInTheDocument();
  expect(await screen.findByText("Contents of next.txt")).toBeVisible();
});

it("hands off a moving column to its own resize handle, never to a content click", () => {
  const { slides, update, column } = renderDock();
  update(true);
  fireEvent.pointerDown(screen.getByText("Loading"), { button: 0 });
  expect(slides[0].finish).not.toHaveBeenCalled();
  const handle = screen.getByRole("separator", { hidden: true });
  expect(handle).toBe(column()?.previousElementSibling);
  vi.spyOn(column()!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 335, 600));
  fireEvent.pointerDown(handle, { button: 0 });
  expect(slides[0].finish).toHaveBeenCalledOnce();
  act(() => slides[0].onfinish?.());
  fireEvent.pointerDown(handle, { button: 0 });
  expect(slides[0].finish).toHaveBeenCalledOnce();
});

function renderEarlyGrip(width: number) {
  const { update, column, slides } = renderDock();
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.id === "conversation-files") return 360;
      if (this.id === "conversation") return 640;
      return 1;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-separator")) return 640;
      return this.id === "conversation-files" ? 641 : 0;
    },
  );
  update(true);
  const dock = column() as HTMLElement;
  const handle = dock.previousElementSibling!;
  vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(1001 - width, 0, width, 600));
  const x = 1000 - width;
  vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(new DOMRect(x, 0, 1, 600));
  const pointer = { pointerId: 1, button: 0, buttons: 1, clientX: x, clientY: 10 };
  const move = (delta: number) => {
    fireEvent.pointerMove(handle, { ...pointer, clientX: x - delta });
    // The resize library expresses each panel as a percentage of the 1000px pair.
    return Number(dock.style.flexGrow) * 10;
  };
  return {
    update,
    dock,
    handle,
    motion: slides[0],
    down: () => fireEvent.pointerDown(handle, pointer),
    up: () => fireEvent.pointerUp(handle, { ...pointer, buttons: 0 }),
    move,
  };
}

it("continues the entrance after a press without dragging and accepts a new grab", () => {
  const { motion, down, up, move } = renderEarlyGrip(264);
  down();
  expect(motion.playState).toBe("paused");
  up();
  expect(motion.playState).toBe("running");
  down();
  expect(move(100)).toBeCloseTo(364);
  up();
});

it.each([264, 295])("starts dragging at %ipx before the column reaches its minimum", (width) => {
  const { motion, down, up, move } = renderEarlyGrip(width);
  down();
  expect(motion.finish).not.toHaveBeenCalled();
  expect(move(85)).toBeCloseTo(width + 85);
  expect(move(180)).toBeCloseTo(width + 180);
  expect(move(-70)).toBeCloseTo(320);
  up();
  expect(move(100)).toBeCloseTo(320);
});

it("keeps the same grip when a file finishes loading after the first resize", () => {
  type Resize = (
    entries: Pick<ResizeObserverEntry, "target" | "contentRect" | "borderBoxSize">[],
  ) => void;
  const listeners = new Set<Resize>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: Resize) {}
      observe(element: Element) {
        if (element.id === "conversation-files") listeners.add(this.notify);
      }
      unobserve() {}
      disconnect() {
        listeners.delete(this.notify);
      }
    },
  );
  const { down, up, move, update, dock, handle } = renderEarlyGrip(264);
  down();
  expect(move(85)).toBeCloseTo(349);
  expect(handle).toHaveAttribute("data-separator", "active");
  const rect = new DOMRect(652, 0, 349, 600);
  vi.mocked(dock.getBoundingClientRect).mockReturnValue(rect);
  const entry = {
    target: dock,
    contentRect: rect,
    borderBoxSize: [{ inlineSize: 349, blockSize: 600 }],
  };
  act(() => {
    for (const notify of listeners) notify([entry]);
  });
  update(true, "File ready");
  expect(screen.getByText("File ready")).toBeVisible();
  expect(handle).toHaveAttribute("data-separator", "active");
  expect(move(180)).toBeCloseTo(444);
  up();
});
