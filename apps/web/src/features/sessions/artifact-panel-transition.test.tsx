import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, useState, type ComponentProps } from "react";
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
import { WebClient } from "@agentkib/web-client";
import { webSessionPlatform } from "@/features/conversation/session-platform";
import type { ArtifactEntry, ArtifactTicket } from "@agentkib/web-client";

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
const dockPreference = "agentkib.session-activity-dock.preferred";
const originalMeasure = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "getBoundingClientRect",
);
afterEach(() => {
  cleanup();
  localStorage.removeItem(dockPreference);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  if (originalMeasure)
    Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", originalMeasure);
  else Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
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
  const measure = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    writable: true,
    value: function (this: HTMLElement) {
      if (this.id !== "conversation-files") return measure.call(this);
      const maxWidth = this.style.maxWidth;
      return new DOMRect(0, 0, maxWidth.endsWith("px") ? parseFloat(maxWidth) : 460, 800);
    },
  });
  const wide = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", (query: string) =>
    query === "(min-width: 1280px)"
      ? wide
      : {
          matches: reduced && query === "(prefers-reduced-motion: reduce)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
  );
  const slides: {
    element: HTMLElement;
    timing: KeyframeAnimationOptions;
    frames: PropertyIndexedKeyframes;
    onfinish: (() => void) | null;
    playState: string;
    currentTime: number;
    settlePause: () => void;
    complete: () => void;
    cancel: () => void;
    finish: () => void;
    effect: { setKeyframes: (frames: PropertyIndexedKeyframes) => void };
  }[] = [];
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value: function (
      this: HTMLElement,
      frames: PropertyIndexedKeyframes,
      timing: KeyframeAnimationOptions,
    ) {
      const completion = deferred<void>();
      let clock = 33;
      let pendingPause = false;
      const motion = {
        element: this,
        frames,
        timing,
        onfinish: null as (() => void) | null,
        finished: completion.promise,
        complete: () => {
          motion.onfinish?.();
          completion.resolve();
        },
        playState: "running",
        get currentTime() {
          return clock;
        },
        set currentTime(time: number) {
          clock = time;
          pendingPause = false;
        },
        settlePause: () => {
          if (pendingPause) clock += 16;
          pendingPause = false;
        },
        pause: () => {
          motion.playState = "paused";
          pendingPause = true;
        },
        play: () => {
          motion.playState = "running";
        },
        cancel: vi.fn(() => {
          motion.playState = "idle";
          completion.resolve();
        }),
        finish: vi.fn(),
        effect: {
          setKeyframes: vi.fn((frames: PropertyIndexedKeyframes) => {
            motion.frames = frames;
          }),
        },
      };
      slides.push(motion);
      return motion;
    },
  });
  return Object.assign(slides, {
    setWide(matches: boolean) {
      act(() => {
        wide.matches = matches;
        wide.dispatchEvent(new Event("change"));
      });
    },
  });
}

