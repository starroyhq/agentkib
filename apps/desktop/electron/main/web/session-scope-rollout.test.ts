// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scopedSessionReadsEnabled } from "./session-scope-rollout";

describe("host session scope rollout settings", () => {
  let dataDir: string;
  let config: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "agentkib-scope-rollout-"));
    config = join(dataDir, "session-scope-rollout.json");
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it("uses legacy by default and reads edits and rollback without restarting", async () => {
    expect(await scopedSessionReadsEnabled(dataDir)).toBe(false);
    const pending = join(dataDir, "next.json");
    await writeFile(pending, '{"reads":"scoped"}');
    await rename(pending, config);
    expect(await scopedSessionReadsEnabled(dataDir)).toBe(true);
    await writeFile(pending, '{"reads":"legacy"}');
    await rename(pending, config);
    expect(await scopedSessionReadsEnabled(dataDir)).toBe(false);
  });

  it.each([
    "{",
    "null",
    "true",
    '{"reads":true}',
    '{"reads":"unknown"}',
    `${'{"reads":"scoped"}'}${" ".repeat(1024)}`,
  ])("uses legacy when the file content is invalid", async (contents) => {
    await writeFile(config, contents);
    expect(await scopedSessionReadsEnabled(dataDir)).toBe(false);
  });

  it("ignores a directory named like the settings file", async () => {
    await mkdir(config);
    expect(await scopedSessionReadsEnabled(dataDir)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("ignores symlinks and named pipes", async () => {
    const target = join(dataDir, "target.json");
    await writeFile(target, '{"reads":"scoped"}');
    await symlink(target, config);
    expect(await scopedSessionReadsEnabled(dataDir)).toBe(false);
    await rm(config);
    execFileSync("mkfifo", [config], { timeout: 2_000 });
    expect(await scopedSessionReadsEnabled(dataDir)).toBe(false);
  });
});
