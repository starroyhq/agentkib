import { readFile } from "node:fs/promises";

const versionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const headingPattern = /^##\s+(.+?)\s*$/;
const datedSuffixPattern = /^(?:\s*[-–—:]\s*|\s*\(\s*|\s*\[\s*)\d{4}-\d{2}-\d{2}\s*(?:\)|\])?\s*$/;

function normalizeVersionHeading(value) {
  const trimmed = value.trim();
  const match = /^(?:\[)?(?:v)?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\])?(.*)$/i.exec(trimmed);
  if (!match || !versionPattern.test(match[1])) return null;
  return !match[2] || datedSuffixPattern.test(match[2]) ? match[1] : null;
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
  const sectionLines = lines.slice(start, end < 0 ? lines.length : end);
  const body = sectionLines
    .slice(1)
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  if (!body) throw new Error(`Empty CHANGELOG section for ${expected}`);
  const section = sectionLines.join("\n").trim();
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