it.each([
  [1214, false],
  [1276, true],
] as const)(
  "reserves room for the opening 460px file panel before the first resize at %ipx",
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

const Group = webSessionPlatform.components.ResizablePanelGroup;
const expandedGripPlatform = {
  ...webSessionPlatform,
  components: {
    ...webSessionPlatform.components,
    ResizablePanelGroup: (props: ComponentProps<typeof Group>) => (
      // A library hit region may be wider than the current primary pointer's.
      <Group {...props} resizeTargetMinimumSize={{ fine: 20, coarse: 20 }} />
    ),
  },
};

function renderDock({
  reduced = false,
  releaseOnClose = false,
  record = false,
  webPreview = false,
  platform = webSessionPlatform,
} = {}) {
  const slides = mockDockMotion(reduced);
  const view = (open: boolean, content = "Loading", serial = 0) => (
    <SessionPlatformProvider platform={platform}>
      <SessionPanelToolbarEnd>{!record && <button>Toggle files</button>}</SessionPanelToolbarEnd>
      <ArtifactWorkspace
        webPreviewOpen={webPreview && open}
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
    column: () => container.querySelector<HTMLElement>("#conversation-files"),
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
    maxWidth: ["0px", "460px"],
    "--artifact-slide-width": ["460px", "460px"],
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
  expect(slides[1].frames.maxWidth).toEqual(["460px", "0px"]);
  act(() => slides[1].onfinish?.());
  expect(column()).toBeNull();
});

function observeDockWidths() {
  const listeners = new Map<ResizeObserver, (targetId: string, width: number) => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class extends ResizeObserver {
      readonly targets = new Set<Element>();

      constructor(readonly notify: ResizeObserverCallback) {
        super(notify);
      }

      override observe(target: Element) {
        this.targets.add(target);
        listeners.set(this, (targetId, width) => {
          const target = [...this.targets].find((element) =>
            targetId === "group" ? element.hasAttribute("data-group") : element.id === targetId,
          );
          if (!target) return;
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
        this.targets.clear();
        listeners.delete(this);
      }
    },
  );
  const resize = (targetId: string, width: number) =>
    act(() => listeners.forEach((notify) => notify(targetId, width)));
  return Object.assign((width: number) => resize("conversation-files", width), {
    stage: (width: number) => resize("group", width),
    conversation: (width: number) => {
      const target = document.getElementById("conversation")!;
      Object.defineProperty(target, "clientWidth", { configurable: true, value: width });
      resize("conversation", width);
    },
  });
}

it.each([
  { reserved: 12, target: 460, record: true },
  { reserved: 150, target: 460, record: true },
  { reserved: 44, target: 460 },
  { reserved: 48, target: 320 },
  { reserved: 182, target: 460 },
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

it.each([
  { before: 999, after: 1447, step: 60 },
  { before: 1447, after: 999, step: 40 },
  { before: 1447, after: 999, step: 280 },
  { before: 1447, after: 999, step: 280, resizeDuring: 1447 },
  { before: 1447, after: 999, step: 280, reverseAfter: 1447 },
  // Returning to the same stage can produce the library's last reported percentage.
  { before: 999, after: 1447, step: 60, resizeDuring: 999 },
  { before: 999, after: 1447, step: 60, resizeDuring: 899 },
])(
  "fits a reopened dock to the same width used by its animation ($before to $after, mid-travel $resizeDuring, reversal $reverseAfter)",
  async ({ before, after, step, resizeDuring, reverseAfter }) => {
    let available = before;
    const resize = observeDockWidths();
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      if (this.hasAttribute("data-group")) return available + 1;
      return this.hasAttribute("data-separator") ? 1 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.id === "conversation") return available - 460;
        if (this.id === "conversation-files") return 460;
        return 1;
      },
    );
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.id === "conversation-files") return available - 459;
        return this.hasAttribute("data-separator") ? available - 460 : 0;
      },
    );

    const { slides, update, column } = renderDock();
    update(true);
    act(() => slides[0].onfinish?.());
    const dock = column()!;
    const handle = dock.previousElementSibling!;
    const x = available - 460;
    const pointer = { pointerId: 1, button: 0, buttons: 1, clientX: x, clientY: 10 };
    vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(new DOMRect(x, 0, 1, 600));
    const layoutWidth = () => (Number(column()!.style.flexGrow) * available) / 100;
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const width = (Number(dock.style.flexGrow) * available) / 100;
      return new DOMRect(available + 1 - width, 0, width, 600);
    });
    fireEvent.pointerDown(handle, pointer);
    fireEvent.pointerMove(handle, { ...pointer, clientX: x - step });
    fireEvent.pointerUp(handle, { ...pointer, clientX: x - step, buttons: 0 });
    const preferred = layoutWidth();
    expect(preferred).toBeCloseTo(460 + step);
    resize(preferred);

    update(false);
    act(() => slides[1].onfinish?.());
    expect(column()).toBeNull();
    available = after;
    update(true);
    let target = Math.min(preferred, available * 0.6, available - 420);
    const motion = slides[2];
    const expectTravel = (frames: PropertyIndexedKeyframes, start: number) => {
      const limits = (frames.maxWidth as string[]).map(parseFloat);
      const inner = (frames["--artifact-slide-width"] as string[]).map(parseFloat);
      expect(limits[0]).toBeCloseTo(start, 2);
      for (const value of [limits[1], ...inner]) {
        expect(Math.abs(value - target)).toBeLessThan(0.02);
      }
      expect(Math.abs(layoutWidth() - target)).toBeLessThan(0.02);
    };
    expectTravel(motion.frames, 0);
    if (resizeDuring) {
      available = resizeDuring;
      await act(async () => resize.stage(available + 1));
      target = Math.min(target, available * 0.6, available - 420);
      expectTravel(motion.frames, 0);
    }
    act(() => motion.onfinish?.());
    expect(Math.abs(layoutWidth() - target)).toBeLessThan(0.02);

    if (reverseAfter) {
      available = reverseAfter;
      await act(async () => resize.stage(available + 1));
    }
    update(false);
    if (reverseAfter) {
      // The same column remains registered while its exit is reversed.
      const exiting = slides.at(-1)!;
      vi.spyOn(column()!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 210, 600));
      update(true);
      const reentry = slides.at(-1)!;
      expect(exiting.cancel).toHaveBeenCalledOnce();
      expectTravel(reentry.frames, 210);
      act(() => reentry.onfinish?.());
      update(false);
    }
    act(() => slides.at(-1)!.onfinish?.());
    available = before;
    update(true);
    expect(Math.abs(layoutWidth() - preferred)).toBeLessThan(0.02);
  },
);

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

it.each([950, 1200, 1600])(
  "never opens a regular dock when a web preview closes at stage width %s",
  (width) => {
    const stageWidth = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
    try {
      const { slides, update, column, shell } = renderDock({
        webPreview: true,
        releaseOnClose: true,
      });
      update(true, "Web preview");
      expect(column()).not.toBeNull();
      expect(shell).not.toHaveAttribute("data-right-panel-docked");
      expect(slides).toHaveLength(0);

      update(false);
      expect(column()).toBeNull();
      expect(shell).not.toHaveAttribute("data-right-panel-docked");
      expect(slides).toHaveLength(0);
    } finally {
      stageWidth.mockRestore();
    }
  },
);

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const report: ArtifactEntry = {
  id: "report",
  name: "report.txt",
  kind: "file",
  mime: "text/plain",
  size: 18,
  modifiedAt: "2026-12-14T00:00:00Z",
  revision: "report-v1",
  previewKind: "text",
};

