import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { crc32 } from "node:zlib";

const usage = `Usage: node .github/scripts/verify-desktop-candidate.mjs <assets-dir> [options]

Checks downloaded desktop release packages in place: SHA-256 files, updater
metadata, binary architectures, code signatures and macOS notarization.
Nothing is installed, uploaded or published.

  --version <version>  require this version in every name and metadata file
  --team-id <id>       require this Apple team on macOS packages
  --report <file>      write JSON to a new file

Exit status: 0 every check passed; 1 a check failed; 2 nothing failed, but
some checks need another host, tool or download; 130 or 143 interrupted.`;

const packagePattern =
  /^AgentKib_(?<version>[0-9A-Za-z.+-]+)_(?<platform>macos|windows|linux)-(?<variant>[A-Za-z0-9_-]+)\.(?<kind>dmg|zip|exe|msix|deb|rpm|AppImage)$/;
const checksummed = /\.(?:dmg|zip|exe|msix|deb|rpm|AppImage|blockmap)$/;
// Match the channels written by release-desktop.yml, plus unstaged Windows metadata.
const updaterChannels = {
  "x64.yml": { platform: "windows", arch: "x64" },
  "arm64.yml": { platform: "windows", arch: "arm64" },
  "x64-mac.yml": { platform: "macos", arch: "x64" },
  "arm64-mac.yml": { platform: "macos", arch: "arm64" },
  "latest-linux.yml": { platform: "linux", arch: "x64" },
  "latest-linux-arm64.yml": { platform: "linux", arch: "arm64" },
  "latest.yml": { platform: "windows" },
};
const updaterKinds = {
  windows: { primary: "exe", files: ["exe"] },
  macos: { primary: "zip", files: ["zip", "dmg"] },
  linux: { primary: "AppImage", files: ["AppImage", "deb"] },
};
const archAliases = { x64: "x64", x86_64: "x64", amd64: "x64", arm64: "arm64", aarch64: "arm64" };
const machOCpu = { 0x01000007: "x64", 0x0100000c: "arm64" };
const elfMachine = { 62: "x64", 183: "arm64" };
const peMachine = { 0x8664: "x64", 0xaa64: "arm64", 0x14c: "x86" };
const sevenZipSignature = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
const headBytes = 4096;
// electron-builder adds one prebuilt x86 elevate.exe to every NSIS archive, whatever its target.
const nsisHelpers = { [path.join("resources", "elevate.exe")]: "x86" };

const result = (asset, check, status, detail) => ({ asset, check, status, detail });
const output = (child) => `${child.stdout}\n${child.stderr}`;
const lastLine = (child) => output(child).trim().split(/\r?\n/).at(-1) || `exit ${child.status}`;

export function describeAsset(name) {
  const match = packagePattern.exec(name);
  const arch = match && archAliases[match.groups.variant.replace(/^store-/, "")];
  return arch ? { name, ...match.groups, arch } : undefined;
}

const machO = (cpus) => ({
  format: "mach-o",
  archs: cpus.map((cpu) => machOCpu[cpu] ?? `cpu-0x${cpu.toString(16)}`),
});

export function binaryInfo(head) {
  if (head.length >= 8) {
    const magic = head.readUInt32BE(0);
    if (magic === 0xfeedfacf || magic === 0xfeedface) return machO([head.readUInt32BE(4)]);
    if (magic === 0xcffaedfe || magic === 0xcefaedfe) return machO([head.readUInt32LE(4)]);
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      // Java class files share 0xcafebabe; their version field reads as 45 or more slices.
      const count = head.readUInt32BE(4);
      const stride = magic === 0xcafebabe ? 20 : 32;
      if (count > 0 && count < 30 && head.length >= 8 + count * stride) {
        return machO(Array.from({ length: count }, (_, i) => head.readUInt32BE(8 + i * stride)));
      }
    }
  }
  if (head.length >= 20 && head.readUInt32BE(0) === 0x7f454c46) {
    const machine = head[5] === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
    return { format: "elf", archs: [elfMachine[machine] ?? `machine-${machine}`] };
  }
  if (head.length >= 64 && head.toString("latin1", 0, 2) === "MZ") {
    const pe = head.readUInt32LE(0x3c);
    if (pe + 26 > head.length || head.readUInt32BE(pe) !== 0x50450000) return undefined;
    const machine = head.readUInt16LE(pe + 4);
    const directories = pe + 24 + (head.readUInt16LE(pe + 24) === 0x20b ? 112 : 96);
    const count = directories <= head.length ? head.readUInt32LE(directories - 4) : 0;
    // Data directory 4 is the Authenticode certificate table.
    const security = directories + 4 * 8;
    const signed = count > 4 && security + 8 <= head.length && head.readUInt32LE(security + 4) > 0;
    return {
      format: "pe",
      archs: [peMachine[machine] ?? `machine-0x${machine.toString(16)}`],
      signed,
    };
  }
  return undefined;
}

