import type { Writable } from "node:stream";

/** Submit synchronously. The returned promise only waits for the local stream. */
export function writeAcpFrame(
  writer: Writable,
  bytes: Buffer,
  timeout: number,
  onTimeout: () => Error,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), timeout);
    try {
      writer.write(bytes, (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}
