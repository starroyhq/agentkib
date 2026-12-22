import assert from "node:assert/strict";
import test from "node:test";
import { parseCoordinationSlots } from "./desktop-persistence-read-delivery.mjs";

function fixture() {
  return {
    version: 1,
    instance: "9a38bc43-ccbf-4682-91e7-dfd5702041dc",
    ready: true,
    slots: Array(64).fill(null),
  };
}

test("reads the fixed-width slot file and reports malformed metadata without payloads", () => {
  const table = fixture();
  assert.deepEqual(parseCoordinationSlots(JSON.stringify(table)), table);
  table.slots[0] = { serial: 1, state: "valid", until: 123, binding: "a".repeat(43) };
  assert.deepEqual(parseCoordinationSlots(JSON.stringify(table)), table);

  for (const invalid of [
    { ...table, version: 2 },
    { ...table, slots: table.slots.slice(1) },
    { ...table, ready: 1 },
    { ...table, raw: "private-marker" },
  ]) {
    assert.throws(() => parseCoordinationSlots(JSON.stringify(invalid)), {
      message: "Invalid slot file layout",
    });
  }
  for (const invalid of [
    { ...table.slots[0], state: "unknown" },
    { ...table.slots[0], binding: "private-marker" },
    { ...table.slots[0], raw: "private-marker" },
  ]) {
    table.slots[0] = invalid;
    assert.throws(() => parseCoordinationSlots(JSON.stringify(table)), {
      message: "Invalid slot entry",
    });
  }
  assert.throws(() => parseCoordinationSlots("invalid private-marker"), {
    message: "Invalid slot file JSON",
  });
});
