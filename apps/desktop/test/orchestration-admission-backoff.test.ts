// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AdmissionBackoff } from "../../../packages/backend/src/orchestration-admission-backoff";

describe("admission retry backoff", () => {
  it("doubles unavailable probe delay and caps it", () => {
    const backoff = new AdmissionBackoff({ baseDelayMs: 1_000, maxDelayMs: 5_000 });
    expect(backoff.observe("agy", () => false, 0)).toMatchObject({
      available: false,
      retryAt: 1_000,
    });
    expect(backoff.observe("agy", () => true, 500)).toMatchObject({ retryAt: 1_000 });
    expect(backoff.observe("agy", () => false, 1_000)).toMatchObject({ retryAt: 3_000 });
    expect(backoff.observe("agy", () => false, 3_000)).toMatchObject({ retryAt: 7_000 });
    expect(backoff.observe("agy", () => false, 7_000)).toMatchObject({ retryAt: 12_000 });
  });

  it("requires two recovery samples before reopening admission", () => {
    const backoff = new AdmissionBackoff({ baseDelayMs: 1_000 });
    backoff.observe("agy", () => false, 0);
    expect(backoff.observe("agy", () => true, 1_000)).toMatchObject({
      available: false,
      retryAt: 2_000,
    });
    expect(backoff.observe("agy", () => true, 2_000)).toMatchObject({
      available: true,
      retryAt: null,
    });
  });

  it("keeps steady-state probes bounded to one per minute", () => {
    const backoff = new AdmissionBackoff({ baseDelayMs: 1_000, maxDelayMs: 300_000 });
    let probes = 0;
    for (let now = 0; now < 60_000; now += 100) {
      backoff.observe(
        "agy",
        () => {
          probes += 1;
          return false;
        },
        now,
      );
    }
    expect(probes).toBeLessThanOrEqual(7);
  });

  it("lets an explicit state-change reset reopen the fast lane", () => {
    const backoff = new AdmissionBackoff({ baseDelayMs: 1_000, maxDelayMs: 300_000 });
    backoff.observe("agy", () => false, 0);
    expect(backoff.observe("agy", () => false, 100)).toMatchObject({ retryAt: 1_000 });
    backoff.reset("agy");
    expect(backoff.observe("agy", () => true, 100)).toMatchObject({ available: true });
  });
});
