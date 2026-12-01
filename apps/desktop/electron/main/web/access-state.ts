import { assertPrivateRuntimePath } from "@agentkib/backend/local-runtime-ipc";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pushPublicKey } from "../push/envelope";
import type { WebDevice } from "./service";
import { HOSTED_ORIGIN, validateWebConfig, type WebConfig } from "./web-access-config";

function unconfirmedSnapshot(cause?: unknown) {
  return new Error(REMOTE_ERROR_CODES.invalidSavedConfiguration, { cause });
}

async function snapshotBytes(file: string) {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await lstat(file);
      } catch (pathError) {
        if ((pathError as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw unconfirmedSnapshot(pathError);
      }
    }
    throw unconfirmedSnapshot(error);
  }
}

async function requireSnapshot(file: string, previous: Buffer | null | undefined) {
  if (previous === undefined) throw unconfirmedSnapshot();
  const current = await snapshotBytes(file);
  if (current === null ? previous !== null : !previous?.equals(current))
    throw unconfirmedSnapshot();
  return previous;
}

/** The last snapshot this service successfully loaded or persisted. */
export class WebAccessSnapshot {
  private confirmed?: Buffer | null;

  async load(directory: string, options: { mode?: "lan"; acceptanceSessionId?: string }) {
    this.confirmed = undefined;
    const bytes = await snapshotBytes(join(directory, "web-access.json"));
    const state = bytes === null ? undefined : decodeSavedAccess(bytes, options);
    this.confirmed = bytes;
    return state;
  }

  requireCurrent(directory: string) {
    return requireSnapshot(join(directory, "web-access.json"), this.confirmed);
  }

  async save(directory: string, contents: string, revoking: boolean) {
    const previous = await this.requireCurrent(directory);
    await writeWebAccessSnapshot(directory, contents, revoking, previous);
    this.confirmed = Buffer.from(contents);
  }
}

export function lanWebAccessBinding(config: WebConfig) {
  return `${HOSTED_ORIGIN}|http://${config.lanAddress}:${config.port}`;
}

function decodeSavedAccess(
  bytes: Buffer,
  { mode, acceptanceSessionId }: { mode?: "lan"; acceptanceSessionId?: string },
) {
  const saved = JSON.parse(bytes.toString("utf8")) as {
    config: WebConfig;
    credentials: Credential[];
    remotePairingInitialized?: boolean;
  };
  const config = validateWebConfig(saved.config, mode, acceptanceSessionId);
  if (!Array.isArray(saved.credentials)) throw new Error("invalid credentials");
  const binding = mode === "lan" ? lanWebAccessBinding(config) : undefined;
  // An unreadable subscription only stops notifications; the phone subscribes again.
  const credentials = saved.credentials
    .filter((credential) => isStoredCredential(credential, binding))
    .map((credential) =>
      credential.push !== undefined && !validPushSubscription(credential.push)
        ? { ...credential, push: undefined }
        : credential,
    );
  return { config, credentials, initialized: saved.remotePairingInitialized === true };
}

