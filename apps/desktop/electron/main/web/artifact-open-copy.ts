import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

export async function copyArtifactForOpening(
  source: FileHandle,
  size: number,
  directory: string,
  extension: string,
): Promise<string> {
  const filename = join(directory, `preview${extension}`);
  const destination = await open(filename, "wx", 0o600);
  const chunk = Buffer.alloc(Math.min(size, 64 * 1024));
  try {
    let position = 0;
    while (position < size) {
      const { bytesRead } = await source.read(
        chunk,
        0,
        Math.min(chunk.length, size - position),
        position,
      );
      if (!bytesRead) throw new Error("artifact_changed");
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await destination.write(
          chunk,
          written,
          bytesRead - written,
          position + written,
        );
        if (!bytesWritten) throw new Error("artifact_open_unavailable");
        written += bytesWritten;
      }
      position += bytesRead;
    }
  } finally {
    await destination.close();
  }
  return filename;
}
