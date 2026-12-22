import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { withPackagedSharedRuntime } from "./desktop-acceptance-launch.mjs";
import { verifyDesktopPersistenceInventory } from "./desktop-persistence-inventory.mjs";

const instanceId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const bindingDigest = /^[a-zA-Z0-9_-]{43}$/;
const slotPath = (dataDir) => path.join(dataDir, "read-delivery", "slots-v1");

async function readSlotFile(dataDir) {
  const file = slotPath(dataDir);
  const stat = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  assert(stat.isFile() && stat.nlink === 1 && stat.size <= 16_384, "Invalid slot file");
  return readFile(file, "utf8");
}

export function parseCoordinationSlots(source) {
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    assert.fail("Invalid slot file JSON");
  }
  assert(
    value &&
      Object.keys(value).length === 4 &&
      value.version === 1 &&
      typeof value.instance === "string" &&
      instanceId.test(value.instance) &&
      typeof value.ready === "boolean" &&
      Array.isArray(value.slots) &&
      value.slots.length === 64,
    "Invalid slot file layout",
  );
  const serials = new Set();
  for (const slot of value.slots) {
    if (slot === null) continue;
    assert(
      value.ready &&
        typeof slot === "object" &&
        Object.keys(slot).length === 4 &&
        Number.isSafeInteger(slot.serial) &&
        slot.serial > 0 &&
        !serials.has(slot.serial) &&
        (slot.state === "valid" || slot.state === "pending") &&
        Number.isSafeInteger(slot.until) &&
        slot.until > 0 &&
        typeof slot.binding === "string" &&
        bindingDigest.test(slot.binding),
      "Invalid slot entry",
    );
    serials.add(slot.serial);
  }
  return value;
}

async function run(previous, candidate, output) {
  const evidence = { passed: false, stages: [] };
  const instances = new Set();
  let previousUnderstandsSlots;
  let residue;
  let guard;
  try {
    await withPackagedSharedRuntime({
      executables: [previous, candidate, candidate, previous, candidate],
      crashStage: 1,
      async exercise({ stage, dataDir }) {
        const source = await readSlotFile(dataDir);
        if (stage === 0) previousUnderstandsSlots = source !== undefined;
        if ((stage === 0 || stage === 3) && !previousUnderstandsSlots) {
          assert(source === residue, "Pre-coordination backend changed the slot file");
          evidence.stages.push({ previousIgnoresCoordination: true });
          return;
        }
        assert(source !== undefined, "Shared backend did not create its slot file");
        const { instance, ready, slots } = parseCoordinationSlots(source);
        assert(ready && !instances.has(instance), "Shared backend reused a read-delivery instance");
        assert(
          slots.every((slot) => slot === null),
          "Shared backend reopened with occupied slots",
        );
        instances.add(instance);
        const current = await lstat(path.join(dataDir, "read-delivery", "guard.lock"), {
          bigint: true,
        });
        assert(current.isFile() && current.nlink === 1n && current.size === 0n);
        assert(!guard || (guard.dev === current.dev && guard.ino === current.ino), "Guard changed");
        guard = current;
        const lease = await lstat(path.join(dataDir, "read-delivery", `owner-${instance}.lease`));
        assert(lease.isFile() && lease.nlink === 1 && lease.size === 0);
        evidence.stages.push({ newInstance: true, occupiedSlots: 0 });
      },
      async afterStop({ stage, dataDir, profileDir }) {
        if ((stage === 0 || stage === 3) && !previousUnderstandsSlots) {
          assert(
            (await readSlotFile(dataDir)) === residue,
            "Pre-coordination backend changed the slot file during shutdown",
          );
        }
        if (stage === 1 || stage === 2) {
          const state = parseCoordinationSlots(await readSlotFile(dataDir));
          // Retain a synthetic record from the stopped instance. Real ticket replay is
          // covered by the production coordination tests, which own the in-memory handle.
          state.ready = true;
          state.slots[0] = {
            serial: 1,
            state: "valid",
            until: Number(process.hrtime.bigint() / 1_000_000n) + 10_000,
            binding: randomBytes(32).toString("base64url"),
          };
          residue = JSON.stringify(state);
          await writeFile(slotPath(dataDir), residue);
          evidence.stages[stage].residuePrepared = true;
        }
        evidence.stages[stage].inventory = await verifyDesktopPersistenceInventory({
          dataDir,
          profileDir,
        });
      },
    });
    evidence.passed = true;
  } finally {
    await writeFile(output, JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , previous, candidate, output] = process.argv;
  assert(
    previous && candidate && output,
    "Supply previous and candidate packages and an output file",
  );
  assert.notEqual(path.resolve(previous), path.resolve(candidate), "Supply distinct packages");
  await run(previous, candidate, output);
}
