// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";
import {
  MOTION_DURATION_MS,
  MOTION_EASING,
  SessionTranscript,
  ToolDetailRow,
  readMotionDurationMs,
  readMotionEasing,
} from "@agentkib/session-ui";

const transcriptProps = {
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
  locale: "en-US",
  earlierLabel: "Earlier",
};

interface MockAnimation {
  element: HTMLElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  playState: AnimationPlayState;
  onfinish: ((this: Animation, ev: AnimationPlaybackEvent) => unknown) | null;
  oncancel: ((this: Animation, ev: AnimationPlaybackEvent) => unknown) | null;
  cancel: ReturnType<typeof vi.fn>;
  finish: ReturnType<typeof vi.fn>;
  complete: () => void;
}

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
const originalRect = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "getBoundingClientRect",
);
const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const originalComputedStyle = Object.getOwnPropertyDescriptor(window, "getComputedStyle");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  if (originalRect)
    Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", originalRect);
  else Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
  if (originalScrollHeight)
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", originalScrollHeight);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
  if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
  else Reflect.deleteProperty(window, "matchMedia");
  if (originalComputedStyle)
    Object.defineProperty(window, "getComputedStyle", originalComputedStyle);
  else Reflect.deleteProperty(window, "getComputedStyle");
});

function createMotionHarness({
  reducedMotion = false,
  naturalHeight = 220,
}: {
  reducedMotion?: boolean;
  naturalHeight?: number;
} = {}) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  let reduced = reducedMotion;
  const mediaQuery = {
    media: "(prefers-reduced-motion: reduce)",
    get matches() {
      return reduced;
    },
    onchange: null,
    addEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
      if (type === "change" && typeof cb === "function")
        listeners.add(cb as (event: MediaQueryListEvent) => void);
    }),
    removeEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
      if (type === "change" && typeof cb === "function")
        listeners.delete(cb as (event: MediaQueryListEvent) => void);
    }),
    dispatchEvent: vi.fn(() => true),
  };

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) =>
      query === "(prefers-reduced-motion: reduce)"
        ? mediaQuery
        : {
            media: query,
            matches: false,
            onchange: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(() => true),
          },
    ),
  });

  const liveHeights = new WeakMap<HTMLElement, number>();
  const liveOpacities = new WeakMap<HTMLElement, string>();
  const animations: MockAnimation[] = [];

  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value: function (this: HTMLElement) {
      if (liveHeights.has(this)) {
        return new DOMRect(0, 0, 640, liveHeights.get(this)!);
      }
      if (this.hasAttribute("data-fold-region") || this.hasAttribute("data-fold-body")) {
        return new DOMRect(0, 0, 640, naturalHeight);
      }
      return new DOMRect(0, 0, 640, 32);
    },
  });

  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: function (this: HTMLElement) {
      if (this.hasAttribute("data-fold-region") || this.hasAttribute("data-fold-body")) {
        return naturalHeight;
      }
      return 32;
    },
  });

  const baseGetComputedStyle = window.getComputedStyle.bind(window);
  Object.defineProperty(window, "getComputedStyle", {
    configurable: true,
    value: (element: Element, pseudo?: string | null) => {
      const style = baseGetComputedStyle(element, pseudo);
      if (element instanceof HTMLElement && liveOpacities.has(element)) {
        const opacity = liveOpacities.get(element)!;
        return new Proxy(style, {
          get(target, prop, receiver) {
            if (prop === "opacity") return opacity;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return style;
    },
  });

  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value: function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes,
      options: number | KeyframeAnimationOptions = {},
    ) {
      const frames = Array.isArray(keyframes) ? keyframes : [keyframes as Keyframe];
      const normalizedOptions: KeyframeAnimationOptions =
        typeof options === "number" ? { duration: options } : options;
      const animation: MockAnimation = {
        element: this,
        keyframes: frames,
        options: normalizedOptions,
        playState: "running",
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(() => {
          animation.playState = "idle";
          liveHeights.delete(animation.element);
          liveOpacities.delete(animation.element);
        }),
        finish: vi.fn(() => {
          animation.complete();
        }),
        complete: () => {
          if (animation.playState === "idle" || animation.playState === "finished") return;
          animation.playState = "finished";
          animation.onfinish?.call(animation as unknown as Animation, {} as AnimationPlaybackEvent);
        },
      };
      animations.push(animation);
      return animation as unknown as Animation;
    },
  });

  return {
    animations,
    setReducedMotion(next: boolean) {
      reduced = next;
      const event = { matches: next, media: mediaQuery.media } as MediaQueryListEvent;
      act(() => {
        for (const listener of listeners) listener(event);
      });
    },
    setLiveHeight(element: HTMLElement, height: number) {
      liveHeights.set(element, height);
    },
    setLiveOpacity(element: HTMLElement, opacity: number) {
      liveOpacities.set(element, String(opacity));
    },
    clearLive(element: HTMLElement) {
      liveHeights.delete(element);
      liveOpacities.delete(element);
    },
  };
}

