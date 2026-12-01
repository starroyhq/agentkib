// @vitest-environment jsdom
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  observeWindowedSessionRows,
  restoreSessionScrollAnchor,
  sessionScrollPosition,
  useKeepWindowedSessionRow,
  WindowedSessionRows,
} from "@agentkib/session-ui";

const items = Array.from({ length: 6000 }, (_, index) => String(index));
function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height } as DOMRect;
}

function Row({ value }: { value: string }) {
  const [popup, setPopup] = useState<"menu" | "rename">();
  useKeepWindowedSessionRow(!!popup);
  return (
    <>
      <button
        data-directory-anchor={value}
        onContextMenu={(event) => {
          event.preventDefault();
          setPopup("menu");
        }}
        onClick={() => setPopup("menu")}
      >
        {value}
      </button>
      {popup &&
        createPortal(
          popup === "menu" ? (
            <button onClick={() => setPopup("rename")}>Rename {value}</button>
          ) : (
            <div role="dialog">
              <input aria-label={`Draft ${value}`} />
              <button onClick={() => setPopup(undefined)}>Close</button>
            </div>
          ),
          document.body,
        )}
    </>
  );
}

function Catalog({
  reveal,
  rows = items,
  enabled = true,
  viewportReady,
}: {
  reveal?: string;
  rows?: string[];
  enabled?: boolean;
  viewportReady?: () => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const position = useRef<ReturnType<typeof sessionScrollPosition> | undefined>(undefined);
  useLayoutEffect(() => {
    const element = viewport.current!;
    if (!reveal) restoreSessionScrollAnchor(element, position.current, "all");
    position.current = sessionScrollPosition(element, "all");
    if (viewportReady) requestAnimationFrame(viewportReady);
  });
  useLayoutEffect(() => {
    const element = viewport.current!;
    return observeWindowedSessionRows(element, () => {
      position.current = sessionScrollPosition(element, "all");
    });
  }, []);
  return (
    <div
      data-windowed-session-viewport
      ref={viewport}
      onScroll={(event) => {
        position.current = sessionScrollPosition(event.currentTarget, "all");
      }}
    >
      <WindowedSessionRows
        enabled={enabled}
        items={rows}
        rowKey={(item) => item}
        estimate={32}
        viewport={viewport}
        revealKey={reveal}
        listLabel="Sessions"
        render={(value) => <Row value={value} />}
      />
    </div>
  );
}

const getViewport = () => document.querySelector<HTMLElement>("[data-windowed-session-viewport]")!;
const button = (name: string) => screen.getByRole("button", { name });
async function scrollTo(top: number) {
  await act(async () => {
    const viewport = getViewport();
    viewport.scrollTop = top;
    fireEvent.scroll(viewport);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

describe("windowed session rows", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.hasAttribute("data-windowed-session-viewport") ? 320 : 32;
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const viewport = this.closest<HTMLElement>("[data-windowed-session-viewport]");
        if (this === viewport) return rect(0, 320);
        const row = this.closest<HTMLElement>("[data-windowed-session-key]");
        return rect(
          (Number.parseFloat(row?.style.top ?? "") || 0) - (viewport?.scrollTop ?? 0),
          32,
        );
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("mounts content for the first frame, caps a 6,000-row list, and reveals only on request", async () => {
    let firstFrame: number | undefined;
    const view = render(
      <Catalog
        viewportReady={() => {
          firstFrame ??= within(screen.getByRole("list", { name: "Sessions" })).getAllByRole(
            "listitem",
          ).length;
        }}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(firstFrame).toBeGreaterThan(0);
    expect(firstFrame).toBeLessThan(25);
    expect(screen.queryByRole("button", { name: "5999" })).toBeNull();
    await scrollTo(32 * 2000);
    expect(button("2000")).toBeTruthy();
    const row = button("2000").closest('[role="listitem"]');
    expect(row?.parentElement).toBe(screen.getByRole("list", { name: "Sessions" }));
    expect(row).toHaveAttribute("aria-posinset", "2001");
    expect(row).toHaveAttribute("aria-setsize", "6000");
    expect(screen.getAllByRole("listitem").length).toBeLessThan(25);
    view.rerender(<Catalog reveal="5999" />);
    expect(button("5999")).toBeTruthy();
    expect(getViewport().scrollTop).toBeGreaterThan(32 * 5900);
  });

  it.each(["focus", "context menu", "more menu", "rename", "drag"])(
    "keeps a row mounted while it owns %s and releases it afterward",
    async (interaction) => {
      render(<Catalog />);
      const row = button("3");
      const outside = document.createElement("button");
      document.body.append(outside);
      if (interaction === "focus") act(() => row.focus());
      if (interaction === "context menu" || interaction === "rename") fireEvent.contextMenu(row);
      if (interaction === "more menu") fireEvent.click(row);
      if (interaction === "drag") fireEvent.dragStart(row);
      if (interaction === "rename") {
        fireEvent.click(button("Rename 3"));
        fireEvent.change(screen.getByRole("textbox", { name: "Draft 3" }), {
          target: { value: "unfinished" },
        });
      }

      await scrollTo(32 * 2000);
      expect(button("3")).toBe(row);
      if (interaction === "focus") {
        expect(document.activeElement).toBe(row);
        act(() => outside.focus());
      }
      if (interaction === "context menu" || interaction === "more menu") {
        expect(button("Rename 3")).toBeTruthy();
        fireEvent.click(button("Rename 3"));
      }
      if (interaction === "rename")
        expect(screen.getByRole("textbox", { name: "Draft 3" })).toHaveValue("unfinished");
      if (screen.queryByRole("dialog")) fireEvent.click(button("Close"));
      if (interaction === "drag") fireEvent.dragEnd(row);
      expect(screen.queryByRole("button", { name: "3" })).toBeNull();
      outside.remove();
    },
  );

  it.each([
    ["insert one", (rows: string[]) => ["new", ...rows]],
    [
      "insert twenty",
      (rows: string[]) => [...Array.from({ length: 20 }, (_, index) => `new-${index}`), ...rows],
    ],
    ["remove fifty", (rows: string[]) => rows.slice(50)],
    [
      "reorder the current group",
      (rows: string[]) => [...rows.slice(220, 260), ...rows.slice(0, 220), ...rows.slice(260)],
    ],
  ])("keeps the same visible ID and offset after %s", async (_, update) => {
    const rows = items.slice(0, 362);
    const view = render(<Catalog rows={rows} />);
    await scrollTo(32 * 150 + 7);
    const anchor = button("150");
    const previous = anchor.getBoundingClientRect().top;
    view.rerender(<Catalog rows={update(rows)} />);
    expect(button("150")).toBe(anchor);
    expect(anchor.getBoundingClientRect().top).toBe(previous);
  });

  it.each([true, false])("leaves ordinary navigation keys alone (windowing %s)", (enabled) => {
    render(<Catalog enabled={enabled} rows={items.slice(0, 200)} />);
    const row = button("3");
    act(() => row.focus());
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
      expect(fireEvent.keyDown(row, { key })).toBe(true);
      expect(document.activeElement).toBe(row);
    }
  });
});
