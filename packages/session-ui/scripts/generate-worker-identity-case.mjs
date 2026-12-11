import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const GENERATOR_VERSION = 1;

const ECMA_WHITESPACE = Object.freeze([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
  0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
  0xfeff,
]);

const LOCALE_CONDITION = /^[a-z]{2,3}$/;
const UCD_HEADER_VERSION = /^#\s+\w+-(\d+\.\d+\.\d+)\.txt\b/;

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const snapshotPath = fileURLToPath(new URL("./worker-identity-unicode-data.json", import.meta.url));
const defaultTsPath = fileURLToPath(
  new URL("../src/generated/worker-identity-case.ts", import.meta.url),
);
const defaultDartPath = fileURLToPath(
  new URL("../generated/worker_identity_case.g.dart", import.meta.url),
);
const oxfmtBin = fileURLToPath(new URL("../../../node_modules/oxfmt/bin/oxfmt", import.meta.url));

function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

function formatHex(cp) {
  const width = cp <= 0xffff ? 4 : 5;
  return `0x${cp.toString(16).toUpperCase().padStart(width, "0")}`;
}

function formatHexKey(cp) {
  return cp.toString(16).toUpperCase().padStart(4, "0");
}

function extractHeaderVersion(text, filename) {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const match = UCD_HEADER_VERSION.exec(firstLine);
  if (!match) {
    throw new Error(`Could not determine UCD version from header of ${filename}: ${firstLine}`);
  }
  return match[1];
}

function compressRanges(codePoints) {
  if (codePoints.length === 0) return [];
  const sorted = [...codePoints].sort((a, b) => a - b);
  const out = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const cp = sorted[i];
    if (cp === end) continue;
    if (cp === end + 1) {
      end = cp;
    } else {
      out.push(start, end);
      start = cp;
      end = cp;
    }
  }
  out.push(start, end);
  return out;
}