function readRange(file, position, length) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, position));
  } finally {
    closeSync(fd);
  }
}

function* walkFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) yield* walkFiles(file);
    else if (entry.isFile()) yield file;
  }
}

export function checkTree(root, format, expected, allowed = {}) {
  let count = 0;
  const offenders = [];
  const exceptions = [];
  for (const file of walkFiles(root)) {
    const info = binaryInfo(readRange(file, 0, headBytes));
    if (!info) continue;
    const label = path.relative(root, file);
    if (info.format !== format) {
      offenders.push(`${label}: ${info.format}`);
      continue;
    }
    count += 1;
    if (info.archs.includes(expected)) continue;
    if (allowed[label] && info.archs.includes(allowed[label])) {
      exceptions.push(`${label.split(path.sep).join("/")} ${allowed[label]}`);
    } else {
      offenders.push(`${label}: ${info.archs.join("+")}`);
    }
  }
  return { count, offenders, exceptions };
}

function treeResult(name, tree, format, expected, prefix = "") {
  if (!tree.count) return result(name, "arch", "fail", `${prefix}no ${format} binaries found`);
  if (!tree.offenders.length) {
    const allowed = tree.exceptions.length ? ` (allowed: ${tree.exceptions.join(", ")})` : "";
    const detail = `${prefix}${expected}; ${tree.count} ${format} binaries${allowed}`;
    return result(name, "arch", "pass", detail);
  }
  const listed = tree.offenders.slice(0, 10).join(", ");
  const more = tree.offenders.length > 10 ? `, ${tree.offenders.length - 10} more` : "";
  const detail = `${prefix}expected ${expected}; ${tree.offenders.length} differ: ${listed}${more}`;
  return result(name, "arch", "fail", detail);
}

