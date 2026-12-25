import path from "node:path";
import {
  DSH_IMAGE_TYPES,
  SESSION_ATTACHMENT_RASTER_TYPES,
  type DshBridgePromptPart,
  sessionMessageFits,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import {
  checkedAcpPrompt,
  checkedQueuedAcpPrompt,
  queuedAcpPrompt,
} from "../acp-prompt-attachments";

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

const codexStoredInput = z
  .array(
    z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("text"),
        text: z.string().min(1),
        text_elements: z.tuple([]).optional(),
      }),
      z.strictObject({
        type: z.literal("localImage"),
        path: z.string().min(1).refine(path.isAbsolute),
      }),
      z.strictObject({
        type: z.literal("computerPath"),
        kind: z.enum(["file", "directory"]),
        workspaceRelativePath: z.string().min(1),
      }),
      z.strictObject({ type: z.literal("skill"), id: z.string().min(1) }),
    ]),
  )
  .min(1)
  .max(32);

/** A receipt's mode alone cannot establish that a row belongs to a different upload flow. */
export function hasNativeSerialQueueInput(
  mode: "codex-managed" | "dsh-follower",
  input: unknown,
  requiresAttachments: unknown,
) {
  const parts =
    mode === "codex-managed"
      ? codexStoredInput.safeParse(input).data
      : (dshQueuedInputSchema.safeParse(input).data ?? dshNativeQueueContent.safeParse(input).data);
  return (
    !!parts &&
    parts.some((part) => part.type !== "text" || part.text.trim()) &&
    parts.some((part) => part.type !== "text") === requiresAttachments
  );
}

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
  // Pre-queue runtimes pass arrays directly to the native prompt decoder. A
  // distinct type keeps even a valid file-only row from being sent on downgrade.
  return checkedAcpPrompt(input, queuedAcpPrompt).map((part) =>
    part.type === "text" ? part : { ...part, type: "acpQueuedAttachmentV1" as const },
  );
}

export function assertQueuedAcpAttachments(input: unknown, requiresAttachments: boolean) {
  if (requiresAttachments === false && typeof input === "string") return;
  if (requiresAttachments !== true) throw new Error("invalid_attachments");
  return checkedQueuedAcpPrompt(input);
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
  if (Array.isArray(input) && input.some((part) => part?.type === "acpQueuedAttachmentV1")) {
    let parts;
    try {
      parts = checkedQueuedAcpPrompt(input);
    } catch {
      // A damaged row must remain visible without exposing any raw references.
      return { text: "", input: [] };
    }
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

export const codexQueueParts = z
  .array(z.looseObject({ type: z.string().min(1).max(64) }))
  .min(1)
  .max(32);

export function codexQueueInput(input: unknown, text: string | undefined) {
  if (input === undefined) return serialQueueInput(undefined, text, false);
  if (text !== undefined) throw new Error("invalid-queue-input");
  const parts = codexQueueParts.parse(input);
  if (Buffer.byteLength(JSON.stringify(parts), "utf8") > 256 * 1024)
    throw new Error("invalid-queue-input");
  return parts;
}

/** Use the same durable input for admission and its write-boundary proof. */
export function serialQueueAddition(
  { input, text }: { input?: unknown; text?: string },
  mode: "native-app" | "structured" | "acp" | "text",
) {
  const content =
    mode === "native-app"
      ? codexQueueInput(input, text)
      : mode === "acp"
        ? acpQueueInput(input, text)
        : serialQueueInput(input, text, mode === "structured");
  return {
    input: content,
    requiresAttachments:
      Array.isArray(content) &&
      (mode !== "native-app" || content.some(({ type }) => type !== "text")),
  };
}

export function codexQueuePreview(input: unknown) {
  if (typeof input === "string") return serialQueuePreview(input);
  const parts = codexQueueParts.safeParse(input).data ?? [];
  const content = parts.map(({ type, text }) =>
    type === "text" && typeof text === "string"
      ? { type, text }
      : { type: ["localImage", "computerPath", "skill"].includes(type) ? type : "file" },
  );
  return {
    text: content.flatMap((part) => ("text" in part ? [part.text] : [])).join("\n"),
    input: content,
  };
}
