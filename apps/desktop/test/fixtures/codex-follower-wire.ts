import { EventEmitter } from "node:events";

type JsonRecord = Record<string, unknown>;

export function encodeFixtureFollowerFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.byteLength);
  return Buffer.concat([header, body]);
}

/** Uses the production frame parser and request dispatcher without opening a native session. */
export class FixtureSocket extends EventEmitter {
  destroyed = false;
  readonly sent: JsonRecord[] = [];
  onFrame: (value: JsonRecord) => void = () => {};

  get writable(): boolean {
    return !this.destroyed;
  }

  write(bytes: Buffer, done: (error?: Error) => void) {
    const value = JSON.parse(bytes.subarray(4).toString("utf8")) as JsonRecord;
    this.sent.push(value);
    done();
    this.onFrame(value);
    return true;
  }

  push(...values: JsonRecord[]) {
    this.emit("data", Buffer.concat(values.map(encodeFixtureFollowerFrame)));
  }

  destroy() {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close");
    }
    return this;
  }
}