async function digests(file, cache, signal) {
  if (cache.has(file)) return cache.get(file);
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  const buffer = Buffer.alloc(4 << 20);
  const handle = await open(file, "r");
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      sha256.update(buffer.subarray(0, bytesRead));
      sha512.update(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const value = { size, sha256: sha256.digest("hex"), sha512: sha512.digest("base64") };
  cache.set(file, value);
  return value;
}

export async function checkChecksums(dir, names, { cache = new Map(), signal } = {}) {
  const present = new Set(names);
  const results = [];
  for (const name of names.filter((entry) => checksummed.test(entry))) {
    const sidecar = `${name}.sha256`;
    if (!present.has(sidecar)) {
      results.push(result(name, "sha256", "fail", `${sidecar} is missing`));
      continue;
    }
    const lines = readFileSync(path.join(dir, sidecar), "utf8").trim().split(/\r?\n/);
    const match = lines.length === 1 && /^([0-9a-f]{64}) [ *](.+)$/i.exec(lines[0]);
    if (!match || match[2] !== name) {
      results.push(result(name, "sha256", "fail", `${sidecar} does not name ${name}`));
      continue;
    }
    const expected = match[1].toLowerCase();
    const { sha256 } = await digests(path.join(dir, name), cache, signal);
    results.push(
      sha256 === expected
        ? result(name, "sha256", "pass", sha256)
        : result(name, "sha256", "fail", `expected ${expected}, got ${sha256}`),
    );
  }
  for (const name of names.filter((entry) => entry.endsWith(".sha256"))) {
    const target = name.slice(0, -".sha256".length);
    if (!present.has(target)) results.push(result(target, "sha256", "skip", "not downloaded"));
  }
  return results;
}

const unquote = (value) => value.trim().replace(/^'(.*)'$|^"(.*)"$/, "$1$2");

export function parseUpdaterMetadata(text) {
  const metadata = { files: [] };
  let entry;
  for (const line of text.split(/\r?\n/)) {
    const item = /^\s+-\s+url:\s*(.+)$/.exec(line);
    const field = /^(\s*)(version|path|sha512|size):\s*(.+)$/.exec(line);
    if (item) metadata.files.push((entry = { url: unquote(item[1]) }));
    else if (field?.[1] && entry) entry[field[2]] = unquote(field[3]);
    else if (field && !field[1]) {
      metadata[field[2]] = unquote(field[3]);
      entry = undefined;
    }
  }
  return metadata;
}

export async function checkUpdaterMetadata(dir, name, names, { cache = new Map(), signal } = {}) {
  const metadata = parseUpdaterMetadata(readFileSync(path.join(dir, name), "utf8"));
  if (!metadata.version || !metadata.files.length) {
    return { results: [result(name, "sha512", "fail", "malformed metadata")] };
  }
  const channel = updaterChannels[name];
  const results = [];
  const present = new Set(names);
  const primaryAsset = describeAsset(metadata.path ?? "");
  const expectedArch = channel.arch ?? primaryAsset?.arch;
  const kinds = updaterKinds[channel.platform];
  const matchesChannel = (asset) =>
    asset?.platform === channel.platform &&
    asset.arch === expectedArch &&
    !asset.variant.startsWith("store-");
  if (!matchesChannel(primaryAsset) || primaryAsset.kind !== kinds.primary) {
    const detail = `path ${metadata.path}: expected ${channel.platform} ${expectedArch ?? ""} ${kinds.primary}`;
    results.push(result(name, "updater-channel", "fail", detail));
  }
  for (const file of metadata.files) {
    const asset = describeAsset(file.url);
    if (!matchesChannel(asset) || !kinds.files.includes(asset.kind)) {
      const detail = `${name}: expected ${channel.platform} ${expectedArch ?? ""} ${kinds.files.join(" or ")}`;
      results.push(result(file.url, "updater-channel", "fail", detail));
      continue;
    }
    if (!present.has(file.url)) {
      results.push(result(file.url, "sha512", "skip", `${name}: not downloaded`));
      continue;
    }
    const actual = await digests(path.join(dir, file.url), cache, signal);
    const problems = [];
    if (Number(file.size) !== actual.size)
      problems.push(`size ${file.size}, actual ${actual.size}`);
    if (file.sha512 !== actual.sha512) problems.push("SHA-512 differs");
    const detail = `${name}: ${problems.join("; ") || "matches"}`;
    results.push(result(file.url, "sha512", problems.length ? "fail" : "pass", detail));
  }
  const primary = metadata.files.find((file) => file.url === metadata.path);
  if (!primary || primary.sha512 !== metadata.sha512) {
    const detail = `path ${metadata.path} does not match a listed file`;
    results.push(result(name, "sha512", "fail", detail));
  }
  return { version: metadata.version, results };
}

export function findSevenZipArchives(file) {
  const archives = [];
  const chunk = Buffer.alloc(8 << 20);
  const header = Buffer.alloc(32);
  const fd = openSync(file, "r");
  try {
    for (let position = 0; ; position += chunk.length - sevenZipSignature.length + 1) {
      const read = readSync(fd, chunk, 0, chunk.length, position);
      const view = chunk.subarray(0, read);
      for (let index = view.indexOf(sevenZipSignature); index !== -1;) {
        // A real start header carries the CRC of the next-header offset, size and CRC.
        if (
          readSync(fd, header, 0, 32, position + index) === 32 &&
          header.readUInt32LE(8) === crc32(header.subarray(12, 32))
        ) {
          const length = 32 + Number(header.readBigUInt64LE(12) + header.readBigUInt64LE(20));
          archives.push({ offset: position + index, length });
        }
        index = view.indexOf(sevenZipSignature, index + 1);
      }
      if (read < chunk.length) break;
    }
  } finally {
    closeSync(fd);
  }
  return archives;
}

function copyRange(source, { offset, length }, destination) {
  const input = openSync(source, "r");
  const target = openSync(destination, "w");
  const buffer = Buffer.alloc(8 << 20);
  try {
    for (let done = 0; done < length;) {
      const wanted = Math.min(buffer.length, length - done);
      const read = readSync(input, buffer, 0, wanted, offset + done);
      if (!read) throw new Error(`${path.basename(source)} ends inside its embedded archive`);
      writeSync(target, buffer, 0, read);
      done += read;
    }
  } finally {
    closeSync(input);
    closeSync(target);
  }
}

export function rpmHeader(file) {
  const header = (offset) => {
    const intro = readRange(file, offset, 16);
    if (intro.length < 16 || intro.readUInt32BE(0) !== 0x8eade801) return undefined;
    const entries = intro.readUInt32BE(8);
    const bytes = intro.readUInt32BE(12);
    const body = readRange(file, offset + 16, entries * 16 + bytes);
    const tags = new Map();
    for (let index = 0; index < entries; index += 1) {
      tags.set(body.readUInt32BE(index * 16), body.readUInt32BE(index * 16 + 8));
    }
    const string = (tag) => {
      if (!tags.has(tag)) return undefined;
      const start = entries * 16 + tags.get(tag);
      return body.toString("utf8", start, body.indexOf(0, start));
    };
    return { tags, string, end: offset + 16 + entries * 16 + bytes };
  };
  if (readRange(file, 0, 4).readUInt32BE(0) !== 0xedabeedb) return undefined;
  const signature = header(96);
  const main = signature && header(signature.end + ((8 - (signature.end % 8)) % 8));
  if (!main) return undefined;
  // DSA, RSA, PGP, GPG and PGP5 signature tags.
  const signed = [267, 268, 1002, 1005, 1006].some((tag) => signature.tags.has(tag));
  return { arch: main.string(1022), signed };
}

export function appImageRuntime(head) {
  const info = binaryInfo(head);
  if (info?.format !== "elf") return undefined;
  const big = head[5] === 2;
  const u16 = (offset) => (big ? head.readUInt16BE(offset) : head.readUInt16LE(offset));
  const u32 = (offset) => (big ? head.readUInt32BE(offset) : head.readUInt32LE(offset));
  const u64 = (offset) => Number(big ? head.readBigUInt64BE(offset) : head.readBigUInt64LE(offset));
  // The SquashFS image starts where the runtime's section header table ends.
  const [table, size, count] =
    head[4] === 2 ? [u64(0x28), u16(0x3a), u16(0x3c)] : [u32(0x20), u16(0x2e), u16(0x30)];
  return { arch: info.archs[0], squashfsOffset: table + size * count };
}

export function parseCodesignDisplay(text) {
  const values = (key) =>
    [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map((match) => match[1].trim());
  return {
    identifier: values("Identifier")[0],
    authorities: values("Authority"),
    teamId: values("TeamIdentifier")[0],
    timestamp: values("Timestamp")[0],
    ticket: values("Notarization Ticket")[0],
    runtime: /^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b/m.test(text),
  };
}

export function runTool(command, args, { env, signal } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, { env, signal, windowsHide: true });
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) =>
      resolve({
        status: null,
        stdout,
        stderr: stderr || error.message,
        missing: error.code === "ENOENT",
      }),
    );
    child.on("close", (status) => resolve({ status, stdout, stderr, missing: false }));
  });
}

