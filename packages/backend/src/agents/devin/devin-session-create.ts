import { z } from "zod";
import { DEVIN_MAX_PROMPT_BYTES, DEVIN_PERMISSION_MODES } from "./devin-managed-runner";

/** Devin stores a session only once its first turn runs. */
export const devinCreateSchema = z
  .object({
    operation: z.literal("devin-create"),
    requestId: z.string().uuid(),
    deviceId: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9_:-]+$/),
    workspaceId: z.string().min(1).max(256),
    prompt: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value, "utf8") <= DEVIN_MAX_PROMPT_BYTES),
    model: z
      .string()
      .regex(/^[A-Za-z0-9._:@/+-]{1,128}$/)
      .optional(),
    effort: z.string().min(1).max(64).optional(),
    serviceTier: z.string().min(1).max(128).optional(),
    permissionMode: z.enum(DEVIN_PERMISSION_MODES).optional(),
  })
  .strict();
