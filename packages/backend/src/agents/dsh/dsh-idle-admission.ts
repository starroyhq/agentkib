import type { ServerResponse } from "node:http";
import {
  assertEffectSources,
  deliverEffect,
  EffectDelivery,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import { z } from "zod";
import type {
  DshBridgeCommand,
  DshIdlePromptPermit,
  DshIdlePromptSource,
} from "@agentkib/runtime-protocol";

export type IdlePromptCommand = Extract<DshBridgeCommand, { type: "idle-prompt" }>;
export type DshIdleDispatch = {
  mark: () => void;
  effect: EffectSourceCheck;
  source?: DshIdlePromptSource;
};

export class DshIdleAdmission {
  #revoked = false;
  #authorizing = false;
  #delivery = new EffectDelivery();

  constructor(
    readonly deviceId: string,
    private readonly command: IdlePromptCommand,
    private readonly admit: () => void,
    private readonly dependencies: { target: EffectSourceCheck; drain: EffectSourceCheck },
  ) {}

  get issued(): boolean {
    return !this.#delivery.pending;
  }

  revoke() {
    this.#revoked = true;
    return this.command.permit;
  }

  authorize(permit: DshIdlePromptPermit, waiter?: EffectSourceCheck, offer?: () => void): boolean {
    const expected = this.command.permit;
    if (
      this.#authorizing ||
      this.#revoked ||
      this.issued ||
      permit.id !== expected.id ||
      permit.generation !== expected.generation ||
      permit.expiresAt !== expected.expiresAt
    )
      return false;
    const valid: EffectSourceCheck = (clock) => {
      if (this.#revoked || !clock || clock.wall >= expected.expiresAt)
        throw new Error("not-dispatched");
    };
    this.#authorizing = true;
    const checks = [this.dependencies.target, this.dependencies.drain, valid];
    if (waiter) checks.push(waiter);
    try {
      assertEffectSources(checks);
      this.admit();
      return deliverEffect(checks, () => {
        offer?.();
        return true;
      }, [this.#delivery]);
    } catch (error) {
      if (this.issued) throw error;
      this.#revoked = true;
      return false;
    } finally {
      this.#authorizing = false;
    }
  }
}

export function offerDshIdleAdmission(
  response: ServerResponse,
  admit: (offer: () => void, open: EffectSourceCheck) => boolean,
) {
  const open = () => {
    if (response.destroyed || response.writableEnded) throw new Error("not-dispatched");
  };
  if (response.destroyed || response.writableEnded) return;
  response.statusCode = 200;
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  if (!admit(() => response.end('{"authorized":true}'), open))
    if (!response.destroyed && !response.writableEnded) response.end('{"authorized":false}');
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
