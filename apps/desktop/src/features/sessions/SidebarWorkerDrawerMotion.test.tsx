// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { desktopApi } from "@/core/desktop";
import { initializeI18n } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { SessionDirectory } from "./SessionDirectory";
import { useSessionHub } from "./SessionHubContext";
import { filterSessions } from "./session-catalog";
import { useSessionViewStore } from "./session-view-store";
import { WORKER_DRAWER_MOTION_EASING, WORKER_DRAWER_MOTION_MS } from "./useWorkerDrawerMotion";
import { workerDrawerCopy } from "./worker-drawer-copy";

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
let originalAnimate: typeof HTMLElement.prototype.animate | undefined;
let originalMatchMediaDescriptor: PropertyDescriptor | undefined;

function latestAnimation(): MockAnimation {
  const item = animations.at(-1);
  if (!item) throw new Error("Expected at least one WAAPI animation");
  return item;
}

function heightFramesOf(animation: MockAnimation): string[] {
  const frames = animation.keyframes as { height?: string[] };
  return frames.height ?? [];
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
        matches: query === "(prefers-reduced-motion: reduce)" ? reducedMotion : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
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
    expect(exitAnim.options.duration).toBe(WORKER_DRAWER_MOTION_MS);
    expect(exitAnim.options.easing).toBe(WORKER_DRAWER_MOTION_EASING);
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
    expect(enterAnim.options.duration).toBe(WORKER_DRAWER_MOTION_MS);
    expect(enterAnim.options.easing).toBe(WORKER_DRAWER_MOTION_EASING);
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
    expect(latestAnimation().options.duration).toBe(WORKER_DRAWER_MOTION_MS);
    expect(latestAnimation().options.easing).toBe(WORKER_DRAWER_MOTION_EASING);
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

    // 5) Manual header click collapse (260px -> 38px) keeps old rows visible & inert, rotates chevron
    mockDrawerHeight(drawer, 260);
    const toggle = within(drawer).getByRole("button", { name: "Worker (1)" });
    const chevron = drawer.querySelector<SVGElement>(".worker-drawer-chevron")!;
    expect(chevron).toHaveAttribute("data-expanded", "true");
    fireEvent.click(toggle);
    expect(chevron).toHaveAttribute("data-expanded", "false");
    const collapseAnim = latestAnimation();
    expect(heightFramesOf(collapseAnim)).toEqual(["260px", "38px"]);
    expect(collapseAnim.options.duration).toBe(WORKER_DRAWER_MOTION_MS);
    expect(collapseAnim.options.easing).toBe(WORKER_DRAWER_MOTION_EASING);
    const collapseBody = drawer.querySelector<HTMLElement>(
      "[data-worker-drawer-exiting-body='true']",
    )!;
    expect(collapseBody.hasAttribute("inert")).toBe(true);
    expect(collapseBody.textContent).toContain("团队成员一");
    act(() => collapseAnim.finish());
    expect(drawer.querySelector("[data-worker-drawer-exiting-body='true']")).toBeNull();

    // 6) Manual header click expand (38px -> 260px)
    mockDrawerHeight(drawer, 38);
    fireEvent.click(toggle);
    expect(chevron).toHaveAttribute("data-expanded", "true");
    expect(heightFramesOf(latestAnimation())).toEqual(["38px", "260px"]);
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
});
