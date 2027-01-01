import type { Writable } from "node:stream";
import { consumeAcpRestartFrame, type AcpRestartFrame } from "../../managed/effect-handoff";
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
  frame: Buffer | { transport: object; ticket: AcpRestartFrame },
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
    let restartEntered = false;
    const write = (bytes: Buffer) => {
      let returned = false;
      try {
        writer.write(bytes, (error) => {
          clearTimeout(timer);
          if (error) reject(error);
          else {
            delivered();
            resolve();
          }
        });
        returned = true;
      } finally {
        if (returned || restartEntered) entered?.();
      }
    };
    try {
      if (Buffer.isBuffer(frame)) {
        deliverEffect(source ? [source, authorize] : [authorize], () => write(frame), [delivery]);
      } else {
        const encoded = consumeAcpRestartFrame(frame.transport, frame.ticket, authorize);
        restartEntered = true;
        write(encoded);
      }
    } catch (error) {
      clearTimeout(timer);
      reject(delivery.pending && !restartEntered ? new AcpFrameNotWritten(error) : error);
    } finally {
      if (!delivery.pending || restartEntered) trace?.("possibly-written");
    }
  });
}
