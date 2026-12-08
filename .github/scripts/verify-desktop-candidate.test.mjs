import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";

import {
  appImageRuntime,
  binaryInfo,
  checkChecksums,
  checkTree,
  checkUpdaterMetadata,
  createContext,
  describeAsset,
  exitStatus,
  findSevenZipArchives,
  parseCodesignDisplay,
  releaseContext,
  rpmHeader,
  verifyCandidate,
} from "./verify-desktop-candidate.mjs";

const arm64 = 0x0100000c;
const x86_64 = 0x01000007;

function machO(cpu) {
  const head = Buffer.alloc(64);
  head.writeUInt32LE(0xfeedfacf, 0);
  head.writeUInt32LE(cpu, 4);
  return head;
}

function fatMachO(cpus) {
  const head = Buffer.alloc(8 + cpus.length * 20);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(cpus.length, 4);
  cpus.forEach((cpu, index) => head.writeUInt32BE(cpu, 8 + index * 20));
  return head;
}

function elf(machine, { sectionTable = 0, entrySize = 64, entries = 0 } = {}) {
  const head = Buffer.alloc(64);
  head.writeUInt32BE(0x7f454c46, 0);
  head[4] = 2;
  head[5] = 1;
  head.writeUInt16LE(machine, 18);
  head.writeBigUInt64LE(BigInt(sectionTable), 0x28);
  head.writeUInt16LE(entrySize, 0x3a);
  head.writeUInt16LE(entries, 0x3c);
  return head;
}

function pe(machine, { wide = true, signed = false } = {}) {
  const head = Buffer.alloc(512);
  head.write("MZ", 0, "latin1");
  head.writeUInt32LE(0x80, 0x3c);
  head.writeUInt32BE(0x50450000, 0x80);
  head.writeUInt16LE(machine, 0x84);
  head.writeUInt16LE(wide ? 0x20b : 0x10b, 0x98);
  const directories = 0x98 + (wide ? 112 : 96);
  head.writeUInt32LE(16, directories - 4);
  if (signed) {
    head.writeUInt32LE(0x400, directories + 32);
    head.writeUInt32LE(0x100, directories + 36);
  }
  return head;
}

function sevenZipStart(nextOffset, nextSize) {
  const header = Buffer.alloc(32);
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]).copy(header);
  header.writeBigUInt64LE(BigInt(nextOffset), 12);
  header.writeBigUInt64LE(BigInt(nextSize), 20);
  header.writeUInt32LE(crc32(header.subarray(12, 32)), 8);
  return header;
}

function rpm(arch, signatureTags = []) {
  const header = (entries) => {
    const store = Buffer.concat(entries.map((entry) => entry.data));
    const index = Buffer.alloc(entries.length * 16);
    let offset = 0;
    entries.forEach((entry, position) => {
      index.writeUInt32BE(entry.tag, position * 16);
      index.writeUInt32BE(entry.type, position * 16 + 4);
      index.writeUInt32BE(offset, position * 16 + 8);
      index.writeUInt32BE(1, position * 16 + 12);
      offset += entry.data.length;
    });
    const intro = Buffer.alloc(16);
    intro.writeUInt32BE(0x8eade801, 0);
    intro.writeUInt32BE(entries.length, 8);
    intro.writeUInt32BE(store.length, 12);
    return Buffer.concat([intro, index, store]);
  };
  const lead = Buffer.alloc(96);
  lead.writeUInt32BE(0xedabeedb, 0);
  const signature = header([
    { tag: 1000, type: 4, data: Buffer.alloc(4) },
    ...signatureTags.map((tag) => ({ tag, type: 7, data: Buffer.alloc(8) })),
  ]);
  const padding = Buffer.alloc((8 - ((lead.length + signature.length) % 8)) % 8);
  const main = header([
    { tag: 1000, type: 6, data: Buffer.from("agentkib\0") },
    { tag: 1022, type: 6, data: Buffer.from(`${arch}\0`) },
  ]);
  return Buffer.concat([lead, signature, padding, main]);
}

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "agentkib-candidate-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function withChecksum(dir, name, content) {
  write(path.join(dir, name), content);
  const digest = createHash("sha256").update(content).digest("hex");
  write(path.join(dir, `${name}.sha256`), `${digest}  ${name}\n`);
}

