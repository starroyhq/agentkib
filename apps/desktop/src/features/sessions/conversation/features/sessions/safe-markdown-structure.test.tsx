// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { SafeMarkdown } from "@agentkib/session-ui";
import { deferred } from "@/test/deferred";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseMarkdownTree } from "../../../../../../../../packages/session-ui/src/markdown-parse";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const onRendered = vi.fn();

class MarkdownWorker {
  onmessage?: (event: { data: unknown }) => void;

  postMessage({ id, text, literal }: { id: number; text: string; literal: boolean }) {
    this.onmessage?.({ data: { id, value: parseMarkdownTree(text, literal) } });
    onRendered();
  }
}

const transcript = [
  "# Transcript",
  "A normal **Markdown** message.",
  '<img src="./sample.png" alt="HTML image">',
  '<iframe title="Document example"></iframe>',
  "<style></style>",
  '<script type="application/json">{"sample":true}</script>',
  '<base href="/examples/">',
  "<form><label>Example <input name=sample></label></form>",
  "![Markdown image](./sample.png)",
  '```html\n<img alt="Code example">\n```',
].join("\n\n");

it.each([false, true])(
  "keeps active elements out of transcript Markdown (literal: %s)",
  async (literal) => {
    const rendered = deferred<void>();
    onRendered.mockImplementation(() => rendered.resolve());
    vi.stubGlobal("Worker", MarkdownWorker);
    const { container } = render(<SafeMarkdown text={transcript} literal={literal} />);
    await act(async () => rendered.promise);
    expect(container.querySelectorAll("img, iframe, style, script, base, form")).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Transcript" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Markdown image" })).toHaveTextContent("Markdown image");
    expect(container.querySelector("pre code")).toHaveTextContent('<img alt="Code example">');
  },
);
