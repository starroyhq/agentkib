// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { desktopApi } from "@/core/desktop";
import { initializeI18n } from "@/core/i18n";
import * as motionTokens from "@/core/motion-tokens";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { SessionDirectory } from "./SessionDirectory";
import { useSessionHub } from "./SessionHubContext";
import { filterSessions } from "./session-catalog";
import { useSessionViewStore } from "./session-view-store";
import {
  normalizeSavedWorkerDrawerHeight,
  resolveWorkerDrawerResizeCommit,
  workerDrawerHeightUpperBound,
} from "./worker-drawer-height";
import { workerDrawerCopy } from "./worker-drawer-copy";

const SPEC_PANEL_DURATION_MS = 260;
const SPEC_FOLD_DURATION_MS = 180;
const SPEC_STANDARD_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

vi.mock("@/features/home/home-query", async (original) => ({
  ...(await original<typeof import("@/features/home/home-query")>()),
  useHomeInstallations: () => ({ data: [{ agent: "antigravity", installed: true }] }),
}));
vi.mock("./SessionHubContext", () => ({ useSessionHub: vi.fn() }));
const { client, openStoragePath } = vi.hoisted(() => ({
  client: {
    sessionCapabilities: vi.fn(),
    codexResumeCommand: vi.fn(),
    access: vi.fn(),
    live: vi.fn(),
    sessionAction: vi.fn(),
  },
  openStoragePath: vi.fn(),
}));
vi.mock("@/core/conversation-bridge", async (original) => ({
  ...(await original<typeof import("@/core/conversation-bridge")>()),
  createDesktopConversationClient: () => client,
}));
vi.mock("@/features/agents/AgentIcon", () => ({
  AgentIcon: ({ agent }: { agent: string }) => <span aria-hidden="true">{agent} icon</span>,
}));
vi.mock("@/features/agents/agent-provider-policy", () => ({
  useDisabledLocalSessionProviders: vi.fn(() => new Set<string>()),
}));
vi.mock("./new-session/desktop-new-session-access", () => ({
  useDesktopNewSessionAccess: vi.fn(() => ({
    client: {},
    access: { disabledSessionProviders: {} },
  })),
}));
vi.mock("@/core/desktop", () => ({
  desktopApi: vi.fn(),
}));

const workspaces: WorkspaceSummary[] = [
  { id: "ws-a", name: "AgentKib", path: "/projects/agentkib" } as WorkspaceSummary,
];

function makeSession(
  overrides: Partial<ConversationSessionSummary> & { id: string },
): ConversationSessionSummary {
  return {
    workspace_id: "ws-a",
    agent: "claude-code",
    title: overrides.id,
    availability: "readable",
    archived: false,
    sidechain: false,
    ...overrides,
  };
}

interface MockAnimation {
  element: HTMLElement;
  keyframes: PropertyIndexedKeyframes | Keyframe[];
  options: KeyframeAnimationOptions;
  playState: AnimationPlayState;
  currentTime: number;
  onfinish: ((ev: AnimationPlaybackEvent) => void) | null;
  cancelled: boolean;
  cancel: ReturnType<typeof vi.fn>;
  finish: () => void;
  effect: {
    setKeyframes: ReturnType<typeof vi.fn>;
  };
}

let hub: ReturnType<typeof useSessionHub>;
let claudeRequest: ReturnType<typeof vi.fn>;
let animations: MockAnimation[];
let reducedMotion = false;
let reducedMotionListeners: Set<(event: MediaQueryListEvent) => void>;
let originalAnimate: typeof HTMLElement.prototype.animate | undefined;
let originalMatchMediaDescriptor: PropertyDescriptor | undefined;

function setReducedMotion(next: boolean) {
  reducedMotion = next;
  const event = {
    matches: next,
    media: "(prefers-reduced-motion: reduce)",
  } as MediaQueryListEvent;
  for (const listener of [...reducedMotionListeners]) {
    listener(event);
  }
}

function latestAnimation(): MockAnimation {
  const item = animations.at(-1);
  if (!item) throw new Error("Expected at least one WAAPI animation");
  return item;
}

function latestHeightAnimation(): MockAnimation {
  for (let i = animations.length - 1; i >= 0; i -= 1) {
    const frames = animations[i]!.keyframes as { height?: string[] };
    if (Array.isArray(frames.height)) return animations[i]!;
  }
  throw new Error("Expected at least one WAAPI height animation");
}

function latestOpacityAnimation(): MockAnimation | undefined {
  for (let i = animations.length - 1; i >= 0; i -= 1) {
    const frames = animations[i]!.keyframes as { opacity?: Array<number | string> };
    if (Array.isArray(frames.opacity)) return animations[i]!;
  }
  return undefined;
}

function heightFramesOf(animation: MockAnimation): string[] {
  const frames = animation.keyframes as { height?: string[] };
  return frames.height ?? [];
}

function opacityFramesOf(animation: MockAnimation): number[] {
  const frames = animation.keyframes as { opacity?: Array<number | string> };
  return (frames.opacity ?? []).map(Number);
}

function mockDrawerHeight(drawer: HTMLElement | null, height: number) {
  if (!drawer) throw new Error("Expected drawer element");
  vi.spyOn(drawer, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 274,
    bottom: height,
    width: 274,
    height,
    toJSON: () => ({}),
  } as DOMRect);
}

function renderDirectory() {
  return render(
    <AppDialogProvider>
      <SessionDirectory />
    </AppDialogProvider>,
  );
}