const status = (results, asset, check) =>
  results
    .filter((entry) => entry.asset === asset && entry.check === check)
    .map((entry) => entry.status);

test("reads platform, architecture and kind from release asset names", () => {
  const cases = {
    "AgentKib_1.0.0_macos-arm64.dmg": ["macos", "arm64", "dmg"],
    "AgentKib_1.0.0_macos-x64.zip": ["macos", "x64", "zip"],
    "AgentKib_1.0.0_windows-arm64.exe": ["windows", "arm64", "exe"],
    "AgentKib_1.0.0_windows-store-x64.msix": ["windows", "x64", "msix"],
    "AgentKib_1.0.0_linux-amd64.deb": ["linux", "x64", "deb"],
    "AgentKib_1.0.0_linux-x86_64.rpm": ["linux", "x64", "rpm"],
    "AgentKib_1.0.0-rc.1_linux-arm64.AppImage": ["linux", "arm64", "AppImage"],
  };
  for (const [name, [platform, arch, kind]] of Object.entries(cases)) {
    assert.deepEqual(
      (({ platform, arch, kind }) => ({ platform, arch, kind }))(describeAsset(name)),
      { platform, arch, kind },
      name,
    );
  }
  assert.equal(describeAsset("AgentKib_1.0.0-rc.1_linux-arm64.AppImage").version, "1.0.0-rc.1");
  assert.equal(describeAsset("AgentKib_1.0.0_windows-ia32.exe"), undefined);
  assert.equal(describeAsset("AgentKib_1.0.0_macos-arm64.dmg.blockmap"), undefined);
});

test("identifies Mach-O, ELF and PE architectures from file headers", () => {
  assert.deepEqual(binaryInfo(machO(arm64)), { format: "mach-o", archs: ["arm64"] });
  assert.deepEqual(binaryInfo(fatMachO([x86_64, arm64])).archs, ["x64", "arm64"]);
  const javaClass = Buffer.alloc(4096);
  javaClass.writeUInt32BE(0xcafebabe, 0);
  javaClass.writeUInt32BE(0x00000034, 4);
  assert.equal(binaryInfo(javaClass), undefined);
  assert.deepEqual(binaryInfo(elf(62)), { format: "elf", archs: ["x64"] });
  assert.deepEqual(binaryInfo(elf(183)).archs, ["arm64"]);
  assert.deepEqual(binaryInfo(pe(0x8664)), { format: "pe", archs: ["x64"], signed: false });
  assert.equal(binaryInfo(pe(0xaa64, { signed: true })).signed, true);
  assert.deepEqual(binaryInfo(pe(0x14c, { wide: false, signed: true })), {
    format: "pe",
    archs: ["x86"],
    signed: true,
  });
  assert.equal(binaryInfo(Buffer.from("#!/bin/sh\necho AgentKib\n")), undefined);
});

test("flags binaries of another architecture or format and names allowed helpers", (t) => {
  const dir = scratch(t);
  write(path.join(dir, "AgentKib.exe"), pe(0x8664));
  write(path.join(dir, "resources", "elevate.exe"), pe(0x14c, { wide: false }));
  write(path.join(dir, "resources", "notes.txt"), "not a binary");
  const allowed = { [path.join("resources", "elevate.exe")]: "x86" };
  assert.deepEqual(checkTree(dir, "pe", "x64", allowed), {
    count: 2,
    offenders: [],
    exceptions: ["resources/elevate.exe x86"],
  });
  write(path.join(dir, "ffmpeg.dll"), pe(0xaa64));
  write(path.join(dir, "resources", "bin", "frpc"), elf(62));
  const tree = checkTree(dir, "pe", "x64", allowed);
  assert.equal(tree.count, 3);
  assert.deepEqual(tree.offenders.sort(), [
    "ffmpeg.dll: arm64",
    `${path.join("resources", "bin", "frpc")}: elf`,
  ]);
  assert.equal(checkTree(dir, "pe", "x64").offenders.length, 3);
});

