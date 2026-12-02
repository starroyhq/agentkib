const ignored = new Set([".git", "node_modules", "__pycache__"]);
const generated = new Set(["target", "dist", "build"]);

export function isIgnoredAssetDirectory(name: string): boolean {
  return ignored.has(name) || generated.has(name);
}

export function skillDirectoryScanMode(
  name: string,
  direct: boolean,
): "skip" | "entrypoint" | "recurse" {
  // A direct package can share a name with a build directory. Only check its entrypoint.
  if (direct && generated.has(name)) return "entrypoint";
  return isIgnoredAssetDirectory(name) ? "skip" : "recurse";
}
