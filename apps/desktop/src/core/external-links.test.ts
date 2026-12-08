// @vitest-environment jsdom

import { expect, it, vi } from "vitest";
import { openActivatedExternalLink } from "./external-links";

function activation(href: string, attributes: Record<string, string> = {}) {
  const anchor = document.createElement("a");
  anchor.setAttribute("href", href);
  anchor.target = "_blank";
  for (const [name, value] of Object.entries(attributes)) anchor.setAttribute(name, value);
  const text = document.createElement("span");
  anchor.append(text);
  return {
    target: text,
    type: "click",
    button: 0,
    defaultPrevented: false,
    isTrusted: true,
    preventDefault: vi.fn(),
  };
}

it.each([
  ["http://127.0.0.1:53440/vnc.html", "click", 0],
  ["https://example.test/document", "auxclick", 1],
] as const)("opens an activated HTTP(S) link externally", (url, type, button) => {
  const event = { ...activation(url), type, button };
  const open = vi.fn().mockResolvedValue(undefined);
  openActivatedExternalLink(event, open);
  expect(event.preventDefault).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledExactlyOnceWith(url);
});

it("leaves ordinary navigation, downloads, and untrusted activations to their existing handlers", () => {
  const open = vi.fn().mockResolvedValue(undefined);
  for (const event of [
    activation("https://example.test/document", { download: "" }),
    activation("https://example.test/document", { target: "_self" }),
    activation("/settings"),
    activation("file:///tmp/fixture.txt"),
    { ...activation("https://example.test/document"), isTrusted: false },
    { ...activation("https://example.test/document"), defaultPrevented: true },
  ]) {
    openActivatedExternalLink(event, open);
    expect(event.preventDefault).not.toHaveBeenCalled();
  }
  expect(open).not.toHaveBeenCalled();
});