test("checks each package against its SHA-256 file", async (t) => {
  const dir = scratch(t);
  withChecksum(dir, "AgentKib_1.0.0_linux-amd64.deb", "deb");
  withChecksum(dir, "AgentKib_1.0.0_linux-x86_64.rpm", "rpm");
  write(path.join(dir, "AgentKib_1.0.0_linux-x86_64.rpm"), "tampered");
  write(path.join(dir, "AgentKib_1.0.0_linux-arm64.deb"), "deb");
  withChecksum(dir, "AgentKib_1.0.0_macos-x64.zip", "zip");
  write(
    path.join(dir, "AgentKib_1.0.0_macos-x64.zip.sha256"),
    `${createHash("sha256").update("zip").digest("hex")}  AgentKib_1.0.0_macos-arm64.zip\n`,
  );
  write(path.join(dir, "AgentKib_1.0.0_windows-x64.exe.sha256"), `${"0".repeat(64)}  x\n`);
  const results = await checkChecksums(dir, readdirSync(dir).sort());
  assert.deepEqual(status(results, "AgentKib_1.0.0_linux-amd64.deb", "sha256"), ["pass"]);
  assert.deepEqual(status(results, "AgentKib_1.0.0_linux-x86_64.rpm", "sha256"), ["fail"]);
  assert.deepEqual(status(results, "AgentKib_1.0.0_linux-arm64.deb", "sha256"), ["fail"]);
  assert.deepEqual(status(results, "AgentKib_1.0.0_macos-x64.zip", "sha256"), ["fail"]);
  assert.deepEqual(status(results, "AgentKib_1.0.0_windows-x64.exe", "sha256"), ["skip"]);
});

test("checks updater metadata sizes and SHA-512 values", async (t) => {
  const dir = scratch(t);
  const exe = Buffer.from("installer");
  const sha512 = createHash("sha512").update(exe).digest("base64");
  write(path.join(dir, "AgentKib_1.0.0_windows-x64.exe"), exe);
  const metadata = (primary, size, secondary = "") => `version: 1.0.0
files:
  - url: ${primary}
    sha512: ${sha512}
    size: ${size}${secondary}
path: ${primary}
sha512: ${sha512}
releaseDate: '2026-12-04T00:00:00.000Z'
`;
  const windows = "AgentKib_1.0.0_windows-x64.exe";
  const zip = "AgentKib_1.0.0_macos-arm64.zip";
  write(path.join(dir, zip), exe);
  write(path.join(dir, "x64.yml"), metadata(windows, exe.length));
  write(
    path.join(dir, "arm64-mac.yml"),
    metadata(
      zip,
      exe.length + 1,
      "\n  - url: AgentKib_1.0.0_macos-arm64.dmg\n    sha512: x\n    size: 1",
    ),
  );
  const names = readdirSync(dir);
  const good = await checkUpdaterMetadata(dir, "x64.yml", names);
  assert.equal(good.version, "1.0.0");
  assert.deepEqual(
    good.results.map((entry) => entry.status),
    ["pass"],
  );
  const bad = await checkUpdaterMetadata(dir, "arm64-mac.yml", names);
  assert.deepEqual(
    bad.results.map((entry) => [entry.asset, entry.status]),
    [
      [zip, "fail"],
      ["AgentKib_1.0.0_macos-arm64.dmg", "skip"],
    ],
  );
  write(
    path.join(dir, "x64.yml"),
    metadata(windows, exe.length).replace(/^path: .*$/m, "path: other.exe"),
  );
  const stray = await checkUpdaterMetadata(dir, "x64.yml", names);
  assert.deepEqual(stray.results.at(-1), {
    asset: "x64.yml",
    check: "sha512",
    status: "fail",
    detail: "path other.exe does not match a listed file",
  });
});

