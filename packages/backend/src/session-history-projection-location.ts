import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { within } from "./files";

export function historyProjectionLocation(workspace: string) {
  const repos = new Map<string, { root: string; branch: string | null }>();
  return (displayPath: string) => {
    if (
      !displayPath ||
      displayPath.length > 512 ||
      path.isAbsolute(displayPath) ||
      /^[A-Za-z]:|^~/.test(displayPath) ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(displayPath)
    )
      return;
    const file = path.resolve(workspace, displayPath);
    if (!within(file, workspace) || file === workspace) return;
    let folder = path.dirname(file);
    let nearest = workspace;
    while (within(folder, workspace)) {
      if (existsSync(path.join(folder, ".git"))) {
        nearest = folder;
        break;
      }
      if (folder === workspace) break;
      folder = path.dirname(folder);
    }
    let repo = repos.get(nearest);
    if (!repo) {
      // This runs only on the native projection worker. Never expose its absolute paths.
      if (repos.size >= 128) return;
      try {
        if (!within(realpathSync(nearest), workspace)) return;
        const [root, name] = execFileSync(
          "git",
          ["-C", nearest, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 150, maxBuffer: 4096 },
        )
          .trim()
          .split("\n");
        repo =
          root && within(root, workspace)
            ? { root, branch: name && name !== "HEAD" && name.length <= 256 ? name : null }
            : { root: workspace, branch: null };
      } catch {
        repo = { root: nearest, branch: null };
      }
      repos.set(nearest, repo);
    }
    if (!within(file, repo.root)) return;
    return {
      root: path.relative(workspace, repo.root) || path.basename(workspace),
      branch: repo.branch,
      path: path.relative(repo.root, file),
    };
  };
}
