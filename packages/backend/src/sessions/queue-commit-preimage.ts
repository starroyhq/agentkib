import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostState } from "../agents/claude/claude-host-state-record";

export type QueueCommitPreimage = Readonly<{ key: string }>;
export type SettlementPreimage = Readonly<{ key: string; state: ClaudeHostState }>;
const finalReads = new WeakMap<SettlementPreimage, DatabaseSync>();

/** Only the validated transaction consumer may normalize a successful settlement's own row. */
function settlementPreimageReader() {
  return {
    attach(database: DatabaseSync, key: string, state: ClaudeHostState) {
      const image = Object.freeze({ key, state });
      finalReads.set(image, database);
      return image;
    },
    resolve(
      database: DatabaseSync,
      image: SettlementPreimage | undefined,
      key: string | undefined,
    ) {
      return image && image.key === key && finalReads.get(image) === database
        ? image.state
        : undefined;
    },
  };
}

const preimages = new WeakMap<
  QueueCommitPreimage,
  { database: DatabaseSync; live: () => boolean; record: string }
>();
let ownerRegistered = false;

/** Only the queue submitter may attest to a staged, validated normalization. */
const settlementPreimages = settlementPreimageReader();
export const readSettlementSourceRow = settlementPreimages.resolve;
let settlementOwnerRegistered = false;
export function registerSettlementPreimageOwner() {
  if (settlementOwnerRegistered)
    throw new Error("queue-settlement-preimage-owner-already-registered");
  settlementOwnerRegistered = true;
  return settlementPreimages.attach;
}

export function registerQueuePreimageOwner() {
  if (ownerRegistered) throw new Error("queue-preimage-owner-already-registered");
  ownerRegistered = true;
  return (
    database: DatabaseSync,
    key: string,
    transaction: () => boolean,
    record: string,
  ): QueueCommitPreimage => {
    const preimage = Object.freeze({ key });
    preimages.set(preimage, { database, live: transaction, record });
    return preimage;
  };
}

export function readQueueCommitPreimage(
  database: DatabaseSync,
  key: string,
  preimage?: QueueCommitPreimage,
): ClaudeHostState {
  const staged = preimage && preimages.get(preimage);
  const record = preimage
    ? staged?.database === database && preimage.key === key && staged.live()
      ? staged.record
      : undefined
    : database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(key)?.record;
  if (typeof record !== "string") throw new Error("control-outcome-unconfirmed");
  return JSON.parse(record) as ClaudeHostState;
}

/** Bind role and lifecycle inputs, including presence of optional quota state. */
export function queueAuthorityImage(state: Readonly<ClaudeHostState>) {
  return [
    state.bootId,
    state.revision,
    Object.hasOwn(state, "usageLimit"),
    state.usageLimit,
    state.work
      .filter(({ kind }) => kind === "queue")
      .map((item) => [
        item.id,
        item.originRequestId,
        item.requestId,
        item.deviceId,
        item.originDeviceId,
        item.editedByDeviceId,
        item.status,
        item.dispatchedAt,
        item.outcomeUnconfirmed,
        item.dshQueueMigration,
        item.withdrawnBy,
      ]),
    state.settledRequests,
  ];
}