function inRanges(ranges, cp) {
  let lo = 0;
  let hi = (ranges.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const offset = mid << 1;
    const start = ranges[offset];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > ranges[offset + 1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function compressLowercaseRuns(defaultLower) {
  const entries = [...defaultLower.entries()].sort((a, b) => a[0] - b[0]);
  const runs = [];
  let i = 0;
  while (i < entries.length) {
    const [start, firstLower] = entries[i];
    const delta = firstLower - start;

    let step1Len = 1;
    while (
      i + step1Len < entries.length &&
      entries[i + step1Len][0] === start + step1Len &&
      entries[i + step1Len][1] - entries[i + step1Len][0] === delta
    ) {
      step1Len += 1;
    }

    let step2Len = 1;
    while (
      i + step2Len < entries.length &&
      entries[i + step2Len][0] === start + step2Len * 2 &&
      entries[i + step2Len][1] - entries[i + step2Len][0] === delta &&
      !defaultLower.has(start + step2Len * 2 - 1)
    ) {
      step2Len += 1;
    }

    if (step1Len >= step2Len && step1Len > 1) {
      runs.push(start, start + step1Len - 1, 1, delta);
      i += step1Len;
    } else if (step2Len > 1) {
      runs.push(start, start + (step2Len - 1) * 2, 2, delta);
      i += step2Len;
    } else {
      runs.push(start, start, 1, delta);
      i += 1;
    }
  }
  return runs;
}

function lowerFromRuns(runs, cp) {
  let lo = 0;
  let hi = (runs.length >> 2) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const offset = mid << 2;
    const start = runs[offset];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > runs[offset + 1]) {
      lo = mid + 1;
    } else {
      const step = runs[offset + 2];
      if (step === 1 || ((cp - start) & 1) === 0) {
        return cp + runs[offset + 3];
      }
      return cp;
    }
  }
  return cp;
}

export function computeWorkerIdentityDataSha256(unicodeVersion, data) {
  const canonical = JSON.stringify({
    unicodeVersion,
    ecmaWhitespace: data.ecmaWhitespace,
    unconditionalLowercase: data.unconditionalLowercase,
    finalSigma: data.finalSigma,
    lowercaseRuns: data.lowercaseRuns,
    pureCasedRanges: data.pureCasedRanges,
    caseIgnorableRanges: data.caseIgnorableRanges,
  });
  return sha256Hex(canonical);
}

export function parseUcdDirectory(ucdDir) {
  const unicodeDataText = readFileSync(path.join(ucdDir, "UnicodeData.txt"), "utf8");
  const specialCasingText = readFileSync(path.join(ucdDir, "SpecialCasing.txt"), "utf8");
  const derivedPropsText = readFileSync(path.join(ucdDir, "DerivedCoreProperties.txt"), "utf8");

  const specialVersion = extractHeaderVersion(specialCasingText, "SpecialCasing.txt");
  const derivedVersion = extractHeaderVersion(derivedPropsText, "DerivedCoreProperties.txt");
  if (specialVersion !== derivedVersion) {
    throw new Error(
      `UCD version mismatch between SpecialCasing.txt (${specialVersion}) and DerivedCoreProperties.txt (${derivedVersion}).`,
    );
  }
  const unicodeVersion = specialVersion;

  const defaultLower = new Map();
  for (const rawLine of unicodeDataText.split(/\r?\n/)) {
    if (!rawLine) continue;
    const fields = rawLine.split(";");
    const cp = Number.parseInt(fields[0], 16);
    const name = fields[1] ?? "";
    const lowerHex = (fields[13] ?? "").trim();
    if (name.endsWith(", First>") || name.endsWith(", Last>")) {
      if (lowerHex) {
        throw new Error(`Unexpected lowercase mapping on range entry ${fields[0]} (${name}).`);
      }
      continue;
    }
    if (!lowerHex) continue;
    const lowerCp = Number.parseInt(lowerHex, 16);
    if (lowerCp !== cp) {
      defaultLower.set(cp, lowerCp);
    }
  }

  const unconditionalLowercase = {};
  let finalSigma = null;

  for (const rawLine of specialCasingText.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0].trim();
    if (!line) continue;
    const fields = line.split(";").map((field) => field.trim());
    const cp = Number.parseInt(fields[0], 16);
    const lowerSeq = fields[1]
      ? fields[1]
          .split(/\s+/)
          .filter(Boolean)
          .map((hex) => Number.parseInt(hex, 16))
      : [];
    const conditions = (fields[4] ?? "").split(/\s+/).filter(Boolean);

    if (conditions.length === 0) {
      if (lowerSeq.length === 1) {
        const expected = defaultLower.get(cp) ?? cp;
        if (lowerSeq[0] !== expected) {
          throw new Error(
            `Unexpected 1:1 unconditional SpecialCasing entry for U+${formatHexKey(cp)}.`,
          );
        }
        continue;
      }
      unconditionalLowercase[formatHexKey(cp)] = lowerSeq;
      defaultLower.delete(cp);
      continue;
    }

    if (conditions.some((token) => LOCALE_CONDITION.test(token))) {
      continue;
    }

    if (
      cp === 0x03a3 &&
      conditions.length === 1 &&
      conditions[0] === "Final_Sigma" &&
      lowerSeq.length === 1
    ) {
      const nonFinal = defaultLower.get(cp);
      if (nonFinal === undefined) {
        throw new Error("Missing default lowercase mapping for U+03A3 in UnicodeData.txt.");
      }
      finalSigma = {
        codePoint: cp,
        finalLower: lowerSeq[0],
        nonFinalLower: nonFinal,
      };
      defaultLower.delete(cp);
      continue;
    }

    throw new Error(
      `Unsupported language-insensitive SpecialCasing rule for U+${formatHexKey(cp)}: ${conditions.join(" ")}`,
    );
  }

  if (!finalSigma) {
    throw new Error("Missing Final_Sigma rule in SpecialCasing.txt.");
  }

  const cased = new Set();
  const caseIgnorable = new Set();
  for (const rawLine of derivedPropsText.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0].trim();
    if (!line) continue;
    const [rangePart, propPart] = line.split(";").map((part) => part.trim());
    if (propPart !== "Cased" && propPart !== "Case_Ignorable") continue;
    const [startHex, endHex] = rangePart.split("..");
    const start = Number.parseInt(startHex, 16);
    const end = endHex ? Number.parseInt(endHex, 16) : start;
    const target = propPart === "Cased" ? cased : caseIgnorable;
    for (let cp = start; cp <= end; cp += 1) {
      target.add(cp);
    }
  }

  const pureCased = [];
  for (const cp of cased) {
    if (!caseIgnorable.has(cp)) pureCased.push(cp);
  }

  const lowercaseRuns = compressLowercaseRuns(defaultLower);
  const pureCasedRanges = compressRanges(pureCased);
  const caseIgnorableRanges = compressRanges([...caseIgnorable]);

  // Self-verify compressed tables against all 1,112,064 non-surrogate Unicode scalar values.
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const expectedLower = defaultLower.get(cp) ?? cp;
    const actualLower = lowerFromRuns(lowercaseRuns, cp);
    if (actualLower !== expectedLower) {
      throw new Error(
        `Lowercase run compression mismatch at U+${formatHexKey(cp)}: expected U+${formatHexKey(expectedLower)}, got U+${formatHexKey(actualLower)}.`,
      );
    }
    const expectedPureCased = cased.has(cp) && !caseIgnorable.has(cp);
    if (inRanges(pureCasedRanges, cp) !== expectedPureCased) {
      throw new Error(`Pure Cased range compression mismatch at U+${formatHexKey(cp)}.`);
    }
    if (inRanges(caseIgnorableRanges, cp) !== caseIgnorable.has(cp)) {
      throw new Error(`Case_Ignorable range compression mismatch at U+${formatHexKey(cp)}.`);
    }
  }

  const sortedUnconditional = Object.fromEntries(
    Object.entries(unconditionalLowercase).sort(
      ([a], [b]) => Number.parseInt(a, 16) - Number.parseInt(b, 16),
    ),
  );

  const data = {
    ecmaWhitespace: [...ECMA_WHITESPACE],
    unconditionalLowercase: sortedUnconditional,
    finalSigma,
    lowercaseRuns,
    pureCasedRanges,
    caseIgnorableRanges,
  };

  return {
    unicodeVersion,
    generatorVersion: GENERATOR_VERSION,
    ucdSources: {
      "UnicodeData.txt": { sha256: sha256Hex(unicodeDataText) },
      "SpecialCasing.txt": { sha256: sha256Hex(specialCasingText) },
      "DerivedCoreProperties.txt": { sha256: sha256Hex(derivedPropsText) },
    },
    dataSha256: computeWorkerIdentityDataSha256(unicodeVersion, data),
    data,
  };
}

