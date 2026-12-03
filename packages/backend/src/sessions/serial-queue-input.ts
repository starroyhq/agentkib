import path from "node:path";
import { type DshBridgePromptPart, sessionMessageFits } from "@agentkib/runtime-protocol";
import { z } from "zod";

export const dshQueuedInputSchema: z.ZodType<DshBridgePromptPart[]> = z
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
        mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
        name: z.string().min(1).max(255),
      }),
    ]),
  )
  .min(1)
  .max(32)
  .refine((parts) => parts.some((part) => part.type === "image" || part.text.trim()));

export function serialQueueInput(input: unknown, text: string | undefined, structured: boolean) {
  if (input !== undefined) {
    if (!structured || text !== undefined) throw new Error("invalid-queue-input");
    return dshQueuedInputSchema.parse(input);
  }
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text, "utf8") > 64 * 1024)
    throw new Error("invalid-text");
  return text;
}

export function serialQueuePreview(input: unknown) {
  if (typeof input === "string")
    return { text: input, input: [{ type: "text" as const, text: input }] };
  const loaded = dshQueuedInputSchema.safeParse(input);
  const content = loaded.success
    ? loaded.data.map((part) => (part.type === "text" ? part : { type: "image" as const }))
    : [];
  return {
    text: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    input: content,
  };
}
