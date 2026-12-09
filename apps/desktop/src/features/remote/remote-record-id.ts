export const remoteRecordId = (host: string, id: string) => `remote:${JSON.stringify([host, id])}`;

/** Unwrap a host-prefixed remoteRecordId belonging to hostId back into that host's original ID. */
export function unwrapRemoteRecordId(hostId: string, id: string): string {
  if (!id.startsWith("remote:")) return id;
  try {
    const parsed = JSON.parse(id.slice("remote:".length)) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed[0] === hostId &&
      typeof parsed[1] === "string"
    ) {
      return parsed[1];
    }
  } catch {
    // Leave non-matching or literal strings unchanged.
  }
  return id;
}
