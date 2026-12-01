import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeTakeoverRevision,
  claudeTakeoverPending,
} from "../../../packages/backend/src/agents/claude/claude-takeover-revision";

const before = {
  sessionId: "worker",
  revision: 0,
  status: "idle",
  turnId: null,
  sendEnabled: true,
  ownershipReason: null,
};
const owned = { ...before, revision: 26, execution: { owner: "agentkib" } };
const send = { operation: "send", deviceId: "paired-device", expectedRevision: 0 };
afterEach(() => vi.useRealTimers());

describe("Claude takeover first input", () => {
  it("holds the provisional snapshot and stops holding once the new owner is visible", async () => {
    const grant = new ClaudeTakeoverRevision();
    await grant.track(before.sessionId, async () => {
      expect(grant.pending(before.sessionId, before)).toBe(true);
      expect(claudeTakeoverPending(before)).toMatchObject({
        status: "starting",
        sendEnabled: false,
      });
      expect(grant.pending(before.sessionId, owned)).toBe(false);
    });
    expect(grant.pending(before.sessionId, before)).toBe(false);
  });

  it("does not carry an earlier known permission mode into a wider one", () => {
    const grant = new ClaudeTakeoverRevision();
    grant.remember({ ...before, permission: { mode: "plan" } }, owned, send.deviceId, "auto");
    expect(grant.consume(owned, send)).toBe(false);
    grant.remember({ ...before, permission: { mode: "plan" } }, owned, send.deviceId, "plan");
    expect(grant.consume(owned, send)).toBe(true);
  });

  it("binds the previous revision to this owner, device, session and unchanged idle revision", () => {
    const grant = new ClaudeTakeoverRevision();
    grant.remember(before, owned, send.deviceId, "plan");
    expect(grant.consume(owned, { ...send, deviceId: "other-device" })).toBe(false);
    expect(grant.consume({ ...owned, sessionId: "other-worker" }, send)).toBe(false);
    expect(grant.consume({ ...owned, revision: 27 }, send)).toBe(false);
    expect(grant.consume({ ...owned, turnId: "new-turn" }, send)).toBe(false);
    expect(grant.consume({ ...owned, execution: { owner: "terminal" } }, send)).toBe(false);
    expect(grant.consume(owned, { ...send, operation: "settings" })).toBe(false);
    expect(grant.consume(owned, send)).toBe(true);
    expect(grant.consume(owned, send)).toBe(false);
  });

  it("shares the one allowance across the two trusted local transport IDs", () => {
    const grant = new ClaudeTakeoverRevision();
    grant.remember(before, owned, "agentkib-local-owner", "plan");
    expect(grant.consume(owned, { ...send, deviceId: "desktop-local" })).toBe(true);
    expect(grant.consume(owned, { ...send, deviceId: "agentkib-local-owner" })).toBe(false);
    grant.remember(before, owned, "desktop-local", "plan");
    grant.invalidate(undefined, "agentkib-local-owner");
    expect(grant.consume(owned, { ...send, deviceId: "desktop-local" })).toBe(false);
  });

  it("expires and cannot be used after device revocation", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 1, 0, 0, 0));
    const grant = new ClaudeTakeoverRevision();
    grant.remember(before, owned, send.deviceId, "plan");
    vi.setSystemTime(Date.now() + 15_000);
    expect(grant.consume(owned, send)).toBe(false);
    grant.remember(before, owned, send.deviceId, "plan");
    grant.invalidate(undefined, send.deviceId);
    expect(grant.consume(owned, send)).toBe(false);
  });
});
