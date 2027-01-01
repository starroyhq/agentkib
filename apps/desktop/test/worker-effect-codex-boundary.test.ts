// @vitest-environment node
import { expect, it } from "vitest";
import { readBackendTransitionFile } from "./fixtures/transition-write-port-inventory.mjs";
import {
  auditCodexWriteBoundary,
  codexBoundarySlots,
} from "./fixtures/worker-effect-codex-boundary.mjs";

it("seals both Codex transport writers and accounts for every registered source argument", () => {
  const { observed, errors } = auditCodexWriteBoundary();
  expect(errors).toEqual([]);
  expect(observed.toSorted()).toEqual(Object.keys(codexBoundarySlots).toSorted());
});

it("fails when an entire Codex transfer registration disappears", () => {
  const { "wait.deliver": _, ...slots } = codexBoundarySlots;
  expect(auditCodexWriteBoundary({ slots }).errors).toContain(
    "missing Codex registration: wait.deliver",
  );
});

it.each([
  {
    file: "agents/codex/codex-app-server.ts",
    original: "beforeWrite ? [beforeWrite, this.#assertWritable] : [this.#assertWritable]",
    replacement: "[this.#assertWritable]",
    error: "app.source",
  },
  {
    file: "agents/codex/codex-follower-connection.ts",
    original: "beforeWrite ? [beforeWrite, this.#assertWritable] : [this.#assertWritable]",
    replacement: "[this.#assertWritable]",
    error: "follower.source",
  },
  {
    file: "agents/codex/codex-follower-connection.ts",
    original: "return this.#closed === null && !this.#socket.destroyed;",
    replacement: "return this.#socket;",
    error: "raw Codex transport escaped: this.#socket",
  },
  {
    file: "agents/codex/codex-follower-connection.ts",
    original: "this.#frames.enter(ticket);",
    replacement: "this.#socket.write(frame);",
    error: "writer outside its private Codex port",
  },
  {
    file: "agents/codex/codex-follower-connection.ts",
    original: "this.#frames.enter(ticket);",
    replacement: 'this.#socket["write"]?.(frame);',
    error: "writer outside its private Codex port",
  },
  {
    file: "agents/codex/codex-follower-bridge.ts",
    original: "this.selectedState !== state || state.revision !== expectedRevision",
    replacement: "state.revision !== expectedRevision",
    error: "follower.native",
  },
  {
    file: "agents/codex/session-provider.ts",
    original: "ownerWaitDispatch: { ...dispatch, source }",
    replacement: "ownerWaitDispatch: { ...dispatch, source: undefined }",
    error: "provider.wait",
  },
  {
    file: "agents/codex/codex-host-queue.ts",
    original: "opensTurn ? observeTurnReply : undefined,\n        handoff,",
    replacement: "opensTurn ? observeTurnReply : undefined,",
    error: "host-queue.turn-source",
  },
  {
    file: "agents/codex/owner-wait.ts",
    original: "affiliation?.check,",
    replacement: "undefined,",
    error: "missing Codex predicate affiliation?.check",
  },
  {
    file: "agents/codex/owner-wait-affiliation.ts",
    original: "if (!owner.current() || !current()) refuse();",
    replacement: "if (!owner.current()) refuse();",
    error: "missing Codex predicate if (!owner.current() || !current())",
  },
])("detects missing Codex evidence or unbound transport in $file ($error)", (mutation) => {
  const source = readBackendTransitionFile(mutation.file);
  expect(source).toContain(mutation.original);
  const modified = source.replace(mutation.original, mutation.replacement);
  const result = auditCodexWriteBoundary({
    readSource: (file) => (file === mutation.file ? modified : readBackendTransitionFile(file)),
  });
  expect(result.errors).toEqual(expect.arrayContaining([expect.stringContaining(mutation.error)]));
});
