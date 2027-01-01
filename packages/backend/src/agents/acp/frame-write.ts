import type { Writable } from "node:stream";
import {
  deliverEffect,
  EffectDelivery,
  type EffectSourceCheck,
} from "../../managed/effect-permission";

export type AcpRequestTrace = (
  result: "not-written" | "possibly-written" | "acknowledged" | "unconfirmed",
) => void;

export type AcpStopHandoff = { source: EffectSourceCheck; entered(): void };

export class AcpFrameNotWritten extends Error {
  constructor(readonly failure: unknown) {
    super("ACP frame authorization failed", { cause: failure });
  }
}

export function writeAcpFrame(
  writer: Writable,
  bytes: Buffer,
  remaining: number,
  expire: () => Error,
  prepare: () => void,
  delivered: () => void,
  authorize: EffectSourceCheck,
  trace?: AcpRequestTrace,
  source?: EffectSourceCheck,
  entered?: () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(expire()), Math.max(0, remaining));
    prepare();
    const delivery = new EffectDelivery();
    try {
      deliverEffect(
        source ? [source, authorize] : [authorize],
        () => {
          writer.write(bytes, (error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else {
              delivered();
              resolve();
            }
          });
          entered?.();
        },
        [delivery],
      );
    } catch (error) {
      clearTimeout(timer);
      reject(delivery.pending ? new AcpFrameNotWritten(error) : error);
    } finally {
      if (!delivery.pending) trace?.("possibly-written");
    }
  });
}