function readAppId() {
  const config = new URL("../../apps/desktop/electron-builder.yml", import.meta.url);
  if (!existsSync(config)) return undefined;
  return /^appId:\s*(\S+)/m.exec(readFileSync(config, "utf8"))?.[1];
}

export function createContext({
  dir,
  version,
  teamId,
  appId = readAppId(),
  run = runTool,
  host = process.platform,
  retryDelayMs = 10_000,
  temp = tmpdir(),
}) {
  return {
    dir: path.resolve(dir),
    version,
    teamId,
    appId,
    run,
    host,
    retryDelayMs,
    temp: mkdtempSync(path.join(temp, "agentkib-candidate-")),
    controller: new AbortController(),
    mounts: new Set(),
    teams: new Map(),
  };
}

async function tool(context, command, args, options = {}) {
  const { signal } = context.controller;
  signal.throwIfAborted();
  const child = await context.run(command, args, { ...options, signal });
  signal.throwIfAborted();
  return child;
}

const mounted = (mount) =>
  existsSync(mount) && statSync(mount).dev !== statSync(path.dirname(mount)).dev;

// Runs during interruption as well, so it bypasses the abort signal.
async function detach(context, mount) {
  for (const args of [
    ["detach", mount],
    ["detach", "-force", mount],
  ]) {
    if (!mounted(mount)) break;
    await context.run("hdiutil", args);
  }
  if (!mounted(mount)) context.mounts.delete(mount);
}

