import type { Writable } from "node:stream";
import { assertEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import { AcpPromptSourceRefused } from "./prompt-dispatch";

export type AcpRequestTrace = (
  result: "not-written" | "possibly-written" | "acknowledged" | "unconfirmed",
) => void;

export function writeAcpFrame(
  writer: Writable,
  bytes: Buffer,
  remaining: number,
  expire: () => Error,
  prepare: () => void,
  delivered: () => void,
  trace?: AcpRequestTrace,
  source?: EffectSourceCheck,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(expire()), Math.max(0, remaining));
    prepare();
    if (source) {
      try {
        assertEffectSources([source]);
      } catch (error) {
        clearTimeout(timer);
        reject(new AcpPromptSourceRefused(error));
        return;
      }
    } else trace?.("possibly-written");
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
      if (source) trace?.("possibly-written");
    }
  });
}
