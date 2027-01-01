import type { ServerResponse } from "node:http";
import { assertEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import { createEffectPort, type EffectChecks } from "../../managed/effect-port";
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
  #issued = false;

  constructor(
    readonly deviceId: string,
    private readonly command: IdlePromptCommand,
    private readonly admit: () => void,
    private readonly dependencies: { target: EffectSourceCheck; drain: EffectSourceCheck },
  ) {}

  get issued(): boolean {
    return this.#issued;
  }

  revoke() {
    this.#revoked = true;
    return this.command.permit;
  }

  authorize(
    permit: DshIdlePromptPermit,
    response: {
      readonly destroyed: boolean;
      readonly writableEnded: boolean;
      end(body: string): void;
    },
    waiter: EffectSourceCheck,
  ): boolean {
    const expected = this.command.permit;
    if (
      typeof waiter !== "function" ||
      this.#authorizing ||
      this.#revoked ||
      this.issued ||
      permit.id !== expected.id ||
      permit.generation !== expected.generation ||
      permit.expiresAt !== expected.expiresAt
    )
      return false;
    const valid: EffectSourceCheck = (clock) => {
      if (
        this.#revoked ||
        !clock ||
        clock.wall >= expected.expiresAt ||
        response.destroyed ||
        response.writableEnded
      )
        throw new Error("not-dispatched");
    };
    this.#authorizing = true;
    const checks: EffectChecks = [this.dependencies.target, this.dependencies.drain, waiter, valid];
    try {
      assertEffectSources(checks);
      this.admit();
      const port = createEffectPort(
        (body: string) => body,
        (body) => {
          this.#issued = true;
          response.end(body);
        },
      );
      port.enter(port.seal('{"authorized":true}', checks));
      return true;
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
  permit: DshIdlePromptPermit,
  admission: DshIdleAdmission | undefined,
  waiter: EffectSourceCheck,
) {
  if (response.destroyed || response.writableEnded) return;
  response.statusCode = 200;
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  if (
    !admission?.authorize(permit, response, waiter) &&
    !response.destroyed &&
    !response.writableEnded
  )
    response.end('{"authorized":false}');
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