function renderActivityDock({
  reduced = false,
  files = false,
  filesOpen = false,
  remountWorkspace = false,
  webPreview = false,
  artifact = report,
  readText = async (_signal: AbortSignal) => ({ text: "Loaded output body" }),
  readHistory = async (_path: string, _signal: AbortSignal) => new Promise(() => {}),
  readTicket = async (): Promise<ArtifactTicket> => {
    throw new Error("Unexpected output ticket request");
  },
} = {}) {
  const resize = observeDockWidths();
  const slides = mockDockMotion(reduced);
  const onFileChange = vi.fn();
  const request = vi.fn(async (path: string, _body?: unknown, signal?: AbortSignal) => {
    if (path.startsWith("artifacts?")) return { artifacts: [artifact] };
    if (path === "files/workspaces") return { workspaces: [{ id: "workspace", name: "Project" }] };
    if (path.startsWith("files/list?")) return { directoryId: "workspace", entries: [] };
    if (path.startsWith("files/text?")) return readText(signal!);
    if (path === "artifact-tickets") return readTicket();
    if (webPreview && path === "live-preview-tickets")
      return { url: "https://preview.example.test/live", expiresAt: Date.now() + 600_000 };
    if (path.startsWith("subagent/events?")) return readHistory(path, signal!);
    return new Promise(() => {});
  });
  const session = {
    client: { connection: { type: "lan-http" }, request, subscribe: () => () => {} },
    access: {
      status: "approved",
      experimentalEnabled: webPreview,
      device: { files, accessMode: "full", advancedControl: webPreview },
    },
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
  const view = (
    state: SessionArtifactBrowserProps["session"] & { modal?: "preferences" } = session,
    fileBrowserOpen = filesOpen,
  ) => (
    <div data-session-panel-shell="">
      <SessionPlatformProvider platform={webSessionPlatform}>
        <SessionActivitiesProvider session={state}>
          <SessionPanelToolbarEnd>
            <SessionActivityButton
              Button={webSessionPlatform.components.Button}
              sessionId={state.selected}
              locale={state.locale}
            />
          </SessionPanelToolbarEnd>
          <ArtifactWorkspace
            key={remountWorkspace ? state.selected : undefined}
            browser={
              <SessionActivitySidebar
                key={state.selected}
                session={state}
                open={fileBrowserOpen}
                onOpenChange={onFileChange}
              />
            }
          >
            Conversation
          </ArtifactWorkspace>
        </SessionActivitiesProvider>
      </SessionPlatformProvider>
    </div>
  );
  const { container, rerender } = render(view());
  const shell = container.querySelector<HTMLElement>("[data-session-panel-shell]")!;
  const open = (title: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Session activities" }));
    fireEvent.click(screen.getByRole("button", { name: "View history · " + title }));
  };
  const back = () => fireEvent.click(screen.getByRole("button", { name: "Back" }));
  return {
    slides,
    onFileChange,
    open,
    async openOutput() {
      fireEvent.click(screen.getByRole("button", { name: "Session activities" }));
      fireEvent.click(await screen.findByRole("button", { name: artifact.name }));
    },
    openFileBrowser: () => rerender(view(session, true)),
    closeFileBrowser: () => rerender(view(session, false)),
    switchWithFiles(id: string) {
      rerender(
        view(
          {
            ...session,
            selected: id,
            current: { ...session.current!, id },
            live: { ...session.live!, sessionId: id },
          },
          true,
        ),
      );
    },
    settings: (shown: boolean) =>
      rerender(view({ ...session, modal: shown ? "preferences" : undefined })),
    request,
    back,
    resize,
    column: () => container.querySelector<HTMLElement>("#conversation-files"),
    toolbarWidth: () => shell.style.getPropertyValue("--right-panel-width"),
    leave: (reason: "revoke access" | "revoke files" | "switch session") =>
      rerender(
        view({
          ...session,
          selected: reason === "switch session" ? "next" : session.selected,
          access:
            reason === "revoke access"
              ? null
              : reason === "revoke files"
                ? { ...session.access!, device: { ...session.access!.device!, files: false } }
                : session.access,
        }),
      ),
  };
}

it.each([780, 999])(
  "closes a temporary float when files become a modal sheet at %ipx without saving it",
  async (width) => {
    localStorage.setItem(dockPreference, "false");
    const dock = renderActivityDock({ files: true, filesOpen: true, reduced: true });
    dock.resize.conversation(639);
    const toggle = screen.getByRole("button", { name: "Session activities" });
    fireEvent.click(toggle);
    expect(screen.getByRole("dialog", { name: "Session activities" })).toBeVisible();

    await act(async () => {
      dock.slides.setWide(false);
      dock.resize.conversation(width);
    });
    const sheet = document.querySelector<HTMLElement>(
      '[data-slot="sheet-content"][aria-modal="true"]',
    )!;
    expect(sheet.contains(document.activeElement)).toBe(true);
    expect(localStorage.getItem(dockPreference)).toBe("false");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const firstEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(document.activeElement!, firstEscape);
    expect(dock.onFileChange).toHaveBeenCalledWith(false);
    expect(toggle).not.toHaveFocus();
    expect(localStorage.getItem(dockPreference)).toBe("false");
  },
);

it.each(["HTML", "web page"] as const)(
  "dismisses only a floating activity list on entering the %s preview",
  async (kind) => {
    const artifact = {
      ...report,
      name: "report.html",
      mime: "text/html",
      previewKind: "html",
    } as const;
    const dock = renderActivityDock({
      reduced: true,
      files: true,
      webPreview: kind === "web page",
      artifact,
      readTicket: async () => ({
        url: "https://preview.example.test/report",
        expiresAt: Date.now() + 600_000,
        revision: artifact.revision,
        kind: "html",
      }),
    });
    dock.resize.conversation(799);
    if (kind === "HTML") await dock.openOutput();
    else {
      dock.openFileBrowser();
      fireEvent.click(screen.getByRole("tab", { name: "Web preview" }));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "http://localhost:8080/" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Open$/ }));
    }
    const preview = await waitFor(() => {
      const iframe = document.querySelector<HTMLIFrameElement>(
        kind === "HTML"
          ? 'iframe[title="report.html"]'
          : 'iframe[src="https://preview.example.test/live"]',
      );
      expect(iframe).toBeInTheDocument();
      return iframe!;
    });
    const toggle = screen.getByRole("button", { name: "Session activities" });
    fireEvent.click(toggle);
    const floating = screen.getByRole("dialog", { name: "Session activities" });
    vi.useFakeTimers();
    try {
      const blur = async () => {
        await act(async () => {
          fireEvent.blur(window);
          await vi.advanceTimersByTimeAsync(0);
        });
      };
      await blur();
      fireEvent.click(screen.getByRole("heading", { name: "Session activities" }));
      expect(floating).toBeVisible();
      act(() => preview.focus());
      expect(preview).toHaveFocus();
      await blur();
      expect(floating).not.toBeInTheDocument();
      expect(preview).toHaveFocus();
      dock.resize.conversation(860);
      const docked = screen.getByRole("complementary", { name: "Session activities" });
      await blur();
      expect(docked).toBeVisible();
      expect(preview).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([815, 816, 817])(
  "reopens a resized file column with %ipx using settled activity hysteresis",
  async (net) => {
    const available = 1304;
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      return this.hasAttribute("data-group")
        ? available + 1
        : this.hasAttribute("data-separator")
          ? 1
          : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.id === "conversation-files") return 460;
        return this.id === "conversation" ? available - 460 : 1;
      },
    );
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.hasAttribute("data-separator")) return available - 460;
        return this.id === "conversation-files" ? available - 459 : 0;
      },
    );
    const dock = renderActivityDock({ files: true });
    const toggle = screen.getByRole("button", { name: "Session activities" });
    const settle = () => act(async () => dock.slides.at(-1)?.complete());
    dock.resize.conversation(available);
    dock.openFileBrowser();
    await settle();
    dock.resize.conversation(available - 460);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    const grip = mockDockGrip(dock.column()!, 460, available);
    grip.down();
    expect(grip.move(available - 460 - net)).toBeCloseTo(available - net, 1);
    grip.up();
    dock.resize.conversation(net);
    expect(toggle).toHaveAttribute("aria-expanded", String(net >= 816));

    dock.closeFileBrowser();
    await settle();
    dock.resize.conversation(available);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    dock.openFileBrowser();
    const frames = dock.slides.at(-1)?.frames.maxWidth;
    expect(Array.isArray(frames) ? parseFloat(String(frames.at(-1))) : NaN).toBeCloseTo(
      available - net,
      1,
    );
    expect.soft(toggle).toHaveAttribute("aria-expanded", String(net >= 816));
    await settle();
    dock.resize.conversation(net);
    expect(toggle).toHaveAttribute("aria-expanded", String(net >= 816));
    expect(localStorage.getItem(dockPreference)).toBeNull();
  },
);

