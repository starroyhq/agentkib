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