test("refuses to replace an existing candidate checksum when writing a report", (t) => {
  const dir = scratch(t);
  const name = "AgentKib_1.0.0_windows-x64.exe";
  withChecksum(dir, name, pe(0x14c, { wide: false }));
  const checksum = path.join(dir, `${name}.sha256`);
  const before = readFileSync(checksum);
  const script = fileURLToPath(new URL("./verify-desktop-candidate.mjs", import.meta.url));
  const run = (report) =>
    spawnSync(process.execPath, [script, dir, "--report", report], { encoding: "utf8" });

  const report = path.join(dir, "candidate.json");
  const fresh = run(report);
  assert.match(fresh.stdout, /PASS\s+sha256/);
  assert.ok(JSON.parse(readFileSync(report, "utf8")).results.length);

  const existing = run(checksum);
  assert.match(existing.stdout, /PASS\s+sha256/);
  assert.deepEqual(readFileSync(checksum), before);
  assert.equal(existing.status, 1);
  assert.match(existing.stderr, /EEXIST/);
});

test("rejects valid digests when an updater channel points at another platform, architecture or primary kind", async (t) => {
  for (const [name, primary, secondary] of [
    ["x64.yml", "AgentKib_1.0.0_windows-arm64.exe"],
    ["arm64.yml", "AgentKib_1.0.0_macos-arm64.zip"],
    ["x64-mac.yml", "AgentKib_1.0.0_macos-x64.dmg"],
    ["latest-linux.yml", "AgentKib_1.0.0_linux-amd64.deb"],
    [
      "latest-linux-arm64.yml",
      "AgentKib_1.0.0_linux-arm64.AppImage",
      "AgentKib_1.0.0_linux-amd64.deb",
    ],
  ]) {
    await t.test(`${name}: ${secondary ?? primary}`, async (t) => {
      const dir = scratch(t);
      const contents = Buffer.from("candidate asset");
      const sha512 = createHash("sha512").update(contents).digest("base64");
      const names = [primary, ...(secondary ? [secondary] : [])];
      for (const asset of names) write(path.join(dir, asset), contents);
      const entries = names.map(
        (asset) => `  - url: ${asset}\n    sha512: ${sha512}\n    size: ${contents.length}`,
      );
      write(
        path.join(dir, name),
        `version: 1.0.0\nfiles:\n${entries.join("\n")}\npath: ${primary}\nsha512: ${sha512}\n`,
      );
      const metadata = await checkUpdaterMetadata(dir, name, readdirSync(dir));
      assert.equal(exitStatus(metadata.results), 1, name);
      assert.ok(
        metadata.results.some(
          (entry) => entry.check === "updater-channel" && entry.status === "fail",
        ),
        name,
      );
    });
  }
});

test("finds the embedded 7-Zip archive by its checked start header", (t) => {
  const dir = scratch(t);
  const file = path.join(dir, "installer.exe");
  const decoy = Buffer.from(sevenZipStart(0, 0));
  decoy.writeUInt32LE(0, 8);
  // Straddles the 8 MiB read window.
  const offset = (8 << 20) - 3;
  const content = Buffer.alloc(offset + 32 + 100);
  pe(0x14c, { wide: false }).copy(content);
  decoy.copy(content, 1024);
  sevenZipStart(90, 10).copy(content, offset);
  writeFileSync(file, content);
  assert.deepEqual(findSevenZipArchives(file), [{ offset, length: 132 }]);
});

test("reads the RPM architecture and signature tags", (t) => {
  const dir = scratch(t);
  const file = path.join(dir, "package.rpm");
  writeFileSync(file, rpm("x86_64"));
  assert.deepEqual(rpmHeader(file), { arch: "x86_64", signed: false });
  writeFileSync(file, rpm("aarch64", [268]));
  assert.deepEqual(rpmHeader(file), { arch: "aarch64", signed: true });
  writeFileSync(file, Buffer.alloc(200));
  assert.equal(rpmHeader(file), undefined);
});