it.each(
  [false, true].flatMap((reduced) => [815, 816, 830, 839, 840].map((room) => ({ reduced, room }))),
)(
  "uses the settled file width on Reader remount ($room, reduced motion $reduced)",
  async ({ room, reduced }) => {
    let net = 799;
    let complete = net + 460;
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      if (this.id === "conversation") return net;
      return this.hasAttribute("data-group") ? complete : 0;
    });
    const dock = renderActivityDock({
      reduced,
      files: true,
      filesOpen: true,
      remountWorkspace: true,
    });
    await act(async () => dock.slides.at(-1)?.complete());
    dock.resize.conversation(799);
    const toggle = screen.getByRole("button", { name: "Session activities" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    complete = room + 460;
    net = reduced ? room : complete;
    dock.switchWithFiles("next");
    dock.resize.conversation(net);
    const nextToggle = screen.getByRole("button", { name: "Session activities" });
    expect(nextToggle).toHaveAttribute("aria-expanded", String(room >= 840));
    await act(async () => dock.slides.at(-1)?.complete());
    dock.resize.conversation(room);
    expect(nextToggle).toHaveAttribute("aria-expanded", String(room >= 840));
    expect(localStorage.getItem(dockPreference)).toBeNull();
  },
);

it.each([false, true])(
  "returns from and reopens the same record without file access (reduced motion %s)",
  (reduced) => {
    const { slides, open, back, column, resize, toolbarWidth } = renderActivityDock({ reduced });
    for (let visit = 0; visit < 2; visit++) {
      const index = visit * 2;
      open("Activity history");
      expect(screen.getByRole("heading", { name: "Activity history" })).toBeVisible();
      expect(slides).toHaveLength(reduced ? 0 : index + 1);
      if (!reduced) {
        expect(slides[index].element).toBe(column());
        expect(slides[index].frames.maxWidth).toEqual(["0px", "460px"]);
        act(() => slides[index].onfinish?.());
        resize(460);
      }

      open("Other record");
      expect(screen.getByRole("heading", { name: "Other record" })).toBeVisible();
      expect(slides).toHaveLength(reduced ? 0 : index + 1);

      back();
      if (!reduced) {
        const exit = slides[index + 1];
        expect(exit?.frames.maxWidth).toEqual(["460px", "0px"]);
        expect(exit.element).toBe(column());
        expect(exit.timing).toEqual(slides[index].timing);
        expect(toolbarWidth()).toBe("460px");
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
    const { slides, open, back, column, leave, resize, toolbarWidth } = renderActivityDock();
    open("Activity history");
    act(() => slides[0].onfinish?.());
    back();
    expect(slides).toHaveLength(2);
    column()!.style.maxWidth = "120px";
    open("Activity history");
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    expect(slides[1].cancel).toHaveBeenCalled();
    expect(slides[1].onfinish).toBeNull();
    expect(slides[2].frames.maxWidth).toEqual(["120px", "460px"]);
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

it.each([false, true])(
  "returns from a loaded activity output without opening the file browser (reduced motion %s)",
  async (reduced) => {
    const dock = renderActivityDock({ reduced, files: true });
    await dock.openOutput();
    expect(await screen.findByText("Loaded output body")).toBeVisible();
    if (!reduced) {
      act(() => dock.slides[0].onfinish?.());
      dock.resize(460);
    }

    dock.back();
    if (!reduced) {
      expect(dock.slides).toHaveLength(2);
      const exit = dock.slides[1];
      expect(exit.element).toBe(dock.column());
      expect(exit.frames.maxWidth).toEqual(["460px", "0px"]);
      expect(dock.toolbarWidth()).toBe("460px");
      dock.resize(120);
      expect(dock.toolbarWidth()).toBe("120px");
      expect(screen.getByText("Loaded output body")).toBeVisible();
      expect(screen.queryByRole("tab")).toBeNull();
      act(() => exit.onfinish?.());
    } else {
      expect(dock.slides).toHaveLength(0);
    }
    expect(dock.column()).toBeNull();
    expect(dock.toolbarWidth()).toBe("");
    expect(screen.queryByText("Loaded output body")).toBeNull();
    expect(dock.request.mock.calls.filter(([path]) => path.startsWith("files/text?"))).toHaveLength(
      1,
    );
    expect(dock.request.mock.calls.some(([path]) => path === "files/workspaces")).toBe(false);
  },
);

it("keeps the loading frame on Back, drops a late output response and resumes from the current width", async () => {
  const started = deferred<AbortSignal>();
  const pending = deferred<{ text: string }>();
  const readText = vi.fn(async (signal: AbortSignal) => {
    started.resolve(signal);
    return pending.promise;
  });
  const dock = renderActivityDock({ files: true, readText });
  await dock.openOutput();
  const signal = await started.promise;
  act(() => dock.slides[0].onfinish?.());

  dock.back();
  expect(dock.slides).toHaveLength(2);
  expect(signal.aborted).toBe(true);
  dock.column()!.style.maxWidth = "120px";
  dock.resize(120);
  await act(async () => pending.resolve({ text: "Late output body" }));
  expect(screen.queryByText("Late output body")).toBeNull();
  expect(screen.getByText(report.name, { selector: "h3" })).toBeVisible();
  expect(readText).toHaveBeenCalledTimes(1);

  readText.mockResolvedValueOnce({ text: "Reopened output body" });
  await dock.openOutput();
  expect(dock.slides[1].cancel).toHaveBeenCalled();
  expect(dock.slides[1].onfinish).toBeNull();
  expect(dock.slides[2].frames.maxWidth).toEqual(["120px", "460px"]);
  expect(await screen.findByText("Reopened output body")).toBeVisible();
  expect(readText).toHaveBeenCalledTimes(2);
  dock.column()!.style.removeProperty("max-width");
  act(() => dock.slides[2].onfinish?.());

  dock.back();
  dock.leave("revoke files");
  expect(dock.column()).toBeNull();
  expect(dock.toolbarWidth()).toBe("");
  expect(dock.slides[3].cancel).toHaveBeenCalled();
  expect(screen.queryByText("Reopened output body")).toBeNull();
});

it("releases an activity HTML document immediately while the column slides out", async () => {
  const artifact = {
    ...report,
    name: "report.html",
    mime: "text/html",
    previewKind: "html",
  } as const;
  const started = deferred<void>();
  const ticket = deferred<ArtifactTicket>();
  const dock = renderActivityDock({
    files: true,
    artifact,
    readTicket: () => {
      started.resolve();
      return ticket.promise;
    },
  });
  await dock.openOutput();
  await started.promise;
  await act(async () =>
    ticket.resolve({
      url: "https://preview.example.test/report",
      expiresAt: Date.now() + 600_000,
      revision: artifact.revision,
      kind: "html",
    }),
  );
  expect(dock.column()!.querySelector("iframe")).toBeVisible();
  act(() => dock.slides[0].onfinish?.());

  dock.back();
  expect(dock.slides[1].frames.maxWidth).toEqual(["460px", "0px"]);
  expect(dock.column()!.querySelector("iframe")).toBeNull();
  expect(screen.getByText(artifact.name, { selector: "h3" })).toBeVisible();
  expect(dock.request.mock.calls.filter(([path]) => path === "artifact-tickets")).toHaveLength(1);
  act(() => dock.slides[1].onfinish?.());
  expect(dock.column()).toBeNull();
});

it.each([
  ["record without files", false, "subagent/events?"],
  ["text output", true, "files/text?"],
] as const)(
  "keeps a returned %s closed after settings interrupt the exit",
  async (_, files, path) => {
    const dock = renderActivityDock({ files });
    if (files) await dock.openOutput();
    else dock.open("Activity history");
    const reads = () => dock.request.mock.calls.filter(([route]) => route.startsWith(path));
    expect(reads()).toHaveLength(1);
    act(() => dock.slides[0].onfinish?.());
    dock.resize(460);

    dock.back();
    const exit = dock.slides[1];
    expect(exit.frames.maxWidth).toEqual(["460px", "0px"]);
    dock.settings(true);
    expect(dock.column()).toBeNull();
    expect(exit.cancel).toHaveBeenCalledOnce();
    expect(exit.onfinish).toBeNull();
    dock.settings(false);
    expect(dock.column()).toBeNull();
    expect(dock.toolbarWidth()).toBe("");
    expect(reads()).toHaveLength(1);
  },
);

it("keeps the same read alive when the active record is picked again", async () => {
  const pending = deferred<unknown>();
  const readHistory = vi.fn(() => pending.promise);
  const dock = renderActivityDock({ readHistory });
  dock.open("Activity history");
  act(() => dock.slides[0].onfinish?.());
  dock.open("Activity history");
  expect(readHistory).toHaveBeenCalledOnce();
  const signal = dock.request.mock.calls.find(([path]) => path.startsWith("subagent/events?"))![2];
  expect(signal?.aborted).toBe(false);
});

it("restores an active record after settings temporarily hide it", () => {
  const dock = renderActivityDock();
  dock.open("Activity history");
  act(() => dock.slides[0].onfinish?.());
  dock.settings(true);
  expect(dock.column()).toBeNull();
  dock.settings(false);
  expect(screen.getByRole("heading", { name: "Activity history" })).toBeVisible();
  expect(
    dock.request.mock.calls.filter(([route]) => route.startsWith("subagent/events?")),
  ).toHaveLength(2);
});

it("takes a retiring history off the input path and aborts its pending read", async () => {
  const started = deferred<AbortSignal>();
  const pending = deferred<unknown>();
  const dock = renderActivityDock({
    readHistory: (_path, signal) => {
      started.resolve(signal);
      return pending.promise;
    },
  });
  dock.open("Activity history");
  const signal = await started.promise;
  act(() => dock.slides[0].onfinish?.());
  dock.back();
  expect(dock.column()!.querySelector('[data-slot="sheet-content"]')).toHaveAttribute("inert");
  expect(dock.column()!.previousElementSibling).toHaveAttribute("aria-disabled", "true");
  expect(signal.aborted).toBe(true);
  await act(async () =>
    pending.resolve({
      version: 1,
      sessionId: "same",
      subagentId: "child-0",
      epoch: "history-epoch",
      events: [{ id: "late", kind: "agent-message", content: "Late retired history" }],
    }),
  );
  expect(screen.queryByText("Late retired history")).toBeNull();
});

it("only mounts HTML for the current opening when the same output is selected during exit", async () => {
  const artifact = {
    ...report,
    name: "report.html",
    mime: "text/html",
    previewKind: "html",
  } as const;
  const first = deferred<ArtifactTicket>();
  const second = deferred<ArtifactTicket>();
  const freshTicket = (version: string): ArtifactTicket => ({
    url: `https://preview.example.test/${version}`,
    expiresAt: Date.now() + 600_000,
    revision: artifact.revision,
    kind: "html",
  });
  const readTicket = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const dock = renderActivityDock({ files: true, artifact, readTicket });
  const mounted: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        const frames = node instanceof HTMLIFrameElement ? [node] : node.querySelectorAll("iframe");
        for (const frame of frames) mounted.push(frame.src);
      }
    }
  });
  observer.observe(document.body, { subtree: true, childList: true });
  try {
    await dock.openOutput();
    await act(async () => first.resolve(freshTicket("first")));
    expect(dock.column()!.querySelector("iframe")).toHaveAttribute("src", freshTicket("first").url);
    act(() => dock.slides[0].onfinish?.());
    dock.back();
    expect(dock.column()!.querySelector("iframe")).toBeNull();

    const exit = dock.slides[1];
    const finish = exit.onfinish;
    dock.column()!.style.maxWidth = "120px";
    await dock.openOutput();
    expect(readTicket).toHaveBeenCalledTimes(2);
    expect(exit.cancel).toHaveBeenCalledOnce();
    expect(dock.slides[2].frames.maxWidth).toEqual(["120px", "460px"]);
    expect(exit.onfinish).toBeNull();
    act(() => finish?.());
    expect(mounted).toEqual([freshTicket("first").url]);
    expect(dock.column()!.querySelector("iframe")).toBeNull();

    await act(async () => second.resolve(freshTicket("second")));
    expect(dock.column()!.querySelector("iframe")).toHaveAttribute(
      "src",
      freshTicket("second").url,
    );
    expect(mounted).toEqual([freshTicket("first").url, freshTicket("second").url]);
  } finally {
    observer.disconnect();
  }
});

