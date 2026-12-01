// @vitest-environment jsdom
import { useRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WindowedSessionRows } from "@agentkib/session-ui";

const items = Array.from({ length: 6000 }, (_, index) => String(index));
function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 280,
    width: 280,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

it("mounts a small part of a 6,000-row list and keeps reveal and keyboard order", async () => {
  const viewportHeight = vi
    .spyOn(HTMLElement.prototype, "clientHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return this.dataset.viewport ? 320 : 32;
    });
  const layout = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return this.dataset.viewport
        ? rect(0, 320)
        : rect(-(this.closest<HTMLElement>("[data-viewport]")?.scrollTop ?? 0), 32);
    });
  function Catalog({ reveal }: { reveal?: string }) {
    const viewport = useRef<HTMLDivElement>(null);
    return (
      <div data-viewport="yes" ref={viewport}>
        <WindowedSessionRows
          enabled
          items={items}
          rowKey={(item) => item}
          estimate={32}
          viewport={viewport}
          revealKey={reveal}
          render={(value) => <button data-windowed-session-button>{value}</button>}
        />
      </div>
    );
  }
  try {
    const view = render(<Catalog />);
    expect(screen.getAllByRole("button").length).toBeLessThan(25);
    expect(screen.queryByRole("button", { name: "5999" })).toBeNull();
    const viewport = view.container.querySelector<HTMLElement>("[data-viewport]")!;
    await act(async () => {
      viewport.scrollTop = 32 * 2000;
      fireEvent.scroll(viewport);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(screen.getByRole("button", { name: "2000" })).toBeTruthy();
    expect(screen.getAllByRole("button").length).toBeLessThan(25);
    view.rerender(<Catalog reveal="5999" />);
    const last = screen.getByRole("button", { name: "5999" });
    last.focus();
    fireEvent.keyDown(last, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "5998" }));
    expect(viewport.scrollTop).toBeGreaterThan(32 * 5900);
    expect(screen.queryByRole("button", { name: "2000" })).toBeNull();
  } finally {
    viewportHeight.mockRestore();
    layout.mockRestore();
  }
});