function formatWithOxfmt(filePath, source) {
  const formatter = spawnSync(process.execPath, [oxfmtBin, `--stdin-filepath=${filePath}`], {
    cwd: repoRoot,
    input: source,
    encoding: "utf8",
  });
  if (formatter.error) throw formatter.error;
  if (formatter.status !== 0) {
    throw new Error(formatter.stderr || formatter.stdout || `oxfmt failed for ${filePath}`);
  }
  return formatter.stdout;
}

function formatNumberListLines(values, itemsPerLine, indent, formatter) {
  const lines = [];
  for (let i = 0; i < values.length; i += itemsPerLine) {
    const slice = values.slice(i, i + itemsPerLine).map(formatter);
    lines.push(`${indent}${slice.join(", ")},`);
  }
  return lines.join("\n");
}

function formatRunsLines(runs, indent) {
  const lines = [];
  for (let i = 0; i < runs.length; i += 4) {
    lines.push(
      `${indent}${formatHex(runs[i])}, ${formatHex(runs[i + 1])}, ${runs[i + 2]}, ${runs[i + 3]},`,
    );
  }
  return lines.join("\n");
}

function formatPairsLines(ranges, indent, pairsPerLine) {
  const lines = [];
  const stride = pairsPerLine * 2;
  for (let i = 0; i < ranges.length; i += stride) {
    const chunk = ranges.slice(i, i + stride).map(formatHex);
    lines.push(`${indent}${chunk.join(", ")},`);
  }
  return lines.join("\n");
}

