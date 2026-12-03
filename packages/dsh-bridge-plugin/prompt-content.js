import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

// AgentKib's upload limit. DSH applies its own limits when it takes the prompt.
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/**
 * One image for a prompt, read from the AgentKib attachment file. The file must still hold the
 * exact bytes AgentKib checked; otherwise the prompt fails before DSH sees it.
 */
async function attachedImage(part) {
  if (
    typeof part?.path !== "string" ||
    !path.isAbsolute(part.path) ||
    typeof part.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(part.sha256) ||
    !Number.isSafeInteger(part.size) ||
    part.size < 1 ||
    part.size > MAX_ATTACHMENT_BYTES ||
    !IMAGE_TYPES.has(part.mediaType)
  )
    throw new Error("invalid-prompt");
  let handle;
  let data;
  try {
    handle = await open(part.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size !== part.size) throw new Error("attachment-changed");
    data = await handle.readFile();
  } catch (error) {
    throw new Error(
      error?.message === "attachment-changed" ? "attachment-changed" : "attachment-unavailable",
    );
  } finally {
    await handle?.close();
  }
  if (data.length !== part.size || createHash("sha256").update(data).digest("hex") !== part.sha256)
    throw new Error("attachment-changed");
  return {
    type: "image",
    mediaType: part.mediaType,
    data: data.toString("base64"),
    ...(typeof part.name === "string" && part.name ? { name: part.name } : {}),
  };
}

/** DSH's prompt content, with each image's bytes in place of AgentKib's file reference. */
export async function promptContent(
  content,
  allowFileReceipt = false,
  allowNativeAttachment = false,
) {
  if (!Array.isArray(content) || !content.length || content.length > 32)
    throw new Error("invalid-prompt");
  const parts = [];
  for (const part of content) {
    if (part?.type === "text" && typeof part.text === "string")
      parts.push({ type: "text", text: part.text });
    else if (
      allowNativeAttachment &&
      ["image", "file"].includes(part?.type) &&
      /^sha256:[a-f0-9]{64}$/.test(part.attachment?.attachmentId ?? "") &&
      typeof part.attachment.mediaType === "string"
    )
      parts.push({ type: part.type, attachment: part.attachment });
    else if (part?.type === "image") parts.push(await attachedImage(part));
    else if (
      allowFileReceipt &&
      part?.type === "file" &&
      typeof part.receiptId === "string" &&
      part.receiptId.length > 0 &&
      part.receiptId.length <= 256
    )
      parts.push({ type: "file", receiptId: part.receiptId });
    else throw new Error("invalid-prompt");
  }
  return parts;
}

/** DSH refuses an image it cannot take: a model without image input, or one over its limits. */
export function attachmentRefusal(error) {
  if (error?.code !== "session/attachment-invalid") return error;
  return new Error(
    error.details?.reason === "MODEL_DOES_NOT_SUPPORT_IMAGES"
      ? "model-images-unsupported"
      : "attachment-invalid",
  );
}
