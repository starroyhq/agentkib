import { z } from "zod";
import type { DshBridgeCommand, DshIdlePromptPermit } from "@agentkib/runtime-protocol";

export type IdlePromptCommand = Extract<DshBridgeCommand, { type: "idle-prompt" }>;

export class DshIdleAdmission {
  #revoked = false;
  #issued = false;

  constructor(
    readonly deviceId: string,
    private readonly command: IdlePromptCommand,
    private readonly admit: () => void,
  ) {}

  get issued(): boolean {
    return this.#issued;
  }

  revoke() {
    this.#revoked = true;
    return this.command.permit;
  }

  authorize(permit: DshIdlePromptPermit): boolean {
    const expected = this.command.permit;
    if (
      this.#revoked ||
      this.#issued ||
      permit.id !== expected.id ||
      permit.generation !== expected.generation ||
      permit.expiresAt !== expected.expiresAt ||
      Date.now() >= expected.expiresAt
    )
      return false;
    try {
      this.admit();
      this.#issued = true;
      return true;
    } catch {
      return false;
    }
  }
}

const idlePromptSourceSchema = z.strictObject({
  requestId: z.uuid(),
  messageId: z.uuid(),
  reclaimed: z.literal(true).optional(),
});

export function readIdlePromptSource(value: unknown) {
  return idlePromptSourceSchema.safeParse(value).data;
}

const permitSchema: z.ZodType<DshIdlePromptPermit> = z.strictObject({
  id: z.uuid(),
  generation: z.uuid(),
  expiresAt: z.number().int().positive(),
});

export const idleAdmissionSchema = z.strictObject({
  token: z.string().regex(/^[a-f0-9]{64}$/),
  commandId: z.uuid(),
  permit: permitSchema,
});

/** Malformed or out-of-order replies cannot settle an issued permission as unsent. */
export function idlePromptReply(issued: boolean, value: unknown): { ok: boolean; error?: string } {
  const reply = value as { status?: string; reason?: string } | null;
  switch (reply?.status) {
    case "accepted":
      return issued ? { ok: true } : { ok: false, error: "not-dispatched" };
    case "busy":
      return { ok: false, error: "dsh-idle-prompt-busy" };
    case "revoked":
      return { ok: false, error: "not-dispatched" };
    case "not-dispatched":
      return {
        ok: false,
        error: typeof reply.reason === "string" ? reply.reason : "not-dispatched",
      };
    default:
      return { ok: false, error: issued ? "unknown" : "not-dispatched" };
  }
}
