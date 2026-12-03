// @vitest-environment node
import {
  copyFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareAntigravityLaunch,
  prepareAntigravityControlLaunch,
  prepareDevinLaunch,
  spawnVerifiedAcp,
  type AcpLaunchTicket,
} from "../../../packages/backend/src/agents/acp/native-launch";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function fixture() {
  const cwd = (root = mkdtempSync(path.join(tmpdir(), "agentkib-acp-launch-")));
  const file = path.join(cwd, "native");
  writeFileSync(file, "synthetic executable identity", { mode: 0o700 });
  return { cwd, file };
}

describe("ACP launch boundary", () => {
  it("rejects a fabricated ticket", () => {
    const { cwd } = fixture();
    expect(() => spawnVerifiedAcp({} as AcpLaunchTicket, [], cwd, {})).toThrow(
      "session-unavailable",
    );
  });

  it("cannot launch after the policy changes, even if the provider becomes enabled again", () => {
    const { cwd, file } = fixture();
    let revision = 1;
    const ticket = prepareDevinLaunch(file, () => revision);
    revision = 3;
    expect(() => spawnVerifiedAcp(ticket, [], cwd, {})).toThrow("session-unavailable");
    expect(() => prepareDevinLaunch(file, () => undefined)).toThrow("session-unavailable");
  });

  it("cannot launch a replacement even when size and modification time are unchanged", () => {
    const { cwd, file } = fixture();
    const ticket = prepareDevinLaunch(file);
    const timestamp = new Date("2026-11-30T00:00:00Z");
    utimesSync(file, timestamp, timestamp);
    const { atime, mtime } = statSync(file);
    renameSync(file, path.join(cwd, "original"));
    copyFileSync(path.join(cwd, "original"), file);
    utimesSync(file, atime, mtime);
    expect(() => spawnVerifiedAcp(ticket, [], cwd, {})).toThrow("session-unavailable");
  });

  it("consumes a successful ticket only once", async () => {
    const { cwd } = fixture();
    const ticket = prepareDevinLaunch(process.execPath);
    const child = spawnVerifiedAcp(ticket, ["-e", "process.stdout.write('fixture')"], cwd, {});
    const reply = new Promise<string>((resolve, reject) => {
      let output = "";
      child.stdout.on("data", (bytes: Buffer) => {
        output += bytes.toString();
      });
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? resolve(output) : reject(new Error(String(code))),
      );
    });
    try {
      expect(() => spawnVerifiedAcp(ticket, [], cwd, {})).toThrow("session-unavailable");
      await expect(reply).resolves.toBe("fixture");
    } finally {
      child.kill();
    }
  });

  it("keeps Antigravity writes unavailable while native ownership evidence is missing", async () => {
    await expect(prepareAntigravityControlLaunch("/synthetic/agy", () => 7)).rejects.toThrow(
      "antigravity-acp-disabled",
    );
  });

  it("rejects a script instead of running it as an official Antigravity binary", async () => {
    const cwd = (root = mkdtempSync(path.join(tmpdir(), "agentkib-acp-signature-")));
    const file = path.join(cwd, "agy");
    writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await expect(prepareAntigravityLaunch(file)).rejects.toThrow(
      process.platform === "darwin" ? "antigravity-cli-unavailable" : "platform-unsupported",
    );
  });
});
