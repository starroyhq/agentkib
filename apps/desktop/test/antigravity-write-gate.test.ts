// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { issueAntigravityWritePermit } from "../../../packages/backend/src/agents/antigravity/write-gate";

describe("Antigravity write permits", () => {
  it("consumes a frame permit before the first write", () => {
    const verify = vi.fn();
    const permit = issueAntigravityWritePermit(verify);

    permit.consume();

    expect(verify).toHaveBeenCalledOnce();
    expect(() => permit.consume()).toThrow("stale-or-disabled-control");
    expect(verify).toHaveBeenCalledOnce();
  });

  it("does not make a failed verification reusable", () => {
    const verify = vi.fn(() => {
      throw new Error("lease-retired");
    });
    const permit = issueAntigravityWritePermit(verify);

    expect(() => permit.consume()).toThrow("lease-retired");
    expect(() => permit.consume()).toThrow("stale-or-disabled-control");
    expect(verify).toHaveBeenCalledOnce();
  });

  it("rejects an expired frame before verification", () => {
    const verify = vi.fn();
    const permit = issueAntigravityWritePermit(verify, 0);

    expect(() => permit.consume()).toThrow("operation-busy");
    expect(verify).not.toHaveBeenCalled();
  });

  it("uses an independent permit for each frame", () => {
    const verify = vi.fn();
    const first = issueAntigravityWritePermit(verify);
    const second = issueAntigravityWritePermit(verify);

    first.consume();
    second.consume();

    expect(verify).toHaveBeenCalledTimes(2);
  });
});
