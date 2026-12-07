/** Override the host platform for a projection without changing production platform wiring. */
export async function withHostPlatform<T>(platform: NodeJS.Platform, run: () => T): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}
