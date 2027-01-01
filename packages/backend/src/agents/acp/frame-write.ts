import type { Writable } from "node:stream";
import { consumeAcpRestartFrame, type AcpRestartFrame } from "../../managed/effect-handoff";
import { createEffectPort, EffectNotEntered, type EffectTicket } from "../../managed/effect-port";
import type { EffectSourceCheck } from "../../managed/effect-permission";

export type AcpRequestTrace = (
  result: "not-written" | "possibly-written" | "acknowledged" | "unconfirmed",
) => void;

export type AcpStopHandoff = { source: EffectSourceCheck; entered(): void };

export class AcpFrameNotWritten extends Error {
  constructor(readonly failure: unknown) {
    super("ACP frame authorization failed", { cause: failure });
  }
}

type NativeFrame = {
  bytes: Buffer;
  acknowledge(error?: Error | null): void;
  entered?(): void;
};

export function createAcpFrameWriter(writer: Writable) {
  const write = (input: NativeFrame, restart = false) => {
    let returned = false;
    try {
      writer.write(input.bytes, input.acknowledge);
      returned = true;
    } finally {
      if (returned || restart) input.entered?.();
    }
  };
  const port = createEffectPort<NativeFrame, void>(
    (input: NativeFrame) => ({ ...input, bytes: Buffer.from(input.bytes) }),
    write,
  );

  return function writeAcpFrame(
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
      let ticket: EffectTicket | undefined;
      let restartEntered = false;
      const acknowledge = (error?: Error | null) => {
        clearTimeout(timer);
        if (error) reject(error);
        else {
          delivered();
          resolve();
        }
      };
      const possiblyWritten = () => restartEntered || (!!ticket && port.entered(ticket));
      try {
        prepare();
        if (Buffer.isBuffer(frame)) {
          ticket = port.seal(
            { bytes: frame, acknowledge, entered },
            source ? [source, authorize] : [authorize],
          );
          port.enter(ticket);
        } else {
          const encoded = consumeAcpRestartFrame(frame.transport, frame.ticket, authorize);
          restartEntered = true;
          write({ bytes: encoded, acknowledge, entered }, true);
        }
      } catch (error) {
        clearTimeout(timer);
        const failure = error instanceof EffectNotEntered ? error.failure : error;
        reject(possiblyWritten() ? error : new AcpFrameNotWritten(failure));
      } finally {
        if (possiblyWritten()) trace?.("possibly-written");
      }
    });
  };
}