test("locates the AppImage SquashFS after the runtime section table", () => {
  const head = elf(183, { sectionTable: 0x30000, entrySize: 64, entries: 30 });
  assert.deepEqual(appImageRuntime(head), { arch: "arm64", squashfsOffset: 0x30000 + 64 * 30 });
  assert.equal(appImageRuntime(pe(0x8664)), undefined);
});

const codesignDisplay = `Executable=/Volumes/AgentKib/AgentKib.app/Contents/MacOS/AgentKib
Identifier=ai.agentkib
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20500 size=631 flags=0x10000(runtime) hashes=9+7 location=embedded
Authority=Developer ID Application: Example Maintainer (TEAM123456)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=Dec 4, 2026 at 01:55:57
Notarization Ticket=stapled
TeamIdentifier=TEAM123456
`;

test("parses the signing identity from codesign output", () => {
  assert.deepEqual(parseCodesignDisplay(codesignDisplay), {
    identifier: "ai.agentkib",
    authorities: [
      "Developer ID Application: Example Maintainer (TEAM123456)",
      "Developer ID Certification Authority",
      "Apple Root CA",
    ],
    teamId: "TEAM123456",
    timestamp: "Dec 4, 2026 at 01:55:57",
    ticket: "stapled",
    runtime: true,
  });
  assert.equal(parseCodesignDisplay(codesignDisplay.replace("(runtime)", "(none)")).runtime, false);
});

function macCandidate(
  t,
  {
    assessment = "source=Notarized Developer ID",
    display = codesignDisplay,
    verify = 0,
    staple = 0,
    gatekeeper = 0,
    image = "code object is not signed at all",
    apps = ["AgentKib.app"],
    names = ["AgentKib_1.0.0_macos-arm64.dmg"],
  } = {},
) {
  const dir = scratch(t);
  const temp = scratch(t);
  for (const name of names) withChecksum(dir, name, name);
  const calls = [];
  let displays = 0;
  const run = async (command, args) => {
    calls.push([command, args[0]]);
    const reply = (status, stdout = "", stderr = "") => ({
      status,
      stdout,
      stderr,
      missing: false,
    });
    if (command === "hdiutil" && args[0] === "attach") {
      const mount = args[args.indexOf("-mountpoint") + 1];
      for (const app of apps) {
        write(path.join(mount, app, "Contents", "MacOS", "AgentKib"), machO(arm64));
        write(path.join(mount, app, "Contents", "Frameworks", "Helper"), fatMachO([x86_64, arm64]));
      }
      return reply(0);
    }
    if (command === "codesign" && args.includes("--display")) {
      displays += 1;
      return reply(0, "", typeof display === "function" ? display(displays) : display);
    }
    if (command === "codesign" && args.at(-1).endsWith(".dmg")) {
      return reply(1, "", `${args.at(-1)}: ${image}`);
    }
    if (command === "codesign")
      return reply(verify, "", verify ? "a sealed resource is missing or invalid" : "");
    if (command === "xcrun")
      return reply(staple, "", staple ? "The validate action failed! Error 65." : "");
    if (command === "spctl") {
      const verdict = gatekeeper ? "rejected" : "accepted";
      return reply(gatekeeper, "", `${args.at(-1)}: ${verdict}\n${assessment}\n`);
    }
    return reply(0);
  };
  return { dir, temp, run, calls };
}

test("verifies a signed, notarized macOS disk image", async (t) => {
  const { dir, temp, run, calls } = macCandidate(t);
  const context = createContext({ dir, temp, run, host: "darwin", appId: "ai.agentkib" });
  const results = await verifyCandidate(context);
  await releaseContext(context);
  const name = "AgentKib_1.0.0_macos-arm64.dmg";
  for (const check of ["sha256", "arch", "signature", "notarization"]) {
    assert.deepEqual(status(results, name, check), ["pass"], check);
  }
  assert.deepEqual(status(results, `${name} (disk image)`, "signature"), ["info"]);
  assert.equal(exitStatus(results), 0);
  assert.deepEqual(
    calls.map(([command, first]) => `${command} ${first}`),
    [
      "codesign --verify",
      "hdiutil attach",
      "codesign --verify",
      "codesign --display",
      "xcrun stapler",
      "spctl --assess",
    ],
  );
  assert.deepEqual(readdirSync(temp), []);
});

