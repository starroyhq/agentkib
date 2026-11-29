import { EventEmitter } from "node:events";
import {
  CATALOG_SCOPE_PROOF_CAPABILITY,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  SCOPE_CHANGED_NOTIFICATION,
  type ScopeRegistry,
} from "@agentkib/runtime-protocol";
import { describe, expect, it, vi } from "vitest";
import { attachHostScopeReplica, catalogScopeReader } from "./scope-runtime";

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
  it("confirms remote catalog proofs from the shared replica and its latest attribution", async () => {
    const { runtime, reply, scopeReplica, setSnapshot } = fixture();
    const handshake = { boot: "backend-a", capabilities: [CATALOG_SCOPE_PROOF_CAPABILITY] };
    expect(catalogScopeReader(handshake, scopeReplica())).toBeUndefined();
    runtime.emit("ready", handshake);
    const replica = scopeReplica()!;
    const previous = await replica.current();
    expect(catalogScopeReader({ capabilities: [] }, replica)).toBeUndefined();
    const readCatalogScope = catalogScopeReader(handshake, replica)!;
    await expect(readCatalogScope()).resolves.toEqual(previous);

    // A missed attribution notice must not require reloading the registered workspaces.
    setSnapshot({ attribution: 2 });
    await expect(readCatalogScope()).resolves.toEqual({ ...previous, attribution: 2 });
    expect(replica.current()).toBe(previous);
    expect(reply.mock.calls).toEqual([
      [RUNTIME_METHODS.scopeRegistry, {}],
      [RUNTIME_METHODS.scopeVersion, {}],
      [RUNTIME_METHODS.scopeVersion, {}],
    ]);

    runtime.emit("exit");
    await expect(readCatalogScope()).rejects.toThrow(REMOTE_ERROR_CODES.runtimeUnavailable);
  });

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
    expect(onChange).not.toHaveBeenCalled();
    const second = await replica.current();
    expect(onChange).toHaveBeenCalledTimes(1);

    setSnapshot({ registry: 3, attribution: 3, digest: "third", workspaces: [] });
    await expect(replica.confirm(second)).resolves.toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(reply.mock.calls).toEqual([
      [RUNTIME_METHODS.scopeRegistry, {}],
      [RUNTIME_METHODS.scopeVersion, {}],
      [RUNTIME_METHODS.scopeRegistry, {}],
      [RUNTIME_METHODS.scopeVersion, {}],
    ]);
  });
});