export async function releaseContext(context) {
  for (const mount of [...context.mounts]) await detach(context, mount);
  if (context.mounts.size) {
    process.stderr.write(`Left ${context.temp} in place: a disk image is still attached\n`);
    return;
  }
  rmSync(context.temp, { recursive: true, force: true });
}

async function withScratch(context, inspect) {
  const root = mkdtempSync(path.join(context.temp, "package-"));
  try {
    return await inspect(root);
  } finally {
    if (![...context.mounts].some((mount) => mount.startsWith(root))) {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

async function bsdtar(context) {
  if (context.bsdtar === undefined) {
    context.bsdtar = null;
    for (const command of ["bsdtar", "tar"]) {
      const version = await tool(context, command, ["--version"]);
      if (version.status === 0 && version.stdout.includes("bsdtar")) {
        context.bsdtar = command;
        break;
      }
    }
  }
  return context.bsdtar;
}

async function extract(context, archive, destination) {
  mkdirSync(destination, { recursive: true });
  const child = await tool(context, await bsdtar(context), ["-xf", archive, "-C", destination]);
  if (child.status !== 0) {
    throw new Error(`${path.basename(archive)} could not be extracted: ${lastLine(child)}`);
  }
  return destination;
}

function signatureProblems(context, signing, verify) {
  const problems = [];
  if (verify.status !== 0) problems.push(`codesign --verify failed: ${lastLine(verify)}`);
  if (!signing.authorities[0]?.startsWith("Developer ID Application:")) {
    problems.push("not signed with a Developer ID Application certificate");
  }
  if (signing.authorities.at(-1) !== "Apple Root CA") {
    problems.push("chain does not end at Apple Root CA");
  }
  if (!signing.teamId || signing.teamId === "not set") problems.push("team identifier is missing");
  else if (context.teamId && signing.teamId !== context.teamId) {
    problems.push(`team ${signing.teamId}, expected ${context.teamId}`);
  }
  if (context.appId && signing.identifier !== context.appId) {
    problems.push(`identifier ${signing.identifier}, expected ${context.appId}`);
  }
  if (!signing.runtime) problems.push("hardened runtime is off");
  if (!signing.timestamp) problems.push("secure timestamp is missing");
  return problems;
}

async function inspectMacApp(context, name, app, expected) {
  const results = [treeResult(name, checkTree(app, "mach-o", expected), "mach-o", expected)];
  const verify = await tool(context, "codesign", [
    "--verify",
    "--deep",
    "--strict",
    "--verbose=2",
    app,
  ]);
  if (verify.missing) return [...results, result(name, "signature", "skip", "codesign not found")];
  const display = await tool(context, "codesign", ["--display", "--verbose=4", app]);
  const signing = parseCodesignDisplay(output(display));
  if (signing.teamId) context.teams.set(name, signing.teamId);
  const problems = signatureProblems(context, signing, verify);
  const signed = `Developer ID, team ${signing.teamId}, hardened runtime, timestamped`;
  results.push(
    result(name, "signature", problems.length ? "fail" : "pass", problems.join("; ") || signed),
  );

  let staple;
  // stapler also consults Apple's CloudKit service, which occasionally drops the connection.
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    staple = await tool(context, "xcrun", ["stapler", "validate", app]);
    if (staple.status === 0 || staple.missing || attempt === 3) break;
    await delay(context.retryDelayMs, undefined, { signal: context.controller.signal });
  }
  const assessment = await tool(context, "spctl", [
    "--assess",
    "--type",
    "execute",
    "--verbose=2",
    app,
  ]);
  if (staple.missing || assessment.missing) {
    return [...results, result(name, "notarization", "skip", "xcrun stapler or spctl not found")];
  }
  const verdict = output(assessment);
  const notarized = [];
  if (staple.status !== 0) notarized.push(`stapler validate failed: ${lastLine(staple)}`);
  if (signing.ticket !== "stapled") notarized.push("ticket is not stapled");
  if (assessment.status !== 0 || !/: accepted$/m.test(verdict)) {
    notarized.push(`Gatekeeper: ${lastLine(assessment)}`);
  } else if (!/^source=Notarized Developer ID$/m.test(verdict)) {
    notarized.push(`Gatekeeper source: ${/^source=(.*)$/m.exec(verdict)?.[1] ?? "unknown"}`);
  }
  const accepted = "ticket stapled; Gatekeeper accepts a Notarized Developer ID";
  const status = notarized.length ? "fail" : "pass";
  return [...results, result(name, "notarization", status, notarized.join("; ") || accepted)];
}

async function inspectMac(context, asset) {
  const { name, arch } = asset;
  if (context.host !== "darwin") {
    return ["arch", "signature", "notarization"].map((check) =>
      result(name, check, "skip", "requires macOS"),
    );
  }
  const file = path.join(context.dir, name);
  return withScratch(context, async (root) => {
    const results = [];
    const contents = path.join(root, "contents");
    if (asset.kind === "dmg") {
      const image = await tool(context, "codesign", ["--verify", "--verbose=2", file]);
      const label = `${name} (disk image)`;
      results.push(
        /not signed at all/.test(output(image))
          ? result(label, "signature", "info", "disk image is unsigned; the app inside is checked")
          : result(label, "signature", image.status === 0 ? "pass" : "fail", lastLine(image)),
      );
      mkdirSync(contents);
      // Recorded before attaching, so an interrupted attach is still detached.
      context.mounts.add(contents);
      const attach = ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", contents];
      const attached = await tool(context, "hdiutil", [...attach, file]);
      if (attached.status !== 0) {
        await detach(context, contents);
        return [...results, result(name, "arch", "fail", `hdiutil attach: ${lastLine(attached)}`)];
      }
    } else {
      const unpacked = await tool(context, "ditto", ["-x", "-k", file, contents]);
      if (unpacked.status !== 0)
        return [result(name, "arch", "fail", `ditto: ${lastLine(unpacked)}`)];
    }
    try {
      const apps = readdirSync(contents).filter((entry) => entry.endsWith(".app"));
      if (apps.length !== 1) {
        return [
          ...results,
          result(name, "arch", "fail", `expected one .app, found ${apps.length}`),
        ];
      }
      return [
        ...results,
        ...(await inspectMacApp(context, name, path.join(contents, apps[0]), arch)),
      ];
    } finally {
      if (context.mounts.has(contents)) await detach(context, contents);
    }
  });
}

async function authenticode(context, name, file) {
  const stub = binaryInfo(readRange(file, 0, headBytes));
  if (stub?.format !== "pe") return result(name, "signature", "fail", "not a PE executable");
  if (!stub.signed) return result(name, "signature", "info", "no Authenticode signature");
  if (context.host !== "win32") {
    return result(name, "signature", "skip", "Authenticode chain is verified on Windows");
  }
  const command = "(Get-AuthenticodeSignature -LiteralPath $env:AGENTKIB_CANDIDATE_FILE).Status";
  const check = await tool(
    context,
    process.env.AGENTKIB_PWSH || "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { env: { ...process.env, AGENTKIB_CANDIDATE_FILE: file } },
  );
  const status = check.stdout.trim();
  const verdict = status === "Valid" ? "pass" : check.missing ? "skip" : "fail";
  return result(name, "signature", verdict, `Authenticode: ${status || lastLine(check)}`);
}

async function inspectWindows(context, asset) {
  const { name, arch, kind } = asset;
  const file = path.join(context.dir, name);
  const results = kind === "exe" ? [await authenticode(context, name, file)] : [];
  if (!(await bsdtar(context))) {
    return [...results, result(name, "arch", "skip", "requires bsdtar (tar.exe on Windows 10+)")];
  }
  return withScratch(context, async (root) => {
    let archive = file;
    if (kind === "exe") {
      const archives = findSevenZipArchives(file);
      if (archives.length !== 1) {
        const detail = `expected one embedded app archive, found ${archives.length}`;
        return [...results, result(name, "arch", "fail", detail)];
      }
      archive = path.join(root, "app.7z");
      copyRange(file, archives[0], archive);
    }
    const contents = await extract(context, archive, path.join(root, "contents"));
    let prefix = "";
    if (kind === "msix") {
      const manifest = readFileSync(path.join(contents, "AppxManifest.xml"), "utf8");
      const declared = /<Identity\b[^>]*\bProcessorArchitecture="([^"]+)"/.exec(manifest)?.[1];
      if (archAliases[declared] !== arch) {
        const detail = `manifest declares ${declared ?? "no architecture"}`;
        return [...results, result(name, "arch", "fail", detail)];
      }
      prefix = `manifest ${declared}; `;
      results.push(
        existsSync(path.join(contents, "AppxSignature.p7x"))
          ? result(name, "signature", "skip", "package signature is verified on Windows")
          : result(name, "signature", "info", "unsigned; Microsoft Store signs the package"),
      );
    } else if (!existsSync(path.join(contents, "AgentKib.exe"))) {
      return [...results, result(name, "arch", "fail", "embedded archive has no AgentKib.exe")];
    }
    const tree = checkTree(contents, "pe", arch, kind === "exe" ? nsisHelpers : {});
    return [...results, treeResult(name, tree, "pe", arch, prefix)];
  });
}

