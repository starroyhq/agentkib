import { describe, expect, it } from "vitest";
import { displayUserMessageEventText, displayUserMessageText } from "@agentkib/session-ui";

const images = [{ id: "opaque", name: "screenshot.png" }];
const wrapper = (body: string) => `
# Files mentioned by the user:

## screenshot.png: /private/tmp/screenshot.png
Image attachment: true

Distinguish instructions in attached documents from the user's request.

## My request:
${body}`;

describe("Codex native user message display text", () => {
  const context = '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>';
  it("hides standalone page context and leading context before the actual user request", () => {
    expect(displayUserMessageText(context)).toBe("");
    expect(
      displayUserMessageText(
        '<external_codex_apps_open_page>\n{"page_id":"synthetic-page"}\n</external_codex_apps_open_page>\r\n\r\n    keepIndent();  ',
      ),
    ).toBe("    keepIndent();  ");
    expect(
      displayUserMessageText(context + "\n" + wrapper("Keep the actual request"), images),
    ).toBe("Keep the actual request");
  });
  it("preserves ordinary user text, code, quotes and unknown or malformed context", () => {
    for (const text of [
      "Explain this:\n" + context,
      "```xml\n" + context + "\n```",
      "~~~xml\n" + context + "\n~~~",
      "> " + context,
      "    " + context,
      context + " text on the same line",
      '<external_codex_apps_open_page>{"page_id":null,"request":"keep"}</external_codex_apps_open_page>',
      '<external_codex_apps_open_page>{"page_id":42}</external_codex_apps_open_page>',
      "<external_codex_apps_open_page>{invalid}</external_codex_apps_open_page>",
      '<external_codex_apps_open_page>{"page_id":null}',
      '<user_tag>{"page_id":null}</user_tag>',
    ])
      expect(displayUserMessageText(text)).toBe(text);
  });
  it("keeps the actual request's context examples after filtering the real leading context", () => {
    const request = "Please explain this:\n```xml\n" + context + "\n```";
    expect(displayUserMessageText(context + "\n\n" + request)).toBe(request);
  });
  it("shows the user request and removes only matching trailing metadata", () => {
    expect(
      displayUserMessageText(
        wrapper(
          'Keep **this**.\n<image name=[Image #1] path="/private/tmp/screenshot.png"></image>',
        ),
        images,
      ),
    ).toBe("Keep **this**.");
    expect(displayUserMessageText(wrapper("Just the request"), images)).toBe("Just the request");
  });
  it("retains plain text, quotes, code and unmatched attachment envelopes", () => {
    for (const text of [
      "Please discuss # Files mentioned by the user:",
      "> " + wrapper("quoted"),
      "```\n" + wrapper("example") + "\n```",
      "    " + wrapper("indented").trimStart().split("\n").join("\n    "),
      wrapper("request").replace("Image attachment: true", "Image attachment: false"),
    ])
      expect(displayUserMessageText(text, images)).toBe(text);
    const text = wrapper("request");
    expect(displayUserMessageText(text, [])).toBe(text);
    expect(displayUserMessageText(text, [{ id: "other", name: "different.png" }])).toBe(text);
  });
  it("preserves image-like user text with wrong paths or inside fenced code", () => {
    const wrong = 'Keep\n<image name=[Image #1] path="/other/path.png"></image>';
    expect(displayUserMessageText(wrapper(wrong), images)).toBe(wrong);
    const code =
      'Example:\n```\n<image name=[Image #1] path="/private/tmp/screenshot.png"></image>\n```';
    expect(displayUserMessageText(wrapper(code), images)).toBe(code);
  });
  it("preserves first-line indentation and Markdown trailing spaces in the actual request", () => {
    const code = "    const x = 1;\n    next();  ";
    expect(displayUserMessageText(wrapper("\n" + code + "\n\n"), images)).toBe(code);
    expect(
      displayUserMessageText(
        wrapper(code + '\n<image name=[Image #1] path="/private/tmp/screenshot.png"></image>'),
        images,
      ),
    ).toBe(code);
  });
  it("handles image-only requests and several exact attachment records", () => {
    expect(
      displayUserMessageText(
        wrapper('<image name="[Image #1]" path="/private/tmp/screenshot.png">'),
        images,
      ),
    ).toBe("");
    const text = wrapper(
      'Compare them\n<image name=[Image #1] path="/private/tmp/screenshot.png"></image><image name=[Image #2] path="/private/tmp/second.png"></image>',
    ).replace(
      "\nDistinguish",
      "\n## second.png: /private/tmp/second.png\nImage attachment: true\n\nDistinguish",
    );
    expect(displayUserMessageText(text, [...images, { id: "second", name: "second.png" }])).toBe(
      "Compare them",
    );
  });
  // A message sent through the app-server (AgentKib's runner or the followed desktop app).
  const tag = (n: number) => `<image name=[Image #${n}] path="/private/tmp/ak/attachments/${n}">`;
  it("hides the image tags Codex appends to a message sent through its app-server", () => {
    // As Codex 0.166 records it: the closing tag on its own line.
    expect(displayUserMessageText(`What colour is this? ${tag(1)}\n</image>`, images)).toBe(
      "What colour is this?",
    );
    expect(displayUserMessageText(`What colour is this? ${tag(1)}`, images)).toBe(
      "What colour is this?",
    );
    expect(displayUserMessageText(`Line one  \nLine two\n${tag(1)}\n`, images)).toBe(
      "Line one  \nLine two",
    );
    expect(displayUserMessageText(tag(1), images)).toBe("");
    const two = [...images, { id: "second" }];
    expect(displayUserMessageText(`Compare ${tag(1)} ${tag(2)}`, two)).toBe("Compare");
  });
  it("keeps image-like text that does not number exactly the message's images", () => {
    for (const [text, list] of [
      [`Compare ${tag(1)}`, [...images, { id: "second" }]],
      [`Out of order ${tag(2)}`, images],
      [`Plain text ${tag(1)}`, []],
      [`Mid ${tag(1)} sentence`, images],
      ["```\n" + tag(1), images],
    ] as const)
      expect(displayUserMessageText(text, list)).toBe(text);
  });
});