it("returns to the same underlying file tab without animating the column", async () => {
  const dock = renderActivityDock({ files: true, filesOpen: true });
  const tab = await screen.findByRole("tab", { name: "Project files" });
  fireEvent.click(tab);
  expect(tab).toHaveAttribute("aria-selected", "true");
  act(() => dock.slides[0].onfinish?.());
  const column = dock.column();
  dock.resize(460);

  await dock.openOutput();
  expect(await screen.findByText("Loaded output body")).toBeVisible();
  dock.back();

  expect(dock.column()).toBe(column);
  expect(dock.toolbarWidth()).toBe("460px");
  expect(dock.slides).toHaveLength(1);
  expect(screen.getByRole("tab", { name: "Project files", selected: true })).toBe(tab);
  expect(screen.queryByText("Loaded output body")).toBeNull();
});

it("reverses an activity exit when opening the file browser during it", async () => {
  const dock = renderActivityDock({ files: true });
  await dock.openOutput();
  expect(await screen.findByText("Loaded output body")).toBeVisible();
  act(() => dock.slides[0].onfinish?.());
  dock.back();

  const column = dock.column()!;
  column.style.maxWidth = "120px";
  dock.openFileBrowser();
  expect(dock.column()).toBe(column);
  expect(dock.slides[1].cancel).toHaveBeenCalled();
  expect(dock.slides[2].frames.maxWidth).toEqual(["120px", "460px"]);
  expect(await screen.findByRole("tab", { name: "Project files" })).toBeVisible();
  expect(screen.queryByText("Loaded output body")).toBeNull();
});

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
    expect(slides[2].frames.maxWidth).toEqual(["188.5px", "460px"]);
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

