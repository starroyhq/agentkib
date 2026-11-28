import { EventEmitter } from "node:events";
import {
  RUNTIME_METHODS,
  SCOPE_CHANGED_NOTIFICATION,
  type ScopeRegistry,
} from "@agentkib/runtime-protocol";
import { describe, expect, it, vi } from "vitest";
import { attachHostScopeReplica } from "./scope-runtime";

function fixture() {
  const runtime = new EventEmitter();
  let snapshot: ScopeRegistry = {
    boot: "backend-a",
    registry: 1,
    attribution: 1,
    digest: "before",
    indexEnabled: true,
    workspaces: [{ id: "workspace", name: "Workspace", path: "/workspace" }],
  };
  const reply = vi.fn((method: string, _params: unknown) => {
    if (method === RUNTIME_METHODS.scopeRegistry) return snapshot;
    if (method === RUNTIME_METHODS.scopeVersion) {
      const { boot, registry, attribution, digest } = snapshot;
      return { boot, registry, attribution, digest };
    }
    throw new Error(`Unexpected request ${method}`);
  });
  const onChange = vi.fn();
  const scopeReplica = attachHostScopeReplica(
    runtime,
    async <T>(method: string, params: unknown) => reply(method, params) as T,
    onChange,
  );
  return {
    runtime,
    reply,
    onChange,
    scopeReplica,
    setSnapshot: (changes: Partial<ScopeRegistry>) => {
      snapshot = { ...snapshot, ...changes };
    },
  };
}

describe("desktop scope registry connection", () => {
  it("uses the legacy path until the registry handshake and discards the replica on disconnect", async () => {
    const { runtime, reply, scopeReplica, setSnapshot } = fixture();
    runtime.emit("ready", { capabilities: [] });
    expect(scopeReplica()).toBeUndefined();
    expect(reply).not.toHaveBeenCalled();

    runtime.emit("ready", { capabilities: [], boot: "backend-a" });
    const replica = scopeReplica()!;
    await expect(replica.current()).resolves.toMatchObject({ boot: "backend-a" });
    runtime.emit("exit");
    expect(scopeReplica()).toBe(replica);
    await expect(Promise.resolve().then(() => replica.current())).rejects.toThrow();
    expect(reply.mock.calls).toEqual([[RUNTIME_METHODS.scopeRegistry, {}]]);

    setSnapshot({ boot: "backend-b", workspaces: [] });
    runtime.emit("ready", { capabilities: [], boot: "backend-b" });
    await expect(replica.current()).resolves.toMatchObject({ boot: "backend-b", workspaces: [] });
    expect(reply.mock.calls).toEqual([
      [RUNTIME_METHODS.scopeRegistry, {}],
      [RUNTIME_METHODS.scopeRegistry, {}],
    ]);
  });

  it("invalidates streams on a new notice and when confirmation discovers a missed notice", async () => {
    const { runtime, onChange, reply, scopeReplica, setSnapshot } = fixture();
    runtime.emit("ready", { boot: "backend-a" });
    const replica = scopeReplica()!;
    await replica.current();
    expect(onChange).not.toHaveBeenCalled();

    setSnapshot({ registry: 2, attribution: 2, digest: "second" });
    const notice = { boot: "backend-a", registry: 2, attribution: 2 };
    runtime.emit("notification", SCOPE_CHANGED_NOTIFICATION, notice);
    runtime.emit("notification", SCOPE_CHANGED_NOTIFICATION, notice);
    runtime.emit("notification", SCOPE_CHANGED_NOTIFICATION, { ...notice, registry: -1 });
    expect(onChange.mock.calls).toEqual([[{ registry: true, attribution: true }]]);
    const second = await replica.current();

    setSnapshot({ registry: 3, attribution: 3, digest: "third", workspaces: [] });
    await expect(replica.confirm(second)).resolves.toBe(false);
    expect(onChange.mock.calls).toEqual([
      [{ registry: true, attribution: true }],
      [{ registry: true, attribution: true }],
    ]);
    expect(reply.mock.calls).toEqual([
      [RUNTIME_METHODS.scopeRegistry, {}],
      [RUNTIME_METHODS.scopeRegistry, {}],
      [RUNTIME_METHODS.scopeVersion, {}],
    ]);
  });
});
