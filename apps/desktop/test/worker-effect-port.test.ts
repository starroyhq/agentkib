import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  createEffectPort,
  EffectNotEntered,
  type EffectTicket,
} from "../../../packages/backend/src/managed/effect-port";
import {
  auditDeclaredWorkerActions,
  auditWorkerEffectPortOwners,
  effectPortOwnerFiles,
} from "./fixtures/worker-effect-port-boundary.mjs";
import { readBackendTransitionFile } from "./fixtures/transition-write-port-inventory.mjs";

describe("Worker physical write tickets", () => {
  it("copies the frame and only uses the ticket once on its issuing port", () => {
    const writer = vi.fn();
    const anotherWriter = vi.fn();
    const port = createEffectPort(Buffer.from, writer);
    const anotherPort = createEffectPort(Buffer.from, anotherWriter);
    const data = Buffer.from("first");
    const ticket = port.seal(data, [() => {}]);
    data.fill(0);

    expect(() => anotherPort.enter(ticket)).toThrow(EffectNotEntered);
    expect(() => port.enter({} as EffectTicket)).toThrow(EffectNotEntered);
    expect(anotherWriter).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
    port.enter(ticket);
    expect(writer).toHaveBeenCalledExactlyOnceWith(Buffer.from("first"));
    expect(port.entered(ticket)).toBe(true);
    expect(() => port.enter(ticket)).toThrow(EffectNotEntered);
    expect(writer).toHaveBeenCalledOnce();
  });

  it("retires a refused ticket and preserves an entered write's failure", () => {
    let current = false;
    const failure = new Error("writer refused");
    const writer = vi.fn(() => {
      throw failure;
    });
    const port = createEffectPort((body: string) => body, writer);
    const check = () => {
      if (!current) throw new Error("source changed");
    };
    const pending = port.seal("pending", [check]);

    expect(() => port.enter(pending)).toThrow("source changed");
    expect(port.entered(pending)).toBe(false);
    current = true;
    expect(() => port.enter(pending)).toThrow(EffectNotEntered);
    expect(writer).not.toHaveBeenCalled();

    const entered = port.seal("entered", [check]);
    expect(() => port.enter(entered)).toThrow(failure);
    expect(port.entered(entered)).toBe(true);
    expect(() => port.enter(entered)).toThrow(EffectNotEntered);
    expect(writer).toHaveBeenCalledOnce();
  });

  it("prevents a check from reentering the same physical write", () => {
    const writer = vi.fn();
    const port = createEffectPort((body: string) => body, writer);
    const ticket = port.seal("unwritten", [() => port.enter(ticket)]);
    expect(() => port.enter(ticket)).toThrow(EffectNotEntered);
    expect(writer).not.toHaveBeenCalled();
  });
});

describe("Worker write port ownership", () => {
  it("accounts for every constructor and requires final synchronous consumption", () => {
    expect(auditWorkerEffectPortOwners()).toEqual({ extra: [], missing: [], incomplete: [] });
    expect(effectPortOwnerFiles).toHaveLength(8);
  });

  it.each([
    ["managed/effect-port.ts", "assertEffectSources(step.checks);", "void step.checks;"],
    ["managed/effect-port.ts", 'step.state = "entered";', 'step.state = "pending";'],
    ["agents/acp/frame-write.ts", "port.enter(ticket);", "return port;"],
  ])("rejects a changed ticket boundary in %s", (file, expression, replacement) => {
    const original = readBackendTransitionFile(file);
    expect(original).toContain(expression);
    const result = auditWorkerEffectPortOwners({
      read: (at: string) =>
        at === file ? original.replace(expression, replacement) : readBackendTransitionFile(at),
    });
    expect(result.incomplete).toEqual(expect.arrayContaining([expect.stringContaining(file)]));
  });

  it("rejects a port constructed in an unregistered business module", () => {
    const file = "orchestration-service.ts";
    const result = auditWorkerEffectPortOwners({
      read: (at: string) => {
        const original = readBackendTransitionFile(at);
        return at === file
          ? original +
              '\nimport { createEffectPort as construct } from "./managed/effect-port";\nconstruct(copy, write);'
          : original;
      },
    });
    expect(result.extra).toEqual(expect.arrayContaining([expect.stringContaining(file)]));
  });
});

it("accounts for the advertised Worker actions and rejects an unassigned capability", () => {
  const source = readFileSync(
    new URL("../../../packages/runtime-protocol/src/session-providers.ts", import.meta.url),
    "utf8",
  );
  const { actual, ...drift } = auditDeclaredWorkerActions(source);
  expect(actual).toHaveLength(22);
  expect(drift).toEqual({ extra: [], missing: [] });

  const declared = 'projectAgentWorkerActions: ["send", "queue", "steer", "stop", "restart"]';
  expect(source).toContain(declared);
  const changed = source.replace(declared, declared.replace('"restart"', '"new-action"'));
  expect(auditDeclaredWorkerActions(changed)).toMatchObject({
    extra: ["codex:new-action"],
    missing: ["codex:restart"],
  });
});
