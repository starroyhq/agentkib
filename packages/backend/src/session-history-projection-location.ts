import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { HistorySummaryChangeGroup } from "@agentkib/runtime-protocol";
import { within } from "./files";

export function historyProjectionLocation(workspace: string) {
  const repos = new Map<
    string,
    {
      root: string;
      branch: string | null;
      rootStatus?: HistorySummaryChangeGroup["rootStatus"];
    }
  >();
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
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 150,
            maxBuffer: 4096,
            env: { ...process.env, LC_ALL: "C" },
          },
        )
          .trim()
          .split("\n");
        repo =
          root && within(root, workspace)
            ? { root, branch: name && name !== "HEAD" && name.length <= 256 ? name : null }
            : { root: workspace, branch: null };
      } catch (error) {
        const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : "";
        repo =
          typeof stderr === "string" && stderr.includes("not a git repository")
            ? { root: workspace, branch: null, rootStatus: "outside-git" }
            : { root: nearest, branch: null };
      }
      repos.set(nearest, repo);
    }
    if (!within(file, repo.root)) return;
    return {
      root:
        repo.rootStatus === "outside-git"
          ? ""
          : path.relative(workspace, repo.root) || path.basename(workspace),
      ...(repo.rootStatus && { rootStatus: repo.rootStatus }),
      branch: repo.branch,
      path: path.relative(repo.root, file),
    };
  };
}
