import { describe, expect, it } from "vitest";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { rpcFailure } from "../../../packages/backend/src/rpc";
import {
  classifySessionHistoryError,
  readSessionHistory,
} from "../../../packages/backend/src/session-history-errors";
import {
  classifyHistoryReadReason,
  historyReadFailure,
  sessionEventsFailure,
} from "../electron/main/web/read-request-errors";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import { historyCall } from "../electron/main/web/session-history";

async function rpcRoundTrip(error: unknown) {
  const reply = rpcFailure("history-test", error);
  return new RuntimeRequestError(reply.error!);
}

async function captureFailure(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected history read to fail");
}

describe("session history failure classification and bounded retry", () => {
  it("transparently retries one transient read and records both attempts", async () => {
    let calls = 0;
    const attempts: Array<{ attempt: number; category: string }> = [];
    await expect(
      readSessionHistory(
        () => {
          calls += 1;
          if (calls === 1) throw new Error(REMOTE_ERROR_CODES.historyReadFailed);
          return "history";
        },
        {
          retryDelayMs: 0,
          onAttempt: ({ attempt, category }) => attempts.push({ attempt, category }),
        },
      ),
    ).resolves.toBe("history");
    expect(calls).toBe(2);
    expect(attempts).toEqual([{ attempt: 1, category: "retryable-transient" }]);
  });

  it("does not retry unknown or source-missing failures", async () => {
    let unknownCalls = 0;
    await expect(
      readSessionHistory(
        () => {
          unknownCalls += 1;
          throw new Error("new-unregistered-history-failure");
        },
        { retryDelayMs: 0 },
      ),
    ).rejects.toMatchObject({ historyReadClass: "fenced-unproven", historyReadAttempts: 1 });
    expect(unknownCalls).toBe(1);

    let missingCalls = 0;
    await expect(
      readSessionHistory(
        () => {
          missingCalls += 1;
          throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
        },
        { retryDelayMs: 0 },
      ),
    ).rejects.toMatchObject({
      historyReadClass: "source-missing-or-unreadable",
      historyReadAttempts: 1,
    });
    expect(missingCalls).toBe(1);
  });

  it("keeps the six-category table compatible with legacy HTTP reasons", () => {
    expect(
      classifySessionHistoryError(new Error(REMOTE_ERROR_CODES.historySourceChanged)),
    ).toMatchObject({
      category: "source-changed",
      retryable: false,
    });
    expect(classifyHistoryReadReason(REMOTE_ERROR_CODES.historyReadFailed)).toMatchObject({
      category: "retryable-transient",
      retry: "after-backoff",
    });
    expect(classifyHistoryReadReason("unregistered-reason")).toMatchObject({
      category: "fenced-unproven",
      retry: "manual-review",
    });
    expect(sessionEventsFailure(new Error("unregistered-reason"), false)).toMatchObject({
      category: "fenced-unproven",
      retry: "manual-review",
      reason: REMOTE_ERROR_CODES.historyReadFailed,
    });
  });

  it("preserves an unknown reason as fenced through the production RPC boundary", async () => {
    const failure = await captureFailure(() =>
      readSessionHistory(
        () => {
          throw new Error("new-unregistered-history-failure");
        },
        { retryDelayMs: 0 },
      ),
    );

    const remote = await rpcRoundTrip(failure);
    expect(sessionEventsFailure(remote, false)).toMatchObject({
      category: "fenced-unproven",
      retry: "manual-review",
    });
    expect(remote.data).toMatchObject({
      historyClass: "fenced-unproven",
      retryAction: "manual-review",
      historyReadAttempts: 1,
    });
  });

  it("preserves a source change through RPC and historyCall", async () => {
    const failure = await captureFailure(() =>
      readSessionHistory(
        () => {
          throw new Error(REMOTE_ERROR_CODES.historySourceChanged);
        },
        { retryDelayMs: 0 },
      ),
    );

    const remote = await rpcRoundTrip(failure);
    expect(sessionEventsFailure(remote, false)).toMatchObject({
      category: "source-changed",
      retry: "refresh-source",
      reason: REMOTE_ERROR_CODES.historySourceChanged,
    });
    const mapped = historyReadFailure(remote);
    expect(mapped).toMatchObject({
      category: "source-changed",
      retry: "refresh-source",
      reason: REMOTE_ERROR_CODES.historySourceChanged,
    });

    const service = {
      options: {
        historyRequest: async () => {
          throw remote;
        },
      },
    } as never;
    await expect(historyCall(service, "events", {})).rejects.toMatchObject({
      historyClass: "source-changed",
      retryAction: "refresh-source",
      reason: REMOTE_ERROR_CODES.historySourceChanged,
    });
  });
});
