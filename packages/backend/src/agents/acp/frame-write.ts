import type { Writable } from "node:stream";
import { assertEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";

export type AcpRequestTrace = (
  result: "not-written" | "possibly-written" | "acknowledged" | "unconfirmed",
) => void;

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
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(expire()), Math.max(0, remaining));
    prepare();
    try {
      assertEffectSources(source ? [source, authorize] : [authorize]);
    } catch (error) {
      clearTimeout(timer);
      reject(new AcpFrameNotWritten(error));
      return;
    }
    try {
      writer.write(bytes, (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else {
          delivered();
          resolve();
        }
      });
    } finally {
      trace?.("possibly-written");
    }
  });
}
