import { readFile } from "node:fs/promises";

const versionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const headingPattern = /^##\s+(.+?)\s*$/;

function normalizeVersionHeading(value) {
  const trimmed = value
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/^v(?=\d)/i, "");
  return versionPattern.test(trimmed) ? trimmed : null;
}

/** Return one complete version section, including its level-two heading. */
export function extractReleaseNotes(markdown, version) {
  const expected = normalizeVersionHeading(version);
  if (!expected) throw new Error(`Invalid release version: ${version}`);

  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => {
    const match = headingPattern.exec(line);
    return match !== null && normalizeVersionHeading(match[1]) === expected;
  });
  if (start < 0) throw new Error(`Missing CHANGELOG section for ${expected}`);

  const end = lines.findIndex((line, index) => {
    if (index <= start) return false;
    const match = headingPattern.exec(line);
    return match !== null && normalizeVersionHeading(match[1]) !== null;
  });
  const section = lines
    .slice(start, end < 0 ? lines.length : end)
    .join("\n")
    .trim();
  if (!section) throw new Error(`Empty CHANGELOG section for ${expected}`);
  return `${section}\n`;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const [, , version, file = "CHANGELOG.md"] = process.argv;
  if (!version) {
    console.error("Usage: node extract-release-notes.mjs <version> [CHANGELOG.md]");
    process.exitCode = 2;
  } else {
    try {
      process.stdout.write(extractReleaseNotes(await readFile(file, "utf8"), version));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