it("takes over an entrance above the minimum only when a claimed grip moves", async () => {
  const { motion, down, move, up } = renderEarlyGrip(335);
  fireEvent.pointerDown(screen.getByText("Loading"), { button: 0 });
  expect(motion.playState).toBe("running");

  down();
  await act(async () => {});
  expect(motion.playState).toBe("paused");
  expect(move(0)).toBeCloseTo(460);
  expect(motion.cancel).not.toHaveBeenCalled();
  expect(move(80)).toBeCloseTo(415);
  expect(motion.cancel).toHaveBeenCalledOnce();
  up();
});

function mockDockSplitMetrics() {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-group")) return 1001;
    return this.hasAttribute("data-separator") ? 1 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.id === "conversation-files") return 460;
      if (this.id === "conversation") return 540;
      return 1;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-separator")) return 540;
      return this.id === "conversation-files" ? 541 : 0;
    },
  );
}

function mockDockGrip(dock: HTMLElement, width: number, available = 1000) {
  const handle = dock.previousElementSibling!;
  vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(
    new DOMRect(available + 1 - width, 0, width, 600),
  );
  const x = available - width;
  vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(new DOMRect(x, 0, 1, 600));
  const pointer = { pointerId: 1, button: 0, buttons: 1, clientX: x, clientY: 10 };
  const move = (delta: number) => {
    fireEvent.pointerMove(handle, { ...pointer, clientX: x - delta });
    return (Number(dock.style.flexGrow) * available) / 100;
  };
  return {
    dock,
    handle,
    down: () => fireEvent.pointerDown(handle, pointer),
    up: () => fireEvent.pointerUp(handle, { ...pointer, buttons: 0 }),
    move,
  };
}