function renderTypeScript(snapshot) {
  const { unicodeVersion, generatorVersion, ucdSources, dataSha256, data } = snapshot;
  const unconditionalEntries = Object.entries(data.unconditionalLowercase);
  const tsUnconditionalBranches = unconditionalEntries
    .map(([hexKey, seq]) => {
      const cp = Number.parseInt(hexKey, 16);
      const literal = seq.map((item) => `\\u{${item.toString(16).toUpperCase()}}`).join("");
      return `      if (cp === ${formatHex(cp)}) {\n        out += "${literal}";\n      }`;
    })
    .join(" else ");

  const tsSigmaUnconditionalBranches = unconditionalEntries
    .map(([hexKey, seq]) => {
      const cp = Number.parseInt(hexKey, 16);
      const literal = seq.map((item) => `\\u{${item.toString(16).toUpperCase()}}`).join("");
      return `    if (cp === ${formatHex(cp)}) {\n      out += "${literal}";\n    }`;
    })
    .join(" else ");

  const finalSigmaCp = formatHex(data.finalSigma.codePoint);
  const finalSigmaFinal = `\\u{${data.finalSigma.finalLower.toString(16).toUpperCase()}}`;
  const finalSigmaNonFinal = `\\u{${data.finalSigma.nonFinalLower.toString(16).toUpperCase()}}`;

  const raw = `// Generated by packages/session-ui/scripts/generate-worker-identity-case.mjs from Unicode ${unicodeVersion}.
// Generator version: ${generatorVersion}
// Canonical data SHA-256: ${dataSha256}
// Do not edit.

export const WORKER_IDENTITY_UNICODE_VERSION = ${JSON.stringify(unicodeVersion)} as const;
export const WORKER_IDENTITY_GENERATOR_VERSION = ${generatorVersion} as const;
export const WORKER_IDENTITY_DATA_SHA256 = ${JSON.stringify(dataSha256)} as const;
export const WORKER_IDENTITY_UCD_SOURCES = ${JSON.stringify(ucdSources, null, 2)} as const;

export const WORKER_IDENTITY_ECMA_WHITESPACE: readonly number[] = [
${formatNumberListLines(data.ecmaWhitespace, 8, "  ", formatHex)}
];

export const WORKER_IDENTITY_UNCONDITIONAL_LOWERCASE: Readonly<Record<string, readonly number[]>> = ${JSON.stringify(data.unconditionalLowercase, null, 2)};

export const WORKER_IDENTITY_FINAL_SIGMA = ${JSON.stringify(data.finalSigma)} as const;

/**
 * Stride-4 table of [start, end, step, delta] runs covering all Unicode ${unicodeVersion}
 * 1-to-1 default lowercase mappings (excluding unconditional multi-code-point entries
 * and contextual U+03A3 Final_Sigma).
 */
export const WORKER_IDENTITY_LOWERCASE_RUNS: readonly number[] = [
${formatRunsLines(data.lowercaseRuns, "  ")}
];

/** Inclusive [start, end] ranges for Unicode ${unicodeVersion} (Cased \\ Case_Ignorable). */
export const WORKER_IDENTITY_PURE_CASED_RANGES: readonly number[] = [
${formatPairsLines(data.pureCasedRanges, "  ", 4)}
];

/** Inclusive [start, end] ranges for Unicode ${unicodeVersion} Case_Ignorable. */
export const WORKER_IDENTITY_CASE_IGNORABLE_RANGES: readonly number[] = [
${formatPairsLines(data.caseIgnorableRanges, "  ", 4)}
];

function isEcmaWhitespace(unit: number): boolean {
  if (unit === 0x0020) return true;
  if (unit <= 0x000d) return unit >= 0x0009;
  if (unit < 0x00a0) return false;
  if (unit === 0x00a0 || unit === 0x1680 || unit === 0xfeff) return true;
  if (unit >= 0x2000 && unit <= 0x200a) return true;
  return (
    unit === 0x2028 ||
    unit === 0x2029 ||
    unit === 0x202f ||
    unit === 0x205f ||
    unit === 0x3000
  );
}

/**
 * Trims leading and trailing ECMAScript WhiteSpace and LineTerminator code units
 * (including U+FEFF and U+00A0; preserving U+0085 NEL and U+200B ZWSP).
 */
export function trimEcmaWhitespace(value: string): string {
  const len = value.length;
  let start = 0;
  while (start < len && isEcmaWhitespace(value.charCodeAt(start))) {
    start += 1;
  }
  let end = len;
  while (end > start && isEcmaWhitespace(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  if (start === 0 && end === len) return value;
  return value.slice(start, end);
}

function decodeCodePoints(value: string): number[] {
  const len = value.length;
  const out: number[] = [];
  for (let i = 0; i < len; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < len) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out.push(0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00));
        i += 1;
        continue;
      }
    }
    out.push(unit);
  }
  return out;
}

function inRanges(ranges: readonly number[], cp: number): boolean {
  let lo = 0;
  let hi = (ranges.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const offset = mid << 1;
    const start = ranges[offset];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > ranges[offset + 1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isFinalSigma(codePoints: readonly number[], index: number): boolean {
  let prev = index - 1;
  while (prev >= 0 && inRanges(WORKER_IDENTITY_CASE_IGNORABLE_RANGES, codePoints[prev])) {
    prev -= 1;
  }
  if (prev < 0 || !inRanges(WORKER_IDENTITY_PURE_CASED_RANGES, codePoints[prev])) {
    return false;
  }
  let next = index + 1;
  while (
    next < codePoints.length &&
    inRanges(WORKER_IDENTITY_CASE_IGNORABLE_RANGES, codePoints[next])
  ) {
    next += 1;
  }
  return (
    next >= codePoints.length || !inRanges(WORKER_IDENTITY_PURE_CASED_RANGES, codePoints[next])
  );
}

function lowerSingleCodePoint(cp: number): number {
  if (cp < 0x80) {
    return cp >= 0x41 && cp <= 0x5a ? cp + 0x20 : cp;
  }
  let lo = 0;
  let hi = (WORKER_IDENTITY_LOWERCASE_RUNS.length >> 2) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const offset = mid << 2;
    const start = WORKER_IDENTITY_LOWERCASE_RUNS[offset];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > WORKER_IDENTITY_LOWERCASE_RUNS[offset + 1]) {
      lo = mid + 1;
    } else {
      const step = WORKER_IDENTITY_LOWERCASE_RUNS[offset + 2];
      if (step === 1 || ((cp - start) & 1) === 0) {
        return cp + WORKER_IDENTITY_LOWERCASE_RUNS[offset + 3];
      }
      return cp;
    }
  }
  return cp;
}

/**
 * Converts a string to lowercase using pinned Unicode ${unicodeVersion} default lowercase
 * mappings, unconditional SpecialCasing (U+0130 -> i + U+0307), and contextual
 * Final_Sigma without reading host ICU or runtime String.prototype.toLowerCase.
 */
export function ecmaToLowerCase(value: string): string {
  if (value.length === 0) return value;
  const hasSigma = value.indexOf("\\u03A3") !== -1;
  if (!hasSigma) {
    let out = "";
    const len = value.length;
    for (let i = 0; i < len; i += 1) {
      const unit = value.charCodeAt(i);
      if (unit < 0x80) {
        out += String.fromCharCode(unit >= 0x41 && unit <= 0x5a ? unit + 0x20 : unit);
        continue;
      }
      let cp = unit;
      if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < len) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
        }
      }
${tsUnconditionalBranches} else {
        out += String.fromCodePoint(lowerSingleCodePoint(cp));
      }
    }
    return out;
  }

  const codePoints = decodeCodePoints(value);
  let out = "";
  for (let i = 0; i < codePoints.length; i += 1) {
    const cp = codePoints[i];
${tsSigmaUnconditionalBranches} else if (cp === ${finalSigmaCp}) {
      out += isFinalSigma(codePoints, i) ? "${finalSigmaFinal}" : "${finalSigmaNonFinal}";
    } else {
      out += String.fromCodePoint(lowerSingleCodePoint(cp));
    }
  }
  return out;
}

/**
 * Normalizes a Worker display name or role label using pinned Unicode ${unicodeVersion}
 * ECMAScript whitespace trimming and default lowercase semantics.
 */
export function normalizeWorkerIdentityKey(value: string | null | undefined): string {
  if (value === null || value === undefined || value.length === 0) return "";
  const trimmed = trimEcmaWhitespace(value);
  if (trimmed.length === 0) return "";
  return ecmaToLowerCase(trimmed);
}
`;

  return formatWithOxfmt(defaultTsPath, raw);
}

