// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { SafeMarkdown } from "@agentkib/session-ui";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

afterEach(cleanup);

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
  (literal) => {
    const { container } = render(<SafeMarkdown text={transcript} literal={literal} />);
    expect(container.querySelectorAll("img, iframe, style, script, base, form")).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Transcript" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Markdown image" })).toHaveTextContent("Markdown image");
    expect(container.querySelector("pre code")).toHaveTextContent('<img alt="Code example">');
  },
);