function makeToolEvent(id: string, extra: Partial<ConversationEvent> = {}): ConversationEvent {
  return {
    id,
    kind: "tool-summary",
    turn_id: "turn-1",
    content: id,
    tool_name: "Bash",
    tool_status: "completed",
    attachment_count: 0,
    truncated: false,
    tool: {
      kind: "execute",
      title: `run ${id}`,
      content: [
        {
          type: "terminal",
          command: `run ${id}`,
          output: Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"),
        },
      ],
    },
    ...extra,
  };
}

describe("message stream process and tool activity fold motion", () => {
  it("runs zero animations on initial mount (collapsed or failed default-open) and on streaming append", () => {
    const harness = createMotionHarness();
    const okTool = makeToolEvent("ok-tool", { turn_id: "turn-ok" });
    const failedTool = makeToolEvent("fail-tool", {
      turn_id: "turn-fail",
      tool_status: "failed",
    });

    // Standalone failed ToolDetailRow mounts already expanded with 0 entrance animations.
    const standalone = render(
      <ToolDetailRow event={failedTool} locale="en-US" statusLabel="Failed" />,
    );
    expect(screen.getByRole("button", { name: /Hide details: Run run fail-tool/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(harness.animations).toHaveLength(0);
    standalone.unmount();

    // Transcript with collapsed process segments mounts with 0 entrance animations.
    const view = render(<SessionTranscript {...transcriptProps} events={[okTool, failedTool]} />);
    expect(harness.animations).toHaveLength(0);

    // Expanding the failed process animates only the process container (2 animations);
    // the nested failed ToolDetailRow mounts already open without spawning its own entrance animation.
    const failedProcessToggle = screen.getByRole("button", { name: /1 failed/ });
    fireEvent.click(failedProcessToggle);
    expect(harness.animations).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Hide details: Run run fail-tool/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    act(() => harness.animations[0]!.complete());

    // Appending another tool into the already-open process triggers 0 new animations.
    view.rerender(
      <SessionTranscript
        {...transcriptProps}
        events={[okTool, failedTool, makeToolEvent("fail-follow", { turn_id: "turn-fail" })]}
      />,
    );
    expect(harness.animations).toHaveLength(2);
  });

  it("animates process expand and collapse with 180ms ease-standard height + opacity sync and inert exit", () => {
    const harness = createMotionHarness({ naturalHeight: 196 });
    const tool = makeToolEvent("step-1");
    render(<SessionTranscript {...transcriptProps} events={[tool]} />);

    const toggle = screen.getByRole("button", { name: /Process/ });
    const chevron = toggle.querySelector("svg")!;
    expect(chevron).toHaveClass("session-fold-chevron");
    expect(chevron).not.toHaveClass("rotate-90");

    // Expand
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(chevron).toHaveClass("rotate-90");

    const bodyId = toggle.getAttribute("aria-controls")!;
    const shell = document.getElementById(bodyId)!;
    expect(shell).toBeInTheDocument();
    expect(shell).toHaveAttribute("data-fold-state", "open");
    expect(shell).toHaveAttribute("data-fold-animating", "true");

    expect(harness.animations).toHaveLength(2);
    const [expandShellAnim, expandBodyAnim] = harness.animations;
    expect(expandShellAnim.element).toBe(shell);
    expect(expandShellAnim.options).toMatchObject({
      duration: 180,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
    expect(expandShellAnim.keyframes).toEqual([
      { height: "0px", overflow: "hidden" },
      { height: "196px", overflow: "hidden" },
    ]);
    expect(expandBodyAnim.options).toMatchObject({
      duration: 180,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
    expect(expandBodyAnim.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);

    // Settle expand -> cancels animations so settled height is auto for nested tool expansion.
    act(() => expandShellAnim.complete());
    expect(expandShellAnim.cancel).toHaveBeenCalledTimes(1);
    expect(expandBodyAnim.cancel).toHaveBeenCalledTimes(1);
    expect(shell).not.toHaveAttribute("data-fold-animating");

    // Focus an inner button, then collapse -> focus is blurred, DOM stays mounted + inert during exit.
    const innerToolButton = screen.getByRole("button", { name: /Show details: Run run step-1/ });
    innerToolButton.focus();
    expect(innerToolButton).toHaveFocus();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(chevron).not.toHaveClass("rotate-90");
    expect(document.getElementById(bodyId)).toBe(shell);
    expect(shell).toHaveAttribute("data-fold-state", "exiting");
    expect(shell).toHaveAttribute("aria-hidden", "true");
    expect(shell.hasAttribute("inert")).toBe(true);
    expect(innerToolButton).not.toHaveFocus();

    expect(harness.animations).toHaveLength(4);
    const collapseShellAnim = harness.animations[2]!;
    const collapseBodyAnim = harness.animations[3]!;
    expect(collapseShellAnim.element).toBe(shell);
    expect(collapseShellAnim.options).toMatchObject({
      duration: 180,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards",
    });
    expect(collapseShellAnim.keyframes).toEqual([
      { height: "196px", overflow: "hidden" },
      { height: "0px", overflow: "hidden" },
    ]);
    expect(collapseBodyAnim.options).toMatchObject({
      duration: 180,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards",
    });
    expect(collapseBodyAnim.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);

    // Finish collapse -> clean unmount.
    act(() => collapseShellAnim.complete());
    expect(document.getElementById(bodyId)).toBeNull();
  });

  it("preserves ToolDetailBody scroll container identity and scrollTop during collapse (zero jump-to-top)", () => {
    const harness = createMotionHarness({ naturalHeight: 240 });
    const event = makeToolEvent("long-output");
    render(<ToolDetailRow event={event} locale="en-US" statusLabel="Completed" />);

    const toggle = screen.getByRole("button", { name: /Show details: Run run long-output/ });
    const chevron = toggle.querySelector("svg")!;
    expect(chevron).toHaveClass("session-fold-chevron");

    // Expand
    fireEvent.click(toggle);
    const bodyId = toggle.getAttribute("aria-controls")!;
    const shell = document.getElementById(bodyId)!;
    expect(toggle.nextElementSibling).toBe(shell);
    expect(harness.animations).toHaveLength(2);
    expect(harness.animations[0]!.options).toMatchObject({
      duration: 180,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
    act(() => harness.animations[0]!.complete());

    // Scroll inner output container down before collapsing.
    const scroller = shell.querySelector<HTMLElement>("[data-tool-detail-scroll]")!;
    expect(scroller).toBeInTheDocument();
    scroller.scrollTop = 180;
    expect(scroller.scrollTop).toBe(180);

    // Collapse: exact same DOM node & scrollTop preserved, marked inert while shrinking.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(bodyId)).toBe(shell);
    expect(shell).toHaveAttribute("data-fold-state", "exiting");
    expect(shell.hasAttribute("inert")).toBe(true);
    const exitingScroller = shell.querySelector<HTMLElement>("[data-tool-detail-scroll]")!;
    expect(exitingScroller).toBe(scroller);
    expect(exitingScroller.scrollTop).toBe(180);

    expect(harness.animations).toHaveLength(4);
    expect(harness.animations[2]!.keyframes).toEqual([
      { height: "240px", overflow: "hidden" },
      { height: "0px", overflow: "hidden" },
    ]);
    expect(harness.animations[3]!.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);

    act(() => harness.animations[2]!.complete());
    expect(document.getElementById(bodyId)).toBeNull();
  });

  it("resumes smoothly from live height and opacity on rapid mid-flight reversals", () => {
    const harness = createMotionHarness({ naturalHeight: 240 });
    render(<SessionTranscript {...transcriptProps} events={[makeToolEvent("rapid-1")]} />);

    const toggle = screen.getByRole("button", { name: /Process/ });

    // Start expanding 0 -> 240
    fireEvent.click(toggle);
    const bodyId = toggle.getAttribute("aria-controls")!;
    const shell = document.getElementById(bodyId)!;
    const body = shell.querySelector<HTMLElement>("[data-fold-body]")!;
    const [expandShellAnim, expandBodyAnim] = harness.animations;

    // Interrupt mid-expand at 96px / opacity 0.45
    harness.setLiveHeight(shell, 96);
    harness.setLiveOpacity(body, 0.45);
    fireEvent.click(toggle);

    expect(expandShellAnim.cancel).toHaveBeenCalledTimes(1);
    expect(expandBodyAnim.cancel).toHaveBeenCalledTimes(1);
    expect(shell).toHaveAttribute("data-fold-state", "exiting");
    expect(harness.animations).toHaveLength(4);
    const collapseShellAnim = harness.animations[2]!;
    const collapseBodyAnim = harness.animations[3]!;
    expect(collapseShellAnim.keyframes).toEqual([
      { height: "96px", overflow: "hidden" },
      { height: "0px", overflow: "hidden" },
    ]);
    expect(collapseBodyAnim.keyframes).toEqual([{ opacity: 0.45 }, { opacity: 0 }]);

    // Interrupt mid-collapse at 44px / opacity 0.2 -> re-expand from 44px -> 240px on SAME node
    harness.setLiveHeight(shell, 44);
    harness.setLiveOpacity(body, 0.2);
    fireEvent.click(toggle);

    expect(collapseShellAnim.cancel).toHaveBeenCalledTimes(1);
    expect(collapseBodyAnim.cancel).toHaveBeenCalledTimes(1);
    expect(document.getElementById(bodyId)).toBe(shell);
    expect(shell).toHaveAttribute("data-fold-state", "open");
    expect(shell.hasAttribute("inert")).toBe(false);
    expect(shell).not.toHaveAttribute("aria-hidden");
    expect(harness.animations).toHaveLength(6);
    const reExpandShellAnim = harness.animations[4]!;
    const reExpandBodyAnim = harness.animations[5]!;
    expect(reExpandShellAnim.keyframes).toEqual([
      { height: "44px", overflow: "hidden" },
      { height: "240px", overflow: "hidden" },
    ]);
    expect(reExpandBodyAnim.keyframes).toEqual([{ opacity: 0.2 }, { opacity: 1 }]);
  });

  it("reacts to runtime prefers-reduced-motion changes mid-flight and on subsequent toggles", () => {
    const harness = createMotionHarness({ reducedMotion: false, naturalHeight: 200 });
    render(<SessionTranscript {...transcriptProps} events={[makeToolEvent("rm-1")]} />);
    const toggle = screen.getByRole("button", { name: /Process/ });

    // Start expand, then flip reduced motion ON mid-flight -> cancels immediately, settles open.
    fireEvent.click(toggle);
    const bodyId = toggle.getAttribute("aria-controls")!;
    const shell = document.getElementById(bodyId)!;
    const [expandShellAnim, expandBodyAnim] = harness.animations;
    harness.setReducedMotion(true);
    expect(expandShellAnim.cancel).toHaveBeenCalledTimes(1);
    expect(expandBodyAnim.cancel).toHaveBeenCalledTimes(1);
    expect(shell).not.toHaveAttribute("data-fold-animating");
    expect(document.getElementById(bodyId)).toBe(shell);

    // While reduced motion is ON, collapse and expand run zero animations and unmount immediately.
    fireEvent.click(toggle);
    expect(document.getElementById(bodyId)).toBeNull();
    expect(harness.animations).toHaveLength(2);
    fireEvent.click(toggle);
    expect(document.getElementById(bodyId)).toBeInTheDocument();
    expect(harness.animations).toHaveLength(2);

    // Flip reduced motion OFF while settled open -> zero spurious animations.
    harness.setReducedMotion(false);
    expect(harness.animations).toHaveLength(2);

    // Start collapse, then flip reduced motion ON mid-collapse -> cancels and unmounts immediately.
    fireEvent.click(toggle);
    expect(harness.animations).toHaveLength(4);
    const collapseShellAnim = harness.animations[2]!;
    const collapseBodyAnim = harness.animations[3]!;
    expect(document.getElementById(bodyId)).toHaveAttribute("data-fold-state", "exiting");

    harness.setReducedMotion(true);
    expect(collapseShellAnim.cancel).toHaveBeenCalledTimes(1);
    expect(collapseBodyAnim.cancel).toHaveBeenCalledTimes(1);
    expect(document.getElementById(bodyId)).toBeNull();
  });

  it("reads duration (ms or LightningCSS-minified seconds) and easing from shared :root CSS tokens and allows nested ToolDetailRow expansion after process settles", () => {
    const harness = createMotionHarness({ naturalHeight: 210 });
    document.documentElement.style.setProperty("--motion-normal", ".18s");
    document.documentElement.style.setProperty(
      "--motion-ease-standard",
      "cubic-bezier(0.22, 1, 0.36, 1)",
    );
    try {
      render(<SessionTranscript {...transcriptProps} events={[makeToolEvent("nested-1")]} />);
      const processToggle = screen.getByRole("button", { name: /Process/ });
      fireEvent.click(processToggle);
      expect(harness.animations).toHaveLength(2);
      expect(harness.animations[0]!.options).toMatchObject({
        duration: 180,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      });
      act(() => harness.animations[0]!.complete());

      // Nested ToolDetailRow expands independently while parent process has released height lock.
      const toolToggle = screen.getByRole("button", { name: /Show details: Run run nested-1/ });
      fireEvent.click(toolToggle);
      expect(harness.animations).toHaveLength(4);
      expect(harness.animations[2]!.options).toMatchObject({
        duration: 180,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      });
      expect(harness.animations[3]!.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    } finally {
      document.documentElement.style.removeProperty("--motion-normal");
      document.documentElement.style.removeProperty("--motion-ease-standard");
    }
  });

  it("defines shared 180ms ease-standard CSS motion tokens and reduced-motion chevron guard", () => {
    const sessionUiSrc = resolve(process.cwd(), "../../packages/session-ui/src");
    const tokensCss = readFileSync(resolve(sessionUiSrc, "motion-tokens.css"), "utf8");
    const foldCss = readFileSync(resolve(sessionUiSrc, "fold-region.css"), "utf8");

    expect(tokensCss).toMatch(/--motion-instant:\s*0ms;/);
    expect(tokensCss).toMatch(/--motion-normal:\s*180ms;/);
    expect(tokensCss).toMatch(/--motion-panel:\s*260ms;/);
    expect(tokensCss).toMatch(
      /--motion-ease-standard:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\);/,
    );
    expect(tokensCss).toMatch(/--motion-ease-exit:\s*cubic-bezier\(0\.4,\s*0,\s*1,\s*1\);/);
    expect(MOTION_DURATION_MS).toEqual({
      instant: 0,
      micro: 120,
      fast: 150,
      normal: 180,
      panel: 260,
    });
    expect(MOTION_EASING).toEqual({
      standard: "cubic-bezier(0.22, 1, 0.36, 1)",
      exit: "cubic-bezier(0.4, 0, 1, 1)",
    });
    expect(readMotionDurationMs("instant")).toBe(0);
    expect(readMotionDurationMs("normal")).toBe(180);
    expect(readMotionDurationMs("panel")).toBe(260);
    expect(readMotionEasing("standard")).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(readMotionEasing("exit")).toBe("cubic-bezier(0.4, 0, 1, 1)");
    expect(foldCss).toMatch(
      /\.session-fold-chevron[\s\S]*transition-duration:\s*var\(--motion-normal,\s*180ms\)/,
    );
    expect(foldCss).toMatch(
      /\.session-fold-chevron[\s\S]*transition-timing-function:\s*var\(--motion-ease-standard,\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)\)/,
    );
    expect(foldCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.session-fold-chevron[\s\S]*transition:\s*none/,
    );
    expect(foldCss).toMatch(
      /\.session-fold-region\[data-fold-state="exiting"\][\s\S]*pointer-events:\s*none/,
    );
  });

  it("animates worker dispatch RawToolParameters inside ToolDetailRow without clipping or losing inert cleanup", () => {
    const harness = createMotionHarness({ naturalHeight: 180 });
    const dispatchEvent: ConversationEvent = {
      id: "dispatch-raw-1",
      kind: "tool-summary",
      turn_id: "turn-dispatch",
      tool_name: "mcp__agentkib_workers__worker_read",
      tool_status: "completed",
      content: JSON.stringify({
        worker: "Fixture",
        agent: "antigravity",
        status: "unsupported",
        reason: "control-outcome-unconfirmed",
        offline: { durationMs: 10, reason: "session-unavailable" },
        replies: [{ turn: null, text: "Worker summary" }],
        waitingForUser: [],
      }),
      attachment_count: 0,
      truncated: false,
    };

    render(<SessionTranscript {...transcriptProps} events={[dispatchEvent]} />);

    // Expand process block and settle.
    const processToggle = screen.getByRole("button", { name: /Process/ });
    fireEvent.click(processToggle);
    expect(harness.animations).toHaveLength(2);
    act(() => harness.animations[0]!.complete());

    // Expand outer ToolDetailRow -> reveals projected prose + Raw parameters toggle.
    const toolToggle = screen.getByRole("button", { name: /worker_read/ });
    expect(toolToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toolToggle);
    expect(toolToggle).toHaveAttribute("aria-expanded", "true");
    expect(harness.animations).toHaveLength(4);
    act(() => harness.animations[2]!.complete());

    const rawToggle = screen.getByRole("button", { name: "Raw parameters" });
    expect(rawToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/session-unavailable/)).not.toBeInTheDocument();

    // Expand nested RawToolParameters -> animates with 180ms ease-standard FoldRegion.
    fireEvent.click(rawToggle);
    expect(rawToggle).toHaveAttribute("aria-expanded", "true");
    expect(harness.animations).toHaveLength(6);
    expect(harness.animations[4]!.options).toMatchObject({
      duration: 180,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
    expect(harness.animations[4]!.keyframes).toEqual([
      { height: "0px", overflow: "hidden" },
      { height: "180px", overflow: "hidden" },
    ]);
    act(() => harness.animations[4]!.complete());
    expect(screen.getByText(/session-unavailable/)).toBeInTheDocument();

    // Collapse outer ToolDetailRow while nested RawToolParameters is focused and open.
    rawToggle.focus();
    expect(rawToggle).toHaveFocus();
    fireEvent.click(toolToggle);
    expect(rawToggle).not.toHaveFocus();
    const outerBody = document.getElementById(toolToggle.getAttribute("aria-controls")!)!;
    expect(outerBody).toHaveAttribute("data-fold-state", "exiting");
    expect(outerBody.hasAttribute("inert")).toBe(true);
    act(() => harness.animations[6]!.complete());
    expect(document.getElementById(toolToggle.getAttribute("aria-controls")!)).toBeNull();
  });

  it("handles zero-height mid-flight reversals without jumping to natural height", () => {
    const harness = createMotionHarness({ naturalHeight: 240 });
    render(<SessionTranscript {...transcriptProps} events={[makeToolEvent("zero-edge")]} />);
    const toggle = screen.getByRole("button", { name: /Process/ });

    // Start expand, then immediately reverse while live height is still 0px -> instant clean exit.
    fireEvent.click(toggle);
    const bodyId = toggle.getAttribute("aria-controls")!;
    const shell = document.getElementById(bodyId)!;
    harness.setLiveHeight(shell, 0);
    fireEvent.click(toggle);
    expect(harness.animations).toHaveLength(2);
    expect(document.getElementById(bodyId)).toBeNull();

    // Expand and settle, start collapse, then reverse right at 0px -> smoothly animates 0px -> 240px.
    fireEvent.click(toggle);
    act(() => harness.animations[2]!.complete());
    fireEvent.click(toggle);
    const exitingShell = document.getElementById(bodyId)!;
    const exitingBody = exitingShell.querySelector<HTMLElement>("[data-fold-body]")!;
    harness.setLiveHeight(exitingShell, 0);
    harness.setLiveOpacity(exitingBody, 0);
    fireEvent.click(toggle);
    expect(harness.animations).toHaveLength(8);
    expect(harness.animations[6]!.keyframes).toEqual([
      { height: "0px", overflow: "hidden" },
      { height: "240px", overflow: "hidden" },
    ]);
    expect(harness.animations[7]!.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
  });

  it("cancels active animations on unmount and recovers cleanly if animate() throws", () => {
    const harness = createMotionHarness({ naturalHeight: 200 });
    const view = render(
      <SessionTranscript {...transcriptProps} events={[makeToolEvent("leak-1")]} />,
    );
    const toggle = screen.getByRole("button", { name: /Process/ });
    fireEvent.click(toggle);
    const [shellAnim, bodyAnim] = harness.animations;
    view.unmount();
    expect(shellAnim.cancel).toHaveBeenCalledTimes(1);
    expect(bodyAnim.cancel).toHaveBeenCalledTimes(1);
    expect(shellAnim.onfinish).toBeNull();
    expect(bodyAnim.onfinish).toBeNull();

    // If WAAPI throws on expand or collapse, FoldRegion cleans up data-fold-animating and exits cleanly.
    const throwingAnimate = vi.fn(() => {
      throw new Error("animation rejected");
    });
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: throwingAnimate,
    });
    render(<SessionTranscript {...transcriptProps} events={[makeToolEvent("throw-1")]} />);
    const nextToggle = screen.getByRole("button", { name: /Process/ });
    fireEvent.click(nextToggle);
    const bodyId = nextToggle.getAttribute("aria-controls")!;
    const shell = document.getElementById(bodyId)!;
    expect(shell).toBeInTheDocument();
    expect(shell).not.toHaveAttribute("data-fold-animating");

    fireEvent.click(nextToggle);
    expect(document.getElementById(bodyId)).toBeNull();
  });
});
