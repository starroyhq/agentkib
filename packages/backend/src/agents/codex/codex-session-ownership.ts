import { readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { SessionCollection } from "@agentkib/runtime-protocol";
import { pathIdentity } from "../../paths";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};

/** Desktop membership is distinct from cwd: projectless threads also own directories. */
export class CodexSessionOwnership {
  #projectless = new Set<string>();
  #assigned = new Set<string>();
  #outputs = new Set<string>();
  #roots?: { home: string; temporary: string[]; sandbox: string };
  // One listing resolves each distinct cwd once; threads share a handful of directories.
  #identities = new Map<string, string>();
  constructor(
    codexHome: string,
    readonly environment: NodeJS.ProcessEnv,
  ) {
    try {
      const file = path.join(codexHome, ".codex-global-state.json");
      if (statSync(file).size > 16 * 1024 * 1024) return;
      const state = record(JSON.parse(readFileSync(file, "utf8")));
      this.#projectless = new Set(
        Array.isArray(state["projectless-thread-ids"])
          ? state["projectless-thread-ids"].filter((id): id is string => typeof id === "string")
          : [],
      );
      for (const [id, assignment] of Object.entries(record(state["thread-project-assignments"]))) {
        const projectId =
          typeof assignment === "string" ? assignment : record(assignment).projectId;
        if (typeof projectId === "string" && projectId.trim()) this.#assigned.add(id);
      }
      for (const [id, directory] of Object.entries(
        record(state["thread-projectless-output-directories"]),
      )) {
        if (typeof directory === "string" && directory) this.#outputs.add(id);
      }
    } catch {
      // CLI installations and older desktops may not have membership metadata.
    }
  }
  membership(id: string): "assigned" | "projectless" | undefined {
    if (this.#assigned.has(id)) return "assigned";
    if (this.#projectless.has(id) || this.#outputs.has(id)) return "projectless";
  }

  collection(
    id: string,
    cwd: string,
    projectId: unknown,
    refreshIdentity = false,
  ): SessionCollection | null {
    const membership = this.membership(id);
    if ((typeof projectId === "string" && projectId.trim()) || membership === "assigned")
      return null;
    if (membership === "projectless") return "projectless";
    const roots = this.#unclassifiedRoots();
    const identity = refreshIdentity ? pathIdentity(cwd) : this.identity(cwd);
    if (
      !path.isAbsolute(cwd) ||
      identity === roots.home ||
      path.dirname(cwd) === cwd ||
      roots.temporary.includes(identity)
    )
      return "unclassified";
    // A sandbox location alone is insufficient proof of a project or explicit projectlessness.
    const sandbox = roots.sandbox;
    if (identity === sandbox || identity.startsWith(sandbox + path.sep)) return "unclassified";
    return null;
  }
  /** The cwd's path identity, resolved once for the life of this listing. */
  identity(cwd: string): string {
    let identity = this.#identities.get(cwd);
    if (identity === undefined) {
      identity = pathIdentity(cwd);
      this.#identities.set(cwd, identity);
    }
    return identity;
  }
  /** Resolved once per instance; a listing classifies thousands of threads against them. */
  #unclassifiedRoots() {
    if (this.#roots) return this.#roots;
    const home = this.environment.HOME ?? this.environment.USERPROFILE ?? homedir();
    const temporary = [
      tmpdir(),
      this.environment.TMPDIR,
      this.environment.TEMP,
      this.environment.TMP,
    ].filter((value): value is string => Boolean(value));
    return (this.#roots = {
      home: pathIdentity(home),
      temporary: temporary.map((directory) => pathIdentity(directory)),
      sandbox: pathIdentity(path.join(home, "Documents", "Codex")),
    });
  }
}
