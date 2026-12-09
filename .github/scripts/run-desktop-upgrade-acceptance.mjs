import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serveCandidateUpdate, verifyCandidateRanges } from "./desktop-upgrade-candidate-feed.mjs";
import {
  prepareUpgradeData,
  seedNativeSessions,
  verifyUpgradeData,
} from "./desktop-upgrade-fixture.mjs";

const previousVersion = process.env.UPGRADE_PREVIOUS_VERSION;
const expectedLatest = process.env.UPGRADE_EXPECTED_LATEST;
const candidateDirectory = process.env.UPGRADE_CANDIDATE_DIRECTORY;
const stableVersion = /^\d+\.\d+\.\d+$/;
const repository = "starroyhq/agentkib";
const releaseApi = `https://api.github.com/repos/${repository}/releases/`;
const githubToken = process.env.GITHUB_TOKEN;
delete process.env.GITHUB_TOKEN; // Only the acceptance harness needs the download credential.
const mac = process.platform === "darwin";
const architecture = candidateDirectory ? process.arch : "x64";
const platform = mac ? "macos-arm64" : `windows-${architecture}`;
const runFile = promisify(execFile);
const require = createRequire(import.meta.url);

async function command(executable, args, timeout = 60_000) {
  return runFile(executable, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
}

async function until(description, timeout, read) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(500);
  }
  throw new Error("Timed out waiting for " + description);
}

async function request(endpoint, accept = "application/vnd.github+json", timeout = 45_000) {
  const signal = AbortSignal.timeout(timeout);
  const headers = { "User-Agent": "agentkib-desktop-upgrade-acceptance", Accept: accept };
  let response = await fetch(releaseApi + endpoint, {
    signal,
    redirect: "manual",
    headers: { ...headers, Authorization: "Bearer " + githubToken },
  });
  if (response.status === 302 && accept === "application/octet-stream") {
    const location = new URL(response.headers.get("location"));
    assert(
      location.protocol === "https:" &&
        ["release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(
          location.host,
        ) &&
        !location.username &&
        !location.password,
      "Unexpected GitHub asset redirect",
    );
    await response.body?.cancel();
    response = await fetch(location, { signal, redirect: "error", headers });
  }
  assert(response.ok, "Official release request returned HTTP " + response.status);
  return response;
}

async function release(id) {
  const response = await (await request(id)).json();
  assert(!response.draft && !response.prerelease, "Expected a published stable release");
  assert.match(response.tag_name, /^v\d+\.\d+\.\d+$/);
  return response;
}

async function download(release, name, directory) {
  const asset = (name) => {
    const match = release.assets.find((entry) => entry.name === name);
    assert(match, "Missing official release asset " + name);
    assert(
      match.browser_download_url.startsWith(
        "https://github.com/" + repository + "/releases/download/" + release.tag_name + "/",
      ),
      "Unexpected release asset origin",
    );
    return match;
  };
  const fetchAsset = ({ id }, timeout) => {
    assert(Number.isSafeInteger(id) && id > 0, "Invalid GitHub asset ID");
    return request("assets/" + id, "application/octet-stream", timeout);
  };
  const file = path.join(directory, name);
  const source = asset(name);
  const checksum = await (await fetchAsset(asset(name + ".sha256"))).text();
  const expected = checksum.trim().split(/\s+/, 1)[0];
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.equal(source.digest, "sha256:" + expected, "Release and checksum file disagree");
  const response = await fetchAsset(source, 230_000);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: "wx" }));
  assert.equal((await stat(file)).size, source.size);
  assert.equal(await sha256(file), expected, "Invalid official asset SHA-256");
  return { file, sha256: expected, bytes: source.size };
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

async function candidateAsset(name) {
  const file = path.resolve(candidateDirectory, name);
  const checksum = await readFile(file + ".sha256", "utf8");
  const [expected, recordedName] = checksum.trim().split(/\s+/);
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.equal(recordedName, name);
  assert.equal(await sha256(file), expected, "Invalid signed candidate SHA-256");
  return { file, sha256: expected, bytes: (await stat(file)).size };
}

function macExecutable(bundle) {
  return path.join(bundle, "Contents", "MacOS", "AgentKib");
}

async function macVersion(bundle) {
  const { stdout } = await command(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleShortVersionString", path.join(bundle, "Contents", "Info.plist")],
    8_000,
  );
  return stdout.trim();
}

