import {
  acceptSessionDegradationScope,
  trackSessionInput,
} from "../../../../../packages/session-ui/src/conversation/sessions/session-control-notice";
import { claimSourceSessionInput } from "../../../../../packages/session-ui/src/session-continuation-drafts";
import {
  claimSessionContinuation,
  openSessionContinuation,
  readSessionContinuation,
  sessionContinuationToken,
  sessionDegradationMemory,
} from "@agentkib/session-ui";
import {
  ApiError,
  WebClient,
  type Access,
  type ConversationSessionSummary,
} from "@agentkib/web-client";
import { expect, it, vi } from "vitest";

const source = {
  id: "source",
  workspace_id: "workspace",
  agent: "antigravity",
} as ConversationSessionSummary;
const access: Access = {
  status: "approved",
  protocolVersion: 2,
  experimentalEnabled: true,
  csrfToken: "fixture",
  bootId: "host",
  device: { id: "browser", name: "Browser", accessMode: "full", send: true, approve: false },
};
const draft = { text: "  shared payload  ", files: [], references: [] };
const target = { workspaceId: "workspace", agent: "antigravity" } as const;
const refused = () => new ApiError(409, "control_preflight_rejected", "not-dispatched");

function setup() {
  const client = new WebClient(vi.fn());
  acceptSessionDegradationScope(client, access);
  const catalog = { current: [source] };
  const grant = { current: access };
  const store = openSessionContinuation(client, source, access, draft)!;
  const send = (requestId: string, transport: () => Promise<object>) =>
    trackSessionInput(
      client,
      {
        current: source,
        access,
        requestId,
        action: "send",
        observed: { revision: 1, runtimeBootId: "runtime" },
        draft,
      },
      grant,
      catalog,
      () => "control_preflight_rejected",
      transport,
    );
  const submitFromContinuation = () => {
    const claim = claimSessionContinuation(store, store.read(), target);
    if (claim?.start("continued", grant.current)) return claim;
    claim?.cancelUnsent();
  };
  return { client, store, send, submitFromContinuation, grant, catalog };
}

const orders = ["SsTt", "STst", "STts", "TtSs", "TSst", "TSts"] as const;
const outcomes = ["not-dispatched", "unknown", "accepted", "queued"] as const;
const matrix = [false, true].flatMap((independent) =>
  orders.flatMap((order) =>
    outcomes.flatMap((s) => outcomes.map((t) => ({ independent, order, s, t }))),
  ),
);

it.each(matrix)(
  "settles source=$s continuation=$t in $order (independent: $independent)",
  async ({ independent, order, s, t }) => {
    const { store, send, submitFromContinuation } = setup();
    if (independent) {
      store.update(() => ({ text: "" }));
      store.update(() => ({ text: draft.text }));
    }
    let resolve!: (value: object) => void;
    let reject!: (reason: unknown) => void;
    const response = new Promise<object>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const transport = vi.fn(() => response);
    let sourceResult: Promise<unknown> | undefined;
    let continued: ReturnType<typeof submitFromContinuation>;
    for (const step of order) {
      if (step === "S") sourceResult = send("source-request", transport).catch(() => undefined);
      if (step === "T") continued = submitFromContinuation();
      if (step === "s" && transport.mock.calls.length) {
        if (s === "not-dispatched") reject(refused());
        else if (s === "unknown") reject(new Error("disconnected"));
        else
          resolve({
            accepted: true,
            requestId: "source-request",
            sessionId: source.id,
            ...(s === "queued" && { queuedSubmission: { id: "queued-source" } }),
          });
        await sourceResult;
      }
      if (step === "t") continued?.settle("continued", t === "queued" ? "accepted" : t);
    }
    await sourceResult;
    const sourceFirst = order[0] === "S";
    const secondMayStart =
      independent ||
      (sourceFirst
        ? order === "SsTt" && s === "not-dispatched"
        : order === "TtSs" && t === "not-dispatched");
    expect(transport.mock.calls).toHaveLength(sourceFirst || secondMayStart ? 1 : 0);
    expect(!!continued).toBe(!sourceFirst || secondMayStart);
  },
);

it("keeps the original number uncertain after an unrelated refusal, then releases it on matching evidence", async () => {
  const { client, send, submitFromContinuation } = setup();
  const wrongNumber = refused();
  wrongNumber.controlBinding = { requestId: "different-request" };
  await expect(
    send("source-request", async () => {
      throw wrongNumber;
    }),
  ).rejects.toMatchObject({ controlOutcome: "unknown" });
  expect(submitFromContinuation()).toBeUndefined();
  const memory = sessionDegradationMemory(client);
  memory.settleInput(
    client,
    source,
    access,
    "source-request",
    { kind: "refused" },
    { runtime: "wrong" },
  );
  memory.settleInput(client, source, access, "other-request", { kind: "refused" });
  expect(submitFromContinuation()).toBeUndefined();
  memory.settleInput(
    client,
    source,
    access,
    "source-request",
    { kind: "refused" },
    { action: "send" },
  );
  expect(submitFromContinuation()).toBeDefined();
});

it("holds both entry points between an explicitly refused request and its same-action retry", async () => {
  const { client, submitFromContinuation } = setup();
  const attempt = claimSourceSessionInput(client, source, access, draft)!;
  const first = { current: source, access, requestId: "first", observed: { revision: 1 }, draft };
  expect(attempt.bind(first)).toBe(true);
  sessionDegradationMemory(client).settleInput(client, source, access, "first", {
    kind: "refused",
  });
  expect(submitFromContinuation()).toBeUndefined();
  expect(attempt.bind({ ...first, requestId: "retried" })).toBe(true);
  attempt.finish();
  expect(submitFromContinuation()).toBeUndefined();
  sessionDegradationMemory(client).settleInput(client, source, access, "retried", {
    kind: "refused",
  });
  expect(submitFromContinuation()).toBeDefined();
});

it("keeps an edited mirror after source acceptance and does not let reopening reuse its route token", async () => {
  const { client, store, send } = setup();
  const token = sessionContinuationToken(store);
  const extra = openSessionContinuation(client, source, access, draft)!;
  const unchanged = sessionContinuationToken(extra);
  store.update(() => ({ text: "independent" }));
  await send("accepted", async () => ({
    accepted: true,
    requestId: "accepted",
    sessionId: source.id,
  }));
  expect(readSessionContinuation(client, source, access, token)?.read().draft.text).toBe(
    "independent",
  );
  expect(readSessionContinuation(client, source, access, unchanged)).toBeUndefined();
  expect(openSessionContinuation(client, source, access, draft)?.read().draft.text).toBe("");
  expect(
    openSessionContinuation(client, source, access, { ...draft, text: "C" })?.read().draft.text,
  ).toBe("C");
});

it("refuses to dispatch a continuation whose authority or destination changed during preparation", () => {
  const { client, store } = setup();
  const claim = claimSessionContinuation(store, store.read(), target)!;
  expect(
    claimSessionContinuation(store, store.read(), { ...target, workspaceId: "other" }),
  ).toBeUndefined();
  acceptSessionDegradationScope(client, { ...access, bootId: "next-host" });
  expect(claim.start("late-create", access)).toBe(false);
  expect(store.read().draft.text).toBe("");
});