/** Write revocations to the existing snapshot when staging or replacing it fails. */
async function writeWebAccessSnapshot(
  directory: string,
  contents: string,
  revoking: boolean,
  previous: Buffer | null,
) {
  const file = join(directory, "web-access.json");
  try {
    await writeFile(`${file}.tmp`, contents, { mode: 0o600 });
    await requireSnapshot(file, previous);
    await rename(`${file}.tmp`, file);
    return;
  } catch (error) {
    if (
      !revoking ||
      previous === null ||
      (error instanceof Error && error.message === REMOTE_ERROR_CODES.invalidSavedConfiguration)
    )
      throw error;
  }

  const parent = assertPrivateRuntimePath(directory, "directory", false);
  const existing = assertPrivateRuntimePath(file, "file", false);
  if ((process.getuid && (parent.mode & 0o022) !== 0) || existing.nlink !== 1)
    throw new Error("Unsafe Web access snapshot");
  const handle = await open(
    file,
    constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== existing.dev ||
      opened.ino !== existing.ino ||
      opened.uid !== existing.uid ||
      opened.size !== previous.length
    )
      throw new Error("Unsafe Web access snapshot");

    // Positional reads leave the write cursor at the start of the snapshot.
    const current = Buffer.alloc(previous.length);
    const { bytesRead } = await handle.read(current, 0, current.length, 0);
    if (bytesRead !== previous.length || !previous.equals(current)) throw unconfirmedSnapshot();

    // An interrupted rewrite must leave invalid JSON instead of reviving a saved credential.
    await handle.truncate(0);
    await handle.sync();
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export type Credential = {
  hash: string;
  expiresAt: number;
  device: WebDevice;
  binding?: string;
  /**
   * The account login of the phone, when it paired or later signed in on this computer's account.
   * The pairing ends with that login and is renewed while it lasts.
   */
  account?: AccountBinding;
  /** The phone asked this computer for notifications, sent to its account login. */
  push?: PushSubscription;
};
export type PushSubscription = {
  /** X25519, base64url: alerts are encrypted to it. */
  publicKey: string;
  /** The phone's own name for this computer, returned inside every alert. */
  ref: string;
  alerts: boolean;
  liveActivity: boolean;
  approvalActions?: 1;
  activityDetails?: 1;
  activityEnvelopeVersion?: 2;
  updatedAt: number;
};
export const PUSH_REF = /^[A-Za-z0-9_-]{8,64}$/;
const validPushSubscription = (value: unknown): value is PushSubscription => {
  const push = value as PushSubscription;
  return (
    !!push &&
    !!pushPublicKey(push.publicKey) &&
    typeof push.ref === "string" &&
    PUSH_REF.test(push.ref) &&
    typeof push.alerts === "boolean" &&
    typeof push.liveActivity === "boolean" &&
    (push.approvalActions === undefined || push.approvalActions === 1) &&
    (push.activityDetails === undefined || push.activityDetails === 1) &&
    (push.activityEnvelopeVersion === undefined ||
      (push.activityEnvelopeVersion === 2 && push.activityDetails === 1)) &&
    Number.isSafeInteger(push.updatedAt) &&
    push.updatedAt > 0
  );
};
export function requestedPushSubscription(
  body: Record<string, unknown>,
): PushSubscription | undefined {
  const fields = [
    "publicKey",
    "ref",
    "alerts",
    "liveActivity",
    "approvalActions",
    "activityDetails",
    "activityEnvelopeVersion",
  ];
  if (Object.keys(body).some((key) => !fields.includes(key))) return;
  const push = { ...body, updatedAt: Date.now() };
  return validPushSubscription(push) ? push : undefined;
}

export function hasPushContext(subscription: PushSubscription | undefined, forActivity: boolean) {
  return forActivity
    ? subscription?.liveActivity &&
        subscription.activityDetails === 1 &&
        subscription.activityEnvelopeVersion === 2
    : subscription?.alerts;
}

export type AccountBinding = {
  accountId: string;
  sessionId: string;
  id?: string;
  expiresAt?: number;
  hostChallenge?: string;
};
export const SESSION_ID = /^[a-f0-9-]{36}$/;
const validAccountBinding = (value: unknown): value is AccountBinding => {
  const binding = value as AccountBinding;
  return (
    !!binding &&
    typeof binding.accountId === "string" &&
    binding.accountId.length > 0 &&
    binding.accountId.length <= 128 &&
    typeof binding.sessionId === "string" &&
    SESSION_ID.test(binding.sessionId) &&
    (binding.id === undefined ||
      (typeof binding.id === "string" &&
        /^[A-Za-z0-9_-]{32,128}$/.test(binding.id) &&
        Number.isSafeInteger(binding.expiresAt) &&
        binding.expiresAt! > 0 &&
        typeof binding.hostChallenge === "string" &&
        /^[A-Za-z0-9_-]{43}$/.test(binding.hostChallenge)))
  );
};

/** Keep authenticated record shape separate from expiry, which also stops its delegation. */
function isStoredCredential(credential: Credential, lanBinding?: string): boolean {
  const { device } = credential;
  return (
    /^[a-f0-9]{64}$/.test(credential.hash) &&
    Number.isFinite(credential.expiresAt) &&
    (lanBinding === undefined || credential.binding === lanBinding) &&
    !!device &&
    typeof device.id === "string" &&
    typeof device.name === "string" &&
    typeof device.send === "boolean" &&
    typeof device.approve === "boolean" &&
    (device.accessMode === undefined ||
      (lanBinding === undefined && device.accessMode === "full")) &&
    (device.manage === undefined || typeof device.manage === "boolean") &&
    (device.files === undefined || typeof device.files === "boolean") &&
    // A pairing whose login cannot be read could never end with it: drop it.
    (credential.account === undefined || validAccountBinding(credential.account))
  );
}
