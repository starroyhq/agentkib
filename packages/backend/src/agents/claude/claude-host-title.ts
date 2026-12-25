export function claudeSessionTitle(name: unknown): string {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    Buffer.byteLength(name) > 512 ||
    [...name].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    throw new Error("invalid-session-name");
  return name;
}

export function isClaudeCatalogRow(row: unknown): row is Record<string, unknown> & { id: string } {
  return (
    !!row &&
    typeof row === "object" &&
    "id" in row &&
    typeof row.id === "string" &&
    "agent" in row &&
    row.agent === "claude-code"
  );
}
