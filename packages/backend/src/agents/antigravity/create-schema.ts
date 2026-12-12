import { isAntigravityPermissionMode } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { MAX_ACP_PROMPT_BYTES } from "./antigravity-acp";

export const antigravityCreateSchema = z
  .object({
    operation: z.literal("antigravity-create"),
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
      .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_ACP_PROMPT_BYTES),
    model: z
      .string()
      .regex(/^[A-Za-z0-9._:@/+-]{1,128}$/)
      .optional(),
    effort: z.string().min(1).max(64).optional(),
    permissionMode: z.string().refine(isAntigravityPermissionMode).optional(),
    requireInteractivePermission: z.literal(true).optional(),
  })
  .strict();
