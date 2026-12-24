import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  observeOpenCodeDatabase,
  openCodePathKey,
} from "../../../packages/backend/src/agents/opencode/physical";

describe.runIf(process.platform !== "win32")("OpenCode physical target", () => {
  let root: string;
  let parent: string;
  let database: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-physical-")));
    parent = join(root, "data");
    database = join(parent, "opencode.db");
    mkdirSync(parent);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("observes absence without initializing the database or its parent", () => {
    expect(observeOpenCodeDatabase(database)).toMatchObject({
      parent: { path: parent },
      file: null,
    });
    renameSync(parent, join(root, "unavailable"));
    expect(() => observeOpenCodeDatabase(database)).toThrow("physical-target-unverified");
    expect(() => renameSync(parent, join(root, "new"))).toThrow("ENOENT");
  });

  it.each(["/", "//", "/.", "/.."])(
    "denies the directory-shaped physical target suffix %s",
    (suffix) => {
      expect(() => observeOpenCodeDatabase(database + suffix)).toThrow(
        "physical-target-unverified",
      );
      expect(observeOpenCodeDatabase(database).file).toBeNull();
    },
  );

  it("accepts growth and regular same-parent sidecar rotation", () => {
    writeFileSync(database, "initial");
    writeFileSync(database + "-wal", "first wal");
    const before = observeOpenCodeDatabase(database);
    writeFileSync(database, "more rows");
    rmSync(database + "-wal");
    writeFileSync(database + "-wal", "second wal");
    writeFileSync(database + "-shm", "shared memory");
    expect(observeOpenCodeDatabase(database)).toEqual(before);
  });

  it("distinguishes a same-byte file replacement", () => {
    writeFileSync(database, "identical");
    const before = observeOpenCodeDatabase(database);
    renameSync(database, database + ".old");
    writeFileSync(database, "identical");
    expect(openCodePathKey(observeOpenCodeDatabase(database).file!)).not.toBe(
      openCodePathKey(before.file!),
    );
  });

  it("distinguishes a replaced parent while preserving the original file", () => {
    writeFileSync(database, "same file");
    const before = observeOpenCodeDatabase(database);
    const old = join(root, "old-parent");
    renameSync(parent, old);
    mkdirSync(parent);
    renameSync(join(old, "opencode.db"), database);
    const after = observeOpenCodeDatabase(database);
    expect(after.file).toEqual(before.file);
    expect(openCodePathKey(after.parent)).not.toBe(openCodePathKey(before.parent));
  });

  it.each(["-wal", "-shm", "-journal"])("rejects an orphan %s", (suffix) => {
    writeFileSync(database + suffix, "orphan");
    expect(() => observeOpenCodeDatabase(database)).toThrow("physical-target-unverified");
  });

  it("rejects a symlink or hardlink at the main file", () => {
    const other = join(root, "other.db");
    writeFileSync(other, "other");
    symlinkSync(other, database);
    expect(() => observeOpenCodeDatabase(database)).toThrow("physical-target-unverified");
    rmSync(database);
    linkSync(other, database);
    expect(() => observeOpenCodeDatabase(database)).toThrow("physical-target-unverified");
  });

  it("rejects an ancestor alias or a directory in place of a sidecar", () => {
    writeFileSync(database, "database");
    symlinkSync(parent, join(root, "alias"));
    expect(() => observeOpenCodeDatabase(join(root, "alias", "opencode.db"))).toThrow(
      "physical-target-unverified",
    );
    mkdirSync(database + "-wal");
    expect(() => observeOpenCodeDatabase(database)).toThrow("physical-target-unverified");
  });

  it.each(["-wal", "-shm", "-journal"])("rejects a linked %s sidecar", (suffix) => {
    writeFileSync(database, "database");
    symlinkSync(database, database + suffix);
    expect(() => observeOpenCodeDatabase(database)).toThrow("physical-target-unverified");
  });
});
