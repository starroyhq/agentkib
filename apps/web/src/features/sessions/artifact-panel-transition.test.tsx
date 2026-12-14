import { act, cleanup, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactPanel, ArtifactWorkspace, SessionPlatformProvider } from "@agentkib/session-ui";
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

function renderDock({ reduced = false, releaseOnClose = false } = {}) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      query === "(min-width: 1280px)" || (reduced && query === "(prefers-reduced-motion: reduce)"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const slides: { element: HTMLElement; onfinish: (() => void) | null; cancel: () => void }[] = [];
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value: function (this: HTMLElement) {
      const motion = { element: this, onfinish: null, cancel: vi.fn() };
      slides.push(motion);
      return motion;
    },
  });
  const view = (open: boolean, content = "Loading") => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <ArtifactWorkspace
        browser={
          <ArtifactPanel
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
  return {
    slides,
    update: (open: boolean, content?: string) => rerender(view(open, content)),
    column: () => container.querySelector("#conversation-files"),
  };
}

it("moves the dock once, even if the file list arrives mid-slide, and keeps it until exit finishes", () => {
  const { slides, update, column } = renderDock();
  update(true);
  expect(slides).toHaveLength(1);
  expect(slides[0].element).toBe(column());
  expect(screen.getByText("Loading")).toBeVisible();
  update(true, "report.txt");
  expect(screen.getByText("report.txt")).toBeVisible();
  expect(slides).toHaveLength(1);
  act(() => slides[0].onfinish?.());
  update(false, "Empty");
  expect(slides).toHaveLength(2);
  expect(screen.getByText("report.txt")).toBeVisible();
  expect(slides[1].element).toBe(column());
  act(() => slides[1].onfinish?.());
  expect(column()).toBeNull();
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
