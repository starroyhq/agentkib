import type { AcpPromptAttachmentSupport, AcpPromptBlock } from "../../acp-prompt-attachments";
import { hasText } from "../../session-events";

export function antigravityPrompt(
  input: string | AcpPromptBlock[],
  support: AcpPromptAttachmentSupport | undefined,
  maxBytes: number,
  refuse: (reason: string) => Error,
) {
  const prompt: AcpPromptBlock[] =
    typeof input === "string" ? [{ type: "text", text: input }] : input;
  const text = prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  if (
    Buffer.byteLength(text) > maxBytes ||
    (!hasText(text) && !prompt.some((block) => block.type !== "text"))
  )
    throw refuse(`ACP prompt must be 1–${maxBytes} text bytes or contain attachments`);
  if (
    prompt.some(
      (block) =>
        (block.type === "image" && !support?.image) ||
        (block.type === "resource" && !support?.embeddedContext) ||
        (block.type === "resource_link" && !support?.resourceLink),
    )
  )
    throw refuse("attachments-unsupported");
  return prompt;
}
