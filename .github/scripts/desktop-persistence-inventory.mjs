import assert from "node:assert/strict";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

const registry = new URL("../../docs/development/persistence-registry.md", import.meta.url);
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const placeholders = {
  uuid,
  dev: "[0-9]+",
  ino: "[0-9]+",
  "lock-hash": "[a-f0-9]{64}",
  "archive-hash": "[a-f0-9]{32}",
  "session-id": `(?:[a-f0-9]{64}|${uuid})`,
  "attachment-id": uuid,
  "relay-key": "[a-f0-9]{24}",
  "trace-segment": "(?:\\.[1-3])?",
  "sqlite-sidecar": "(?:-(?:shm|wal|journal))?",
};

const chromiumCaches = new Set([
  "Cache",
  "Code Cache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUCache",
  "GPUPersistentCache",
  "GraphiteDawnCache",
  "Shared Dictionary",
  "blob_storage",
]);
const chromiumFiles = new Set([
  "DIPS",
  "DIPS-shm",
  "DIPS-wal",
  "DIPS-journal",
  "DevToolsActivePort",
  "Network Persistent State",
  "SingletonCookie",
  "SingletonLock",
  "SingletonSocket",
  "Trust Tokens",
  "Trust Tokens-journal",
  "declarative_performance_observer.db",
  "declarative_performance_observer.db-journal",
]);

// Chromium's macOS atomic replacement writes a sibling via mkstemp. It can remain after exit.
const chromiumAtomicTemporary =
  /^\.ai\.agentkib\.(?:Network Persistent State|Local State)\.[a-zA-Z0-9]{6}$/u;

function matchPath(pattern) {
  const directory = pattern.endsWith("/**");
  const value = directory ? pattern.slice(0, -3) : pattern;
  assert(!value.split("/").some((part) => !part || part === "." || part === ".."));
  assert(!value.includes("*"), "Use an explicit persistence file pattern");
  const expression = value
    .split(/(\{[a-z-]+\})/)
    .map((part) => {
      if (part.startsWith("{")) {
        const replacement = placeholders[part.slice(1, -1)];
        assert(replacement, `Unknown persistence placeholder ${part}`);
        return replacement;
      }
      return part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    })
    .join("");
  return { directory, match: new RegExp(`^${expression}$`) };
}

async function registeredPaths() {
  const source = await readFile(registry, "utf8");
  const tables = source.match(
    /<!-- persistence-registry:begin -->([\s\S]*?)<!-- persistence-registry:end -->/g,
  );
  assert.equal(tables?.length, 1, "Missing persistence file registry");
  const rules = { runtime: [], profile: [] };
  const entries = new Set();
  for (const row of tables[0].split("\n")) {
    if (!row.startsWith("| `")) continue;
    const fields = /^\|\s*`(runtime|profile)`\s*\|\s*`([^`]+)`\s*\|/.exec(row);
    assert(fields, "Invalid persistence registry row");
    const [, scope, pattern] = fields;
    const key = `${scope}/${pattern}`;
    assert(!entries.has(key), `Duplicate persistence registry entry ${key}`);
    entries.add(key);
    rules[scope].push(matchPath(pattern));
  }
  assert(rules.runtime.length && rules.profile.length, "Empty persistence registry");
  return rules;
}

async function directoryRoot(value) {
  assert(path.isAbsolute(value), "Use an absolute, isolated persistence directory");
  assert((await lstat(value)).isDirectory(), "Persistence root must be a real directory");
  return realpath(value);
}

function within(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

async function countRegistered(root, scope, rules) {
  const result = { files: 0, opaqueDirectories: 0, engineEntries: 0 };
  const pending = [""];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
      if (scope === "profile" && directory === "") {
        if (
          entry.isDirectory()
            ? chromiumCaches.has(entry.name)
            : chromiumFiles.has(entry.name) ||
              (entry.isFile() && chromiumAtomicTemporary.test(entry.name))
        ) {
          result.engineEntries++;
          continue;
        }
      }
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      const unregistered = `Unregistered persistence entry ${scope}/${JSON.stringify(relative)}`;
      if (scope === "runtime" && directory === "read-delivery") {
        const stat = await lstat(path.join(root, relative));
        assert(stat.isFile() && stat.nlink === 1, unregistered);
      }
      if (entry.isDirectory()) {
        if (rules.some((rule) => rule.directory && rule.match.test(relative)))
          result.opaqueDirectories++;
        else pending.push(relative);
      } else {
        assert(
          entry.isFile() && rules.some((rule) => !rule.directory && rule.match.test(relative)),
          unregistered,
        );
        result.files++;
      }
    }
  }
  return result;
}

/** Checks file names and types in the isolated package fixture without accessing their contents. */
export async function verifyDesktopPersistenceInventory({ dataDir, profileDir }) {
  const [rules, runtime, profile] = await Promise.all([
    registeredPaths(),
    directoryRoot(dataDir),
    directoryRoot(profileDir),
  ]);
  assert(!within(runtime, profile) && !within(profile, runtime), "Use disjoint persistence roots");
  return {
    runtime: await countRegistered(runtime, "runtime", rules.runtime),
    profile: await countRegistered(profile, "profile", rules.profile),
  };
}
