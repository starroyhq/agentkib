import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTopHistoryPaging } from "@agentkib/session-ui";

const settle = 180;

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(loadEarlier = vi.fn(async () => {}), ignoreScroll?: () => boolean) {
  const shell = document.createElement("div");
  const viewport = document.createElement("div");
  const content = document.createElement("div");
  viewport.append(content);
  viewport.tabIndex = 0;
  let viewportHeight = 460;
  let contentHeight = 575;
  Object.defineProperties(viewport, {
    clientHeight: { get: () => viewportHeight },
    scrollHeight: { get: () => contentHeight },
  });
  shell.append(viewport);
  document.body.append(shell);
  const ref = { current: viewport };
  const props = { sessionKey: "first", cursor: "c1", loading: false, enabled: true };
  const { rerender } = renderHook(
    (state: typeof props) =>
      useTopHistoryPaging({ ...state, viewportRef: ref, loadEarlier, ignoreScroll }),
    { initialProps: props },
  );
  return {
    shell,
    viewport,
    content,
    loadEarlier,
    update: (overrides: Partial<typeof props>) => {
      Object.assign(props, overrides);
      rerender({ ...props });
    },
    move: (top: number) => {
      viewport.scrollTop = top;
      fireEvent.scroll(viewport);
    },
    resizeViewport: (height: number) => {
      viewportHeight = height;
    },
    resizeContent: (height: number) => {
      contentHeight = height;
    },
    wheel: (deltaY: number) => fireEvent.wheel(viewport, { deltaY }),
  };
}

function observeLayout() {
  const instances = new Set<{
    notify: () => void;
    elements: Set<Element>;
  }>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly elements = new Set<Element>();

      constructor(readonly notify: () => void) {
        instances.add(this);
      }

      observe(element: Element) {
        this.elements.add(element);
      }

      disconnect() {
        this.elements.clear();
      }
    },
  );
  return (element: Element) => {
    act(() => {
      for (const observer of instances) {
        if (observer.elements.has(element)) observer.notify();
      }
    });
  };
}

async function tick(ms = settle) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

function touch(target: HTMLElement, type: "start" | "move" | "end" | "cancel", clientY = 0) {
  const touches = type === "end" || type === "cancel" ? [] : [{ clientY }];
  if (type === "start") fireEvent.touchStart(target, { touches });
  else if (type === "move") fireEvent.touchMove(target, { touches });
  else if (type === "end") fireEvent.touchEnd(target, { touches });
  else fireEvent.touchCancel(target, { touches });
}