function renderEarlyGrip(width: number) {
  const { update, column, slides } = renderDock();
  mockDockSplitMetrics();
  update(true);
  return { ...mockDockGrip(column()!, width), update, motion: slides[0] };
}

it("continues the entrance after a press without dragging and accepts a new grab", async () => {
  const { motion, down, up, move } = renderEarlyGrip(264);
  down();
  await act(async () => {});
  expect(motion.playState).toBe("paused");
  up();
  expect(motion.playState).toBe("running");
  down();
  expect(move(100)).toBeCloseTo(364);
  up();
});

it("holds the exact entrance frame while the pointer is down", async () => {
  const { motion, down, up, move } = renderEarlyGrip(363);
  const pressedTime = motion.currentTime;
  down();
  await act(async () => {});
  expect(motion.playState).toBe("paused");
  motion.settlePause();
  expect(motion.currentTime).toBe(pressedTime);
  expect(move(8)).toBeCloseTo(371);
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

it.each([
  { phase: "entrance", movement: 100 },
  { phase: "settled", movement: 100 },
  { phase: "settled", movement: 0 },
])(
  "terminates a $phase grip on close after $movement px of movement",
  async ({ phase, movement }) => {
    const { dock, handle, motion, update, down, up, move } = renderEarlyGrip(
      phase === "entrance" ? 264 : 460,
    );
    if (phase === "settled") act(() => motion.onfinish?.());
    down();
    if (movement) {
      const start = phase === "entrance" ? 264 : 460;
      expect(move(movement)).toBeCloseTo(start + movement);
    }
    expect(handle).toHaveAttribute("data-separator", "active");
    const activeWidth = Number(dock.style.flexGrow) * 10;
    await act(async () => {});
    update(false);
    expect(handle).toHaveAttribute("aria-disabled", "true");
    expect(move(230)).toBeCloseTo(activeWidth);
    update(true);
    expect(move(290)).toBeCloseTo(activeWidth);
    up();
    expect(move(320)).toBeCloseTo(activeWidth);
    expect(handle).not.toHaveAttribute("data-separator", "active");
    down();
    expect(move(110)).not.toBeCloseTo(activeWidth);
    up();
  },
);

it("ends a record grip when returning in place to an already open file tab", async () => {
  mockDockSplitMetrics();
  const activity = renderActivityDock({ files: true, filesOpen: true });
  const files = await screen.findByRole("tab", { name: "Project files" });
  fireEvent.click(files);
  act(() => activity.slides[0].onfinish?.());
  const column = activity.column()!;
  activity.open("Activity history");
  const { handle, down, move, up } = mockDockGrip(column, 460);
  down();
  expect(move(100)).toBeCloseTo(560);
  expect(handle).toHaveAttribute("data-separator", "active");

  activity.back();
  expect(screen.getByRole("tab", { name: "Project files", selected: true })).toBe(files);
  expect(activity.column()).toBe(column);
  expect(activity.slides).toHaveLength(1);
  expect(move(220)).toBeCloseTo(560);
  expect(handle).not.toHaveAttribute("data-separator", "active");
  up();
  down();
  expect(move(50)).toBeCloseTo(1000 - 420);
  up();
});

function prepareRememberedDock(reduced = false) {
  let available = 1447;
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-group")) return available + 1;
    return this.hasAttribute("data-separator") ? 1 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.id === "conversation") return available - 460;
      if (this.id === "conversation-files") return 460;
      return 1;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.id === "conversation-files") return available - 459;
      if (this.hasAttribute("data-separator")) return available - 460;
      return 0;
    },
  );
  const dock = renderDock({ reduced });
  const finish = () => act(() => dock.slides.at(-1)?.onfinish?.());
  const layoutWidth = () => (Number(dock.column()!.style.flexGrow) * available) / 100;
  const grip = () => {
    const panel = dock.column()!;
    const handle = panel.previousElementSibling!;
    const x = available - layoutWidth();
    vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(new DOMRect(x, 0, 1, 600));
    vi.spyOn(panel, "getBoundingClientRect").mockImplementation(() => {
      const width = layoutWidth();
      return new DOMRect(available + 1 - width, 0, width, 600);
    });
    const press = { pointerId: 1, button: 0, buttons: 1, clientX: x, clientY: 10 };
    return {
      handle,
      down: () => fireEvent.pointerDown(handle, press),
      move: (delta: number, y = 0) =>
        fireEvent.pointerMove(handle, { ...press, clientX: x - delta, clientY: 10 + y }),
      up: (delta = 0, y = 0) =>
        fireEvent.pointerUp(handle, { ...press, clientX: x - delta, clientY: 10 + y, buttons: 0 }),
    };
  };
  const close = () => {
    dock.update(false);
    finish();
    expect(dock.column()).toBeNull();
  };
  const open = () => {
    dock.update(true);
    finish();
  };
  open();
  const first = grip();
  first.down();
  first.move(280);
  first.up(280);
  expect(layoutWidth()).toBeCloseTo(740, 1);

  return { ...dock, open, close, grip, layoutWidth, resize: (room: number) => (available = room) };
}

