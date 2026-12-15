// @vitest-environment node
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sessionAttachmentMarkdown } from "@agentkib/runtime-protocol";
import { displayUserMessageEventText } from "@agentkib/session-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACP_INLINE_ATTACHMENT_LIMIT,
  acpPromptInput,
} from "../../../packages/backend/src/acp-prompt-attachments";
import type { ConversationEvent } from "../../../packages/backend/src/session-events";
import { sanitizeSessionText } from "../../../packages/backend/src/session-handoff";
import { MAX_SESSION_IMAGE_BYTES } from "../../../packages/backend/src/session-images";
import { SessionSentAttachments } from "../../../packages/backend/src/session-sent-attachments";
import { AttachmentStore } from "../electron/main/web/attachments";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHxoAAAAASUVORK5CYII=";
const png = Buffer.from(PNG, "base64");

function event(
  content: string,
  kind: ConversationEvent["kind"] = "user-message",
): ConversationEvent {
  return {
    id: "message",
    kind,
    timestamp: null,
    content,
    attachment_count: 0,
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    truncated: false,
  };
}

function fileIn(line: string): string {
  return fileURLToPath(line.slice(line.lastIndexOf("](file:") + 2, -1));
}

describe("sent message attachment projection", () => {
  let root: string;
  let workspace: string;
  let store: AttachmentStore;
  let reader: SessionSentAttachments;
  const sessionId = "native-turn-session";

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "ak-sent-attachments-")));
    workspace = path.join(root, "workspace");
    await mkdir(workspace);
    store = new AttachmentStore(path.join(root, "attachments"));
    reader = new SessionSentAttachments(root, {});
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function upload(name: string, mime: string, bytes: Buffer, session = sessionId) {
    const owner = { deviceId: "desktop", sessionId: session };
    return store.upload(
      (async function* () {
        yield bytes;
      })(),
      owner,
      name,
      mime,
      () => {},
    );
  }
  function read(imageId: string, session = sessionId) {
    return reader.image({ operation: "session-image", sessionId: session, imageId });
  }

  it("projects a terminal upload the same way in pages, live snapshots and individual items", async () => {
    const image = await upload("screenshot.png", "image/png", png);
    const input = await store.inputForTerminal(
      "desktop",
      sessionId,
      [image.id],
      "Check this",
      workspace,
      "request-one",
    );
    const message = event(input.text);
    const projected = reader.project(sessionId, { events: [message] }).events[0]!;
    expect(projected).toEqual({
      ...message,
      content: "Check this",
      attachment_count: 1,
      attachments: [
        {
          name: image.name,
          kind: "image",
          mimeType: "image/png",
          size: png.length,
          available: true,
          imageId: expect.stringMatching(/^sent-attachment-v1-/),
        },
      ],
    });
    expect(reader.project(sessionId, { items: [message] }).items[0]).toEqual(projected);
    expect(reader.project(sessionId, message)).toEqual(projected);
    const imageId = projected.attachments![0]!.imageId!;
    expect(read(imageId)).toEqual({ mimeType: "image/png", base64: PNG });
    expect(() => read(imageId, "another-session")).toThrow("session-image-unavailable");
    const copyFile = fileIn(input.text.split("\n").at(-1)!);
    await unlink(copyFile);
    expect(reader.project(sessionId, message).attachments).toEqual([
      {
        name: image.name,
        kind: "image",
        mimeType: "image/png",
        size: png.length,
        available: false,
      },
    ]);
    expect(() => read(imageId)).toThrow("session-image-unavailable");
  });

  it("projects multiple exact lines inside a redacted body, preserving the surrounding text", async () => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    const first = await upload("notes [today].txt", "text/plain", Buffer.from("notes"));
    const second = await upload("screenshot.png", "image/png", png);
    const input = await store.inputForTerminal(
      "desktop",
      sessionId,
      [first.id, second.id],
      "",
      workspace,
      "request-two",
    );
    const [firstLine, secondLine] = input.text.split("\n\n");
    const body = sanitizeSessionText(`before\n${firstLine}\n${secondLine}\nafter`, { value: 0 });
    const item = reader.project(sessionId, event(body));
    expect(item.content).toBe("before\nafter");
    expect(item.attachments).toEqual([
      { name: first.name, kind: "file", mimeType: "text/plain", size: first.size, available: true },
      {
        name: second.name,
        kind: "image",
        mimeType: "image/png",
        size: second.size,
        available: true,
        imageId: expect.any(String),
      },
    ]);
  });

  it("leaves incomplete and unproven attachment lines as ordinary text", async () => {
    const genuine = await upload("image.png", "image/png", png);
    const input = await store.inputForTerminal(
      "desktop",
      sessionId,
      [genuine.id],
      "",
      workspace,
      "request-three",
    );
    const outside = path.join(workspace, "other.png");
    const inventedDirectory = path.join(workspace, ".agentkib-attachment-" + randomUUID());
    await mkdir(inventedDirectory);
    await writeFile(outside, png);
    await writeFile(path.join(inventedDirectory, genuine.id + ".png"), png);
    const waiting = await upload("draft.png", "image/png", png);
    const target = pathToFileURL(fileIn(input.text)).href;
    for (const body of [
      "User attached file image.png",
      sessionAttachmentMarkdown(genuine.name, pathToFileURL(outside).href),
      sessionAttachmentMarkdown(
        genuine.name,
        pathToFileURL(path.join(inventedDirectory, genuine.id + ".png")).href,
      ),
      sessionAttachmentMarkdown(
        genuine.name,
        target.replace("/" + genuine.id, "/other/../" + genuine.id),
      ),
      sessionAttachmentMarkdown("different.png", target),
      sessionAttachmentMarkdown(
        waiting.name,
        pathToFileURL(path.join(root, "attachments", waiting.id)).href,
      ),
    ])
      expect(reader.project(sessionId, event(body))).toEqual(event(body));
    expect(reader.project("another-session", event(input.text))).toEqual(event(input.text));
    expect(reader.project(sessionId, event(input.text, "agent-message"))).toEqual(
      event(input.text, "agent-message"),
    );
  });

  it("uses the host upload index for nonterminal sends and bounds image previews", async () => {
    const image = await upload(
      "oversize.png",
      "image/png",
      Buffer.alloc(MAX_SESSION_IMAGE_BYTES + 1),
    );
    const input = await store.input("desktop", sessionId, [image.id], "", "link");
    const projected = reader.project(sessionId, event(String(input[0]?.text)));
    expect(projected).toMatchObject({
      content: null,
      attachment_count: 1,
      attachments: [{ name: image.name, kind: "image", available: false, size: image.size }],
    });
    expect(projected.attachments![0]!.imageId).toBeUndefined();
  });

  it("recognizes a LAN host upload from the trusted desktop profile", async () => {
    const electron = path.join(root, "electron");
    store = new AttachmentStore(path.join(electron, "web-lan", "attachments"));
    reader = new SessionSentAttachments(root, {
      AGENTKIB_HOST_ATTACHMENTS_DIRS: JSON.stringify([path.join(electron, "web", "attachments")]),
    });
    const file = await upload("notes.txt", "text/plain", Buffer.from("notes"));
    const input = await store.input("desktop", sessionId, [file.id], "", "link");
    expect(reader.project(sessionId, event(String(input[0]?.text))).attachments).toEqual([
      { name: file.name, kind: "file", mimeType: "text/plain", size: file.size, available: true },
    ]);
  });

  it("preserves pasted old image A marker across 614400B inline, 614401B resource_link, and terminal B uploads (F1续)", async () => {
    const oldA = await upload("capture.png", "image/png", png);
    const oldALine = `[Image 1: ${path.join(root, "attachments", oldA.id)}]`;

    const inlineBytes = Buffer.alloc(ACP_INLINE_ATTACHMENT_LIMIT);
    png.copy(inlineBytes);
    const inlineB = await upload("inline-b.png", "image/png", inlineBytes);
    const inlineInput = await store.input("desktop", sessionId, [inlineB.id], oldALine, "acp");
    const inlineBlocks = await acpPromptInput(root, oldALine, inlineInput, {
      image: true,
      embeddedContext: false,
      resourceLink: true,
    });
    expect(inlineBlocks.map((block) => block.type)).toEqual(["text", "image"]);
    const inlineText = inlineBlocks
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n\n");
    const inlineProjected = reader.project(sessionId, event(inlineText));
    expect(inlineProjected.content).toBe(oldALine);
    expect(inlineProjected.attachments).toBeUndefined();
    expect(displayUserMessageEventText(inlineProjected)).toBe(oldALine);

    const overLimitBytes = Buffer.alloc(ACP_INLINE_ATTACHMENT_LIMIT + 1);
    png.copy(overLimitBytes);
    const linkB = await upload("new.png", "image/png", overLimitBytes);
    const linkInput = await store.input("desktop", sessionId, [linkB.id], oldALine, "acp");
    const linkBlocks = await acpPromptInput(root, oldALine, linkInput, {
      image: true,
      embeddedContext: false,
      resourceLink: true,
    });
    expect(linkBlocks.map((block) => block.type)).toEqual(["text", "resource_link", "text"]);
    const linkText = linkBlocks
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n\n");
    const linkProjected = reader.project(sessionId, event(linkText));
    expect(linkProjected.content).toBe(oldALine);
    expect(displayUserMessageEventText(linkProjected)).toBe(oldALine);
    expect(linkProjected.attachments).toEqual([
      {
        name: "new.png",
        kind: "image",
        mimeType: "image/png",
        size: overLimitBytes.length,
        available: true,
        imageId: expect.stringMatching(/^sent-attachment-v1-/),
      },
    ]);

    const termB = await upload("B.png", "image/png", png);
    const termInput = await store.inputForTerminal(
      "desktop",
      sessionId,
      [termB.id],
      oldALine,
      workspace,
      "request-f1-term",
    );
    const termProjected = reader.project(sessionId, event(termInput.text));
    expect(termProjected.content).toBe(oldALine);
    expect(displayUserMessageEventText(termProjected)).toBe(oldALine);
    expect(termProjected.attachments).toEqual([
      {
        name: "B.png",
        kind: "image",
        mimeType: "image/png",
        size: png.length,
        available: true,
        imageId: expect.stringMatching(/^sent-attachment-v1-/),
      },
    ]);
  });

  it("strips [Image N: path] markers only when upload UUID and canonical/redacted/terminal path match this event's projected images", async () => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);

    const b1 = await upload("first.png", "image/png", png);
    const b2 = await upload("second.png", "image/png", png);
    const pdf = await upload("spec.pdf", "application/pdf", Buffer.from("%PDF-1.4"));
    const oldA = await upload("capture.png", "image/png", png);

    const hostLink1 = String(
      (await store.input("desktop", sessionId, [b1.id], "", "link"))[0]?.text,
    );
    const hostLink2 = String(
      (await store.input("desktop", sessionId, [b2.id], "", "link"))[0]?.text,
    );
    const pdfLink = String(
      (await store.input("desktop", sessionId, [pdf.id], "", "link"))[0]?.text,
    );
    const b1Path = path.join(root, "attachments", b1.id);
    const b2Path = path.join(root, "attachments", b2.id);
    const b1Redacted = sanitizeSessionText(b1Path, { value: 0 });
    const b1Url = pathToFileURL(b1Path).href;
    const oldAPath = path.join(root, "attachments", oldA.id);

    // Genuine host B1 (leading, trailing, image-only, $HOME-redacted, file:// URL, preserved indent)
    const imageOnlyProjected = reader.project(
      sessionId,
      event(`[Image 1: ${b1Path}]\n\n${hostLink1}`),
    );
    expect(imageOnlyProjected.content).toBe(null);
    expect(displayUserMessageEventText(imageOnlyProjected)).toBe("");
    const mixedProjected = reader.project(
      sessionId,
      event(`[Image 1: ${b1Path}]\n\n    keepIndent();  \n${hostLink1}`),
    );
    expect(mixedProjected.content).toBe("    keepIndent();  ");
    expect(displayUserMessageEventText(mixedProjected)).toBe("    keepIndent();  ");
    expect(
      reader.project(sessionId, event(`请看图\n\n[Image 1: ${b1Path}]\n${hostLink1}`)).content,
    ).toBe("请看图");
    expect(
      reader.project(
        sessionId,
        event(`[Image 1: ${b1Redacted}]\n\nCheck\n${sanitizeSessionText(hostLink1, { value: 0 })}`),
      ).content,
    ).toBe("Check");
    expect(
      reader.project(sessionId, event(`[Image 1: ${b1Url}]\n\nCheck\n${hostLink1}`)).content,
    ).toBe("Check");

    // Multi-image B1 + B2 (multiline and inline space-separated) and mixed PDF + image B1
    expect(
      reader.project(
        sessionId,
        event(
          `[Image 1: ${b1Path}]\n[Image 2: ${b2Path}]\n\n对比两张图\n${hostLink1}\n${hostLink2}`,
        ),
      ).content,
    ).toBe("对比两张图");
    expect(
      reader.project(
        sessionId,
        event(`[Image 1: ${b1Path}] [Image 2: ${b2Path}]\n\n对比\n${hostLink1}\n${hostLink2}`),
      ).content,
    ).toBe("对比");
    const mixedPdf = reader.project(
      sessionId,
      event(`[Image 1: ${b1Path}]\n\n看图和文档\n${pdfLink}\n${hostLink1}`),
    );
    expect(mixedPdf.content).toBe("看图和文档");
    expect(mixedPdf.attachments?.map((item) => [item.kind, item.name])).toEqual([
      ["file", "spec.pdf"],
      ["image", "first.png"],
    ]);

    // Unindexed PDF line stays while verified B1 marker is stripped
    const unindexedPdfLine = sessionAttachmentMarkdown(
      "draft.pdf",
      pathToFileURL(path.join(root, "attachments", randomUUID())).href,
    );
    expect(
      reader.project(
        sessionId,
        event(`[Image 1: ${b1Path}]\n\n看图\n\n${unindexedPdfLine}\n${hostLink1}`),
      ).content,
    ).toBe(`看图\n\n${unindexedPdfLine}`);

    // Genuine terminal copy path strips cleanly while host path for terminal upload is rejected
    const termB = await upload("term.png", "image/png", png);
    const termInput = await store.inputForTerminal(
      "desktop",
      sessionId,
      [termB.id],
      "",
      workspace,
      "request-f1-term-positive",
    );
    const termCopyPath = fileIn(termInput.text);
    expect(
      reader.project(sessionId, event(`[Image 1: ${termCopyPath}]\n\n看终端图\n${termInput.text}`))
        .content,
    ).toBe("看终端图");
    const wrongHostPathForTerm = `[Image 1: ${path.join(root, "attachments", termB.id)}]`;
    expect(
      reader.project(sessionId, event(`${wrongHostPathForTerm}\n${termInput.text}`)).content,
    ).toBe(wrongHostPathForTerm);

    // Simulated native side adding B1's [Image 1] alongside pasted old A's [Image 1] -> keep BOTH
    const duplicateOnes = `[Image 1: ${b1Path}]\n[Image 1: ${oldAPath}]`;
    expect(reader.project(sessionId, event(`${duplicateOnes}\n${hostLink1}`)).content).toBe(
      duplicateOnes,
    );

    // Swapped order, wrong number, invented path, uppercase UUID, non-image upload, fenced, bare CR, prose
    const inventedDir = path.join(workspace, ".agentkib-attachment-" + randomUUID());
    const fencedWithOuter = `为什么会渲染：\n\`\`\`\n[Image 1: ${b1Path}]\n\`\`\``;
    expect(
      reader.project(sessionId, event(`[Image 1: ${b1Path}]\n\n${fencedWithOuter}\n${hostLink1}`))
        .content,
    ).toBe(fencedWithOuter);

    expect(
      reader.project(
        sessionId,
        event(`[Image 1: ${b1Path}]\n\nProgress-1%\rProgress-2%\n${hostLink1}`),
      ).content,
    ).toBe("Progress-1%\rProgress-2%");
    expect(
      reader.project(
        sessionId,
        event(`[Image 1: ${b1Path}]\n\n\`\`\`\nProgress-1%\rProgress-2%\n\`\`\`\n${hostLink1}`),
      ).content,
    ).toBe("```\nProgress-1%\rProgress-2%\n```");

    for (const preserved of [
      `[Image 1: ${oldAPath}]\n解释首行`,
      `[Image 1: ${path.join(inventedDir, b1.id + ".png")}]\n解释`,
      `[Image 1: ${b1Path.replace(b1.id, b1.id.toUpperCase())}]\n解释`,
      `[Image 1: ${b1Path.replace(path.sep + b1.id, `${path.sep}other${path.sep}..${path.sep}${b1.id}`)}]\n解释`,
      `[Image 2: ${b1Path}]\n解释`,
      `\`\`\`\n[Image 1: ${b1Path}]\n\`\`\``,
      `~~~\n[Image 1: ${b1Path}]\n~~~`,
      `    [Image 1: ${b1Path}]`,
      `> [Image 1: ${b1Path}]`,
      `第一段\n[Image 1: ${b1Path}]\n第二段`,
      `Progress-1%\r[Image 1: ${b1Path}]`,
      `\r[Image 1: ${b1Path}]\n正文`,
    ]) {
      expect(reader.project(sessionId, event(`${preserved}\n${hostLink1}`)).content).toBe(
        preserved,
      );
    }

    // Trailing bare CR bordering marker stays intact when link precedes body
    expect(
      reader.project(sessionId, event(`${hostLink1}\n正文\n[Image 1: ${b1Path}]\r`)).content,
    ).toBe(`正文\n[Image 1: ${b1Path}]\r`);

    // Swapped UUID order for 2 projected images is preserved
    const swapped = `[Image 1: ${b2Path}]\n[Image 2: ${b1Path}]\n对比`;
    expect(reader.project(sessionId, event(`${swapped}\n${hostLink1}\n${hostLink2}`)).content).toBe(
      swapped,
    );

    // Non-image PDF upload never strips [Image 1: <pdfPath>]
    const pdfPath = path.join(root, "attachments", pdf.id);
    expect(reader.project(sessionId, event(`[Image 1: ${pdfPath}]\n${pdfLink}`)).content).toBe(
      `[Image 1: ${pdfPath}]`,
    );
  });
});