describe("history paging owns a settled outer-reader gesture", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] }));
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it.each([10, 24, 38])(
    "recognizes a new wheel burst after a slow read even if its first stop is at %s px",
    async (stop) => {
      const response = deferred();
      const loadEarlier = vi.fn(async () => {}).mockReturnValueOnce(response.promise);
      const reader = setup(loadEarlier);
      reader.wheel(-20);
      await tick();
      expect(loadEarlier).toHaveBeenCalledTimes(1);

      reader.update({ loading: true });
      await tick(870);
      reader.move(80);
      await act(async () => response.resolve());
      reader.update({ loading: false, cursor: "c2" });
      await tick(200);
      reader.wheel(stop - 80);
      reader.move(stop);
      await tick(50);
      reader.wheel(-40);
      reader.move(0);
      await tick(settle - 1);
      expect(loadEarlier).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(loadEarlier).toHaveBeenCalledTimes(2);
    },
  );

  it("cancels the first quiet period when a second finger gesture starts, and waits for its release", async () => {
    const { viewport, loadEarlier, update } = setup();
    touch(viewport, "start", 60);
    touch(viewport, "move", 110);
    touch(viewport, "end");
    await tick(40);
    touch(viewport, "start", 60);
    touch(viewport, "move", 110);
    await tick(400);
    expect(loadEarlier).not.toHaveBeenCalled();

    touch(viewport, "end");
    await tick(settle - 1);
    expect(loadEarlier).not.toHaveBeenCalled();
    await tick(1);
    expect(loadEarlier).toHaveBeenCalledTimes(1);

    update({ cursor: "c2" });
    touch(viewport, "start", 60);
    touch(viewport, "move", 110);
    touch(viewport, "end");
    await tick();
    expect(loadEarlier).toHaveBeenCalledTimes(2);
  });

  it.each(["wheel", "touch"] as const)(
    "leaves %s in the nested scrolling region, including its contained top edge",
    async (input) => {
      const reader = setup();
      const tool = document.createElement("div");
      tool.style.overflowY = "auto";
      tool.style.overscrollBehavior = "contain";
      const getStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
        const style = getStyle(element, pseudo);
        // JSDOM does not expose the shorthand's computed vertical longhand.
        if (element === tool)
          Object.defineProperty(style, "overscrollBehaviorY", { value: "contain" });
        return style;
      });
      Object.defineProperties(tool, {
        clientHeight: { value: 200 },
        scrollHeight: { value: 900 },
      });
      reader.viewport.append(tool);

      const scroll = (target: HTMLElement) => {
        if (input === "wheel") fireEvent.wheel(target, { deltaY: -60 });
        else {
          touch(target, "start", 60);
          touch(target, "move", 120);
          touch(target, "end");
        }
      };
      tool.scrollTop = 240;
      scroll(tool);
      tool.scrollTop = 180;
      fireEvent.scroll(tool);
      await tick();
      expect(reader.loadEarlier).not.toHaveBeenCalled();
      expect(reader.viewport.scrollTop).toBe(0);
      expect(tool.scrollTop).toBe(180);

      tool.scrollTop = 0;
      scroll(tool);
      await tick();
      expect(reader.loadEarlier).not.toHaveBeenCalled();

      scroll(reader.viewport);
      await tick();
      expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    },
  );

  it("allows an uncontained inner edge to chain to the reader", async () => {
    const reader = setup();
    const tool = document.createElement("div");
    tool.style.overflowY = "auto";
    Object.defineProperties(tool, {
      clientHeight: { value: 200 },
      scrollHeight: { value: 900 },
    });
    reader.viewport.append(tool);
    fireEvent.wheel(tool, { deltaY: -60 });
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it.each([
    { deltas: [-32, 32, -200], positions: [68, 100, 0] },
    { deltas: [-100, 28, -40], positions: [0, 28, 0] },
  ])(
    "reads on the final ascent after a quick reversal ($deltas)",
    async ({ deltas, positions }) => {
      const reader = setup();
      reader.move(100);
      for (const [i, delta] of deltas.entries()) {
        reader.wheel(delta);
        reader.move(positions[i]);
        if (i < deltas.length - 1) await tick(50);
      }
      await tick(settle - 1);
      expect(reader.loadEarlier).not.toHaveBeenCalled();
      await tick(1);
      expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    },
  );

  it("waits for the final position even when residual motion briefly continues the old direction", async () => {
    const reader = setup();
    reader.move(100);
    reader.wheel(-100);
    reader.move(0);
    await tick(50);
    reader.wheel(28);
    await tick(50);
    reader.wheel(-40);
    reader.move(28);
    await tick(40);
    reader.move(0);
    await tick(settle - 1);
    expect(reader.loadEarlier).not.toHaveBeenCalled();
    await tick(1);
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it.each([50, 300, 600])(
    "does not read when a layout change clamps a partially scrolled viewport after %s ms",
    async (delay) => {
      const reader = setup();
      reader.move(94);
      reader.wheel(-50);
      reader.move(44);
      await tick(delay);
      reader.resizeContent(460);
      reader.move(0);
      await tick();
      expect(reader.loadEarlier).not.toHaveBeenCalled();

      reader.wheel(-60);
      await tick();
      expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    },
  );

  it("drops an off-top intent after settling even when a later move leaves the dimensions unchanged", async () => {
    const reader = setup();
    reader.move(94);
    reader.wheel(-50);
    reader.move(44);
    await tick(300);
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it("drops pending ownership when another control takes a pointer interaction", async () => {
    const reader = setup();
    const control = document.createElement("button");
    reader.viewport.append(control);
    reader.move(94);
    reader.wheel(-50);
    reader.move(44);
    await tick(50);
    fireEvent.pointerDown(control, { button: 0, pointerType: "mouse" });
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it("follows a sustained ascent until it settles at the top", async () => {
    const reader = setup();
    reader.move(90);
    reader.wheel(-30);
    reader.move(80);
    for (const position of [70, 60, 50, 40, 30, 20, 14, 8, 4, 3, 2, 1, 0]) {
      await tick(110);
      reader.move(position);
      expect(reader.loadEarlier).not.toHaveBeenCalled();
    }
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("does not spend the same continuous wheel input twice after a read finishes at the boundary", async () => {
    const reader = setup();
    reader.wheel(-80);
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    reader.wheel(20);
    reader.move(20);
    await tick(50);
    reader.wheel(-80);
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("checks the actual viewport interactivity before spending a settled intent", async () => {
    const reader = setup();
    reader.wheel(-60);
    await tick(50);
    reader.shell.setAttribute("inert", "");
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it.each([
    { key: "ArrowUp", firstRepeat: 460, positions: [200, 160, 120, 80, 40, 0] },
    { key: "ArrowUp", firstRepeat: 610, positions: [200, 160, 120, 80, 40, 0] },
    { key: "PageUp", firstRepeat: 520, positions: [1000, 580, 160, 0] },
  ])(
    "keeps a held $key through the $firstRepeat ms first repeat gap",
    async ({ key, firstRepeat, positions }) => {
      const reader = setup();
      reader.viewport.focus();
      reader.move(positions[0]);
      fireEvent.keyDown(reader.viewport, { key });
      await tick(120);
      reader.move(positions[1]);
      await tick(firstRepeat - 120);
      expect(reader.loadEarlier).not.toHaveBeenCalled();

      for (const [index, position] of positions.slice(2).entries()) {
        if (index > 0) await tick(48);
        fireEvent.keyDown(reader.viewport, { key, repeat: true });
        reader.move(position);
        expect(reader.loadEarlier).not.toHaveBeenCalled();
      }
      // Repeated key events at the upper bound do not postpone actual scroll settling.
      for (let repeat = 0; repeat < 3; repeat++) {
        await tick(48);
        fireEvent.keyDown(reader.viewport, { key, repeat: true });
      }
      await tick(settle - 3 * 48 - 1);
      expect(reader.loadEarlier).not.toHaveBeenCalled();
      await tick(1);
      expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
      fireEvent.keyUp(reader.viewport, { key });
    },
  );

  it("accepts the reader's keyboard input even when the shell stops bubbling", async () => {
    const reader = setup();
    reader.shell.addEventListener("keydown", (event) => event.stopPropagation());
    reader.shell.addEventListener("keyup", (event) => event.stopPropagation());
    reader.viewport.focus();
    reader.move(80);
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
    reader.move(40);
    await tick(460);

    fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    fireEvent.keyUp(reader.viewport, { key: "ArrowUp" });
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("ends an unspent hold on release even when the shell stops the keyup event", async () => {
    const reader = setup();
    reader.shell.addEventListener("keyup", (event) => event.stopPropagation());
    reader.viewport.focus();
    reader.move(80);
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
    reader.move(40);
    await tick(460);
    fireEvent.keyUp(reader.viewport, { key: "ArrowUp" });
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it("does not spend keyboard input that the shell cancels after the reader handles it", async () => {
    const reader = setup();
    reader.shell.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
    reader.viewport.focus();
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
    await tick();
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it("preserves the final motion after the key is released", async () => {
    const reader = setup();
    reader.viewport.focus();
    reader.move(450);
    fireEvent.keyDown(reader.viewport, { key: "PageUp" });
    reader.move(30);
    await tick(470);
    fireEvent.keyDown(reader.viewport, { key: "PageUp", repeat: true });
    fireEvent.keyUp(reader.viewport, { key: "PageUp" });
    reader.move(0);
    await tick(settle - 1);
    expect(reader.loadEarlier).not.toHaveBeenCalled();
    await tick(1);
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "does not give a held key another read after the first response (advanced cursor %s)",
    async (advanceCursor) => {
      const response = deferred();
      const read = vi.fn(async () => {}).mockReturnValueOnce(response.promise);
      const reader = setup(read);
      reader.viewport.focus();
      fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
      await tick();
      expect(read).toHaveBeenCalledTimes(1);
      if (advanceCursor) reader.update({ loading: true });
      await act(async () => response.resolve());
      if (advanceCursor) reader.update({ cursor: "c2", loading: false });

      await tick(300);
      for (let repeat = 0; repeat < 5; repeat++) {
        fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
        await tick(48);
      }
      await tick();
      expect(read).toHaveBeenCalledTimes(1);

      fireEvent.keyUp(reader.viewport, { key: "ArrowUp" });
      fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
      await tick();
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["another control", "window blur"] as const)(
    "does not resume a held key after losing focus to %s",
    async (reason) => {
      const reader = setup();
      const other = document.createElement("button");
      reader.shell.append(other);
      reader.viewport.focus();
      reader.move(80);
      fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
      reader.move(40);
      await tick(470);
      if (reason === "another control") {
        other.focus();
        reader.viewport.focus();
      } else fireEvent.blur(window);
      fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
      reader.move(0);
      await tick();
      expect(reader.loadEarlier).not.toHaveBeenCalled();

      fireEvent.keyUp(reader.viewport, { key: "ArrowUp" });
      fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
      await tick();
      expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    },
  );

  it("does not give a repeat the viewport after layout changed while the key was held", async () => {
    const reader = setup();
    reader.viewport.focus();
    reader.move(94);
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
    reader.move(44);
    await tick(300);
    reader.resizeContent(460);
    reader.move(0);
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "does not restore a held key when the viewport grows, clamps to top and returns (repeat during resize %s)",
    async (repeated) => {
      const reader = setup();
      const key = "ArrowUp";
      reader.viewport.focus();
      reader.move(94);
      fireEvent.keyDown(reader.viewport, { key });
      reader.move(54);
      await tick(385);

      reader.resizeViewport(600);
      reader.move(0);
      if (repeated) fireEvent.keyDown(reader.viewport, { key, repeat: true });
      await tick(130);
      reader.resizeViewport(460);
      await tick(49);
      fireEvent.keyDown(reader.viewport, { key, repeat: true });
      await tick(48);
      fireEvent.keyDown(reader.viewport, { key, repeat: true });
      await tick(420);
      expect(reader.loadEarlier).not.toHaveBeenCalled();

      fireEvent.keyUp(reader.viewport, { key });
      fireEvent.keyDown(reader.viewport, { key });
      await tick();
      expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["viewport", "content"] as const)(
    "ends a held key even when only the %s resize observer sees a bounds round trip",
    async (target) => {
      const resize = observeLayout();
      const reader = setup();
      const key = "PageUp";
      reader.viewport.focus();
      reader.move(94);
      fireEvent.keyDown(reader.viewport, { key });
      reader.move(54);
      await tick(300);

      const host = target === "viewport" ? reader.viewport : reader.content;
      const change = target === "viewport" ? reader.resizeViewport : reader.resizeContent;
      change(target === "viewport" ? 480 : 650);
      resize(host);
      change(target === "viewport" ? 460 : 575);
      resize(host);

      // Neither a scroll event nor a repeat was delivered in the changed layout.
      fireEvent.keyDown(reader.viewport, { key, repeat: true });
      reader.move(0);
      await tick();
      expect(reader.loadEarlier).not.toHaveBeenCalled();

      fireEvent.keyUp(reader.viewport, { key });
      fireEvent.keyDown(reader.viewport, { key });
      await tick();
      expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    },
  );

  it("also invalidates a held key when a repeat is first to observe the changed bounds", async () => {
    const reader = setup();
    const key = "ArrowUp";
    reader.viewport.focus();
    reader.move(94);
    fireEvent.keyDown(reader.viewport, { key });
    reader.move(54);
    await tick(380);

    reader.resizeViewport(480);
    fireEvent.keyDown(reader.viewport, { key, repeat: true });
    reader.resizeViewport(460);
    fireEvent.keyDown(reader.viewport, { key, repeat: true });
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it("requires a new wheel burst after the scroll bounds change and return", async () => {
    const resize = observeLayout();
    const reader = setup();
    reader.move(94);
    reader.wheel(-20);
    reader.move(74);
    await tick(50);
    reader.resizeViewport(600);
    resize(reader.viewport);
    reader.move(0);
    reader.resizeViewport(460);
    resize(reader.viewport);
    reader.wheel(-20);
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();

    await tick(1);
    reader.wheel(-20);
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("revokes a settling key across a resize round trip even after release", async () => {
    const resize = observeLayout();
    const reader = setup();
    const key = "Home";
    reader.viewport.focus();
    fireEvent.keyDown(reader.viewport, { key });
    fireEvent.keyUp(reader.viewport, { key });
    await tick(50);
    reader.resizeViewport(480);
    resize(reader.viewport);
    reader.resizeViewport(460);
    resize(reader.viewport);
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it("keeps held intent when layout notifications report the same scroll bounds", async () => {
    const resize = observeLayout();
    const reader = setup();
    const key = "ArrowUp";
    reader.viewport.focus();
    reader.move(94);
    fireEvent.keyDown(reader.viewport, { key });
    reader.move(54);
    await tick(380);
    resize(reader.viewport);
    resize(reader.content);
    fireEvent.keyDown(reader.viewport, { key, repeat: true });
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("does not adopt repeat input when the first press was during a read", async () => {
    const reader = setup();
    reader.viewport.focus();
    reader.update({ loading: true });
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp" });
    await tick(460);
    reader.update({ loading: false, cursor: "c2" });
    fireEvent.keyDown(reader.viewport, { key: "ArrowUp", repeat: true });
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
  });

  it("consumes a burst once and does not queue input during an in-flight read", async () => {
    const response = deferred();
    const loadEarlier = vi.fn(async () => {}).mockReturnValueOnce(response.promise);
    const reader = setup(loadEarlier);
    reader.wheel(-20);
    await tick();
    expect(loadEarlier).toHaveBeenCalledTimes(1);

    await tick(300);
    reader.wheel(-20);
    await tick(50);
    reader.update({ cursor: "c2" });
    await act(async () => response.resolve());
    reader.wheel(-20);
    await tick();
    expect(loadEarlier).toHaveBeenCalledTimes(1);
    await tick(1);
    reader.wheel(-20);
    await tick();
    expect(loadEarlier).toHaveBeenCalledTimes(2);
  });

  it("drops a pending gesture if the cursor or busy state changes even when the earlier cursor returns", async () => {
    const reader = setup();
    reader.wheel(-60);
    await tick(50);
    reader.update({ loading: true, cursor: "different" });
    reader.update({ loading: false, cursor: "c1" });
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();

    fireEvent.keyDown(reader.viewport, { key: "PageUp" });
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("revokes the armed gesture when another navigation owns the scroll", async () => {
    let navigating = false;
    const reader = setup(
      vi.fn(async () => {}),
      () => navigating,
    );
    reader.wheel(-60);
    await tick(50);
    navigating = true;
    reader.move(1);
    navigating = false;
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();

    fireEvent.keyDown(reader.viewport, { key: "PageUp" });
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("cancels on exit and allows a new focused gesture after reopening", async () => {
    const reader = setup();
    reader.wheel(-60);
    await tick(65);
    reader.update({ enabled: false });
    reader.shell.inert = true;
    await tick(260);
    expect(reader.loadEarlier).not.toHaveBeenCalled();

    reader.shell.inert = false;
    reader.update({ enabled: true });
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();
    fireEvent.keyDown(reader.viewport, { key: "PageUp" });
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });

  it("honors the 2px boundary, ignores layout motion and resets ownership on a new window", async () => {
    const reader = setup();
    reader.move(100);
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();

    reader.move(3);
    reader.wheel(-20);
    await tick(settle - 1);
    expect(reader.loadEarlier).not.toHaveBeenCalled();
    reader.move(2);
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);

    reader.update({ sessionKey: "second" });
    reader.move(0);
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(reader.viewport, { key: "Home" });
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(2);
  });

  it("ignores horizontal and multi-touch gestures even at the top", async () => {
    const { viewport, loadEarlier } = setup();
    const first = { clientX: 30, clientY: 30 };
    const second = { clientX: 100, clientY: 30 };
    fireEvent.touchStart(viewport, { touches: [first] });
    fireEvent.touchMove(viewport, { touches: [{ clientX: 90, clientY: 42 }] });
    fireEvent.touchEnd(viewport, { touches: [] });
    await tick();
    expect(loadEarlier).not.toHaveBeenCalled();

    fireEvent.touchStart(viewport, { touches: [first] });
    fireEvent.touchStart(viewport, { touches: [first, second] });
    fireEvent.touchEnd(viewport, { touches: [first] });
    fireEvent.touchMove(viewport, { touches: [{ clientX: 30, clientY: 120 }] });
    fireEvent.touchEnd(viewport, { touches: [] });
    await tick();
    expect(loadEarlier).not.toHaveBeenCalled();
  });

  it("allows the same cursor on a new gesture after a failed read", async () => {
    const response = deferred();
    const read = vi.fn(async () => {}).mockReturnValueOnce(response.promise);
    const reader = setup(read);
    reader.wheel(-30);
    await tick();
    await act(async () => response.reject(new Error("Fixture read failed")));
    await tick(500);
    expect(read).toHaveBeenCalledTimes(1);

    reader.wheel(-30);
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("waits for release of the scroll thumb and discards a canceled drag", async () => {
    const reader = setup();
    vi.spyOn(reader.viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 400));
    reader.move(50);
    fireEvent.pointerDown(reader.viewport, {
      button: 0,
      clientX: 490,
      pointerType: "mouse",
      pointerId: 1,
    });
    reader.move(0);
    await tick(400);
    expect(reader.loadEarlier).not.toHaveBeenCalled();
    fireEvent.pointerCancel(window, { pointerId: 1 });
    await tick();
    expect(reader.loadEarlier).not.toHaveBeenCalled();

    reader.move(50);
    fireEvent.pointerDown(reader.viewport, {
      button: 0,
      clientX: 490,
      pointerType: "mouse",
      pointerId: 1,
    });
    reader.move(0);
    fireEvent.pointerUp(window, { pointerId: 1 });
    await tick();
    expect(reader.loadEarlier).toHaveBeenCalledTimes(1);
  });
});