describe("SidebarWorkerDrawer motion & exit isolation", () => {
  beforeEach(() => {
    initializeI18n("zh-CN");
    vi.clearAllMocks();
    localStorage.clear();
    animations = [];
    reducedMotion = false;
    reducedMotionListeners = new Set();

    originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = vi.fn(function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      const normalizedOptions =
        typeof options === "number" ? { duration: options } : (options ?? {});
      const record: MockAnimation = {
        element: this,
        keyframes: (keyframes ?? {}) as PropertyIndexedKeyframes,
        options: normalizedOptions,
        playState: "running",
        currentTime: 0,
        onfinish: null,
        cancelled: false,
        cancel: vi.fn(() => {
          record.cancelled = true;
          record.playState = "idle";
        }),
        finish: () => {
          record.playState = "finished";
          record.onfinish?.({} as AnimationPlaybackEvent);
        },
        effect: {
          setKeyframes: vi.fn((next: PropertyIndexedKeyframes) => {
            record.keyframes = next;
          }),
        },
      };
      animations.push(record);
      return record as unknown as Animation;
    }) as unknown as typeof HTMLElement.prototype.animate;

    originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        get matches() {
          return query === "(prefers-reduced-motion: reduce)" ? reducedMotion : false;
        },
        media: query,
        onchange: null,
        addListener: vi.fn((listener: (event: MediaQueryListEvent) => void) => {
          if (query === "(prefers-reduced-motion: reduce)") reducedMotionListeners.add(listener);
        }),
        removeListener: vi.fn((listener: (event: MediaQueryListEvent) => void) => {
          reducedMotionListeners.delete(listener);
        }),
        addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
          if (type === "change" && query === "(prefers-reduced-motion: reduce)") {
            reducedMotionListeners.add(listener as (event: MediaQueryListEvent) => void);
          }
        }),
        removeEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
          if (type === "change") {
            reducedMotionListeners.delete(listener as (event: MediaQueryListEvent) => void);
          }
        }),
        dispatchEvent: vi.fn(),
      })),
    });

    client.sessionCapabilities.mockResolvedValue({
      sessionId: "s",
      features: { rename: { available: true }, fork: { available: true } },
    });
    client.access.mockResolvedValue({
      status: "approved",
      bootId: "boot",
      readStateMarkVersion: 1,
    });
    client.live.mockResolvedValue({ sessionId: "s", revision: 1 });
    client.sessionAction.mockResolvedValue({ accepted: true });
    claudeRequest = vi.fn(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") return { lead: null };
      return { ok: true };
    });
    vi.mocked(desktopApi).mockReturnValue({
      claude: { request: claudeRequest },
      home: { openStoragePath },
    } as unknown as ReturnType<typeof desktopApi>);

    useSessionViewStore.setState({
      agent: "all",
      host: "all",
      filter: "current",
      unreadOnly: false,
      execution: false,
      collapsed: {},
      expandedProjects: {},
      workspaceOrder: [],
      sessionOrder: {},
      scrollTop: 0,
      creatingConversation: false,
      requestedPanel: undefined,
      workerDrawerOpen: true,
      workerDrawerHeight: 260,
      workerDrawerFocusTick: 0,
      workerDrawerAvailability: undefined,
      activeSessionProjectAgent: undefined,
    });

    hub = {
      remoteHosts: [],
      remoteErrors: {},
      localEnabled: true,
      workspaces,
      sessions: [],
      filtered: [],
      selected: undefined,
      selectedWorkspace: workspaces[0],
      statuses: [],
      errors: {},
      loading: false,
      refreshing: false,
      catalogRefreshing: false,
      ready: true,
      usable: true,
      historyRevision: 0,
      conversationRefreshRevision: 0,
      runtimeReady: true,
      enabled: true,
      workspacesLoading: false,
      select: vi.fn(),
      selectWorkspace: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      setWorkspaceHidden: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof useSessionHub>;

    vi.mocked(useSessionHub).mockImplementation(() => ({
      ...hub,
      filtered: filterSessions(hub.sessions, hub.workspaces, {
        query: "",
        agent: useSessionViewStore.getState().agent,
        filter: useSessionViewStore.getState().filter,
        execution: useSessionViewStore.getState().execution,
      }),
    }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    if (originalAnimate) {
      HTMLElement.prototype.animate = originalAnimate;
    } else {
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
    if (originalMatchMediaDescriptor) {
      Object.defineProperty(window, "matchMedia", originalMatchMediaDescriptor);
    } else {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
  });

  it("does not play an entrance animation on initial mount or cold startup catalog load", () => {
    const lead = makeSession({
      id: "lead-startup",
      title: "启动主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "worker-startup",
      title: "启动 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
    });

    // Cold startup: directory starts not ready and hidden, then becomes ready with restored Lead.
    hub.ready = false;
    hub.usable = false;
    hub.sessions = [];
    hub.selected = undefined;
    const { container, rerender } = renderDirectory();
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(animations).toHaveLength(0);

    hub.ready = true;
    hub.usable = true;
    hub.sessions = [lead, worker];
    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).not.toBeNull();
    expect(animations).toHaveLength(0);
  });

  it("animates exit to 0px while keeping old content visible and completely inert, then unmounts at 0px without altering saved height", () => {
    const lead = makeSession({
      id: "lead-exit",
      title: "退出主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "worker-exit",
      title: "旧团队 Worker",
      continuation: { status: "running" },
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
    });
    const peer = makeSession({ id: "peer-drag", title: "可拖入会话" });
    const ineligible = makeSession({
      id: "ineligible-e",
      title: "不可当主控会话",
      projectAgent: { lead: false, worker: false },
    });

    hub.sessions = [lead, worker, peer, ineligible];
    hub.selected = worker;
    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(within(drawer).getByText("旧团队 Worker")).toBeVisible();
    mockDrawerHeight(drawer, 260);

    // Focus a control inside the drawer before switching to verify focus is blurred on exit.
    const headerBtn = drawer.querySelector<HTMLButtonElement>(".worker-drawer-header-btn")!;
    headerBtn.focus();
    expect(document.activeElement).toBe(headerBtn);

    claudeRequest.mockClear();

    // Switch to Row E (hidden): drawer must animate 260px -> 0px while preserving old content.
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );

    expect(animations).toHaveLength(1);
    const exitAnim = latestAnimation();
    expect(heightFramesOf(exitAnim)).toEqual(["260px", "0px"]);
    expect(exitAnim.options.duration).toBe(SPEC_PANEL_DURATION_MS);
    expect(exitAnim.options.easing).toBe(SPEC_STANDARD_EASING);
    expect(exitAnim.options.fill).toBe("both");

    const exitingDrawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(exitingDrawer).toHaveAttribute("data-worker-drawer-exiting", "true");
    expect(exitingDrawer).toHaveAttribute("aria-hidden", "true");
    expect(exitingDrawer.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).not.toBe(headerBtn);

    // Old worker content remains visible during exit (no empty flash before collapse).
    expect(exitingDrawer.textContent).toContain("旧团队 Worker");
    expect(exitingDrawer.textContent).toContain("Worker (1)");

    // #1059 exit isolation: no resize handle, no row actions/stop/menu, no draggable rows,
    // and programmatic clicks or drag/drop on the exiting drawer produce zero side effects.
    expect(exitingDrawer.querySelector('[role="separator"]')).toBeNull();
    expect(exitingDrawer.querySelector("[data-worker-row-actions]")).toBeNull();
    const exitingRowBtn = exitingDrawer.querySelector<HTMLButtonElement>(
      "[data-worker-row='worker-exit'] button",
    )!;
    expect(exitingRowBtn.draggable).toBe(false);
    expect(exitingRowBtn.tabIndex).toBe(-1);

    fireEvent.click(exitingRowBtn);
    fireEvent.click(exitingDrawer.querySelector<HTMLButtonElement>(".worker-drawer-header-btn")!);
    for (const iconBtn of exitingDrawer.querySelectorAll<HTMLButtonElement>(
      ".worker-drawer-icon-btn",
    )) {
      fireEvent.click(iconBtn);
    }
    const dt = {
      effectAllowed: "all",
      dropEffect: "none",
      setData: vi.fn(),
      getData: vi.fn(() => ""),
      types: [] as string[],
    };
    fireEvent.dragOver(exitingDrawer, { dataTransfer: dt });
    fireEvent.drop(exitingDrawer, { dataTransfer: dt });

    expect(hub.select).not.toHaveBeenCalled();
    expect(useSessionViewStore.getState().workerDrawerOpen).toBe(true);
    expect(useSessionViewStore.getState().requestedPanel).toBeUndefined();
    expect(useSessionViewStore.getState().workerDrawerHeight).toBe(260);
    expect(exitingDrawer).not.toHaveAttribute("data-drop-state");
    expect(claudeRequest).not.toHaveBeenCalled();

    // Finish exit animation -> drawer unmounts completely (true 0px).
    act(() => {
      exitAnim.finish();
    });
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(useSessionViewStore.getState().workerDrawerHeight).toBe(260);

    // Re-appear from hidden -> animates 0px -> 260px.
    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(animations).toHaveLength(2);
    const enterAnim = latestAnimation();
    expect(heightFramesOf(enterAnim)).toEqual(["0px", "260px"]);
    expect(enterAnim.options.duration).toBe(SPEC_PANEL_DURATION_MS);
    expect(enterAnim.options.easing).toBe(SPEC_STANDARD_EASING);
  });

  it("animates height changes between teams, empty candidate, disabled bar, and manual header expand/collapse without altering saved height", () => {
    const lead = makeSession({
      id: "lead-team",
      title: "有成员主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "worker-1",
      title: "团队成员一",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
    });
    const candidate = makeSession({ id: "cand-empty", title: "空候选会话" });
    const unavailable = makeSession({
      id: "unavail-disabled",
      title: "暂不可用会话",
    });

    hub.sessions = [lead, worker, candidate, unavailable];
    hub.selected = lead;
    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    mockDrawerHeight(drawer, 260);

    // 1) Team (260px) -> Empty candidate (116px)
    hub.selected = candidate;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(heightFramesOf(latestAnimation())).toEqual(["260px", "116px"]);
    expect(latestHeightAnimation().options.duration).toBe(SPEC_PANEL_DURATION_MS);
    expect(latestHeightAnimation().options.easing).toBe(SPEC_STANDARD_EASING);
    act(() => latestAnimation().finish());

    // 2) Empty candidate (116px) -> Team (260px)
    mockDrawerHeight(drawer, 116);
    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(heightFramesOf(latestAnimation())).toEqual(["116px", "260px"]);
    act(() => latestAnimation().finish());

    // 3) Expanded team (260px) -> Disabled bar (38px): keeps old rows visible & inert while shrinking
    mockDrawerHeight(drawer, 260);
    hub.selected = unavailable;
    useSessionViewStore.setState({
      activeSessionProjectAgent: {
        sessionId: unavailable.id,
        lead: true,
        worker: false,
        leadCapable: false,
        leadUnavailableReason: "lead-not-controllable",
      },
    });
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const toDisabledAnim = latestAnimation();
    expect(heightFramesOf(toDisabledAnim)).toEqual(["260px", "38px"]);
    expect(drawer).toHaveAttribute("data-worker-drawer-state", "disabled");
    const exitingBody = drawer.querySelector<HTMLElement>(
      "[data-worker-drawer-exiting-body='true']",
    );
    expect(exitingBody).not.toBeNull();
    expect(exitingBody?.hasAttribute("inert")).toBe(true);
    expect(exitingBody?.textContent).toContain("团队成员一");

    // Clicking exiting body row does nothing.
    const exitingRowBtn = exitingBody!.querySelector<HTMLButtonElement>("button")!;
    fireEvent.click(exitingRowBtn);
    expect(hub.select).not.toHaveBeenCalled();

    act(() => toDisabledAnim.finish());
    expect(drawer.querySelector("[data-worker-drawer-exiting-body='true']")).toBeNull();

    // 4) Disabled bar (38px) -> Expanded team (260px)
    mockDrawerHeight(drawer, 38);
    hub.selected = lead;
    useSessionViewStore.setState({ activeSessionProjectAgent: undefined });
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(heightFramesOf(latestAnimation())).toEqual(["38px", "260px"]);
    act(() => latestAnimation().finish());

    // 5) Manual header click collapse (260px -> 38px) uses frozen 180ms spec + body fade + inert exit
    mockDrawerHeight(drawer, 260);
    const toggle = within(drawer).getByRole("button", { name: "Worker (1)" });
    const chevron = drawer.querySelector<SVGElement>(".worker-drawer-chevron")!;
    expect(chevron).toHaveAttribute("data-expanded", "true");
    const animsBeforeCollapse = animations.length;
    fireEvent.click(toggle);
    expect(chevron).toHaveAttribute("data-expanded", "false");
    const collapseHeightAnim = latestHeightAnimation();
    expect(heightFramesOf(collapseHeightAnim)).toEqual(["260px", "38px"]);
    expect(collapseHeightAnim.options.duration).toBe(SPEC_FOLD_DURATION_MS);
    expect(collapseHeightAnim.options.easing).toBe(SPEC_STANDARD_EASING);
    const collapseOpacityAnim = latestOpacityAnimation();
    expect(collapseOpacityAnim).toBeDefined();
    expect(animations.indexOf(collapseOpacityAnim!)).toBeGreaterThanOrEqual(animsBeforeCollapse);
    expect(opacityFramesOf(collapseOpacityAnim!)).toEqual([1, 0]);
    expect(collapseOpacityAnim!.options.duration).toBe(SPEC_FOLD_DURATION_MS);
    expect(collapseOpacityAnim!.options.easing).toBe(SPEC_STANDARD_EASING);
    const collapseBody = drawer.querySelector<HTMLElement>(
      "[data-worker-drawer-exiting-body='true']",
    )!;
    expect(collapseBody.hasAttribute("inert")).toBe(true);
    expect(collapseBody.textContent).toContain("团队成员一");
    act(() => collapseHeightAnim.finish());
    expect(drawer.querySelector("[data-worker-drawer-exiting-body='true']")).toBeNull();

    // 6) Manual header click expand (38px -> 260px) uses frozen 180ms spec + body fade-in
    mockDrawerHeight(drawer, 38);
    const animsBeforeExpand = animations.length;
    fireEvent.click(toggle);
    expect(chevron).toHaveAttribute("data-expanded", "true");
    const expandHeightAnim = latestHeightAnimation();
    expect(heightFramesOf(expandHeightAnim)).toEqual(["38px", "260px"]);
    expect(expandHeightAnim.options.duration).toBe(SPEC_FOLD_DURATION_MS);
    expect(expandHeightAnim.options.easing).toBe(SPEC_STANDARD_EASING);
    const expandOpacityAnim = latestOpacityAnimation();
    expect(expandOpacityAnim).toBeDefined();
    expect(animations.indexOf(expandOpacityAnim!)).toBeGreaterThanOrEqual(animsBeforeExpand);
    expect(opacityFramesOf(expandOpacityAnim!)).toEqual([0, 1]);
    expect(expandOpacityAnim!.options.duration).toBe(SPEC_FOLD_DURATION_MS);
    expect(expandOpacityAnim!.options.easing).toBe(SPEC_STANDARD_EASING);
    expect(useSessionViewStore.getState().workerDrawerHeight).toBe(260);
  });

  it("continues smoothly from live height without jumping during rapid mid-flight session switches", () => {
    const leadA = makeSession({
      id: "lead-a",
      title: "团队 A",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const workerA = makeSession({
      id: "worker-a",
      title: "成员 A",
      orchestration: { role: "worker", leadId: leadA.id, name: "a" },
    });
    const leadB = makeSession({
      id: "lead-b",
      title: "团队 B",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const workerB = makeSession({
      id: "worker-b",
      title: "成员 B",
      orchestration: { role: "worker", leadId: leadB.id, name: "b" },
    });
    const candidate = makeSession({ id: "cand-rapid", title: "候选空会话" });
    const archivedDisabled = makeSession({
      id: "archived-disabled",
      title: "归档禁用会话",
      archived: true,
    });
    const ineligible = makeSession({
      id: "ineligible-rapid",
      title: "不可当主控会话",
      projectAgent: { lead: false, worker: false },
    });

    hub.sessions = [leadA, workerA, leadB, workerB, candidate, archivedDisabled, ineligible];
    hub.selected = leadA;
    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    mockDrawerHeight(drawer, 260);

    // Team A (260px) -> Hidden (starts 260px -> 0px)
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const anim1 = latestAnimation();
    expect(heightFramesOf(anim1)).toEqual(["260px", "0px"]);

    // Mid-flight at 112px -> switch directly to Team B (260px): must resume from 112px without jumping!
    mockDrawerHeight(drawer, 112);
    hub.selected = leadB;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(anim1.cancelled).toBe(true);
    const anim2 = latestAnimation();
    expect(heightFramesOf(anim2)).toEqual(["112px", "260px"]);

    // Mid-flight at 188px -> switch to Empty candidate (116px): must resume from 188px!
    mockDrawerHeight(drawer, 188);
    hub.selected = candidate;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(anim2.cancelled).toBe(true);
    const anim3 = latestAnimation();
    expect(heightFramesOf(anim3)).toEqual(["188px", "116px"]);

    // Mid-flight at 142px -> switch to Hidden (0px), then interrupt at 96px into Disabled (38px)!
    mockDrawerHeight(drawer, 142);
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(anim3.cancelled).toBe(true);
    const anim4 = latestAnimation();
    expect(heightFramesOf(anim4)).toEqual(["142px", "0px"]);

    mockDrawerHeight(drawer, 96);
    hub.selected = archivedDisabled;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(anim4.cancelled).toBe(true);
    const anim5 = latestAnimation();
    expect(heightFramesOf(anim5)).toEqual(["96px", "38px"]);
    expect(drawer.querySelector("[data-worker-drawer-exiting-body='true']")).not.toBeNull();
    act(() => anim5.finish());
    expect(drawer.querySelector("[data-worker-drawer-exiting-body='true']")).toBeNull();

    // Finally exit disabled bar (38px -> 0px) and verify complete unmount.
    mockDrawerHeight(drawer, 38);
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const anim6 = latestAnimation();
    expect(heightFramesOf(anim6)).toEqual(["38px", "0px"]);
    act(() => anim6.finish());
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(useSessionViewStore.getState().workerDrawerHeight).toBe(260);
  });

  it("tracks pointer resize 1:1 without animation and aborts mid-drag exit without corrupting saved height", () => {
    const lead = makeSession({
      id: "lead-drag",
      title: "拖拽主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "worker-drag",
      title: "拖拽 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
    });
    const ineligible = makeSession({
      id: "ineligible-drag",
      title: "不可当主控会话",
      projectAgent: { lead: false, worker: false },
    });

    hub.sessions = [lead, worker, ineligible];
    hub.selected = ineligible;
    const { container, rerender } = renderDirectory();
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();

    // Appear 0px -> 260px, then grab resize handle mid-entrance at 150px.
    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const enterAnim = latestAnimation();
    expect(heightFramesOf(enterAnim)).toEqual(["0px", "260px"]);
    mockDrawerHeight(drawer, 150);

    const separator = within(drawer).getByRole("separator", {
      name: workerDrawerCopy["zh-CN"].resizeLabel,
    });
    fireEvent.pointerDown(separator, { button: 0, clientY: 500 });
    expect(enterAnim.cancelled).toBe(true);
    const animCountBeforeMove = animations.length;

    // Live drag moves 1:1 with zero animations.
    fireEvent.pointerMove(window, { clientY: 450 });
    expect(animations).toHaveLength(animCountBeforeMove);
    const surface = drawer.querySelector<HTMLElement>(".worker-drawer")!;
    expect(surface.style.height).toBe("200px");

    // Pointer-up commits 200px cleanly with zero animation.
    fireEvent.pointerUp(window);
    expect(animations).toHaveLength(animCountBeforeMove);
    expect(useSessionViewStore.getState().workerDrawerHeight).toBe(200);

    // Start a second drag (from 200px up to 280px), then switch to hidden BEFORE pointerup!
    mockDrawerHeight(drawer, 200);
    fireEvent.pointerDown(separator, { button: 0, clientY: 500 });
    fireEvent.pointerMove(window, { clientY: 420 });
    expect(surface.style.height).toBe("280px");
    mockDrawerHeight(drawer, 280);

    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );

    // Stale pointermove/pointerup after switching to hidden MUST NOT overwrite saved height (200).
    fireEvent.pointerMove(window, { clientY: 300 });
    fireEvent.pointerUp(window);
    expect(useSessionViewStore.getState().workerDrawerHeight).toBe(200);

    // Drawer animates smoothly from 280px -> 0px and unmounts.
    expect(heightFramesOf(latestAnimation())).toEqual(["280px", "0px"]);
    act(() => latestAnimation().finish());
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
  });

  it("cancels a pending collapsed hover-expand timer when the drawer exits to hidden", () => {
    vi.useFakeTimers();
    const lead = makeSession({
      id: "lead-hover",
      title: "悬停主控",
      orchestration: { role: "lead", workers: 0, paused: false },
    });
    const peer = makeSession({ id: "peer-hover", title: "同项目会话" });
    const ineligible = makeSession({
      id: "ineligible-hover",
      title: "不可当主控会话",
      projectAgent: { lead: false, worker: false },
    });

    hub.sessions = [lead, peer, ineligible];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: false });

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    mockDrawerHeight(drawer, 38);

    const peerBtn =
      container.querySelector<HTMLElement>(`[data-session-id="${peer.id}"]`) ??
      within(container).getByRole("button", { name: /同项目会话/ });
    const dt = {
      effectAllowed: "all",
      dropEffect: "none",
      setData: vi.fn(),
      getData: vi.fn(() => ""),
      types: [] as string[],
    };
    fireEvent.dragStart(peerBtn, { dataTransfer: dt });
    fireEvent.dragOver(drawer, { dataTransfer: dt });
    expect(drawer).toHaveAttribute("data-drop-state", "valid");

    // Before the 350ms hover-expand timer fires, switch to hidden.
    act(() => {
      vi.advanceTimersByTime(150);
    });
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );

    // Advancing past 350ms must NOT flip workerDrawerOpen to true.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(useSessionViewStore.getState().workerDrawerOpen).toBe(false);
  });

  it("switches instantly with zero WAAPI animations when prefers-reduced-motion is reduce", () => {
    reducedMotion = true;
    const lead = makeSession({
      id: "lead-rm",
      title: "减弱动效主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "worker-rm",
      title: "减弱动效 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
    });
    const candidate = makeSession({ id: "cand-rm", title: "减弱动效候选" });
    const ineligible = makeSession({
      id: "ineligible-rm",
      title: "减弱动效隐藏",
      projectAgent: { lead: false, worker: false },
    });

    hub.sessions = [lead, worker, candidate, ineligible];
    hub.selected = lead;
    const { container, rerender } = renderDirectory();
    expect(container.querySelector("[data-worker-drawer]")).not.toBeNull();

    // Expanded -> Hidden: unmounts synchronously, zero animations.
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(animations).toHaveLength(0);

    // Hidden -> Candidate (116px) -> Lead (260px) -> Manual collapse -> Expand: zero animations.
    hub.selected = candidate;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).toHaveAttribute(
      "data-worker-drawer-state",
      "candidate",
    );

    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    fireEvent.click(within(drawer).getByRole("button", { name: "Worker (1)" }));
    expect(drawer.querySelector("[data-worker-drawer-exiting-body='true']")).toBeNull();
    fireEvent.click(within(drawer).getByRole("button", { name: "Worker (1)" }));
    expect(animations).toHaveLength(0);
  });

  it("F1: preserves scroll container DOM identity, scrollTop, and bottom rows when collapsing or disabling a scrolled list (15 normal & 26 virtualized)", () => {
    const runScrolledListCheck = (workerCount: number, initialScrollTop: number) => {
      cleanup();
      animations = [];
      useSessionViewStore.setState({
        workerDrawerOpen: true,
        workerDrawerHeight: 240,
        activeSessionProjectAgent: undefined,
      });

      const lead = makeSession({
        id: `lead-scroll-${workerCount}`,
        title: `长列表主控 ${workerCount}`,
        orchestration: { role: "lead", workers: workerCount, paused: false },
      });
      const workers = Array.from({ length: workerCount }, (_, index) =>
        makeSession({
          id: `worker-${workerCount}-${index + 1}`,
          title: `成员 ${String(index + 1).padStart(2, "0")}`,
          orchestration: { role: "worker", leadId: lead.id, name: `w${index + 1}` },
        }),
      );
      const disabledSession = makeSession({
        id: `disabled-${workerCount}`,
        title: "禁用会话",
      });

      hub.sessions = [lead, ...workers, disabledSession];
      hub.selected = lead;

      const { container, rerender } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      mockDrawerHeight(drawer, 240);

      const viewport = drawer.querySelector<HTMLElement>("[data-worker-drawer-list]")!;
      expect(viewport).not.toBeNull();
      Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 });
      const listRoot = viewport.firstElementChild as HTMLElement;
      vi.spyOn(viewport, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 260,
            bottom: 200,
            width: 260,
            height: 200,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      vi.spyOn(listRoot, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: 0,
            y: -viewport.scrollTop,
            top: -viewport.scrollTop,
            left: 0,
            right: 260,
            bottom: workerCount * 34 - viewport.scrollTop,
            width: 260,
            height: workerCount * 34,
            toJSON: () => ({}),
          }) as DOMRect,
      );

      act(() => {
        viewport.scrollTop = initialScrollTop;
        viewport.dispatchEvent(new Event("windowed-session-resample"));
      });
      const lastTitle = `成员 ${String(workerCount).padStart(2, "0")}`;
      expect(viewport.scrollTop).toBe(initialScrollTop);
      expect(viewport.textContent).toContain(lastTitle);

      // 1) Manual collapse keeps the exact same scroll DOM node, scrollTop, and bottom row visible while inert.
      fireEvent.click(within(drawer).getByRole("button", { name: `Worker (${workerCount})` }));
      const collapseViewport = drawer.querySelector<HTMLElement>("[data-worker-drawer-list]")!;
      expect(collapseViewport).toBe(viewport);
      expect(collapseViewport.scrollTop).toBe(initialScrollTop);
      expect(collapseViewport.textContent).toContain(lastTitle);
      const exitingWrap = drawer.querySelector<HTMLElement>(
        "[data-worker-drawer-exiting-body='true']",
      )!;
      expect(exitingWrap.hasAttribute("inert")).toBe(true);
      expect(exitingWrap.contains(viewport)).toBe(true);

      const collapseAnim = latestHeightAnimation();
      act(() => collapseAnim.finish());
      expect(drawer.querySelector("[data-worker-drawer-list]")).toBeNull();

      // 2) Re-expand, scroll to bottom again, then switch to disabled bar: same node & scrollTop preserved.
      mockDrawerHeight(drawer, 38);
      fireEvent.click(within(drawer).getByRole("button", { name: `Worker (${workerCount})` }));
      act(() => latestHeightAnimation().finish());
      mockDrawerHeight(drawer, 240);

      const reopenedViewport = drawer.querySelector<HTMLElement>("[data-worker-drawer-list]")!;
      Object.defineProperty(reopenedViewport, "clientHeight", { configurable: true, value: 200 });
      const reopenedListRoot = reopenedViewport.firstElementChild as HTMLElement;
      vi.spyOn(reopenedViewport, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 260,
            bottom: 200,
            width: 260,
            height: 200,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      vi.spyOn(reopenedListRoot, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: 0,
            y: -reopenedViewport.scrollTop,
            top: -reopenedViewport.scrollTop,
            left: 0,
            right: 260,
            bottom: workerCount * 34 - reopenedViewport.scrollTop,
            width: 260,
            height: workerCount * 34,
            toJSON: () => ({}),
          }) as DOMRect,
      );

      act(() => {
        reopenedViewport.scrollTop = initialScrollTop;
        reopenedViewport.dispatchEvent(new Event("windowed-session-resample"));
      });
      expect(reopenedViewport.scrollTop).toBe(initialScrollTop);
      expect(reopenedViewport.textContent).toContain(lastTitle);

      hub.selected = disabledSession;
      useSessionViewStore.setState({
        activeSessionProjectAgent: {
          sessionId: disabledSession.id,
          lead: true,
          worker: false,
          leadCapable: false,
          leadUnavailableReason: "lead-not-controllable",
        },
      });
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );

      const disabledViewport = drawer.querySelector<HTMLElement>("[data-worker-drawer-list]")!;
      expect(disabledViewport).toBe(reopenedViewport);
      expect(disabledViewport.scrollTop).toBe(initialScrollTop);
      expect(disabledViewport.textContent).toContain(lastTitle);
      act(() => latestHeightAnimation().finish());
      expect(drawer.querySelector("[data-worker-drawer-list]")).toBeNull();
    };

    runScrolledListCheck(15, 317);
    runScrolledListCheck(26, 691);
  });

  it("F2: reacts to runtime prefers-reduced-motion toggle on/off including cancelling mid-flight animations", () => {
    const lead = makeSession({
      id: "lead-rm-live",
      title: "动态减弱动效主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "worker-rm-live",
      title: "动态减弱动效 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
    });
    const ineligible = makeSession({
      id: "ineligible-rm-live",
      title: "动态减弱动效隐藏",
      projectAgent: { lead: false, worker: false },
    });

    hub.sessions = [lead, worker, ineligible];
    hub.selected = lead;
    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    mockDrawerHeight(drawer, 260);

    // Start an exit animation while motion is enabled.
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(animations).toHaveLength(1);
    const midFlightExit = latestHeightAnimation();
    expect(container.querySelector("[data-worker-drawer-exiting='true']")).not.toBeNull();

    // Turn ON reduced motion mid-flight: cancels animation immediately & unmounts exiting drawer.
    act(() => setReducedMotion(true));
    expect(midFlightExit.cancelled).toBe(true);
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();

    const countAfterReduceOn = animations.length;

    // While reduced motion is ON: show, collapse, expand, hide must create 0 new animations.
    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const liveDrawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    fireEvent.click(within(liveDrawer).getByRole("button", { name: "Worker (1)" }));
    fireEvent.click(within(liveDrawer).getByRole("button", { name: "Worker (1)" }));
    hub.selected = ineligible;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(animations).toHaveLength(countAfterReduceOn);

    // Return to lead while reduced motion is still ON, then toggle reduced motion OFF.
    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(animations).toHaveLength(countAfterReduceOn);

    // Toggling reduced motion OFF must not play a spurious animation, and next collapse animates at 180ms.
    act(() => setReducedMotion(false));
    expect(animations).toHaveLength(countAfterReduceOn);

    const restoredDrawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    mockDrawerHeight(restoredDrawer, 260);
    fireEvent.click(within(restoredDrawer).getByRole("button", { name: "Worker (1)" }));
    expect(animations.length).toBeGreaterThan(countAfterReduceOn);
    const nextCollapse = latestHeightAnimation();
    expect(heightFramesOf(nextCollapse)).toEqual(["260px", "38px"]);
    expect(nextCollapse.options.duration).toBe(SPEC_FOLD_DURATION_MS);
  });

  it("F3: measures directory height via ResizeObserver so 400px drag settles at 400px and zero-move click after shrinking window preserves 400px", () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observers: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    class TrackingResizeObserver {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        observers.push({ target, callback: this.callback });
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", TrackingResizeObserver);

    try {
      let directoryHeight = 716;
      const clientHeightSpy = vi
        .spyOn(HTMLElement.prototype, "clientHeight", "get")
        .mockImplementation(function (this: HTMLElement) {
          return this.classList.contains("session-directory") ? directoryHeight : 0;
        });

      try {
        useSessionViewStore.setState({ workerDrawerOpen: true, workerDrawerHeight: 240 });
        const lead = makeSession({
          id: "lead-f3",
          title: "调高主控",
          orchestration: { role: "lead", workers: 2, paused: false },
        });
        const w1 = makeSession({
          id: "w-f3-1",
          title: "成员 1",
          orchestration: { role: "worker", leadId: lead.id, name: "w1" },
        });
        const w2 = makeSession({
          id: "w-f3-2",
          title: "成员 2",
          orchestration: { role: "worker", leadId: lead.id, name: "w2" },
        });
        hub.sessions = [lead, w1, w2];
        hub.selected = lead;

        const { container } = renderDirectory();
        const directory = container.querySelector<HTMLElement>(".session-directory")!;
        const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
        const surface = drawer.querySelector<HTMLElement>(".worker-drawer")!;
        expect(observers.some((entry) => entry.target === directory)).toBe(true);
        expect(surface.style.height).toBe("240px");

        // Drag from 240px up to 400px in a 716px directory (60% cap = 429px).
        const separator = within(drawer).getByRole("separator", {
          name: workerDrawerCopy["zh-CN"].resizeLabel,
        });
        fireEvent.pointerDown(separator, { button: 0, clientY: 500 });
        fireEvent.pointerMove(window, { clientY: 340 });
        expect(surface.style.height).toBe("400px");
        fireEvent.pointerUp(window);

        // Must stay 400px on release (must NOT jump back to 360px) with 0 added animations.
        expect(surface.style.height).toBe("400px");
        expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);
        expect(animations).toHaveLength(0);

        // Shrink window so directory is 616px (60% cap = 369px); resting height clamps to 369px.
        directoryHeight = 616;
        act(() => {
          for (const entry of observers) {
            if (entry.target === directory) {
              entry.callback([], {} as ResizeObserver);
            }
          }
        });
        expect(surface.style.height).toBe("369px");
        expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);

        // Click separator without moving pointer -> preview stays 369px, saved height stays 400px!
        fireEvent.pointerDown(separator, { button: 0, clientY: 300 });
        expect(surface.style.height).toBe("369px");
        fireEvent.pointerUp(window);
        expect(surface.style.height).toBe("369px");
        expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);

        // Restore window to 716px -> drawer returns to 400px using preserved preference.
        directoryHeight = 716;
        act(() => {
          for (const entry of observers) {
            if (entry.target === directory) {
              entry.callback([], {} as ResizeObserver);
            }
          }
        });
        expect(surface.style.height).toBe("400px");
        expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);
      } finally {
        clientHeightSpy.mockRestore();
      }
    } finally {
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
    }
  });

  it("F3a / F3b / S2: shares unified bounds across drag, keyboard, and window resize while keeping >= 180px upper scrollport", () => {
    const observers: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        observers.push({ target, callback: this.callback });
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    let directoryHeight = 1136;
    let headerHeight = 128;
    const treeMarginBottom = 4;

    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const baseGetComputedStyle = window.getComputedStyle.bind(window);
    const computedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element: Element, pseudo?: string | null) => {
        const style = baseGetComputedStyle(element, pseudo);
        if (
          element instanceof HTMLElement &&
          element.classList.contains("session-directory-tree")
        ) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === "marginBottom") return `${treeMarginBottom}px`;
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return style;
      });

    const notifyLayout = (targetSelector?: ".session-directory" | ".session-directory-header") => {
      act(() => {
        for (const entry of observers) {
          if (targetSelector && !entry.target.matches(targetSelector)) continue;
          entry.callback([{ target: entry.target } as ResizeObserverEntry], {} as ResizeObserver);
        }
      });
    };

    try {
      useSessionViewStore.setState({ workerDrawerOpen: true, workerDrawerHeight: 240 });
      const lead = makeSession({
        id: "lead-bounds",
        title: "统一约束主控",
        orchestration: { role: "lead", workers: 2, paused: false },
      });
      const w1 = makeSession({
        id: "w-bounds-1",
        title: "成员 A",
        orchestration: { role: "worker", leadId: lead.id, name: "a" },
      });
      const w2 = makeSession({
        id: "w-bounds-2",
        title: "成员 B",
        orchestration: { role: "worker", leadId: lead.id, name: "b" },
      });
      hub.sessions = [lead, w1, w2];
      hub.selected = lead;

      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const surface = drawer.querySelector<HTMLElement>(".worker-drawer")!;
      const separator = within(drawer).getByRole("separator", {
        name: workerDrawerCopy["zh-CN"].resizeLabel,
      });

      // F3a: Tall window (directory 1136px, overhead 132px -> 60% cap = 681px).
      // Dragging 240 -> 650px must NOT snap back to 600px on release.
      expect(surface.style.height).toBe("240px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 900 });
      fireEvent.pointerMove(window, { clientY: 490 });
      expect(surface.style.height).toBe("650px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("650px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("650");

      // Keyboard ArrowUp across 650 -> 674 -> 681 (60% cap), then another ArrowUp is a no-op.
      fireEvent.keyDown(separator, { key: "ArrowUp" });
      expect(surface.style.height).toBe("674px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(674);
      fireEvent.keyDown(separator, { key: "ArrowUp" });
      expect(surface.style.height).toBe("681px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(681);
      fireEvent.keyDown(separator, { key: "ArrowUp" });
      expect(surface.style.height).toBe("681px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(681);

      // S2: Standard 780px window (directory 716px, header 128 + tree marginBottom 4 = 132px).
      // Upper scrollable tree must retain >= 180px -> max drawer height is 716 - 132 - 180 = 404px (NOT 429px!).
      directoryHeight = 716;
      notifyLayout();
      expect(surface.style.height).toBe("404px");
      expect(directoryHeight - (headerHeight + treeMarginBottom) - 404).toBe(180);
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(681);

      // Drag down to 400px at 716px height -> upper tree has 184px, saved height becomes 400px.
      fireEvent.pointerDown(separator, { button: 0, clientY: 300 });
      fireEvent.pointerMove(window, { clientY: 304 });
      expect(surface.style.height).toBe("400px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("400px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);

      // Trying to drag above 404px at 716px height clamps both preview and settled height to 404px.
      fireEvent.pointerDown(separator, { button: 0, clientY: 300 });
      fireEvent.pointerMove(window, { clientY: 200 });
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("404px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(404);

      // Reset preference back to 400px and shrink to 680px window (directory 616px).
      useSessionViewStore.getState().setWorkerDrawerHeight(400);
      directoryHeight = 616;
      notifyLayout();
      // S2: 616 - 132 - 180 = 304px (NOT 369px!). Saved preference stays 400px.
      expect(surface.style.height).toBe("304px");
      expect(directoryHeight - (headerHeight + treeMarginBottom) - 304).toBe(180);
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);

      // F3b: Pressing ArrowUp at ceiling keeps display at 304px AND preserves saved 400px!
      fireEvent.keyDown(separator, { key: "ArrowUp" });
      expect(surface.style.height).toBe("304px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("400");

      // Restoring to 716px restores full 400px preference!
      directoryHeight = 716;
      notifyLayout();
      expect(surface.style.height).toBe("400px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(400);

      // Shrink again to 616px (display 304px) and press ArrowDown -> actually shrinks to 280px & persists 280px.
      directoryHeight = 616;
      notifyLayout();
      expect(surface.style.height).toBe("304px");
      fireEvent.keyDown(separator, { key: "ArrowDown" });
      expect(surface.style.height).toBe("280px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(280);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("280");

      // Dynamic header growth (e.g. agent filter bar appears: 128 -> 160px) shrinks ceiling from 304 -> 272px.
      headerHeight = 160;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("272px");
      expect(directoryHeight - (headerHeight + treeMarginBottom) - 272).toBe(180);

      // F3c-1: Mid-drag header growth (128 -> 174px, ceiling 404 -> 358px) with saved 650px.
      // Drawer must clamp immediately while pointer is still held (preserving 180px upper tree),
      // and dragging UP +24px must NOT overwrite saved 650px with 358px.
      directoryHeight = 716;
      headerHeight = 128;
      useSessionViewStore.getState().setWorkerDrawerHeight(650);
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 380 });
      headerHeight = 174;
      notifyLayout(".session-directory-header");
      // Immediate clamp during held drag — upper list remains 180px (not 134px)
      expect(surface.style.height).toBe("358px");
      expect(directoryHeight - (headerHeight + treeMarginBottom) - 358).toBe(180);
      // Drag UP +24px and release -> saved preference stays 650px
      fireEvent.pointerMove(window, { clientY: 356 });
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("358px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("650");

      // Restoring tall window restores full 650px preference
      directoryHeight = 1136;
      headerHeight = 128;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("650px");

      // F3c-2: Mid-drag header growth (404 -> 358px) + genuine drag DOWN below 358px (to 300px) DOES save 300px.
      directoryHeight = 716;
      headerHeight = 128;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 380 });
      headerHeight = 174;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerMove(window, { clientY: 484 }); // deltaY = -104 -> 404 - 104 = 300
      expect(surface.style.height).toBe("300px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("300px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(300);

      // F3c-3: Drag UP 240 -> 404, hold still while header grows (404 -> 358), release without moving.
      // Drawer clamps to 358px immediately while held (no 134px squeeze or release drop) and commits 358px.
      headerHeight = 128;
      useSessionViewStore.getState().setWorkerDrawerHeight(240);
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("240px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 500 });
      fireEvent.pointerMove(window, { clientY: 336 }); // +164 -> 404
      expect(surface.style.height).toBe("404px");
      headerHeight = 174;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("358px");
      expect(directoryHeight - (headerHeight + treeMarginBottom) - 358).toBe(180);
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("358px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(358);

      // F3d-1: Reverse mid-drag layout relaxation (header shrinks 174 -> 128, ceiling 358 -> 404)
      // while savedHeight is 650px and user drags UP +24px (or +1px): preview and release both
      // stay at 404px with ZERO release jump, savedHeight stays 650px, and tall window restores 650px.
      useSessionViewStore.getState().setWorkerDrawerHeight(650);
      headerHeight = 174;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 425.5 });
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      fireEvent.pointerMove(window, { clientY: 401.5 }); // deltaY = +24
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("404px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("650");

      // Same check when initial move (+1px) happens BEFORE header relaxes
      headerHeight = 174;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 426 });
      fireEvent.pointerMove(window, { clientY: 425 }); // deltaY = +1
      expect(surface.style.height).toBe("358px");
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("404px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);

      // F3d-2a: Mid-drag layout relaxation (358 -> 404) while stationary re-anchors to 404px;
      // dragging down -45px moves smoothly 404 -> 359px (no 47px jump) and returning to origin
      // moves smoothly 359 -> 404px with zero jump and zero storage writes (savedHeight stays 650px).
      headerHeight = 174;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 425.5 });
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerMove(window, { clientY: 470.5 }); // deltaY = -45 from re-anchored 404 -> 359px
      expect(surface.style.height).toBe("359px");
      fireEvent.pointerMove(window, { clientY: 425.5 }); // return to origin (deltaY = 0) -> 404px
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("404px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("650");
      directoryHeight = 1136;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("650px");

      // F3d-2b: Drag down -45px (358 -> 313px) BEFORE relaxation, relax 358 -> 404 (stays 313px),
      // return to origin Y=426 (smoothly 313 -> 358px, no mid-drag jump), release: net-zero does not write 358px.
      directoryHeight = 716;
      headerHeight = 174;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 426 });
      fireEvent.pointerMove(window, { clientY: 471 }); // deltaY = -45 -> 313px
      expect(surface.style.height).toBe("313px");
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("313px");
      fireEvent.pointerMove(window, { clientY: 426 }); // return to origin (deltaY = 0) -> 358px
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerUp(window);
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("650");

      // F3d-3: Mid-drag layout relaxation (358 -> 404) while stationary + substantive downward drag (-24px):
      // moves continuously from 404 -> 403 -> 380px (no 47px jump at -1px) and commits 380px across tall window.
      directoryHeight = 716;
      headerHeight = 174;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 426 });
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerMove(window, { clientY: 427 }); // deltaY = -1 -> 403px (continuous, no 47px drop)
      expect(surface.style.height).toBe("403px");
      fireEvent.pointerMove(window, { clientY: 450 }); // deltaY = -24 -> 380px
      expect(surface.style.height).toBe("380px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("380px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(380);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("380");
      directoryHeight = 1136;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("380px");

      // Follow-up (rev5): With no saved preference, shrinking viewport while holding stationary
      // tracks the new default height without a release jump when dragging down and returning to origin.
      useSessionViewStore.setState({ workerDrawerHeight: undefined });
      localStorage.removeItem("agentkib.worker-drawer-height");
      directoryHeight = 916;
      headerHeight = 128;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("330px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 500 });
      directoryHeight = 716;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("258px");
      fireEvent.pointerMove(window, { clientY: 530 }); // -30 -> 228px
      expect(surface.style.height).toBe("228px");
      fireEvent.pointerMove(window, { clientY: 500 }); // return to origin -> 258px
      expect(surface.style.height).toBe("258px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("258px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBeUndefined();
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBeNull();

      // Restore 650px for F3e & F3c-5 below
      useSessionViewStore.getState().setWorkerDrawerHeight(650);

      // F3e-1: Drag down -22px (358 -> 336) BEFORE ceiling relaxes (358 -> 404), then sweep UP 40px
      // and BACK DOWN 40px in 13 steps (~3.08px/step) across the press origin Y=426:
      // every adjacent step stays continuous (no 47-50px jump at Y=426) and releasing at 336 saves 336.
      directoryHeight = 716;
      headerHeight = 174;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 426 });
      fireEvent.pointerMove(window, { clientY: 448 }); // deltaY = -22 -> 336px
      expect(surface.style.height).toBe("336px");
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("336px");
      const upHeights: number[] = [Number.parseInt(surface.style.height, 10)];
      for (let step = 1; step <= 13; step += 1) {
        const y = 448 - (40 * step) / 13;
        fireEvent.pointerMove(window, { clientY: y });
        const nextHeight = Number.parseInt(surface.style.height, 10);
        expect(Math.abs(nextHeight - upHeights[upHeights.length - 1]!)).toBeLessThanOrEqual(4);
        upHeights.push(nextHeight);
      }
      expect(upHeights[upHeights.length - 1]).toBe(376);
      expect(upHeights.some((h) => h >= 358 && h <= 403)).toBe(true);
      const downHeights: number[] = [upHeights[upHeights.length - 1]!];
      for (let step = 1; step <= 13; step += 1) {
        const y = 408 + (40 * step) / 13;
        fireEvent.pointerMove(window, { clientY: y });
        const nextHeight = Number.parseInt(surface.style.height, 10);
        expect(Math.abs(nextHeight - downHeights[downHeights.length - 1]!)).toBeLessThanOrEqual(4);
        downHeights.push(nextHeight);
      }
      expect(surface.style.height).toBe("336px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("336px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(336);

      // F3e-2: Slow 1px sweep across origin Y=427 -> 426 -> 425 -> 404 reaches 358..403px smoothly
      // and releasing at 380px commits 380px with zero release jump; sweeping to 404px preserves 650px.
      useSessionViewStore.getState().setWorkerDrawerHeight(650);
      headerHeight = 174;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 426 });
      fireEvent.pointerMove(window, { clientY: 448 });
      expect(surface.style.height).toBe("336px");
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      expect(surface.style.height).toBe("336px");
      fireEvent.pointerMove(window, { clientY: 427 });
      expect(surface.style.height).toBe("357px");
      fireEvent.pointerMove(window, { clientY: 426 });
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerMove(window, { clientY: 425 });
      expect(surface.style.height).toBe("359px");
      fireEvent.pointerMove(window, { clientY: 404 });
      expect(surface.style.height).toBe("380px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("380px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(380);
      directoryHeight = 1136;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("380px");

      // F3e-3: Same pre-relaxation downward drag then sweeping all the way to the 404px ceiling
      // preserves savedHeight 650px on release (no jump, no unintended write).
      useSessionViewStore.getState().setWorkerDrawerHeight(650);
      directoryHeight = 716;
      headerHeight = 174;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("358px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 426 });
      fireEvent.pointerMove(window, { clientY: 448 });
      headerHeight = 128;
      notifyLayout(".session-directory-header");
      fireEvent.pointerMove(window, { clientY: 380 }); // 358 + 46 = 404px ceiling
      expect(surface.style.height).toBe("404px");
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("404px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);

      // Restore 650px for F3c-5 below
      useSessionViewStore.getState().setWorkerDrawerHeight(650);

      // F3c-5: Programmatic window un-maximize while holding drag at 650px immediately clamps to 404px
      // (keeping 180px upper list) and preserves saved 650px on release.
      directoryHeight = 1136;
      headerHeight = 128;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("650px");
      fireEvent.pointerDown(separator, { button: 0, clientY: 480 });
      fireEvent.pointerMove(window, { clientY: 470 }); // +10 -> 660
      expect(surface.style.height).toBe("660px");
      directoryHeight = 716;
      notifyLayout(".session-directory");
      expect(surface.style.height).toBe("404px");
      expect(directoryHeight - (headerHeight + treeMarginBottom) - 404).toBe(180);
      fireEvent.pointerUp(window);
      expect(surface.style.height).toBe("404px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);

      // Persistence normalization keeps tall-window preferences (>600px) intact and enforces 120px minimum.
      expect(normalizeSavedWorkerDrawerHeight(650)).toBe(650);
      expect(normalizeSavedWorkerDrawerHeight(681.4)).toBe(681);
      expect(normalizeSavedWorkerDrawerHeight(80)).toBe(120);
      expect(normalizeSavedWorkerDrawerHeight(Number.NaN)).toBeUndefined();
      expect(workerDrawerHeightUpperBound({ containerHeight: 1136, nonScrollOverhead: 132 })).toBe(
        681,
      );
      expect(workerDrawerHeightUpperBound({ containerHeight: 716, nonScrollOverhead: 132 })).toBe(
        404,
      );
      expect(workerDrawerHeightUpperBound({ containerHeight: 616, nonScrollOverhead: 132 })).toBe(
        304,
      );
      expect(
        resolveWorkerDrawerResizeCommit({
          startDisplayHeight: 304,
          nextDisplayHeight: 304,
          savedHeight: 400,
        }),
      ).toBeUndefined();
      expect(
        resolveWorkerDrawerResizeCommit({
          startDisplayHeight: 304,
          nextDisplayHeight: 280,
          savedHeight: 400,
        }),
      ).toBe(280);
      expect(
        resolveWorkerDrawerResizeCommit({
          startDisplayHeight: 404,
          nextDisplayHeight: 358,
          savedHeight: 650,
          direction: "none",
        }),
      ).toBeUndefined();
    } finally {
      computedStyleSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
    }
  });

  it("F4: auto-dismisses the transient over-10 notice after 5s across same-team switches and clears immediately when count returns to 10", async () => {
    vi.useFakeTimers();

    const createLeadAndWorkers = (prefix: string) => {
      const lead = makeSession({
        id: `${prefix}-lead`,
        title: `${prefix} 主控`,
        orchestration: { role: "lead", workers: 10, paused: false },
      });
      const tenWorkers = Array.from({ length: 10 }, (_, idx) =>
        makeSession({
          id: `${prefix}-w-${idx + 1}`,
          title: `Worker ${idx + 1}`,
          orchestration: { role: "worker", leadId: lead.id, name: `w${idx + 1}` },
        }),
      );
      const eleventh = makeSession({ id: `${prefix}-cand-11`, title: "第 11 个会话" });
      return { lead, tenWorkers, eleventh };
    };

    const runSameTeamSwitchCase = async (
      mode: "lead-to-worker" | "worker-to-lead" | "roundtrip",
    ) => {
      cleanup();
      useSessionViewStore.setState({ workerDrawerOpen: true, workerDrawerHeight: 240 });
      const { lead, tenWorkers, eleventh } = createLeadAndWorkers(mode);

      claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
        if (params.operation === "lead-assignment-options") {
          return {
            capable: true,
            remaining: 22,
            candidates: [{ sessionId: eleventh.id, reason: null }],
          };
        }
        if (params.operation === "lead-assign-workers") return { ok: true };
        return { lead: null };
      });

      hub.sessions = [lead, ...tenWorkers, eleventh];
      hub.selected = mode === "worker-to-lead" ? tenWorkers[0]! : lead;
      const promotedEleventh = makeSession({
        ...eleventh,
        orchestration: { role: "worker", leadId: lead.id, name: "w11" },
      });
      const updatedLead = makeSession({
        ...lead,
        orchestration: { role: "lead", workers: 11, paused: false },
      });
      hub.refresh = vi.fn(async () => {
        hub.sessions = [updatedLead, ...tenWorkers, promotedEleventh];
      });

      const { container, rerender } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const candBtn = within(container).getByRole("button", { name: /第 11 个会话/ });
      const dt = {
        effectAllowed: "all",
        dropEffect: "none",
        setData: vi.fn(),
        getData: vi.fn(() => ""),
        types: [] as string[],
      };
      fireEvent.dragStart(candBtn, { dataTransfer: dt });
      fireEvent.dragOver(drawer, { dataTransfer: dt });
      fireEvent.drop(drawer, { dataTransfer: dt });

      // Flush the async options + assign + refresh promises deterministically without waitFor.
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );

      expect(drawer.querySelector("[data-worker-over-ten-notice]")).toHaveTextContent(
        workerDrawerCopy["zh-CN"].overTenNotice,
      );

      // 1.3s later, switch within the same team.
      act(() => {
        vi.advanceTimersByTime(1300);
      });
      hub.selected = mode === "worker-to-lead" ? updatedLead : tenWorkers[0]!;
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );
      if (mode === "roundtrip") {
        act(() => {
          vi.advanceTimersByTime(400);
        });
        hub.selected = updatedLead;
        rerender(
          <AppDialogProvider>
            <SessionDirectory />
          </AppDialogProvider>,
        );
      }

      // Advance past the original 5s deadline -> notice MUST auto-dismiss!
      act(() => {
        vi.advanceTimersByTime(4500);
      });
      expect(drawer.querySelector("[data-worker-over-ten-notice]")).toBeNull();
    };

    await runSameTeamSwitchCase("lead-to-worker");
    await runSameTeamSwitchCase("worker-to-lead");
    await runSameTeamSwitchCase("roundtrip");

    // Also verify dropping worker count back to 10 clears the notice immediately even before 5s.
    cleanup();
    useSessionViewStore.setState({ workerDrawerOpen: true, workerDrawerHeight: 240 });
    const { lead, tenWorkers, eleventh } = createLeadAndWorkers("drop-back");
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-assignment-options") {
        return {
          capable: true,
          remaining: 22,
          candidates: [{ sessionId: eleventh.id, reason: null }],
        };
      }
      if (params.operation === "lead-assign-workers") return { ok: true };
      return { lead: null };
    });
    hub.sessions = [lead, ...tenWorkers, eleventh];
    hub.selected = lead;
    const promotedEleventh = makeSession({
      ...eleventh,
      orchestration: { role: "worker", leadId: lead.id, name: "w11" },
    });
    const updatedLead = makeSession({
      ...lead,
      orchestration: { role: "lead", workers: 11, paused: false },
    });
    hub.refresh = vi.fn(async () => {
      hub.sessions = [updatedLead, ...tenWorkers, promotedEleventh];
    });
    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const candBtn = within(container).getByRole("button", { name: /第 11 个会话/ });
    const dt = {
      effectAllowed: "all",
      dropEffect: "none",
      setData: vi.fn(),
      getData: vi.fn(() => ""),
      types: [] as string[],
    };
    fireEvent.dragStart(candBtn, { dataTransfer: dt });
    fireEvent.dragOver(drawer, { dataTransfer: dt });
    fireEvent.drop(drawer, { dataTransfer: dt });
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(drawer.querySelector("[data-worker-over-ten-notice]")).not.toBeNull();

    // Switch to same-team worker, then drop count back to 10 (before 5s) -> notice must vanish!
    hub.selected = tenWorkers[0]!;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    hub.sessions = [lead, ...tenWorkers, eleventh];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(drawer.querySelector("[data-worker-over-ten-notice]")).toBeNull();
  });

  it("S1: defines shared --motion-* tokens in theme-tokens.css and uses them in worker-drawer.css", () => {
    const themeTokensCss = readFileSync(resolve(__dirname, "../../theme-tokens.css"), "utf8");
    const drawerCss = readFileSync(resolve(__dirname, "./worker-drawer.css"), "utf8");

    expect(themeTokensCss).toMatch(/--motion-normal:\s*180ms;/);
    expect(themeTokensCss).toMatch(/--motion-panel:\s*260ms;/);
    expect(themeTokensCss).toMatch(
      /--motion-ease-standard:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\);/,
    );
    expect(drawerCss).toMatch(
      /\.worker-drawer-chevron\s*\{[^}]*var\(--motion-normal\)[^}]*var\(--motion-ease-standard\)/s,
    );
    expect(drawerCss).not.toContain("260ms");
    expect(motionTokens.MOTION_DURATION_MS).toEqual({
      instant: 0,
      micro: 120,
      fast: 150,
      normal: 180,
      panel: 260,
    });
    expect(motionTokens.MOTION_NORMAL_TOKEN).toBe("--motion-normal");
    expect(motionTokens.MOTION_EASE_STANDARD_TOKEN).toBe("--motion-ease-standard");
    expect(motionTokens.DEFAULT_FOLD_DURATION_MS).toBe(180);
    expect(motionTokens.DEFAULT_FOLD_EASING).toBe(SPEC_STANDARD_EASING);
    expect(typeof motionTokens.supportsWebAnimations).toBe("function");
    expect(typeof motionTokens.usePrefersReducedMotion).toBe("function");
  });

  it("B1: mid-flight resize retargets from live shell height without jumping and enforces upper-list ceiling during collapse/hide", () => {
    const observers: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        observers.push({ target, callback: this.callback });
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    let directoryHeight = 516;
    const headerHeight = 128;
    const treeMarginBottom = 4;

    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const baseGetComputedStyle = window.getComputedStyle.bind(window);
    const computedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element: Element, pseudo?: string | null) => {
        const style = baseGetComputedStyle(element, pseudo);
        if (
          element instanceof HTMLElement &&
          element.classList.contains("session-directory-tree")
        ) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === "marginBottom") return `${treeMarginBottom}px`;
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return style;
      });

    const notifyLayout = () => {
      act(() => {
        for (const entry of observers) {
          if (entry.target.matches(".session-directory")) {
            entry.callback([{ target: entry.target } as ResizeObserverEntry], {} as ResizeObserver);
          }
        }
      });
    };

    try {
      useSessionViewStore.setState({ workerDrawerOpen: false, workerDrawerHeight: 650 });
      const lead = makeSession({
        id: "lead-b1",
        title: "B1 主控",
        orchestration: { role: "lead", workers: 2, paused: false },
      });
      const w1 = makeSession({
        id: "w-b1-1",
        title: "B1 成员 1",
        orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      });
      const w2 = makeSession({
        id: "w-b1-2",
        title: "B1 成员 2",
        orchestration: { role: "worker", leadId: lead.id, name: "w2" },
      });
      const hiddenSession = makeSession({
        id: "hidden-b1",
        title: "非主控会话",
        agent: "cursor",
        availability: "readable",
      });
      hub.sessions = [lead, w1, w2, hiddenSession];
      hub.selected = lead;

      const { container, rerender } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const toggle = within(drawer).getByRole("button", {
        name: workerDrawerCopy["zh-CN"].title(2),
      });

      // B1-a: Expand in 516px directory (maxHeight = 204px), then widen to 716px (maxHeight = 404px)
      // at 90/180ms when live shell height is 197.63px -> must continue from 197.63px with 0px jump.
      fireEvent.click(toggle);
      const expandAnim = latestHeightAnimation();
      expect(heightFramesOf(expandAnim)).toEqual(["38px", "204px"]);
      expandAnim.currentTime = 90;
      const expandBodyAnim = latestOpacityAnimation();
      if (expandBodyAnim) expandBodyAnim.currentTime = 90;
      mockDrawerHeight(drawer, 197.63);

      directoryHeight = 716;
      notifyLayout();

      expect(expandAnim.effect.setKeyframes).not.toHaveBeenCalled();
      expect(expandAnim.cancelled).toBe(true);
      const widenContinuation = latestHeightAnimation();
      expect(widenContinuation).not.toBe(expandAnim);
      expect(heightFramesOf(widenContinuation)).toEqual(["197.63px", "404px"]);
      expect(widenContinuation.options.duration).toBe(90);

      act(() => {
        widenContinuation.finish();
      });

      // B1-b: Collapse from 404px in 716px directory, then shrink to 596px (maxHeight = 284px)
      // at 6/180ms when live shell height is 350.61px -> must clamp immediately to 284px -> 38px.
      mockDrawerHeight(drawer, 404);
      fireEvent.click(toggle);
      const collapseAnim = latestHeightAnimation();
      const collapseBodyAnim = latestOpacityAnimation();
      expect(heightFramesOf(collapseAnim)).toEqual(["404px", "38px"]);
      collapseAnim.currentTime = 6;
      if (collapseBodyAnim) collapseBodyAnim.currentTime = 6;
      mockDrawerHeight(drawer, 350.61);

      directoryHeight = 596;
      notifyLayout();

      expect(collapseAnim.cancelled).toBe(true);
      const clampedCollapse = latestHeightAnimation();
      expect(clampedCollapse).not.toBe(collapseAnim);
      expect(heightFramesOf(clampedCollapse)).toEqual(["284px", "38px"]);
      expect(clampedCollapse.options.duration).toBe(174);
      expect(directoryHeight - (headerHeight + treeMarginBottom) - 284).toBe(180);

      act(() => {
        clampedCollapse.finish();
      });
      expect(drawer.querySelector("[data-worker-drawer-list]")).toBeNull();

      // B1-c: Hide from 404px in 716px directory, then shrink to 596px (maxHeight = 284px)
      // at 10/260ms when live shell height is 360px -> must clamp immediately to 284px -> 0px.
      directoryHeight = 716;
      notifyLayout();
      fireEvent.click(toggle);
      act(() => {
        latestHeightAnimation().finish();
      });
      mockDrawerHeight(drawer, 404);

      hub.selected = hiddenSession;
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );
      const hideAnim = latestHeightAnimation();
      expect(heightFramesOf(hideAnim)).toEqual(["404px", "0px"]);
      expect(hideAnim.options.duration).toBe(SPEC_PANEL_DURATION_MS);
      hideAnim.currentTime = 10;
      mockDrawerHeight(drawer, 360);

      directoryHeight = 596;
      notifyLayout();

      expect(hideAnim.cancelled).toBe(true);
      const clampedHide = latestHeightAnimation();
      expect(clampedHide).not.toBe(hideAnim);
      expect(heightFramesOf(clampedHide)).toEqual(["284px", "0px"]);
      expect(clampedHide.options.duration).toBe(SPEC_PANEL_DURATION_MS - 10);

      act(() => {
        clampedHide.finish();
      });
      expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    } finally {
      computedStyleSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
    }
  });

  it("B2: drag takeover during expand preserves live height (<120px and normal mid-flight), avoids opacity snap, resumes smoothly on zero-move release with zero write, and commits real drags", () => {
    const observers: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        observers.push({ target, callback: this.callback });
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const directoryHeight = 716;
    const headerHeight = 128;
    const treeMarginBottom = 4;

    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const baseGetComputedStyle = window.getComputedStyle.bind(window);
    const computedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element: Element, pseudo?: string | null) => {
        const style = baseGetComputedStyle(element, pseudo);
        if (
          element instanceof HTMLElement &&
          element.classList.contains("session-directory-tree")
        ) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === "marginBottom") return `${treeMarginBottom}px`;
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return style;
      });

    try {
      useSessionViewStore.setState({ workerDrawerOpen: false, workerDrawerHeight: 650 });
      localStorage.setItem("agentkib.worker-drawer-height", "650");
      const lead = makeSession({
        id: "lead-b2",
        title: "B2 主控",
        orchestration: { role: "lead", workers: 2, paused: false },
      });
      const w1 = makeSession({
        id: "w-b2-1",
        title: "B2 成员 1",
        orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      });
      const w2 = makeSession({
        id: "w-b2-2",
        title: "B2 成员 2",
        orchestration: { role: "worker", leadId: lead.id, name: "w2" },
      });
      hub.sessions = [lead, w1, w2];
      hub.selected = lead;

      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const surface = drawer.querySelector<HTMLElement>(".worker-drawer")!;
      const toggle = within(drawer).getByRole("button", {
        name: workerDrawerCopy["zh-CN"].title(2),
      });

      // Group 1: Takeover at < 120px (92.38px at 6ms) + zero-move release.
      fireEvent.click(toggle);
      const expand1 = latestHeightAnimation();
      const bodyFade1 = latestOpacityAnimation()!;
      expect(heightFramesOf(expand1)).toEqual(["38px", "404px"]);
      expand1.currentTime = 6;
      bodyFade1.currentTime = 6;
      mockDrawerHeight(drawer, 92.38);

      const separator = within(drawer).getByRole("separator", {
        name: workerDrawerCopy["zh-CN"].resizeLabel,
      });
      fireEvent.pointerDown(separator, { button: 0, clientY: 500 });
      expect(surface.style.height).toBe("92.38px");
      expect(expand1.cancelled).toBe(true);
      expect(bodyFade1.cancelled).toBe(false);

      fireEvent.pointerUp(window, { clientY: 500 });
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("650");
      const resume1 = latestHeightAnimation();
      expect(resume1).not.toBe(expand1);
      expect(heightFramesOf(resume1)).toEqual(["92.38px", "404px"]);
      expect(resume1.options.duration).toBe(174);
      expect(resume1.options.easing).toBe(SPEC_STANDARD_EASING);

      act(() => {
        resume1.finish();
        bodyFade1.finish();
      });
      expect(surface.style.height).toBe("404px");

      // Group 2: Takeover at normal in-flight height (246.66px at 28ms) + zero-move release.
      mockDrawerHeight(drawer, 404);
      fireEvent.click(toggle);
      act(() => {
        latestHeightAnimation().finish();
      });
      fireEvent.click(toggle);
      const expand2 = latestHeightAnimation();
      const bodyFade2 = latestOpacityAnimation()!;
      expand2.currentTime = 28;
      bodyFade2.currentTime = 28;
      mockDrawerHeight(drawer, 246.66);

      const separator2 = within(drawer).getByRole("separator", {
        name: workerDrawerCopy["zh-CN"].resizeLabel,
      });
      fireEvent.pointerDown(separator2, { button: 0, clientY: 500 });
      expect(surface.style.height).toBe("246.66px");
      expect(bodyFade2.cancelled).toBe(false);

      fireEvent.pointerUp(window, { clientY: 500 });
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("650");
      const resume2 = latestHeightAnimation();
      expect(resume2).not.toBe(expand2);
      expect(heightFramesOf(resume2)).toEqual(["246.66px", "404px"]);
      expect(resume2.options.duration).toBe(152);

      act(() => {
        resume2.finish();
        bodyFade2.finish();
      });

      // Group 3: Real drag displacement from < 120px (92.38px) tracks 1:1 and commits cleanly,
      // and real drag downward from 246.66px commits the new height.
      mockDrawerHeight(drawer, 404);
      fireEvent.click(toggle);
      act(() => {
        latestHeightAnimation().finish();
      });
      fireEvent.click(toggle);
      const expand3 = latestHeightAnimation();
      expand3.currentTime = 6;
      mockDrawerHeight(drawer, 92.38);

      const separator3 = within(drawer).getByRole("separator", {
        name: workerDrawerCopy["zh-CN"].resizeLabel,
      });
      fireEvent.pointerDown(separator3, { button: 0, clientY: 500 });
      expect(surface.style.height).toBe("92.38px");
      fireEvent.pointerMove(window, { clientY: 485 }); // +15px -> 107.38px (still < 120px, no jump)
      expect(surface.style.height).toBe("107.38px");
      fireEvent.pointerMove(window, { clientY: 360 }); // +140px -> 232.38px
      expect(surface.style.height).toBe("232.38px");
      fireEvent.pointerUp(window, { clientY: 360 });
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(232);
      expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe("232");
      expect(surface.style.height).toBe("232px");

      // Also verify real downward drag from normal in-flight height 246.66px.
      useSessionViewStore.getState().setWorkerDrawerHeight(650);
      mockDrawerHeight(drawer, 404);
      fireEvent.click(toggle);
      act(() => {
        latestHeightAnimation().finish();
      });
      fireEvent.click(toggle);
      const expand4 = latestHeightAnimation();
      expand4.currentTime = 28;
      mockDrawerHeight(drawer, 246.66);

      const separator4 = within(drawer).getByRole("separator", {
        name: workerDrawerCopy["zh-CN"].resizeLabel,
      });
      fireEvent.pointerDown(separator4, { button: 0, clientY: 500 });
      fireEvent.pointerMove(window, { clientY: 550 }); // -50px -> 196.66px
      expect(surface.style.height).toBe("196.66px");
      fireEvent.pointerUp(window, { clientY: 550 });
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(197);
      expect(surface.style.height).toBe("197px");
    } finally {
      computedStyleSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
    }
  });

  it("B3: same-team collapse and source removal cancel active worker remove drag on both retained-exiting-node and reduced-motion paths", () => {
    const runCollapseCase = (reduce: boolean) => {
      cleanup();
      animations = [];
      reducedMotion = reduce;
      useSessionViewStore.setState({ workerDrawerOpen: true, workerDrawerHeight: 240 });
      claudeRequest.mockClear();

      const lead = makeSession({
        id: `lead-b3-${reduce ? "reduced" : "motion"}`,
        title: "B3 主控",
        orchestration: { role: "lead", workers: 2, paused: false },
      });
      const w1 = makeSession({
        id: `w-b3-1-${reduce ? "reduced" : "motion"}`,
        title: "待移除成员 1",
        orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      });
      const w2 = makeSession({
        id: `w-b3-2-${reduce ? "reduced" : "motion"}`,
        title: "待移除成员 2",
        orchestration: { role: "worker", leadId: lead.id, name: "w2" },
      });
      hub.sessions = [lead, w1, w2];
      hub.selected = lead;

      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const treeViewport = container.querySelector<HTMLElement>(".session-directory-tree")!;
      const workerRow = within(drawer)
        .getByText("待移除成员 1")
        .closest<HTMLElement>("[draggable='true']")!;
      const toggle = within(drawer).getByRole("button", {
        name: workerDrawerCopy["zh-CN"].title(2),
      });

      const dt = {
        effectAllowed: "all",
        dropEffect: "none",
        setData: vi.fn(),
        getData: vi.fn(() => ""),
        types: [] as string[],
      };

      fireEvent.dragStart(workerRow, { dataTransfer: dt });
      fireEvent.dragOver(treeViewport, { dataTransfer: dt });
      expect(treeViewport.getAttribute("data-worker-remove-drop")).toBe("active");
      expect(container.querySelector("[data-worker-remove-banner]")).not.toBeNull();

      // Collapse the same team's drawer while dragging.
      fireEvent.click(toggle);

      // Remove-drag indicator and active state must be cleared immediately on collapse.
      expect(treeViewport.getAttribute("data-worker-remove-drop")).toBeNull();
      expect(container.querySelector("[data-worker-remove-banner]")).toBeNull();

      if (!reduce) {
        // Exiting row is still mounted and inert during animation; firing dragend or drop must not leave or trigger removal.
        const exitingList = drawer.querySelector("[data-worker-drawer-list]");
        expect(exitingList).not.toBeNull();
        fireEvent.dragEnd(workerRow, { dataTransfer: dt });
        fireEvent.drop(treeViewport, { dataTransfer: dt });
        act(() => {
          latestHeightAnimation().finish();
        });
      } else {
        // Reduced motion unmounts body immediately (0 animations).
        expect(animations).toHaveLength(0);
        expect(drawer.querySelector("[data-worker-drawer-list]")).toBeNull();
        fireEvent.drop(treeViewport, { dataTransfer: dt });
      }

      expect(treeViewport.getAttribute("data-worker-remove-drop")).toBeNull();
      expect(container.querySelector("[data-worker-remove-banner]")).toBeNull();
      expect(
        claudeRequest.mock.calls.some(
          ([params]) => (params as Record<string, unknown>)?.operation === "lead-remove-worker",
        ),
      ).toBe(false);
    };

    runCollapseCase(false);
    runCollapseCase(true);

    // Also verify: if the dragged worker disappears from model.workers while drawer stays open,
    // remove-drag state clears immediately and upper drop does nothing.
    cleanup();
    animations = [];
    reducedMotion = false;
    useSessionViewStore.setState({ workerDrawerOpen: true, workerDrawerHeight: 240 });
    claudeRequest.mockClear();

    const lead = makeSession({
      id: "lead-b3-source-gone",
      title: "B3 源行消失主控",
      orchestration: { role: "lead", workers: 2, paused: false },
    });
    const w1 = makeSession({
      id: "w-b3-gone-1",
      title: "消失成员 1",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
    });
    const w2 = makeSession({
      id: "w-b3-gone-2",
      title: "保留成员 2",
      orchestration: { role: "worker", leadId: lead.id, name: "w2" },
    });
    hub.sessions = [lead, w1, w2];
    hub.selected = lead;

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const treeViewport = container.querySelector<HTMLElement>(".session-directory-tree")!;
    const workerRow = within(drawer)
      .getByText("消失成员 1")
      .closest<HTMLElement>("[draggable='true']")!;
    const dt = {
      effectAllowed: "all",
      dropEffect: "none",
      setData: vi.fn(),
      getData: vi.fn(() => ""),
      types: [] as string[],
    };

    fireEvent.dragStart(workerRow, { dataTransfer: dt });
    fireEvent.dragOver(treeViewport, { dataTransfer: dt });
    expect(treeViewport.getAttribute("data-worker-remove-drop")).toBe("active");

    hub.sessions = [lead, w2];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(treeViewport.getAttribute("data-worker-remove-drop")).toBeNull();
    expect(container.querySelector("[data-worker-remove-banner]")).toBeNull();
    fireEvent.drop(treeViewport, { dataTransfer: dt });
    expect(
      claudeRequest.mock.calls.some(
        ([params]) => (params as Record<string, unknown>)?.operation === "lead-remove-worker",
      ),
    ).toBe(false);
  });

  it("B4: resize drag binds active pointerId, ignores foreign pointers, and aborts cleanly on lostpointercapture", () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const directoryHeight = 716;
    const headerHeight = 128;
    const treeMarginBottom = 4;

    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory")) return directoryHeight;
        if (this.classList.contains("session-directory-header")) return headerHeight;
        return 0;
      });
    const baseGetComputedStyle = window.getComputedStyle.bind(window);
    const computedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element: Element, pseudo?: string | null) => {
        const style = baseGetComputedStyle(element, pseudo);
        if (
          element instanceof HTMLElement &&
          element.classList.contains("session-directory-tree")
        ) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === "marginBottom") return `${treeMarginBottom}px`;
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return style;
      });

    const dispatchPointer = (
      target: EventTarget,
      type: string,
      props: { pointerId: number; button?: number; clientY?: number },
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerId: { value: props.pointerId },
        button: { value: props.button ?? 0 },
        clientY: { value: props.clientY ?? 0 },
      });
      act(() => {
        target.dispatchEvent(event);
      });
    };

    try {
      useSessionViewStore.setState({ workerDrawerOpen: true, workerDrawerHeight: 650 });
      const lead = makeSession({
        id: "lead-b4",
        title: "B4 主控",
        orchestration: { role: "lead", workers: 2, paused: false },
      });
      const w1 = makeSession({
        id: "w-b4-1",
        title: "B4 成员 1",
        orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      });
      hub.sessions = [lead, w1];
      hub.selected = lead;

      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const surface = drawer.querySelector<HTMLElement>(".worker-drawer")!;
      const separator = within(drawer).getByRole("separator", {
        name: workerDrawerCopy["zh-CN"].resizeLabel,
      });

      const capturedIds = new Set<number>();
      const setPointerCapture = vi.fn((id: number) => {
        capturedIds.add(id);
      });
      const releasePointerCapture = vi.fn((id: number) => {
        capturedIds.delete(id);
      });
      const hasPointerCapture = vi.fn((id: number) => capturedIds.has(id));
      Object.defineProperties(separator, {
        setPointerCapture: { configurable: true, value: setPointerCapture },
        releasePointerCapture: { configurable: true, value: releasePointerCapture },
        hasPointerCapture: { configurable: true, value: hasPointerCapture },
      });

      expect(surface.style.height).toBe("404px");

      // Pointer 1 drags 404 -> 304px.
      dispatchPointer(separator, "pointerdown", { pointerId: 1, button: 0, clientY: 500 });
      expect(setPointerCapture).toHaveBeenCalledWith(1);
      dispatchPointer(window, "pointermove", { pointerId: 1, clientY: 600 });
      expect(surface.style.height).toBe("304px");

      // Pointer 2 events (down, move, up, cancel, lostpointercapture) MUST NOT commit or disturb Pointer 1.
      dispatchPointer(separator, "pointerdown", { pointerId: 2, button: 0, clientY: 520 });
      dispatchPointer(window, "pointermove", { pointerId: 2, clientY: 700 });
      dispatchPointer(window, "pointerup", { pointerId: 2, clientY: 700 });
      dispatchPointer(window, "pointercancel", { pointerId: 2, clientY: 700 });
      dispatchPointer(separator, "lostpointercapture", { pointerId: 2 });
      expect(surface.style.height).toBe("304px");
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);

      // Pointer 1 still owns the drag and moves to 284px.
      dispatchPointer(window, "pointermove", { pointerId: 1, clientY: 620 });
      expect(surface.style.height).toBe("284px");

      // Pointer 1 losing capture aborts without writing a saved height.
      dispatchPointer(separator, "lostpointercapture", { pointerId: 1 });
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(650);

      // Fresh Pointer 1 drag commits on Pointer 1's own pointerup and releases capture.
      dispatchPointer(separator, "pointerdown", { pointerId: 1, button: 0, clientY: 500 });
      dispatchPointer(window, "pointermove", { pointerId: 1, clientY: 600 });
      expect(surface.style.height).toBe("304px");
      dispatchPointer(window, "pointerup", { pointerId: 1, clientY: 600 });
      expect(useSessionViewStore.getState().workerDrawerHeight).toBe(304);
      expect(releasePointerCapture).toHaveBeenCalledWith(1);
    } finally {
      computedStyleSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
    }
  });
});