test("fails the candidate when an x64 macOS channel references the arm64 disk image", async (t) => {
  const candidate = macCandidate(t);
  const asset = "AgentKib_1.0.0_macos-arm64.dmg";
  const sha512 = createHash("sha512").update(asset).digest("base64");
  const metadata = "x64-mac.yml";
  write(
    path.join(candidate.dir, metadata),
    `version: 1.0.0\nfiles:\n  - url: ${asset}\n    sha512: ${sha512}\n    size: ${Buffer.byteLength(asset)}\npath: ${asset}\nsha512: ${sha512}\n`,
  );
  const context = createContext({ ...candidate, host: "darwin", appId: "ai.agentkib" });
  const results = await verifyCandidate(context);
  await releaseContext(context);
  assert.deepEqual(status(results, asset, "sha256"), ["pass"]);
  assert.deepEqual(status(results, asset, "arch"), ["pass"]);
  assert.deepEqual(status(results, metadata, "updater-channel"), ["fail"]);
  assert.equal(exitStatus(results), 1);
});

test("rejects a macOS app without notarization or with another team", async (t) => {
  const name = "AgentKib_1.0.0_macos-arm64.dmg";
  const unnotarized = macCandidate(t, { assessment: "source=Developer ID" });
  const first = createContext({ ...unnotarized, host: "darwin", appId: "ai.agentkib" });
  const results = await verifyCandidate(first);
  await releaseContext(first);
  assert.deepEqual(status(results, name, "notarization"), ["fail"]);
  assert.match(
    results.find((entry) => entry.check === "notarization").detail,
    /source: Developer ID/,
  );

  const other = macCandidate(t);
  const second = createContext({ ...other, host: "darwin", teamId: "OTHERTEAM1" });
  const team = await verifyCandidate(second);
  await releaseContext(second);
  assert.deepEqual(status(team, name, "signature"), ["fail"]);
  assert.equal(exitStatus(team), 1);
});

test("reports checks that need another host or tool as skipped", async (t) => {
  const dir = scratch(t);
  const temp = scratch(t);
  withChecksum(dir, "AgentKib_1.0.0_macos-arm64.zip", "zip");
  withChecksum(dir, "AgentKib_1.0.0_windows-x64.exe", pe(0x14c, { wide: false }));
  const run = async () => ({ status: null, stdout: "", stderr: "not found", missing: true });
  const context = createContext({ dir, temp, run, host: "linux" });
  const results = await verifyCandidate(context);
  await releaseContext(context);
  assert.deepEqual(status(results, "AgentKib_1.0.0_macos-arm64.zip", "notarization"), ["skip"]);
  assert.deepEqual(status(results, "AgentKib_1.0.0_windows-x64.exe", "signature"), ["info"]);
  assert.deepEqual(status(results, "AgentKib_1.0.0_windows-x64.exe", "arch"), ["skip"]);
  assert.equal(exitStatus(results), 2);
});

test("stops at the next step once interrupted and still removes its scratch space", async (t) => {
  const { dir, temp, run } = macCandidate(t);
  const context = createContext({ dir, temp, run, host: "darwin" });
  context.controller.abort(new Error("Interrupted by SIGINT"));
  const names = readdirSync(dir);
  const { signal } = context.controller;
  await assert.rejects(checkChecksums(dir, names, { signal }), /Interrupted by SIGINT/);
  await assert.rejects(verifyCandidate(context), /Interrupted by SIGINT/);
  await releaseContext(context);
  assert.deepEqual(readdirSync(temp), []);
});