async function inspectAppImage(context, { name, arch }, file) {
  const runtime = appImageRuntime(readRange(file, 0, headBytes));
  if (!runtime) return [result(name, "arch", "fail", "not an ELF AppImage")];
  if (runtime.arch !== arch) {
    return [result(name, "arch", "fail", `runtime is ${runtime.arch}, expected ${arch}`)];
  }
  if (readRange(file, runtime.squashfsOffset, 4).toString("latin1") !== "hsqs") {
    return [result(name, "arch", "fail", "no SquashFS image after the runtime")];
  }
  return withScratch(context, async (root) => {
    const contents = path.join(root, "contents");
    const args = ["-no-progress", "-d", contents, "-o", String(runtime.squashfsOffset), file];
    const unpacked = await tool(context, "unsquashfs", args);
    if (unpacked.missing) {
      return [result(name, "arch", "skip", `runtime ${arch}; contents require unsquashfs`)];
    }
    if (unpacked.status !== 0) {
      return [result(name, "arch", "fail", `unsquashfs: ${lastLine(unpacked)}`)];
    }
    const tree = checkTree(contents, "elf", arch);
    return [treeResult(name, tree, "elf", arch, `runtime ${arch}; `)];
  });
}

async function inspectLinux(context, asset) {
  const { name, arch, kind } = asset;
  const file = path.join(context.dir, name);
  if (kind === "AppImage") return inspectAppImage(context, asset, file);
  const results = [];
  let prefix = "";
  if (kind === "rpm") {
    const header = rpmHeader(file);
    if (archAliases[header?.arch] !== arch) {
      const detail = `RPM header declares ${header?.arch ?? "no architecture"}`;
      return [result(name, "arch", "fail", detail)];
    }
    prefix = `header ${header.arch}; `;
    const signature = header.signed ? "has an RPM signature; verify with rpm -K" : "unsigned";
    results.push(result(name, "signature", "info", signature));
  }
  if (!(await bsdtar(context))) {
    const detail = `${prefix}contents require bsdtar (libarchive-tools)`;
    return [...results, result(name, "arch", "skip", detail)];
  }
  return withScratch(context, async (root) => {
    let contents = await extract(context, file, path.join(root, "package"));
    if (kind === "deb") {
      const members = readdirSync(contents);
      const member = (base) => members.find((entry) => entry.startsWith(`${base}.tar`));
      if (!member("control") || !member("data")) {
        return [result(name, "arch", "fail", "control or data archive is missing")];
      }
      const control = path.join(root, "control");
      await extract(context, path.join(contents, member("control")), control);
      const fields = readFileSync(path.join(control, "control"), "utf8");
      const declared = /^Architecture:\s*(\S+)/m.exec(fields)?.[1];
      if (archAliases[declared] !== arch) {
        return [result(name, "arch", "fail", `control declares ${declared ?? "no architecture"}`)];
      }
      prefix = `control ${declared}; `;
      const signed = members.some((entry) => entry.startsWith("_gpg"));
      const signature = signed ? "has a dpkg-sig signature; not verified" : "unsigned";
      results.push(result(name, "signature", "info", signature));
      contents = await extract(
        context,
        path.join(contents, member("data")),
        path.join(root, "data"),
      );
    }
    return [...results, treeResult(name, checkTree(contents, "elf", arch), "elf", arch, prefix)];
  });
}

