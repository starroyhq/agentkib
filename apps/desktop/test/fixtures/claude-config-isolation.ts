import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";

function within(root: string, candidate: string): boolean {
  // Default macOS volumes and Windows accept case-insensitive aliases.
  const fold =
    process.platform === "linux"
      ? (value: string) => value
      : (value: string) => value.toLowerCase();
  const relative = path.relative(fold(root), fold(candidate));
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function createClaudeFixtureDirectoryGuard(userHome = userInfo().homedir) {
  const home = path.resolve(userHome);
  const canonicalHome = realpathSync.native(home);
  const homeIdentity = lstatSync(canonicalHome, { bigint: true });
  const refuse = () => {
    throw new Error(
      "Unsafe Claude test configuration under the real home. Set an isolated HOME and CLAUDE_CONFIG_DIR.",
    );
  };
  const check = (candidate: string) => {
    if (within(home, candidate) || within(canonicalHome, candidate)) refuse();
  };

  return (directory: string) => {
    let candidate = path.resolve(directory);
    check(candidate);
    // Follow one link at a time so we can reject links into the real home before
    // touching their targets. A missing fixture directory is safe to create.
    for (let links = 0; links < 40; links++) {
      let prefix = path.parse(candidate).root;
      const parts = candidate.slice(prefix.length).split(path.sep).filter(Boolean);
      for (const [index, part] of parts.entries()) {
        const next = path.join(prefix, part);
        check(next);
        try {
          const entry = lstatSync(next, { bigint: true });
          // Also catch alternate mounts and DOS short names of the home directory.
          if (entry.ino !== 0n && entry.ino === homeIdentity.ino && entry.dev === homeIdentity.dev)
            refuse();
          if (entry.isSymbolicLink()) {
            const target = path.resolve(prefix, readlinkSync(next));
            check(target);
            candidate = path.join(target, ...parts.slice(index + 1));
            break;
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return;
          throw error;
        }
        prefix = next;
      }
      if (prefix === candidate) return;
    }
    throw new Error("Could not resolve the Claude test configuration directory");
  };
}