test("fails names and versions that do not belong to one candidate", async (t) => {
  const dir = scratch(t);
  const temp = scratch(t);
  withChecksum(dir, "AgentKib_1.0.0_linux-x86_64.rpm", rpm("x86_64"));
  withChecksum(dir, "AgentKib_1.0.1_linux-arm64.rpm", rpm("aarch64"));
  withChecksum(dir, "AgentKib_1.0.0_linux-ppc64le.rpm", "rpm");
  const run = async () => ({ status: null, stdout: "", stderr: "", missing: true });
  const context = createContext({ dir, temp, run, host: "linux", version: "1.0.0" });
  const results = await verifyCandidate(context);
  await releaseContext(context);
  assert.deepEqual(status(results, "AgentKib_1.0.0_linux-ppc64le.rpm", "name"), ["fail"]);
  assert.match(results.find((entry) => entry.check === "version").detail, /AgentKib_1\.0\.1/);
  assert.deepEqual(status(results, "AgentKib_1.0.0_linux-x86_64.rpm", "arch"), ["skip"]);
  assert.equal(exitStatus(results), 1);
});

test("fails each part of a macOS signature, notarization and image layout", async (t) => {
  const name = "AgentKib_1.0.0_macos-arm64.dmg";
  const cases = {
    "not Developer ID": [
      name,
      "signature",
      { display: codesignDisplay.replace("Developer ID Application:", "Apple Development:") },
    ],
    "no Apple root": [
      name,
      "signature",
      { display: codesignDisplay.replace("Authority=Apple Root CA\n", "") },
    ],
    "no hardened runtime": [
      name,
      "signature",
      { display: codesignDisplay.replace("(runtime)", "(none)") },
    ],
    "no timestamp": [
      name,
      "signature",
      { display: codesignDisplay.replace(/^Timestamp=.*\n/m, "") },
    ],
    "other identifier": [
      name,
      "signature",
      { display: codesignDisplay.replace("Identifier=ai.agentkib", "Identifier=com.example") },
    ],
    "no team": [
      name,
      "signature",
      { display: codesignDisplay.replace("TeamIdentifier=TEAM123456", "TeamIdentifier=not set") },
    ],
    "codesign --verify fails": [name, "signature", { verify: 1 }],
    "stapler fails": [name, "notarization", { staple: 1 }],
    "ticket not stapled": [
      name,
      "notarization",
      { display: codesignDisplay.replace("Notarization Ticket=stapled\n", "") },
    ],
    "Gatekeeper rejects": [name, "notarization", { gatekeeper: 3 }],
    "broken image signature": [
      `${name} (disk image)`,
      "signature",
      { image: "invalid signature (code or signature have been modified)" },
    ],
    "two apps": [name, "arch", { apps: ["AgentKib.app", "Other.app"] }],
    "teams differ": [
      "(candidate)",
      "signature",
      {
        names: [name, "AgentKib_1.0.0_macos-x64.dmg"],
        display: (call) =>
          call === 1 ? codesignDisplay : codesignDisplay.replaceAll("TEAM123456", "OTHERTEAM1"),
      },
    ],
  };
  for (const [label, [asset, check, options]] of Object.entries(cases)) {
    const candidate = macCandidate(t, options);
    const context = createContext({
      ...candidate,
      host: "darwin",
      appId: "ai.agentkib",
      retryDelayMs: 0,
    });
    const results = await verifyCandidate(context);
    await releaseContext(context);
    assert.ok(status(results, asset, check).includes("fail"), label);
    assert.equal(exitStatus(results), 1, label);
  }
});

test("allows the x86 elevate.exe only at its NSIS path", (t) => {
  const dir = scratch(t);
  const allowed = { [path.join("resources", "elevate.exe")]: "x86" };
  write(path.join(dir, "AgentKib.exe"), pe(0xaa64));
  write(path.join(dir, "resources", "elevate.exe"), pe(0x8664));
  write(path.join(dir, "elevate.exe"), pe(0x14c, { wide: false }));
  const tree = checkTree(dir, "pe", "arm64", allowed);
  assert.deepEqual(tree.exceptions, []);
  assert.deepEqual(tree.offenders.sort(), [
    "elevate.exe: x86",
    `${path.join("resources", "elevate.exe")}: x64`,
  ]);
});

