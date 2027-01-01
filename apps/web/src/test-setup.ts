import "@testing-library/jest-dom/vitest";

// Resizable panels observe their layout container in the browser.
if (typeof window !== "undefined" && !window.ResizeObserver) {
  window.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