async function inspectPackage(context, asset) {
  try {
    if (asset.platform === "macos") return await inspectMac(context, asset);
    if (asset.platform === "windows") return await inspectWindows(context, asset);
    return await inspectLinux(context, asset);
  } catch (error) {
    if (context.controller.signal.aborted) throw error;
    return [
      result(asset.name, "arch", "fail", error instanceof Error ? error.message : String(error)),
    ];
  }
}

export async function verifyCandidate(context) {
  const names = readdirSync(context.dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const results = [];
  const assets = [];
  for (const name of names) {
    if (!name.startsWith("AgentKib_") || /\.(?:sha256|blockmap)$/.test(name)) continue;
    const asset = describeAsset(name);
    if (asset) assets.push(asset);
    else results.push(result(name, "name", "fail", "unrecognized package name"));
  }
  if (!assets.length) throw new Error(`No AgentKib packages in ${context.dir}`);
  const hashing = { cache: new Map(), signal: context.controller.signal };
  results.push(...(await checkChecksums(context.dir, names, hashing)));
  const versions = new Map(assets.map((asset) => [asset.name, asset.version]));
  for (const name of names.filter((entry) => Object.hasOwn(updaterChannels, entry))) {
    const metadata = await checkUpdaterMetadata(context.dir, name, names, hashing);
    if (metadata.version) versions.set(name, metadata.version);
    results.push(...metadata.results);
  }
  const wanted = context.version ?? [...versions.values()][0];
  const stray = [...versions].filter(([, version]) => version !== wanted).map(([name]) => name);
  results.push(
    stray.length
      ? result("(candidate)", "version", "fail", `expected ${wanted}: ${stray.join(", ")}`)
      : result("(candidate)", "version", "pass", wanted),
  );
  for (const asset of assets) results.push(...(await inspectPackage(context, asset)));
  const teams = [...new Set(context.teams.values())];
  if (teams.length > 1) {
    results.push(
      result("(candidate)", "signature", "fail", `macOS teams differ: ${teams.join(", ")}`),
    );
  }
  return results;
}

export function exitStatus(results) {
  if (results.some((entry) => entry.status === "fail")) return 1;
  return results.some((entry) => entry.status === "skip") ? 2 : 0;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: "string" },
      "team-id": { type: "string" },
      report: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help || positionals.length !== 1) {
    process.stdout.write(`${usage}\n`);
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  const context = createContext({
    dir: positionals[0],
    version: values.version,
    teamId: values["team-id"],
  });
  let interrupted;
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    process.once(signal, () => {
      interrupted = code;
      context.controller.abort(new Error(`Interrupted by ${signal}`));
    });
  }
  let results;
  try {
    results = await verifyCandidate(context);
  } catch (error) {
    if (interrupted) process.exitCode = interrupted;
    throw error;
  } finally {
    await releaseContext(context);
  }
  for (const { status, check, asset, detail } of results) {
    process.stdout.write(
      `${status.toUpperCase().padEnd(4)}  ${check.padEnd(12)}  ${asset}  ${detail}\n`,
    );
  }
  if (values.report) {
    const report = {
      directory: context.dir,
      host: context.host,
      checkedAt: new Date().toISOString(),
      results,
    };
    mkdirSync(path.dirname(path.resolve(values.report)), { recursive: true });
    writeFileSync(values.report, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  }
  process.exitCode = exitStatus(results);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode ||= 1;
  });
}