function archiveTools(contents) {
  return async (command, args) => {
    const reply = (status, stdout = "") => ({ status, stdout, stderr: "", missing: false });
    if (args[0] === "--version") return command === "bsdtar" ? reply(0, "bsdtar 3.7.4") : reply(1);
    if (args[0] === "-xf") {
      for (const [file, content] of Object.entries(contents(path.basename(args[1])) ?? {})) {
        write(path.join(args[3], file), content);
      }
      return reply(0);
    }
    return { status: null, stdout: "", stderr: "not found", missing: true };
  };
}

async function verifyWith(t, files, contents, options = {}) {
  const dir = scratch(t);
  const temp = scratch(t);
  for (const [name, content] of Object.entries(files)) withChecksum(dir, name, content);
  const context = createContext({
    dir,
    temp,
    run: archiveTools(contents),
    host: "linux",
    ...options,
  });
  const results = await verifyCandidate(context);
  await releaseContext(context);
  return results;
}

test("fails packages whose declared or embedded architecture is wrong", async (t) => {
  const elevate = { [path.join("resources", "elevate.exe")]: pe(0x14c, { wide: false }) };
  const msix = "AgentKib_1.0.0_windows-store-x64.msix";
  const manifest = (arch) =>
    `<Package><Identity Name="AgentKib" ProcessorArchitecture="${arch}" /></Package>`;
  const declaredArm = await verifyWith(t, { [msix]: "msix" }, () => ({
    "AppxManifest.xml": manifest("arm64"),
    "AgentKib.exe": pe(0x8664),
  }));
  assert.deepEqual(status(declaredArm, msix, "arch"), ["fail"], "MSIX manifest");
  const msixHelper = await verifyWith(t, { [msix]: "msix" }, () => ({
    "AppxManifest.xml": manifest("x64"),
    "AgentKib.exe": pe(0x8664),
    ...elevate,
  }));
  assert.deepEqual(status(msixHelper, msix, "arch"), ["fail"], "helper allowed only in NSIS");

  const exe = "AgentKib_1.0.0_windows-x64.exe";
  const installer = Buffer.concat([pe(0x14c, { wide: false }), sevenZipStart(0, 0)]);
  const noApp = await verifyWith(t, { [exe]: installer }, () => ({ "helper.dll": pe(0x8664) }));
  assert.deepEqual(status(noApp, exe, "arch"), ["fail"], "NSIS without AgentKib.exe");

  const rpmName = "AgentKib_1.0.0_linux-x86_64.rpm";
  const rpmResults = await verifyWith(t, { [rpmName]: rpm("aarch64") }, () => ({
    "usr/lib/agentkib/agentkib": elf(62),
  }));
  assert.deepEqual(status(rpmResults, rpmName, "arch"), ["fail"], "RPM header");

  const appImage = "AgentKib_1.0.0_linux-x86_64.AppImage";
  const runtime = Buffer.concat([elf(183, { sectionTable: 64, entries: 0 }), Buffer.from("hsqs")]);
  const appImageResults = await verifyWith(t, { [appImage]: runtime }, () => ({}));
  assert.deepEqual(status(appImageResults, appImage, "arch"), ["fail"], "AppImage runtime");

  const deb = "AgentKib_1.0.0_linux-amd64.deb";
  const debContents = (arch, binaries) => (archive) =>
    archive === deb
      ? { "debian-binary": "2.0\n", "control.tar.gz": "control", "data.tar.xz": "data" }
      : archive === "control.tar.gz"
        ? { control: `Package: agentkib\nArchitecture: ${arch}\n` }
        : binaries;
  const wrongControl = await verifyWith(
    t,
    { [deb]: "deb" },
    debContents("arm64", { "opt/AgentKib/agentkib": elf(62) }),
  );
  assert.deepEqual(status(wrongControl, deb, "arch"), ["fail"], "Deb control");
  const empty = await verifyWith(
    t,
    { [deb]: "deb" },
    debContents("amd64", { "opt/AgentKib/readme": "text" }),
  );
  assert.deepEqual(status(empty, deb, "arch"), ["fail"], "no ELF binaries");
});