function renderDart(snapshot) {
  const { unicodeVersion, generatorVersion, dataSha256, data } = snapshot;
  const unconditionalEntries = Object.entries(data.unconditionalLowercase);

  const dartUnconditionalMap = unconditionalEntries
    .map(([hexKey, seq]) => `      '${hexKey}': <int>[${seq.map(formatHex).join(", ")}],`)
    .join("\n");

  const dartUnconditionalFast = unconditionalEntries
    .map(([hexKey, seq]) => {
      const cp = Number.parseInt(hexKey, 16);
      const writes = seq.map((item) => `          ..writeCharCode(${formatHex(item)})`).join("\n");
      return `      if (cp == ${formatHex(cp)}) {\n        buffer\n${writes};\n      }`;
    })
    .join(" else ");

  const dartUnconditionalSigma = unconditionalEntries
    .map(([hexKey, seq]) => {
      const cp = Number.parseInt(hexKey, 16);
      const writes = seq.map((item) => `        ..writeCharCode(${formatHex(item)})`).join("\n");
      return `    if (cp == ${formatHex(cp)}) {\n      buffer\n${writes};\n    }`;
    })
    .join(" else ");

  const finalSigmaCp = formatHex(data.finalSigma.codePoint);
  const finalSigmaFinal = formatHex(data.finalSigma.finalLower);
  const finalSigmaNonFinal = formatHex(data.finalSigma.nonFinalLower);

  return `// Generated by packages/session-ui/scripts/generate-worker-identity-case.mjs from Unicode ${unicodeVersion}.
// Generator version: ${generatorVersion}
// Canonical data SHA-256: ${dataSha256}
// Do not edit.

/// Deterministic ECMAScript whitespace trimming and Unicode ${unicodeVersion} default
/// lowercasing for Worker identity comparison.
///
/// Uses pinned Unicode ${unicodeVersion} tables (including \`U+0130\` -> \`i\\u0307\`
/// and contextual Greek \`Final_Sigma\` for \`U+03A3\`) without relying on the
/// Dart runtime's built-in \`String.trim\` or \`String.toLowerCase\`.
library;

const String workerIdentityUnicodeVersion = '${unicodeVersion}';
const int workerIdentityGeneratorVersion = ${generatorVersion};
const String workerIdentityDataSha256 =
    '${dataSha256}';

const List<int> workerIdentityEcmaWhitespace = <int>[
${formatNumberListLines(data.ecmaWhitespace, 8, "  ", formatHex)}
];

const Map<String, List<int>> workerIdentityUnconditionalLowercase =
    <String, List<int>>{
${dartUnconditionalMap}
    };

const int workerIdentityFinalSigmaCodePoint = ${finalSigmaCp};
const int workerIdentityFinalSigmaFinalLower = ${finalSigmaFinal};
const int workerIdentityFinalSigmaNonFinalLower = ${finalSigmaNonFinal};

/// Trims leading and trailing ECMAScript \`WhiteSpace\` and \`LineTerminator\`
/// code units (including \`U+FEFF\` and \`U+00A0\`; preserving \`U+0085\` NEL and
/// \`U+200B\` ZWSP).
String trimEcmaWhitespace(String value) {
  final len = value.length;
  var start = 0;
  while (start < len && _isEcmaWhitespace(value.codeUnitAt(start))) {
    start++;
  }
  var end = len;
  while (end > start && _isEcmaWhitespace(value.codeUnitAt(end - 1))) {
    end--;
  }
  if (start == 0 && end == len) return value;
  return value.substring(start, end);
}

/// Converts [value] to lowercase using the pinned Unicode ${unicodeVersion} default
/// lowercase mapping, unconditional SpecialCasing, and contextual Greek
/// \`Final_Sigma\`.
String ecmaToLowerCase(String value) {
  if (value.isEmpty) return value;
  final hasSigma = value.contains('\\u03A3');
  if (!hasSigma) {
    final buffer = StringBuffer();
    final len = value.length;
    for (var i = 0; i < len; i++) {
      final unit = value.codeUnitAt(i);
      if (unit < 0x80) {
        buffer.writeCharCode(unit >= 0x41 && unit <= 0x5A ? unit + 0x20 : unit);
        continue;
      }
      var cp = unit;
      if (unit >= 0xD800 && unit <= 0xDBFF && i + 1 < len) {
        final next = value.codeUnitAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
          cp = 0x10000 + ((unit - 0xD800) << 10) + (next - 0xDC00);
          i++;
        }
      }
${dartUnconditionalFast} else {
        buffer.writeCharCode(_lowerSingleCodePoint(cp));
      }
    }
    return buffer.toString();
  }

  final codePoints = _decodeCodePoints(value);
  final buffer = StringBuffer();
  for (var i = 0; i < codePoints.length; i++) {
    final cp = codePoints[i];
${dartUnconditionalSigma} else if (cp == ${finalSigmaCp}) {
      buffer.writeCharCode(_isFinalSigma(codePoints, i) ? ${finalSigmaFinal} : ${finalSigmaNonFinal});
    } else {
      buffer.writeCharCode(_lowerSingleCodePoint(cp));
    }
  }
  return buffer.toString();
}

/// Normalizes a Worker display name or role label using pinned Unicode ${unicodeVersion}
/// ECMAScript whitespace trimming and default lowercase semantics.
String normalizeWorkerIdentityKey(String? value) {
  if (value == null || value.isEmpty) return '';
  final trimmed = trimEcmaWhitespace(value);
  if (trimmed.isEmpty) return '';
  return ecmaToLowerCase(trimmed);
}

bool _isEcmaWhitespace(int unit) {
  if (unit == 0x0020) return true;
  if (unit <= 0x000D) return unit >= 0x0009;
  if (unit < 0x00A0) return false;
  if (unit == 0x00A0 || unit == 0x1680 || unit == 0xFEFF) return true;
  if (unit >= 0x2000 && unit <= 0x200A) return true;
  return unit == 0x2028 ||
      unit == 0x2029 ||
      unit == 0x202F ||
      unit == 0x205F ||
      unit == 0x3000;
}

List<int> _decodeCodePoints(String value) {
  final len = value.length;
  final out = <int>[];
  for (var i = 0; i < len; i++) {
    final unit = value.codeUnitAt(i);
    if (unit >= 0xD800 && unit <= 0xDBFF && i + 1 < len) {
      final next = value.codeUnitAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        out.add(0x10000 + ((unit - 0xD800) << 10) + (next - 0xDC00));
        i++;
        continue;
      }
    }
    out.add(unit);
  }
  return out;
}

bool _isFinalSigma(List<int> codePoints, int index) {
  var prev = index - 1;
  while (prev >= 0 &&
      _inRanges(workerIdentityCaseIgnorableRanges, codePoints[prev])) {
    prev--;
  }
  if (prev < 0 || !_inRanges(workerIdentityPureCasedRanges, codePoints[prev])) {
    return false;
  }
  var next = index + 1;
  while (next < codePoints.length &&
      _inRanges(workerIdentityCaseIgnorableRanges, codePoints[next])) {
    next++;
  }
  return next >= codePoints.length ||
      !_inRanges(workerIdentityPureCasedRanges, codePoints[next]);
}

int _lowerSingleCodePoint(int cp) {
  if (cp < 0x80) {
    return cp >= 0x41 && cp <= 0x5A ? cp + 0x20 : cp;
  }
  var lo = 0;
  var hi = (workerIdentityLowercaseRuns.length >> 2) - 1;
  while (lo <= hi) {
    final mid = (lo + hi) >> 1;
    final offset = mid << 2;
    final start = workerIdentityLowercaseRuns[offset];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > workerIdentityLowercaseRuns[offset + 1]) {
      lo = mid + 1;
    } else {
      final step = workerIdentityLowercaseRuns[offset + 2];
      if (step == 1 || ((cp - start) & 1) == 0) {
        return cp + workerIdentityLowercaseRuns[offset + 3];
      }
      return cp;
    }
  }
  return cp;
}

bool _inRanges(List<int> ranges, int cp) {
  var lo = 0;
  var hi = (ranges.length >> 1) - 1;
  while (lo <= hi) {
    final mid = (lo + hi) >> 1;
    final offset = mid << 1;
    final start = ranges[offset];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > ranges[offset + 1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/// Stride-4 table of \`[start, end, step, delta]\` runs covering all Unicode ${unicodeVersion}
/// 1-to-1 default lowercase mappings (excluding unconditional multi-code-point entries
/// and contextual \`U+03A3\` \`Final_Sigma\`).
const List<int> workerIdentityLowercaseRuns = <int>[
${formatRunsLines(data.lowercaseRuns, "  ")}
];

/// Inclusive \`[start, end]\` ranges for Unicode ${unicodeVersion} \`(Cased \\ Case_Ignorable)\`.
const List<int> workerIdentityPureCasedRanges = <int>[
${formatPairsLines(data.pureCasedRanges, "  ", 4)}
];

/// Inclusive \`[start, end]\` ranges for Unicode ${unicodeVersion} \`Case_Ignorable\`.
const List<int> workerIdentityCaseIgnorableRanges = <int>[
${formatPairsLines(data.caseIgnorableRanges, "  ", 4)}
];
`;
}

