import { describe, expect, it } from "vitest";
import { macSleepTime } from "./test.mjs";

describe("macOS sleep during the Web test run", () => {
  const startedAt = Date.parse("2026-11-30T01:14:15Z");
  const finishedAt = Date.parse("2026-11-30T02:07:04Z");

  it("matches a sleep entry inside the run using the log's timezone", () => {
    const event =
      "2026-11-30 09:15:00 +0800 Sleep  \tEntering Sleep state due to 'Software Sleep pid=42'";
    expect(macSleepTime(event, startedAt, finishedAt)).toBe(Date.parse("2026-11-30T01:15:00Z"));
  });

  it.each([
    "2026-11-30 09:14:14 +0800 Sleep  Entering Sleep state due to 'Idle Sleep'",
    "2026-11-30 10:07:05 +0800 Sleep  Entering Sleep state due to 'Idle Sleep'",
    "2026-11-30 09:32:02 +0800 Wake Requests  Scheduled sleep event",
    "2026-11-30 10:05:07 +0800 Wake  Wake from Deep Idle",
  ])("ignores a log line outside the run or without a sleep transition", (event) => {
    expect(macSleepTime(event, startedAt, finishedAt)).toBeUndefined();
  });
});
