import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  claimManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  queueAttemptOwned,
  queueEvidenceSnapshot,
  queueIdsAvailable,
} from "../../../packages/backend/src/sessions/queue-evidence-snapshot";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";

const sessionId = "session";
const workspaceId = "workspace";
const executionMode = "antigravity-acp-managed";
const deviceId = "device-a";
const scope = { sessionId, workspaceId, executionMode };

async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "agentkib-queue-ownership-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  return root;
}

it("withholds a withdrawn command number when only its root tail still exists", async () => {
  const root = await directory();
  const writes: unknown[] = [];
  const open = (runtimeBootId: string) =>
    new SerialSessionQueue(
      root,
      runtimeBootId,
      () => ({ agent: "antigravity", workspaceId, nativeId: "native" }),
      async (id) => ({
        sessionId: id,
        workspaceId,
        runtimeBootId,
        revision: 1,
        queuedCount: 0,
        status: "idle",
        sendEnabled: true,
      }),
      async (request, before) =>
        acceptScheduledFixture(root, request, workspaceId, executionMode, before, () => {
          writes.push(request.text);
        }),
    );
  const control = (
    queue: SerialSessionQueue,
    operation: string,
    requestId: string,
    fields: object = {},
  ) =>
    queue.control({
      operation,
      requestId,
      sessionId,
      deviceId,
      runtimeBootId: queue.bootId,
      expectedRevision: 1,
      experimentalEnabled: true,
      ...fields,
    });
  const queue = open("initial-host");
  const origin = randomUUID();
  const edit = randomUUID();
  const withdrawal = randomUUID();
  const added = await control(queue, "queue-add", origin, { text: "Original" });
  const item = added.queuedSubmission as { id: string };
  expect(added).toMatchObject({ accepted: true });
  expect(
    await control(queue, "queue-update", edit, {
      text: "Edited",
      queuedSubmissionId: item.id,
    }),
  ).toMatchObject({ accepted: true });
  expect(
    await control(queue, "queue-delete", withdrawal, { queuedSubmissionId: item.id }),
  ).toMatchObject({ accepted: true });
  const db = openManagedLedger(root)!;
  onTestFinished(() => db.close());
  const tail = db.prepare(
    "SELECT json_extract(evidence,'$.queueTailV1.requestId') AS tail FROM managed_commands WHERE request_id=?",
  );
  expect(tail.get(origin)?.tail).toBe(withdrawal);
  const remove = db.prepare("DELETE FROM managed_commands WHERE request_id=?");
  expect(remove.run(withdrawal).changes).toBe(1);

  const reopened = open("next-host");
  expect.soft(queueAttemptOwned(db, withdrawal)).toBe(true);
  expect.soft(queueIdsAvailable(db, [withdrawal])).toBe(false);
  expect.soft(await control(reopened, "queue-add", withdrawal, { text: "Alias" })).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  const findReceipt = db.prepare("SELECT 1 FROM managed_commands WHERE request_id=?");
  expect.soft(findReceipt.get(withdrawal)).toBeUndefined();
  // Reset only the attempted collision if it was accepted in the isolated red fixture.
  remove.run(withdrawal);
  expect
    .soft(() =>
      claimManagedCommand(root, withdrawal, "peer-session", "independent", deviceId, {
        operation: "settings",
      }),
    )
    .toThrow("request-id-reused-with-different-input");
  expect.soft(findReceipt.get(withdrawal)).toBeUndefined();
  expect.soft(tail.get(origin)?.tail).toBe(withdrawal);
  expect.soft(reopened.list(sessionId).data).toEqual([]);

  expect(await control(reopened, "queue-add", randomUUID(), { text: "Independent" })).toMatchObject(
    {
      accepted: true,
    },
  );
  const [state] = await reopened.scheduleList();
  const request = {
    sessionId,
    deviceId,
    runtimeBootId: reopened.bootId,
    expectedRevision: state!.revision,
    requestId: state!.next!.requestId,
    itemId: state!.next!.itemId,
  };
  const permit = await reopened.schedule({ ...request, operation: "schedule-prepare" });
  expect(
    await reopened.schedule({
      ...request,
      permitId: permit.permitId,
      operation: "schedule-dispatch",
    }),
  ).toMatchObject({ accepted: true });
  expect(writes).toEqual(["Independent"]);
});

it.each([
  ["private tail", (id: string) => ({ queueTailV1: { requestId: id } })],
  ["private item", (id: string) => ({ queueProofV1: { itemId: id } })],
  ["private predecessor", (id: string) => ({ queueProofV1: { previousRequestId: id } })],
  ["private edition", (id: string) => ({ queueProofV1: { editionRequestId: id } })],
  ["private origin", (id: string) => ({ queueProofV1: { originRequestId: id } })],
  ["private attempt", (id: string) => ({ queueProofV1: { attemptRequestId: id } })],
  ["attachment withdrawal", (id: string) => ({ queuedSubmission: { withdrawalRequestId: id } })],
  ["attachment item", (id: string) => ({ queuedSubmission: { id } })],
  ["withdrawal origin", (id: string) => ({ queuedWithdrawal: { originRequestId: id } })],
  ["withdrawal item", (id: string) => ({ queuedWithdrawal: { itemId: id } })],
] as const)("keeps an exact number occupied from an isolated %s reference", async (_, evidence) => {
  const db = openManagedLedger(await directory(), true)!;
  onTestFinished(() => db.close());
  const retained = randomUUID();
  const independent = randomUUID();
  db.prepare(
    "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,evidence) VALUES(?,?,?,'resolved',?)",
  ).run(randomUUID(), "peer-session", "private", JSON.stringify(evidence(retained)));
  expect(queueAttemptOwned(db, retained)).toBe(true);
  expect(queueIdsAvailable(db, [retained])).toBe(false);
  expect(queueIdsAvailable(db, [independent])).toBe(true);
});

it.each(["queue admission", "ordinary command"] as const)(
  "detects a second owner connected only by a retained tail (%s)",
  async (peer) => {
    const db = openManagedLedger(await directory(), true)!;
    onTestFinished(() => db.close());
    const oldRoot = randomUUID();
    const oldItem = randomUUID();
    const shared = randomUUID();
    const peerItem = randomUUID();
    const insert = db.prepare(
      "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,evidence) VALUES(?,?,?,'resolved',?)",
    );
    insert.run(
      oldRoot,
      sessionId,
      "original",
      JSON.stringify({
        queueProofV1: { kind: "root", itemId: oldItem },
        queueTailV1: { requestId: shared },
      }),
    );
    insert.run(
      shared,
      "peer-session",
      "peer",
      JSON.stringify(
        peer === "queue admission"
          ? {
              queueProofV1: { kind: "root", itemId: peerItem },
              queueTailV1: { requestId: shared },
            }
          : { operation: "settings", workspaceId, executionMode },
      ),
    );
    const evidence = queueEvidenceSnapshot(db, [], scope);
    expect(evidence.ownership([oldItem, oldRoot])).toBe("X");
    expect(evidence.ownership([shared])).toBe("X");
  },
);