function main() {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean" },
      "ucd-dir": { type: "string" },
      "ts-output": { type: "string" },
      "dart-output": { type: "string" },
    },
  });

  const tsPath = values["ts-output"] ?? defaultTsPath;
  const dartPath = values["dart-output"] ?? defaultDartPath;

  const snapshot = values["ucd-dir"]
    ? parseUcdDirectory(values["ucd-dir"])
    : JSON.parse(readFileSync(snapshotPath, "utf8"));

  if (snapshot.generatorVersion !== GENERATOR_VERSION) {
    throw new Error(
      `Snapshot generatorVersion (${snapshot.generatorVersion}) does not match script version (${GENERATOR_VERSION}).`,
    );
  }
  const recomputedSha256 = computeWorkerIdentityDataSha256(snapshot.unicodeVersion, snapshot.data);
  if (recomputedSha256 !== snapshot.dataSha256) {
    throw new Error(
      `Canonical data SHA-256 mismatch: snapshot claims ${snapshot.dataSha256}, recomputed ${recomputedSha256}.`,
    );
  }

  const snapshotJson = formatWithOxfmt(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  const tsOutput = renderTypeScript(snapshot);
  const dartOutput = renderDart(snapshot);

  const outputs = [
    ...(values["ucd-dir"] ? [[snapshotPath, snapshotJson]] : []),
    [tsPath, tsOutput],
    [dartPath, dartOutput],
  ];

  for (const [targetPath, output] of outputs) {
    if (values.check) {
      let existing = "";
      try {
        existing = readFileSync(targetPath, "utf8");
      } catch {
        console.error(
          `${targetPath} is missing. Run node packages/session-ui/scripts/generate-worker-identity-case.mjs.`,
        );
        process.exitCode = 1;
        continue;
      }
      if (existing !== output) {
        console.error(
          `${targetPath} is stale. Run node packages/session-ui/scripts/generate-worker-identity-case.mjs.`,
        );
        process.exitCode = 1;
      }
    } else {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, output);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
