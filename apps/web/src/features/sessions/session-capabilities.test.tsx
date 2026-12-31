import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebClient, type Access, type SessionCapabilities, type Live } from "@agentkib/web-client";
import { useSessionCapabilities } from "@agentkib/session-ui";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const capabilities: SessionCapabilities = {
  sessionId: "source",
  status: "idle",
  executionMode: "codex-managed",
  features: { fork: { available: true } },
};
function fixture() {
  const client = new WebClient();
  const first = deferred<SessionCapabilities>();
  const second = deferred<SessionCapabilities>();
  const read = vi
    .spyOn(client, "sessionCapabilities")
    .mockResolvedValue(capabilities)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const view = renderHook<
    ReturnType<typeof useSessionCapabilities>,
    Pick<Live, "status" | "ownershipReason">
  >(
    ({ status, ownershipReason }) =>
      useSessionCapabilities({
        client,
        selected: "source",
        agent: "codex",
        epoch: 0,
        access: {
          status: "approved",
          csrfToken: "synthetic",
          bootId: "boot",
          protocolVersion: 2,
          experimentalEnabled: true,
          device: { id: "device", name: "Fixture", send: true, approve: true, manage: true },
        } satisfies Access,
        live: {
          sessionId: "source",
          revision: 1,
          status,
          ownershipReason,
          executionMode: "codex-managed",
          sendEnabled: true,
          approvals: [],
        } satisfies Live,
      }),
    { initialProps: { status: "idle" } },
  );
  return { ...view, first, second, read };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("capability read lifetime", () => {
  it("shares an in-flight read but starts a new read after it settles, keeping the display snapshot", async () => {
    const host = fixture();
    const pending = host.result.current.verifyCapabilities();
    expect(host.result.current.verifyCapabilities()).toBe(pending);
    expect(host.read).toHaveBeenCalledOnce();
    expect(host.result.current.capabilityView.capabilitiesLoading).toBe(true);
    await act(async () => {
      host.first.resolve(capabilities);
      await pending;
    });
    const fresh = host.result.current.verifyCapabilities();
    expect(fresh).not.toBe(pending);
    expect(host.read).toHaveBeenCalledTimes(2);
    expect(host.result.current.capabilityView).toEqual({
      capabilities,
      capabilitiesCurrent: true,
      capabilitiesLoading: false,
    });
    expect(host.result.current.verifyCapabilities()).toBe(fresh);
    await act(async () => {
      host.second.resolve(capabilities);
      await fresh;
    });
  });

  it("discards a response from an executor that no longer owns the selected session", async () => {
    const host = fixture();
    const pending = host.result.current.verifyCapabilities();
    await act(async () => {
      host.first.resolve({ ...capabilities, executionMode: "codex-follower" });
      expect(await pending).toBeUndefined();
    });
    expect(host.result.current.capabilityView).toEqual({
      capabilities: undefined,
      capabilitiesCurrent: false,
      capabilitiesLoading: false,
    });
  });

  it("ends the initial loading state when capability reading fails", async () => {
    const host = fixture();
    const pending = host.result.current.verifyCapabilities();
    expect(host.result.current.capabilityView.capabilitiesLoading).toBe(true);
    await act(async () => {
      host.first.reject(new Error("read failed"));
      await pending;
    });
    expect(host.result.current.capabilityView).toEqual({
      capabilities: undefined,
      capabilitiesCurrent: false,
      capabilitiesLoading: false,
    });
  });

  it("keeps initial loading settled while a status change retries a failed capability read", async () => {
    const host = fixture();
    const first = host.result.current.verifyCapabilities();
    await act(async () => {
      host.first.reject(new Error("read failed"));
      await first;
    });
    expect(host.result.current.capabilityView.capabilitiesLoading).toBe(false);

    host.rerender({ status: "running" });
    expect(host.read).toHaveBeenCalledTimes(2);
    expect(host.result.current.capabilityView).toEqual({
      capabilities: undefined,
      capabilitiesCurrent: false,
      capabilitiesLoading: false,
    });
    const second = host.result.current.verifyCapabilities();
    await act(async () => {
      host.second.resolve(capabilities);
      await second;
    });
    expect(host.result.current.capabilityView).toEqual({
      capabilities,
      capabilitiesCurrent: true,
      capabilitiesLoading: false,
    });
  });

  it("requires a fresh answer when the live state returns to an earlier request key", async () => {
    const host = fixture();
    const initial = host.result.current.verifyCapabilities();
    await act(async () => {
      host.first.resolve(capabilities);
      await initial;
    });
    expect(host.result.current.verifiedCapabilities).toEqual(capabilities);

    const returning = deferred<SessionCapabilities>();
    host.read.mockReturnValueOnce(returning.promise);
    host.rerender({ status: "unsupported" });
    const deniedRead = host.result.current.verifyCapabilities();
    host.rerender({ status: "idle" });
    const current = host.result.current.verifyCapabilities();
    expect(host.read).toHaveBeenCalledTimes(3);
    expect(host.result.current.capabilityView.capabilities).toEqual(capabilities);
    expect(host.result.current.verifiedCapabilities).toBeUndefined();

    await act(async () => {
      host.second.resolve({ ...capabilities, status: "unsupported", features: {} });
      expect(await deniedRead).toBeUndefined();
    });
    expect(host.result.current.verifiedCapabilities).toBeUndefined();
    await act(async () => {
      returning.resolve(capabilities);
      await current;
    });
    expect(host.result.current.verifiedCapabilities).toEqual(capabilities);
  });

  it("retires a capability read when the live ownership reason alone changes", async () => {
    const host = fixture();
    const previous = host.result.current.verifyCapabilities();
    host.rerender({ status: "idle", ownershipReason: "codex-owner-busy" });
    expect(host.read).toHaveBeenCalledTimes(2);
    const current = host.result.current.verifyCapabilities();
    await act(async () => {
      host.first.resolve(capabilities);
      expect(await previous).toBeUndefined();
      expect(host.result.current.verifiedCapabilities).toBeUndefined();
    });
    await act(async () => {
      host.second.resolve({ ...capabilities, reason: "codex-owner-busy" });
      await current;
    });
    expect(host.result.current.verifiedCapabilities?.reason).toBe("codex-owner-busy");
  });

  it("does not let a late aborted read clear a newer read with the same key", async () => {
    const host = fixture();
    const obsolete = host.result.current.verifyCapabilities();
    act(() => host.result.current.clearCapabilities());
    const current = host.result.current.verifyCapabilities();
    expect(current).not.toBe(obsolete);
    expect(host.read).toHaveBeenCalledTimes(2);
    await act(async () => {
      host.first.resolve(capabilities);
      await obsolete;
    });
    expect(host.result.current.verifyCapabilities()).toBe(current);
    expect(host.read).toHaveBeenCalledTimes(2);
    await act(async () => {
      host.second.resolve(capabilities);
      await current;
    });
    expect(host.result.current.capabilityView.capabilities).toEqual(capabilities);
  });
});
