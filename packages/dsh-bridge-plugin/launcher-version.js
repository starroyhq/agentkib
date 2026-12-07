import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const DSH_PACKAGE = /^@deepseek-ai\/dsh(-desktop-host)?$/;

/**
 * Best effort: the launcher package next to the running entry point names the release
 * (npm CLI: `@deepseek-ai/dsh`; DSH Desktop: `@deepseek-ai/dsh-desktop-host`). The plugin can
 * still connect without it, because every operation is also gated by the services it reports.
 */
export function readDshVersion(entry = process.argv[1]) {
  if (typeof entry === "string" && path.isAbsolute(entry)) {
    try {
      // npm can start the CLI through node_modules/.bin/dsh.
      entry = realpathSync(entry);
    } catch {
      // Still check the launcher directory if the entry itself is unavailable.
    }
    for (let directory = path.dirname(entry), depth = 0; depth < 8; depth++) {
      try {
        const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
        if (DSH_PACKAGE.test(manifest?.name) && typeof manifest.version === "string")
          return manifest.version;
      } catch {
        // Keep walking up.
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  const require = createRequire(import.meta.url);
  try {
    const version = require("@deepseek-ai/dsh/package.json")?.version;
    if (typeof version === "string") return version;
  } catch {
    // Not resolvable from this installation.
  }
  return "unknown";
}
