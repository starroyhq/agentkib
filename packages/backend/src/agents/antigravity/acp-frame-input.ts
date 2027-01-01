import type { Readable } from "node:stream";
import { performance } from "node:perf_hooks";
import { acpObject, parseAcpJson } from "../../acp-json";
import { MAX_IMAGE_RECORD_BYTES, MAX_SESSION_IMAGE_BYTES } from "../../session-images";
import { AcpReplayEnvelope } from "../acp/replay-envelope";

export const MAX_ACP_FRAME_BYTES = 1024 * 1024;
export const closedError = () => new Error("ACP connection is closed or unusable");
export const timeoutError = () =>
  new Error("ACP operation timed out; completion is unknown and the client must be closed");

type InputPolicy = {
  shared: boolean;
  deadline?: number;
  allowLargeReplayImages?: boolean;
  check(): void;
  replaySession(): string | null | undefined;
  isolatedReplaySession(): string | null | undefined;
};

export class AcpFrameInput {
  #frame: Buffer[] = [];
  #frameBytes = 0;
  #overflow?: AcpReplayEnvelope;
  #buffer: Buffer = Buffer.alloc(0);
  #readBytes = 0;
  #wakeRead?: () => void;

  constructor(
    private readonly reader: Readable,
    private readonly policy: InputPolicy,
  ) {}
  get open() {
    return !this.reader.destroyed && !this.reader.readableEnded;
  }
  get position() {
    return this.#readBytes + this.reader.readableLength;
  }
  wake() {
    this.#wakeRead?.();
  }
  destroy() {
    this.reader.destroy();
  }

  decode(frame: Buffer | AcpReplayEnvelope) {
    if (frame instanceof AcpReplayEnvelope) {
      const session = this.policy.isolatedReplaySession();
      if (session && frame.matches(session)) return;
      throw new Error("ACP frame exceeds limit");
    }
    let value: Record<string, unknown>;
    try {
      value = this.#parseFrame(frame);
    } catch (error) {
      const session = this.policy.isolatedReplaySession();
      if (session) {
        const envelope = new AcpReplayEnvelope(Math.min(frame.length + 1, MAX_ACP_FRAME_BYTES));
        envelope.write(frame);
        if (envelope.matches(session)) return;
      }
      throw error;
    }
    return value;
  }
  // A valid, previously stored image may exceed a normal RPC. Never expose larger
  // control messages or live updates to consumers.
  #parseFrame(frame: Buffer) {
    const value = acpObject(parseAcpJson(frame));
    if (frame.length <= MAX_ACP_FRAME_BYTES) return value;
    const session = this.policy.allowLargeReplayImages && this.policy.replaySession();
    if (session && value.method === "session/update" && !Object.hasOwn(value, "id")) {
      const params = acpObject(value.params);
      const update = acpObject(params.update);
      if (params.sessionId === session && update.sessionUpdate === "user_message_chunk") {
        const content = acpObject(update.content);
        if (
          content.type === "image" &&
          typeof content.mimeType === "string" &&
          content.mimeType.startsWith("image/") &&
          typeof content.data === "string" &&
          frame.length - content.data.length <= MAX_ACP_FRAME_BYTES &&
          Buffer.byteLength(content.data, "base64") <= MAX_SESSION_IMAGE_BYTES &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(content.data)
        )
          return value;
      }
    }
    throw new Error("ACP frame exceeds limit");
  }
  async read(
    deadline: number,
  ): Promise<{ value: Buffer | AcpReplayEnvelope; inputPosition: number } | null> {
    while (true) {
      this.policy.check();
      if (performance.now() >= deadline) {
        if (this.policy.deadline !== undefined && performance.now() >= this.policy.deadline)
          throw timeoutError();
        return null;
      }
      if (!this.#buffer.length) {
        const data = this.reader.read() as Buffer | null;
        if (data === null) {
          if (this.reader.readableEnded || this.reader.destroyed) throw closedError();
          const arrived = await new Promise<boolean>((resolve, reject) => {
            const finish = (result: boolean, error?: Error) => {
              clearTimeout(timer);
              this.#wakeRead = undefined;
              this.reader.off("readable", readable);
              this.reader.off("end", end);
              this.reader.off("close", end);
              this.reader.off("error", failed);
              if (error) reject(error);
              else resolve(result);
            };
            const readable = () => finish(true),
              end = () => finish(true),
              failed = (error: Error) => finish(false, error);
            const timer = setTimeout(
              () => finish(false),
              Math.max(0, deadline - performance.now()),
            );
            if (this.policy.shared) this.#wakeRead = () => finish(false);
            this.reader.once("readable", readable);
            this.reader.once("end", end);
            this.reader.once("close", end);
            this.reader.once("error", failed);
          });
          if (!arrived && this.policy.shared) return null;
          continue;
        }
        this.#readBytes += data.length;
        this.#buffer = data;
      }
      const newline = this.#buffer.indexOf(10),
        count = newline < 0 ? this.#buffer.length : newline + 1;
      const size = this.#frameBytes + count;
      if (
        !this.#overflow &&
        size > MAX_ACP_FRAME_BYTES &&
        (size > MAX_IMAGE_RECORD_BYTES ||
          !this.policy.allowLargeReplayImages ||
          !this.policy.replaySession())
      ) {
        if (!this.policy.isolatedReplaySession()) throw new Error("ACP frame exceeds limit");
        this.#overflow = new AcpReplayEnvelope(MAX_ACP_FRAME_BYTES);
        for (const chunk of this.#frame) this.#overflow.write(chunk);
        this.#frame = [];
      }
      const chunk = this.#buffer.subarray(0, count);
      if (this.#overflow) this.#overflow.write(chunk);
      else this.#frame.push(chunk);
      this.#frameBytes = size;
      this.#buffer = this.#buffer.subarray(count);
      if (newline >= 0) {
        const value = this.#overflow ?? Buffer.concat(this.#frame, this.#frameBytes);
        const inputPosition = this.#readBytes - this.#buffer.length - this.#frameBytes;
        this.#overflow = undefined;
        this.#frame = [];
        this.#frameBytes = 0;
        return { value, inputPosition };
      }
    }
  }
}
