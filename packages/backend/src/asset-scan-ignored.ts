const ignored = new Set([".git", "node_modules", "target", "dist", "build", "__pycache__"]);

export function isIgnoredAssetDirectory(name: string): boolean {
  return ignored.has(name);
}
