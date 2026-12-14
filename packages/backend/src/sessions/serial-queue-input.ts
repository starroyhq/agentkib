import path from "node:path";
import {
  DSH_IMAGE_TYPES,
  SESSION_ATTACHMENT_RASTER_TYPES,
  type DshBridgePromptPart,
  sessionMessageFits,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import { checkedAcpPrompt, queuedAcpPrompt } from "../acp-prompt-attachments";

const nativeAttachment = z
  .object({
    attachmentId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    mediaType: z.string().min(1).max(128),
  })
  .passthrough();
export const dshNativeQueueContent = z
  .array(
    z.union([
      z.strictObject({ type: z.literal("text"), text: z.string() }),
      z.strictObject({ type: z.enum(["image", "file"]), attachment: nativeAttachment }),
    ]),
  )
  .min(1)
  .max(32);
export const dshPromptContentSchema: z.ZodType<DshBridgePromptPart[]> = z
  .array(
    z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("text"), text: z.string().refine(sessionMessageFits) }),
      z.strictObject({
        type: z.literal("image"),
        path: z.string().min(1).max(4096).refine(path.isAbsolute),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        size: z
          .number()
          .int()
          .positive()
          .max(25 * 1024 * 1024),
        mediaType: z.enum(DSH_IMAGE_TYPES),
        name: z.string().min(1).max(255),
      }),
    ]),
  )
  .min(1)
  .max(32);

const dshQueuedInputSchema = dshPromptContentSchema.refine((parts) =>
  parts.some((part) => part.type === "image" || part.text.trim()),
);

export function serialQueueInput(input: unknown, text: string | undefined, structured: boolean) {
  if (input !== undefined) {
    if (!structured || text !== undefined) throw new Error("invalid-queue-input");
    return dshQueuedInputSchema.parse(input);
  }
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text, "utf8") > 64 * 1024)
    throw new Error("invalid-text");
  return text;
}

export function acpQueueInput(input: unknown, text: string | undefined) {
  if (input === undefined) return serialQueueInput(undefined, text, false);
  if (text !== undefined) throw new Error("invalid-queue-input");
  return checkedAcpPrompt(input, queuedAcpPrompt);
}

export function assertQueuedAcpAttachments(input: unknown, requiresAttachments: boolean) {
  if (!requiresAttachments && typeof input === "string") return;
  if (!requiresAttachments) throw new Error("invalid_attachments");
  checkedAcpPrompt(input, queuedAcpPrompt);
}

export function replaceQueueText(input: unknown, text: string | undefined) {
  if (typeof text !== "string" || !sessionMessageFits(text)) throw new Error("invalid-queue-input");
  const parts = dshNativeQueueContent.safeParse(input).data ?? dshQueuedInputSchema.parse(input);
  const attachments = parts.filter(({ type }) => type !== "text");
  return [{ type: "text" as const, text }, ...attachments];
}

export function serialQueuePreview(input: unknown) {
  if (typeof input === "string")
    return { text: input, input: [{ type: "text" as const, text: input }] };
  const attachments = queuedAcpPrompt.safeParse(input).data;
  if (attachments?.some((part) => part.type === "acpAttachment")) {
    const parts = attachments;
    return {
      text: parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
      input: parts.map((part) =>
        part.type === "text"
          ? part
          : {
              type: SESSION_ATTACHMENT_RASTER_TYPES.includes(part.mime)
                ? ("image" as const)
                : ("file" as const),
            },
      ),
    };
  }
  const parts =
    dshQueuedInputSchema.safeParse(input).data ?? dshNativeQueueContent.safeParse(input).data ?? [];
  const content = parts.map((part) => (part.type === "text" ? part : { type: part.type }));
  return {
    text: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    input: content,
  };
}