async function verifyMac(bundle, version) {
  assert.equal(await macVersion(bundle), version);
  const { stdout: format } = await command("/usr/bin/file", [macExecutable(bundle)], 8_000);
  assert.match(format, /Mach-O.*arm64/);
  await command("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  await command("xcrun", ["stapler", "validate", bundle]);
  const { stderr: assessment } = await command("/usr/sbin/spctl", [
    "--assess",
    "--type",
    "execute",
    "-vv",
    bundle,
  ]);
  assert.match(assessment, /Notarized Developer ID/);
  const { stderr: signature } = await command("/usr/bin/codesign", ["-d", "--verbose=4", bundle]);
  assert.match(signature, /^Identifier=ai\.agentkib$/m);
  assert.match(signature, /^Authority=Developer ID Application:/m);
  const team = signature.match(/^TeamIdentifier=(\S+)$/m)?.[1];
  const cdhash = signature.match(/^CDHash=([0-9a-f]+)$/m)?.[1];
  assert(team && cdhash, "Missing macOS code-signing identity");
  return { team, cdhash, notarized: true, gatekeeper: true };
}

async function installMac(root, installer) {
  const mount = path.join(root, "mount");
  const bundle = path.join(root, "installed", "AgentKib.app");
  await mkdir(mount);
  await mkdir(path.dirname(bundle));
  await command("hdiutil", [
    "attach",
    "-readonly",
    "-nobrowse",
    "-noautoopen",
    "-mountpoint",
    mount,
    installer,
  ]);
  try {
    await command("ditto", [path.join(mount, "AgentKib.app"), bundle]);
  } finally {
    await command("hdiutil", ["detach", mount], 20_000);
  }
  return macExecutable(bundle);
}

async function macRestart(executable, bundle, version, previousPid) {
  return until("an automatically relaunched AgentKib process", 155_000, async () => {
    // The old backend can run the same executable during its shutdown grace period.
    // Wait for ShipIt to replace the bundle and look only for a desktop process.
    if ((await macVersion(bundle).catch(() => null)) !== version) return;
    const { stdout } = await command("/bin/ps", ["-axo", "pid=,comm="], 10_000);
    const processes = stdout.split("\n").map((line) => line.trim().match(/^(\d+)\s+(.+)$/));
    const candidates = processes.filter((match) => match?.[2] === executable);
    if (candidates.some((match) => Number(match[1]) === previousPid)) return;
    for (const candidate of candidates) {
      const pid = Number(candidate[1]);
      const process = await command(
        "/bin/ps",
        ["-ww", "-p", String(pid), "-o", "args="],
        5_000,
      ).catch(() => null);
      const args = process?.stdout.trim();
      if (args && !/backend\.cjs|--local-runtime|--type=/.test(args)) return pid;
    }
  });
}

function windows(action, root, ...args) {
  const script = fileURLToPath(new URL("./verify-desktop-upgrade-windows.ps1", import.meta.url));
  return command(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      script,
      "-Action",
      action,
      "-Root",
      root,
      "-Architecture",
      architecture,
      ...args,
    ],
    465_000,
  );
}

function defaultDataDirectory(home) {
  return mac
    ? path.join(home, "Library", "Application Support", "ai.agentkib")
    : path.join(process.env.LOCALAPPDATA, "ai.agentkib");
}

async function debuggingPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function livePage(child, port) {
  const { chromium } = require(process.env.UPGRADE_PLAYWRIGHT_MODULE ?? "playwright-core");
  const endpoint = "http://127.0.0.1:" + port;
  await until("the installed application's debugging endpoint", 70_000, async () => {
    assert.equal(child.exitCode, null, "AgentKib exited before its first window");
    try {
      return (await fetch(endpoint + "/json/version", { signal: AbortSignal.timeout(1_500) })).ok;
    } catch {
      return false;
    }
  });
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
  return until("the packaged application window", 20_000, () =>
    browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((page) => page.url().startsWith("app://bundle/index.html")),
  );
}