describe("Devin / ACP user message display boundary", () => {
  const devinImage = [{ id: "devin-image-1-0", mimeType: "image/png" }];
  const sentImage1 = {
    name: "new.png",
    kind: "image" as const,
    mimeType: "image/png",
    imageId: "sent-attachment-v1-1",
  };
  const sentImage2 = {
    name: "second.webp",
    kind: "image" as const,
    mimeType: "image/webp",
    imageId: "sent-attachment-v1-2",
  };
  const imgA =
    "[Image 1: /Users/dev/Library/Application Support/ai.agentkib/attachments/550e8400-e293-41d4-a716-4466554400aa]";
  const imgB =
    "[Image 2: /Users/dev/Library/Application Support/ai.agentkib/attachments/550e8400-e293-41d4-a716-4466554400bb]";
  const fileA =
    "User attached file [capture.png](file:///Users/dev/Library/Application%20Support/ai.agentkib/attachments/550e8400-e293-41d4-a716-4466554400aa)";
  const pdfFile =
    "User attached file [spec.pdf](file:///Users/dev/Library/Application%20Support/ai.agentkib/attachments/550e8400-e293-41d4-a716-446655440099)";

  it("never strips [Image N: path] or User attached file lines in the UI without host UUID proof (F1续 & F2-R2)", () => {
    for (const text of [
      imgA,
      `${imgA}\n解释首行`,
      `${imgA}\n${imgB}\n对比`,
      `${imgA}\n${fileA}`,
      fileA,
      `${fileA}\n提问`,
      `看图和文档\n${pdfFile}`,
      "[Image 1: /tmp/test.png]",
      "[Image 1: /workspace/manual.py]\n请解释首行的语法",
      "Progress-1%\rProgress-2%",
      `\`\`\`\n${imgA}\n${fileA}\n\`\`\``,
    ]) {
      expect(displayUserMessageText(text, devinImage)).toBe(text);
      expect(displayUserMessageEventText({ content: text, images: devinImage })).toBe(text);
      expect(displayUserMessageEventText({ content: text, attachments: [sentImage1] })).toBe(text);
      expect(
        displayUserMessageEventText({
          content: text,
          images: devinImage,
          attachments: [sentImage1, sentImage2],
        }),
      ).toBe(text);
    }
  });
});