it.each([264, 295, 335])(
  "keeps the width preference after an entrance drag returns to its origin at %ipx",
  (px) => {
    const dock = prepareRememberedDock();
    dock.close();
    dock.update(true);
    const grip = mockDockGrip(dock.column()!, px);
    grip.down();
    expect(grip.handle).toHaveAttribute("data-separator", "active");
    grip.move(150);
    expect(dock.layoutWidth()).toBeCloseTo(px + 150, 1);
    grip.move(0);
    grip.up();
    expect(dock.layoutWidth()).toBeCloseTo(Math.max(320, px), 1);
    dock.close();
    dock.open();
    expect(dock.layoutWidth()).toBeCloseTo(740, 1);
  },
);

it.each(["click", "vertical move", "close while held", "reduced motion click"] as const)(
  "does not overwrite the 740px preference with a clamped allocation after %s",
  (action) => {
    const dock = prepareRememberedDock(action === "reduced motion click");
    dock.close();
    dock.resize(999);
    dock.open();
    expect(dock.layoutWidth()).toBeCloseTo(579, 1);

    const grip = dock.grip();
    grip.down();
    expect(grip.handle).toHaveAttribute("data-separator", "active");
    if (action === "vertical move") {
      grip.move(0, 47);
      grip.up(0, 47);
    } else if (action !== "close while held") {
      grip.up();
    }
    dock.close();
    if (action === "close while held") grip.up();
    dock.resize(1447);
    dock.open();
    expect(dock.layoutWidth()).toBeCloseTo(740, 1);
  },
);

it("keeps only the last valid drag width across a breakpoint change", () => {
  const dock = prepareRememberedDock();
  const grip = dock.grip();
  grip.down();
  grip.move(-150);
  expect(dock.layoutWidth()).toBeCloseTo(590, 1);

  dock.resize(820);
  dock.slides.setWide(false);
  grip.move(-240);
  dock.resize(1447);
  dock.slides.setWide(true);
  grip.up(-240);
  dock.close();
  dock.open();
  expect(dock.layoutWidth()).toBeCloseTo(590, 1);
});

it("remembers an actual keyboard adjustment in the clamped dock", () => {
  const dock = prepareRememberedDock();
  dock.close();
  dock.resize(999);
  dock.open();

  fireEvent.keyDown(dock.grip().handle, { key: "ArrowRight" });
  expect(dock.layoutWidth()).toBeCloseTo(529.05, 1);
  dock.close();
  dock.resize(1447);
  dock.open();
  expect(dock.layoutWidth()).toBeCloseTo(529.05, 1);
});

it("cancels a grip acquired outside the fine-pointer hit band when the dock closes", async () => {
  mockDockSplitMetrics();
  const dock = renderDock({ platform: expandedGripPlatform });
  dock.update(true);
  act(() => dock.slides[0].onfinish?.());
  const column = dock.column()!;
  const handle = column.previousElementSibling!;
  vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(new DOMRect(640, 0, 1, 600));
  const press = {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    buttons: 1,
    clientX: 648,
    clientY: 50,
  };
  fireEvent.pointerDown(column, press);
  expect(handle).toHaveAttribute("data-separator", "active");
  await act(async () => {});

  dock.update(false);
  expect(handle).toHaveAttribute("aria-disabled", "true");
  fireEvent.pointerMove(column, { ...press, clientX: 808 });
  expect(Number(column.style.flexGrow) * 10).toBeCloseTo(460);
  dock.update(true);
  fireEvent.pointerMove(column, { ...press, clientX: 748 });
  expect(Number(column.style.flexGrow) * 10).toBeCloseTo(460);
  fireEvent.pointerUp(column, { ...press, clientX: 748, buttons: 0 });
});

it("keeps the last drag width after available space changes in a still-docked layout", () => {
  const dock = prepareRememberedDock();
  const grip = dock.grip();
  grip.down();
  grip.move(-150);
  expect(dock.layoutWidth()).toBeCloseTo(590, 1);
  dock.resize(1220);
  fireEvent.resize(window);
  dock.resize(1447);
  fireEvent.resize(window);
  grip.move(-245);
  grip.up(-245);

  dock.close();
  dock.open();
  expect(dock.layoutWidth()).toBeCloseTo(590, 1);
});

it("retires an older grip when keyboard resizing takes over", () => {
  const dock = prepareRememberedDock();
  const grip = dock.grip();
  grip.down();
  grip.move(-150);
  const before = dock.layoutWidth();
  expect(before).toBeCloseTo(590, 1);
  fireEvent.keyDown(grip.handle, { key: "ArrowRight" });
  const keyboardWidth = dock.layoutWidth();
  expect(keyboardWidth).toBeLessThan(before);
  grip.move(-260);
  grip.up(-260);
  expect(dock.layoutWidth()).toBeCloseTo(keyboardWidth, 1);
  dock.close();
  dock.open();
  expect(dock.layoutWidth()).toBeCloseTo(keyboardWidth, 1);
});