function safeLog(value) {
  return String(value)
    .replace(/https?:\/\/[^\s]+/g, (url) => url.split(/[?#]/)[0])
    .replace(/\/[a-f0-9]{48,}\b|\/devtools\/browser\/[a-f0-9-]{36}/gi, "/[redacted]")
    .replace(/(authorization|cookie|secret|token|credential)\b.*$/gi, "$1 [redacted]");
}

function capture(stream, file) {
  const lines = createInterface({ input: stream });
  let written = 0;
  lines.on("line", (line) => {
    if (written >= 250_000) return;
    const text = safeLog(line).slice(0, 3000) + "\n";
    written += text.length;
    file.write(text);
  });
}

async function saveShipItLogs(results, failed) {
  if (!mac) return;
  const cache = path.join(homedir(), "Library", "Caches", "ai.agentkib.ShipIt");
  for (const name of ["ShipIt_stdout.log", "ShipIt_stderr.log"]) {
    const contents = await readFile(path.join(cache, name), "utf8").catch(() => "");
    if (contents)
      await writeFile(
        path.join(results, name),
        contents.slice(-60_000).split("\n").map(safeLog).join("\n"),
      );
  }
  if (failed) {
    const log = await command(
      "/usr/bin/log",
      ["show", "--last", "15m", "--predicate", 'process == "ShipIt"', "--style", "compact"],
      20_000,
    ).catch(() => null);
    if (log?.stdout) {
      await writeFile(
        path.join(results, "shipit-system.log"),
        log.stdout.slice(-60_000).split("\n").map(safeLog).join("\n"),
      );
    }
  }
}

async function submitUpdate(page, expectedVersion, record) {
  const update = await page.evaluate(() => window.agentkibDesktop.updates.check());
  assert.equal(update?.current_version, previousVersion);
  assert.equal(update?.version, expectedVersion, "App did not offer the current stable release");
  assert.equal(update.install_mode, "in-app");
  assert.equal(
    update.release_url,
    "https://github.com/" + repository + "/releases/tag/v" + expectedVersion,
  );
  await record("app offered " + update.version);

  // The updater may close the renderer before IPC returns. Only a new native process
  // and the installed target and original pairing below count as successful completion.
  await page
    .evaluate((version) => {
      return window.agentkibDesktop.updates.install(version, () => {});
    }, expectedVersion)
    .catch((error) => {
      if (
        !/Target page, context or browser has been closed|Execution context was destroyed|Target closed/.test(
          String(error),
        )
      ) {
        throw error;
      }
    });
}

async function run() {
  assert(previousVersion, "UPGRADE_PREVIOUS_VERSION is required");
  assert.match(
    previousVersion,
    stableVersion,
    "UPGRADE_PREVIOUS_VERSION must be a stable version without the v prefix",
  );
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Use the GitHub-hosted workflow");
  assert.equal(
    process.env.RUNNER_ENVIRONMENT,
    "github-hosted",
    "The updater requires an ephemeral runner",
  );
  if (candidateDirectory) {
    assert.equal(process.platform, "win32");
    assert(["x64", "arm64"].includes(architecture));
    assert(expectedLatest, "A newer candidate version is required");
  } else {
    assert(mac ? process.arch === "arm64" : process.platform === "win32" && process.arch === "x64");
  }
  const root = path.resolve(process.env.UPGRADE_ROOT);
  assert.equal(path.dirname(root), path.resolve(process.env.RUNNER_TEMP));
  const results = path.join(root, "results");
  await mkdir(results, { recursive: true });
  const report = { platform, from: previousVersion, phase: "resolve upgrade packages" };
  let child;
  let appLog;
  let feed;
  const save = () =>
    writeFile(path.join(results, "result.json"), JSON.stringify(report, null, 2) + "\n");
  const record = async (phase) => {
    report.phase = phase;
    console.log(phase);
    await save();
  };
  try {
    assert(githubToken, "A read-only GitHub token is required for the release downloads");
    if (expectedLatest) assert.match(expectedLatest, stableVersion);
    const [previous, latest] = await Promise.all([
      release("tags/v" + previousVersion),
      candidateDirectory ? undefined : release("latest"),
    ]);
    assert.equal(previous.tag_name, "v" + previousVersion);
    const targetVersion = latest ? latest.tag_name.slice(1) : expectedLatest;
    if (latest && expectedLatest) {
      assert.equal(targetVersion, expectedLatest, "Latest stable version changed");
    }
    assert(
      targetVersion.localeCompare(previousVersion, "en", { numeric: true }) > 0,
      "The update must be newer than " + previousVersion,
    );
    report.to = targetVersion;
    const oldName = `AgentKib_${previousVersion}_${platform}.${mac ? "dmg" : "exe"}`;
    const targetName = `AgentKib_${targetVersion}_${platform}.${mac ? "zip" : "exe"}`;
    await record("verify the baseline and update artifacts");
    const [oldAsset, targetAsset, oldBlockmap] = await Promise.all([
      download(previous, oldName, root),
      latest ? download(latest, targetName, root) : candidateAsset(targetName),
      candidateDirectory ? download(previous, oldName + ".blockmap", root) : undefined,
    ]);
    report.assets = {
      initial: { name: oldName, sha256: oldAsset.sha256, bytes: oldAsset.bytes },
      target: { name: targetName, sha256: targetAsset.sha256, bytes: targetAsset.bytes },
    };

    await record("install " + previousVersion);
    const executable = mac
      ? await installMac(root, oldAsset.file)
      : (
          await windows(
            "install",
            root,
            "-Installer",
            oldAsset.file,
            "-ExpectedVersion",
            previousVersion,
          )
        ).stdout.trim();
    const bundle = mac ? path.resolve(executable, "../../..") : undefined;
    if (mac) report.initialSignature = await verifyMac(bundle, previousVersion);
    if (candidateDirectory) {
      const install = JSON.parse(
        await readFile(path.join(results, "windows-install.json"), "utf8"),
      );
      assert.equal(install.installerSignature, "NotSigned", "Baseline installer must be unsigned");
      assert.equal(
        install.installedSignature,
        "NotSigned",
        "Baseline application must be unsigned",
      );
      const cache = path.join(
        process.env.LOCALAPPDATA,
        "@agentkibdesktop-updater",
        "installer.exe",
      );
      assert.equal(
        await sha256(cache),
        oldAsset.sha256,
        "NSIS did not cache the original installer",
      );
      feed = await serveCandidateUpdate({
        resources: path.join(path.dirname(executable), "resources"),
        architecture,
        previousVersion,
        version: targetVersion,
        manifest: path.resolve(candidateDirectory, "latest.yml"),
        installer: targetAsset.file,
        oldBlockmap: oldBlockmap.file,
        newBlockmap: targetAsset.file + ".blockmap",
      });
      report.updateFeed = "loopback GitHub provider";
    }

    const home = homedir();
    const dataDir = defaultDataDirectory(home);
    const fixture = await seedNativeSessions({ home, root });
    const port = await debuggingPort();
    appLog = createWriteStream(path.join(results, "app.log"));
    child = spawn(
      executable,
      ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + port],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    child.on("error", (error) => appLog.write(safeLog(error.message) + "\n"));
    capture(child.stdout, appLog);
    capture(child.stderr, appLog);
    assert(child.pid, "Failed to start the installed application");
    report.initialPid = child.pid;
    const page = await livePage(child, port);
    await record("register synthetic workspace, sessions, pairing and delegation");
    await prepareUpgradeData({ page, root, fixture, dataDir });

    await record("trigger in-app update");
    await submitUpdate(page, targetVersion, record);
    if (feed) {
      report.differential = verifyCandidateRanges(feed.requests, targetName, targetAsset.bytes);
      console.log("Installer download evidence: " + JSON.stringify(report.differential));
    }
    await record("verify native automatic relaunch");
    if (mac) {
      report.restartedPid = await macRestart(executable, bundle, targetVersion, child.pid);
      report.targetSignature = await verifyMac(bundle, targetVersion);
      assert.equal(report.targetSignature.team, report.initialSignature.team);
      const reference = path.join(root, "reference");
      await mkdir(reference);
      await command("ditto", ["-x", "-k", targetAsset.file, reference]);
      const official = await verifyMac(path.join(reference, "AgentKib.app"), targetVersion);
      assert.equal(
        report.targetSignature.cdhash,
        official.cdhash,
        "Installed application differs from the official update",
      );
    } else {
      const checked = await windows(
        "verify",
        root,
        "-ExpectedVersion",
        targetVersion,
        "-PreviousPid",
        String(child.pid),
        "-TargetInstaller",
        targetAsset.file,
      );
      report.windows = JSON.parse(checked.stdout);
      if (feed) {
        assert.equal(
          report.windows.installerSignature,
          "Valid",
          "Candidate installer must be signed",
        );
        assert.equal(
          report.windows.installedSignature,
          "Valid",
          "Updated application must be signed",
        );
      }
    }

    await record("verify the original pairing, sessions, workspace and delegation");
    report.startupAccess = { failures: 0 };
    report.data = await verifyUpgradeData({ fixture, dataDir, startup: report.startupAccess });
    report.passed = true;
    await record("passed");
  } catch (error) {
    report.passed = false;
    report.error = safeLog(error.stack ?? error).slice(0, 8000);
    await save();
    throw error;
  } finally {
    if (feed) {
      feed.close();
      await writeFile(
        path.join(results, "update-http-requests.json"),
        JSON.stringify(feed.requests, null, 2),
      );
    }
    await saveShipItLogs(results, report.passed !== true);
    if (child?.exitCode === null) child.kill();
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    if (appLog) await new Promise((resolve) => appLog.end(resolve));
  }
}

const hardLimit = setTimeout(() => {
  console.error("Desktop upgrade exceeded the end-to-end time limit");
  process.exit(124);
}, 16 * 60_000);
run().then(
  () => {
    clearTimeout(hardLimit);
    process.exit(0);
  },
  (error) => {
    console.error(safeLog(error.stack ?? error));
    clearTimeout(hardLimit);
    process.exit(1);
  },
);
