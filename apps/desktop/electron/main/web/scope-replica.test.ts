import {
  REMOTE_ERROR_CODES,
  type ScopeRegistry,
  type ScopeVersion,
} from "@agentkib/runtime-protocol";
import { describe, expect, it, vi } from "vitest";
import { HostScopeReplica } from "./scope-replica";

const initial: ScopeRegistry = {
  boot: "boot",
  registry: 1,
  attribution: 1,
  digest: "initial",
  indexEnabled: true,
  workspaces: [{ id: "workspace", name: "Workspace", path: "/workspace" }],
};

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  const registry = vi.fn<() => Promise<ScopeRegistry>>().mockResolvedValue(initial);
  const version = vi.fn<() => Promise<ScopeVersion>>().mockResolvedValue(initial);
  const onChange = vi.fn();
  const replica = new HostScopeReplica({ registry, version, onChange });
  replica.connect(initial.boot);
  return { replica, registry, version, onChange };
}

describe("host scope replica", () => {
  it("shares an empty or stale load and returns a fresh snapshot synchronously", async () => {
    const { replica, registry, version, onChange } = setup();
    const first = replica.current();
    expect(replica.current()).toBe(first);
    const snapshot = await first;
    expect(replica.current()).toBe(snapshot);
    expect(registry).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();

    const updated = { ...initial, registry: 2, digest: "changed", workspaces: [] };
    version.mockResolvedValue(updated);
    expect(replica.observe(updated)).toBe(true);
    registry.mockResolvedValue(updated);
    const refreshed = replica.current();
    expect(replica.current()).toBe(refreshed);
    expect(await refreshed).toEqual(updated);
    expect(registry).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("ignores foreign, duplicate and out-of-order notices and keeps attribution out of the cache", async () => {
    const { replica, registry, version, onChange } = setup();
    const snapshot = await replica.current();
    expect(replica.observe({ ...initial, attribution: 3 })).toBe(true);
    expect(replica.observe({ ...initial, attribution: 2 })).toBe(false);
    expect(replica.observe({ ...initial, attribution: 3 })).toBe(false);
    expect(replica.observe({ ...initial, boot: "old", registry: 50 })).toBe(false);
    expect(replica.current()).toBe(snapshot);
    expect(registry).toHaveBeenCalledTimes(1);
    expect(version).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("rejects an older in-flight registry reply and a timed-out stale read", async () => {
    const { replica, registry } = setup();
    const oldRead = deferred<ScopeRegistry>();
    registry.mockReturnValueOnce(oldRead.promise);
    const pending = replica.current();
    const current = { ...initial, registry: 2, digest: "changed", workspaces: [] };
    replica.observe(current);
    oldRead.resolve(initial);
    await expect(pending).rejects.toThrow(REMOTE_ERROR_CODES.runtimeUnavailable);

    registry.mockRejectedValueOnce(new Error("read timeout")).mockResolvedValueOnce(current);
    await expect(replica.current()).rejects.toThrow("read timeout");
    await expect(replica.current()).resolves.toEqual(current);
  });

  it("confirms a registered file independently of newer session attribution", async () => {
    const { replica, version } = setup();
    const snapshot = await replica.current();
    const pending = deferred<ScopeVersion>();
    version.mockReturnValueOnce(pending.promise);
    const result = replica.confirm(snapshot);
    replica.observe({ ...initial, attribution: 2 });
    pending.resolve(initial);
    await expect(result).resolves.toBe(true);
  });

  it("rejects a missed registration notice when confirming content", async () => {
    const { replica, registry, version, onChange } = setup();
    const snapshot = await replica.current();
    const removed = { ...initial, registry: 2, attribution: 2, digest: "removed", workspaces: [] };
    version.mockResolvedValue(removed);
    registry.mockResolvedValue(removed);

    await expect(replica.confirm(snapshot)).resolves.toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    await expect(replica.current()).resolves.toEqual(removed);
  });

  it("verifies both old and new workspace membership after a missed notice", async () => {
    const { replica, registry, version } = setup();
    const snapshot = await replica.current();
    const moved = {
      ...initial,
      registry: 2,
      digest: "moved",
      workspaces: [{ id: "added", name: "Added", path: "/added" }],
    };
    registry.mockResolvedValue(moved);
    version.mockResolvedValue(moved);

    expect(replica.current()).toBe(snapshot);
    await expect(replica.verifiedCurrent()).resolves.toEqual(moved);
    await expect(replica.verifiedCurrent()).resolves.toEqual(moved);
    expect(version).toHaveBeenCalledTimes(2);
    expect(registry).toHaveBeenCalledTimes(2);
  });

  it("marks a fresh replica stale when version confirmation is unavailable", async () => {
    const { replica, registry, version } = setup();
    const snapshot = await replica.current();
    version.mockRejectedValueOnce(new Error("read timeout"));
    await expect(replica.confirm(snapshot)).rejects.toThrow(REMOTE_ERROR_CODES.runtimeUnavailable);

    const updated = { ...initial, registry: 2, digest: "changed", workspaces: [] };
    version.mockResolvedValue(updated);
    registry.mockResolvedValue(updated);
    await expect(replica.current()).resolves.toEqual(updated);
    expect(registry).toHaveBeenCalledTimes(2);
  });

  it("allows the same confirmed digest and refreshes names at the newer registry version", async () => {
    const { replica, registry, version } = setup();
    const snapshot = await replica.current();
    const renamed = {
      ...initial,
      registry: 2,
      workspaces: [{ ...initial.workspaces[0]!, name: "Renamed" }],
    };
    version.mockResolvedValue(renamed);
    registry.mockResolvedValue(renamed);
    await expect(replica.confirm(snapshot)).resolves.toBe(true);
    await expect(replica.current()).resolves.toEqual(renamed);
  });

  it("does not accept a late same-version confirmation after detecting a changed digest", async () => {
    const { replica, registry, version, onChange } = setup();
    const snapshot = await replica.current();
    const oldRead = deferred<ScopeVersion>();
    version.mockReturnValueOnce(oldRead.promise);
    const earlier = replica.confirm(snapshot);
    const changed = { ...initial, digest: "changed", workspaces: [] };
    version.mockResolvedValue(changed);
    registry.mockResolvedValue(changed);
    await expect(replica.confirm(snapshot)).resolves.toBe(false);
    oldRead.resolve(initial);
    await expect(earlier).resolves.toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    await expect(replica.current()).resolves.toEqual(changed);
  });

  it("clears pending reads and leases on disconnect and requires the live boot at confirmation", async () => {
    const { replica, registry, version, onChange } = setup();
    const snapshot = await replica.current();
    const oldVersion = deferred<ScopeVersion>();
    version.mockReturnValueOnce(oldVersion.promise);
    const pendingConfirmation = replica.confirm(snapshot);
    const oldRead = deferred<ScopeRegistry>();
    replica.observe({ ...initial, registry: 2 });
    registry.mockReturnValueOnce(oldRead.promise);
    const pendingRead = replica.current();
    replica.disconnect();
    expect(() => replica.current()).toThrow(REMOTE_ERROR_CODES.runtimeUnavailable);
    replica.connect(initial.boot);
    oldVersion.resolve(initial);
    oldRead.resolve(initial);
    await expect(pendingRead).rejects.toThrow(REMOTE_ERROR_CODES.runtimeUnavailable);
    await expect(pendingConfirmation).resolves.toBe(false);
    await expect(replica.confirm(snapshot)).resolves.toBe(false);

    const fresh = await replica.current();
    version.mockResolvedValueOnce({ ...initial, boot: "new boot" });
    await expect(replica.confirm(fresh)).resolves.toBe(false);
    expect(() => replica.current()).toThrow(REMOTE_ERROR_CODES.runtimeUnavailable);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("treats a registration notice without a current digest as a scope change", async () => {
    const { replica, version, onChange } = setup();
    await replica.current();
    const compared = Promise.withResolvers<void>();
    onChange.mockImplementation(compared.resolve);
    version.mockRejectedValueOnce(new Error("unavailable during registration"));
    expect(replica.observe({ ...initial, registry: 2 })).toBe(true);
    expect(replica.observe({ ...initial, registry: 2 })).toBe(false);

    await compared.promise;
    expect(version).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("checks a newer notice once when the in-flight version reply is out of date", async () => {
    const { replica, version, onChange } = setup();
    await replica.current();
    const earlier = deferred<ScopeVersion>();
    const later = Promise.withResolvers<void>();
    version.mockReturnValueOnce(earlier.promise).mockImplementationOnce(async () => {
      later.resolve();
      return { ...initial, registry: 3 };
    });
    replica.observe({ ...initial, registry: 2 });
    replica.observe({ ...initial, registry: 3 });
    expect(version).toHaveBeenCalledTimes(1);
    earlier.resolve({ ...initial, registry: 2 });
    await later.promise;
    await Promise.resolve();
    expect(version).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
  });
});
