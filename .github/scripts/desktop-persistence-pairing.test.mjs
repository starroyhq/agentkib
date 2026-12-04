import assert from "node:assert/strict";
import test from "node:test";
import { readPairedPersistenceCatalog } from "./desktop-persistence-pairing.mjs";

const rejection = (status, code) => Object.assign(new Error(code), { status, code });

test("re-reads the paired catalog after an invalidated snapshot", async () => {
  let reads = 0;
  const expected = { workspaces: [{ id: "fixture" }] };
  const result = await readPairedPersistenceCatalog(async () => {
    if (++reads === 1) throw rejection(409, "catalog_stale");
    return expected;
  }, new AbortController().signal);
  assert.equal(result, expected);
  assert.equal(reads, 2);
});

test("allows at most three stale catalog reads", async () => {
  let reads = 0;
  const error = rejection(409, "catalog_stale");
  await assert.rejects(
    readPairedPersistenceCatalog(async () => {
      reads++;
      throw error;
    }, new AbortController().signal),
    (caught) => caught === error,
  );
  assert.equal(reads, 3);
});

test("does not retry other conflicts or permission failures", async () => {
  for (const error of [rejection(409, "access_changed"), rejection(403, "access_ended")]) {
    let reads = 0;
    await assert.rejects(
      readPairedPersistenceCatalog(async () => {
        reads++;
        throw error;
      }, new AbortController().signal),
      (caught) => caught === error,
    );
    assert.equal(reads, 1);
  }
});
