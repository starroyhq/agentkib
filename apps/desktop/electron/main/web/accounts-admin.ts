import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  lanWebAccessBinding,
  SESSION_ID,
  type AccountBinding,
  type Credential,
} from "./access-state";
import type { ScheduleInvalidationSource } from "./claude-scheduler";
import { HttpError } from "./http-error";
import { newPairingCode } from "./pairing-code";
import type { StreamTermination } from "./stream-termination";
import {
  DEFAULT_RELAY_BROKER,
  validateRegistration,
  type Registration,
  type RemoteAccountBinding,
  type AccountLoginProof,
} from "./relay/manager";
import {
  HOSTED_ORIGIN,
  relayBrokerOrigin,
  validateWebConfig,
  type WebConfig,
} from "./web-access-config";
import {
  type WebDevice,
  type WebAdminStatus,
  type WebAccessLevel,
  type WebAdminRequest,
  type AccountSessions,
  token,
  digest,
  MAX_AGE,
  type DevicePermissions,
  CODE_ACCESS_PERMISSIONS,
} from "./service-types";
import type { WebAccessService } from "./service";

/** How often bound pairings are checked against the account's live logins. */
export const ACCOUNT_CHECK_MS = 5 * 60_000;

/** Bound pairings are renewed to the full lifetime at most this often. */
const RENEW_AFTER_MS = 24 * 60 * 60_000;

const isAccessLevel = (value: unknown): value is WebAccessLevel =>
  value === "read" || value === "full";

function accessLevelOf(device: WebDevice): WebAccessLevel | undefined {
  if (device.accessMode !== "full") return undefined;
  return (Object.keys(CODE_ACCESS_PERMISSIONS) as WebAccessLevel[]).find((level) =>
    Object.entries(CODE_ACCESS_PERMISSIONS[level]).every(
      ([permission, allowed]) =>
        (device[permission as keyof DevicePermissions] === true) === allowed,
    ),
  );
}

export function request(svc: WebAccessService, input: WebAdminRequest): Promise<WebAdminStatus> {
  return queueAdmin(svc, () => admin(svc, input));
}

export function queueAdmin<T>(svc: WebAccessService, run: () => Promise<T>): Promise<T> {
  const result = svc.adminQueue.then(run);
  svc.adminQueue = result.catch(() => undefined);
  return result;
}

export function updateOfficialRelayAccount(
  svc: WebAccessService,
  available: boolean,
): Promise<void> {
  const change = ++svc.relayAccountChange;
  if (!available || officialRelayOwnerChanged(svc)) {
    svc.relayAccountPaused = true;
    if (officialRelayConfigured(svc)) svc.pushEvents.emit("changed");
  }
  const work = svc.adminQueue.then(async () => {
    if (svc.disposed || !officialRelayConfigured(svc)) return;
    if (!available) {
      await pauseOfficialRelay(svc);
      return;
    }
    const account = svc.options.account;
    const accountId = account?.accountId();
    if (change !== svc.relayAccountChange || !account?.signedIn() || !accountId) return;
    if (
      svc.relay &&
      svc.relay.status.phase !== "disabled" &&
      !svc.relayAccountPaused &&
      !officialRelayOwnerChanged(svc)
    )
      return;
    if (svc.relay) await pauseOfficialRelay(svc);
    const identity = await svc.accountIdentity();
    if (
      change !== svc.relayAccountChange ||
      !account.signedIn() ||
      accountId !== account.accountId()
    )
      return;
    if (
      identity?.accountClaimPending ||
      (identity?.accountId && identity.accountId !== accountId)
    ) {
      svc.relayAccountPaused = true;
      return;
    }
    svc.relayAccountPaused = false;
    if (svc.server?.listening) svc.startRelay();
  });
  svc.adminQueue = work.catch(() => undefined);
  return work;
}

async function pauseOfficialRelay(svc: WebAccessService) {
  svc.relayAccountPaused = true;
  svc.relayEpoch += 1;
  const relay = svc.relay;
  svc.relay = undefined;
  svc.relayOwnerAccountId = undefined;
  await relay?.stop();
}

async function admin(svc: WebAccessService, input: WebAdminRequest): Promise<WebAdminStatus> {
  if (svc.disposed) throw new Error("web_unavailable");
  if (!input || typeof input !== "object") throw new Error("invalid_admin_request");
  if (["approve", "reject", "revoke", "set-access"].includes(input.operation))
    svc.field((input as { id: string }).id);
  if (
    (input.operation === "set-access" && !isAccessLevel(input.access)) ||
    (input.operation === "generate-code" &&
      input.access !== undefined &&
      !isAccessLevel(input.access))
  )
    throw new Error("invalid_admin_request");
  if (
    input.operation === "approve" &&
    (typeof input.send !== "boolean" || typeof input.approve !== "boolean")
  )
    throw new Error("invalid_admin_request");
  svc.expire();
  await svc.expireCredentials();
  switch (input.operation) {
    case "relay-start":
    case "remote-enable": {
      if (input.operation === "relay-start" && !svc.server) throw new Error("web_not_running");
      if (svc.options.mode === "lan" || svc.options.acceptanceSessionId)
        throw new Error(REMOTE_ERROR_CODES.remoteEnableUnavailable);
      const brokerUrl = relayBrokerOrigin(input.brokerUrl);
      if (brokerUrl === DEFAULT_RELAY_BROKER) {
        const identity = await svc.accountIdentity();
        if (identity?.accountClaimPending) throw new Error("account_claim_pending");
        if (!svc.options.account?.signedIn())
          throw new Error(REMOTE_ERROR_CODES.accountLoginRequired);
        await svc.options.account.ensureDeviceOwner(identity?.accountId);
        if (!svc.options.account.signedIn())
          throw new Error(REMOTE_ERROR_CODES.accountLoginRequired);
        svc.relayAccountPaused = false;
      } else if (
        input.reenroll &&
        (typeof input.inviteCode !== "string" || !input.inviteCode.trim())
      )
        throw new Error("invitation_required_for_reenrollment");
      const changedBroker = !!svc.config.relay && svc.config.relay.brokerUrl !== brokerUrl;
      const next = validateWebConfig(
        {
          ...svc.config,
          enabled: true,
          externalOrigin: changedBroker ? "" : svc.config.externalOrigin,
          relay: {
            enabled: true,
            brokerUrl,
            ...(input.frpcPath ? { frpcPath: input.frpcPath } : {}),
          },
        },
        svc.options.mode,
        svc.options.acceptanceSessionId,
      );
      if (
        !input.reenroll &&
        svc.server?.listening &&
        svc.config.relay?.enabled &&
        svc.config.relay.brokerUrl === next.relay!.brokerUrl &&
        svc.config.relay.frpcPath === next.relay!.frpcPath &&
        ["registering", "certifying", "connecting", "ready"].includes(svc.relay?.status.phase ?? "")
      )
        break;
      // Persist intent before opening a listener or contacting another provider.
      // Browser grants and pending approvals must not cross a provider change.
      const credentials = changedBroker ? [] : svc.credentials;
      const initialized = changedBroker ? false : svc.remotePairingInitialized;
      try {
        await svc.save(next, initialized, credentials);
      } catch (error) {
        if (svc.error !== REMOTE_ERROR_CODES.invalidSavedConfiguration)
          svc.error = REMOTE_ERROR_CODES.webStateSaveFailed;
        if (input.operation === "relay-start") throw error;
        // A disabled service is not polled continuously; return its failure
        // stage to the one-click caller without publishing the uncommitted config.
        break;
      }
      if (changedBroker)
        await changeAuthorization(svc, {
          credentials,
          devices: svc.credentials,
          source: "relay-provider-changed",
        });
      svc.relayEpoch += 1;
      await svc.relay?.stop();
      await changeAuthorization(svc, {
        config: next,
        initialized,
        resetRelayOutputs: changedBroker,
      });
      svc.error = undefined;
      if (!svc.server?.listening) await svc.start(false);
      if (svc.server?.listening) svc.startRelay(input.inviteCode, input.reenroll);
      break;
    }
    case "relay-stop": {
      svc.relayEpoch += 1;
      const address = svc.previewServer?.address();
      if (address && typeof address !== "string") {
        svc.previewOrigin = `http://127.0.0.1:${address.port}`;
        svc.artifacts?.setOrigins(`http://127.0.0.1:${svc.config.port}`, svc.previewOrigin);
      }
      // Fence relay access now, but retain the durable stop intent on a healthy snapshot.
      await changeAuthorization(svc, {
        config: {
          ...svc.config,
          externalOrigin: "",
          ...(svc.config.relay ? { relay: { ...svc.config.relay, enabled: false } } : {}),
        },
        persist: "after",
      }).then(
        () => svc.relay?.stop(),
        async (error: unknown) => {
          await svc.relay?.stop().catch(() => undefined);
          throw error;
        },
      );
      break;
    }
    case "status":
      await svc.checkLanAddress();
      break;
    case "configure": {
      const config = validateWebConfig(input, svc.options.mode, svc.options.acceptanceSessionId);
      if (config.enabled)
        await svc.persistence
          .then(() => svc.accessSnapshot.requireCurrent(svc.options.dataDir))
          .catch((error) => {
            svc.error = REMOTE_ERROR_CODES.invalidSavedConfiguration;
            throw error;
          });
      const wasListening = svc.server?.listening === true;
      const previousWorkspaces = new Set(svc.config.allowedWorkspaceIds);
      const workspaceIds = config.allowedWorkspaceIds ?? [];
      const grantsChanged =
        svc.config.experimentalEnabled !== config.experimentalEnabled ||
        previousWorkspaces.size !== workspaceIds.length ||
        workspaceIds.some((id) => !previousWorkspaces.has(id));
      await svc.shutdown(svc.options.mode === "lan" ? "lan-pairing-reset" : undefined);
      if (svc.options.mode === "lan") svc.browsers.clear();
      svc.code = undefined;
      for (const browser of svc.browsers.values()) browser.pending = undefined;
      await changeAuthorization(svc, {
        config,
        persist: "after",
      });
      svc.error = undefined;
      if (config.enabled) await svc.start(true, !wasListening);
      const listenerStarted = !wasListening && svc.server?.listening === true;
      if (grantsChanged && !listenerStarted && svc.options.mode !== "lan")
        await changeAuthorization(svc, {
          retryDevices: svc.credentials.flatMap(({ device }) =>
            svc.isFullAccess(device) ? [] : [device.id],
          ),
        });
      break;
    }
    case "generate-code":
      if (!svc.server) throw new Error("web_not_running");
      // LAN 配对码只用于发起确认请求，权限在桌面确认时逐项授予，档位不适用。
      svc.code = newPairingCode(svc.options.mode === "lan" ? "full" : input.access);
      break;
    case "set-access": {
      if (svc.options.mode === "lan") throw new Error("invalid_admin_operation");
      const credential = svc.credentials.find(
        (c) => c.device.id === input.id && c.device.accessMode === "full",
      );
      if (!credential) throw new Error("device_not_found");
      await changeAuthorization(svc, {
        tierChange: { credential, access: input.access },
        source: input.access === "read" && credential.device.send ? "access-downgraded" : undefined,
      });
      break;
    }
    case "approve": {
      const entry = [...svc.browsers].find(([, b]) => b.pending?.id === input.id);
      if (!entry?.[1].pending) throw new Error("pairing_expired");
      const [hash, browser] = entry;
      const pending = browser.pending!;
      if (accountLoginRequired(svc) && !validCloudBinding(svc, browser.account))
        throw new Error(REMOTE_ERROR_CODES.accountLoginRequired);
      if (svc.credentials.length >= 128) throw new Error(REMOTE_ERROR_CODES.deviceLimit);
      const credential: Credential = {
        hash,
        ...(svc.options.mode === "lan" ? { binding: lanWebAccessBinding(svc.config) } : {}),
        ...(accountLoginRequired(svc) ? { account: { ...browser.account! } } : {}),
        expiresAt: Date.now() + MAX_AGE,
        device: {
          id: pending.id,
          name: pending.name,
          send: input.send === true,
          approve: input.approve === true,
          manage: input.manage === true,
          files: input.files === true,
          attachments: input.attachments === true,
          advancedControl: input.advancedControl === true,
          organize: input.organize === true,
          settings: input.settings === true,
          extendedApproval: input.extendedApproval === true,
          createdAt: Date.now(),
        },
      };
      browser.pending = undefined;
      try {
        await changeAuthorization(svc, {
          credentials: [...svc.credentials, credential],
          devices: [credential],
          persist: "after",
        });
      } catch (error) {
        await changeAuthorization(svc, {
          credentials: svc.credentials.filter((c) => c.hash !== hash),
          devices: [credential],
        });
        throw error;
      }
      break;
    }
    case "reject":
      for (const browser of svc.browsers.values())
        if (browser.pending?.id === input.id) {
          browser.pending = undefined;
          browser.ended = true;
        }
      break;
    case "revoke": {
      const revoked = svc.credentials.filter((c) => c.device.id === input.id);
      if (!revoked.length) await svc.invalidateScheduledDevice(input.id, "device-revoked");
      await svc.revokeCredentials(revoked, "device-revoked");
      break;
    }
    default:
      throw new Error("invalid_admin_operation");
  }
  const result = status(svc);
  try {
    if (svc.options.mode === "lan" || !svc.codexSessionRequest) return result;
    result.workspaces = await svc.workspaceDetails();
  } catch {
    /* Settings remain available when the runtime is offline. */
  }
  return result;
}

function status(svc: WebAccessService): WebAdminStatus {
  return {
    pairingMode: svc.options.mode === "lan" ? "confirmation" : "code",
    config: { ...svc.config },
    running: !!svc.server?.listening,
    error: svc.error,
    experimentalAvailable:
      svc.options.verifiedExperimental === true ||
      svc.options.verifiedCodex === true ||
      svc.options.verifiedClaudeManaged === true ||
      svc.options.verifiedAntigravityManaged === true ||
      svc.options.verifiedDevinManaged === true ||
      !!svc.options.acceptanceSessionId,
    acceptanceSessionId: svc.options.acceptanceSessionId,
    localUrl: `http://${svc.options.mode === "lan" ? svc.config.lanAddress : "127.0.0.1"}:${svc.config.port}`,
    mode: svc.options.mode ?? "local",
    ...(svc.options.mode === "lan"
      ? {
          addresses: svc.addresses,
          connectionUrl: svc.server?.listening
            ? `${HOSTED_ORIGIN}/#connect=${encodeURIComponent(`http://${svc.config.lanAddress}:${svc.config.port}`)}`
            : undefined,
        }
      : {}),
    code: svc.code && {
      value: svc.code.value,
      expiresAt: svc.code.expiresAt,
      access: svc.code.access,
    },
    pending: [...svc.browsers.values()].flatMap((b) => (b.pending ? [{ ...b.pending }] : [])),
    devices: svc.credentials.map((c) => {
      const accessLevel = accessLevelOf(c.device);
      return {
        ...c.device,
        ...(accessLevel ? { accessLevel } : {}),
        ...(c.account ? { accountBound: true } : {}),
        online: svc.isOnline(c.hash),
      };
    }),
    relay: officialRelayNeedsAccount(svc)
      ? { phase: "offline", reason: "account-required" }
      : svc.relay?.status,
  };
}

/**
 * A paired phone reports the account login it is in. When that login belongs to the account
 * this computer is signed in to, the pairing is bound to it: it ends with the login and is
 * renewed while the login lasts. A verified replacement login for the same account may
 * renew an existing pairing; a different account cannot inherit its authority. The account
 * cannot create pairing authority here.
 */
export async function bindAccount(
  svc: WebAccessService,
  hash: string,
  body: Record<string, unknown>,
) {
  if (accountLoginRequired(svc)) return bindCloudAccount(svc, hash, body);
  if (Object.keys(body).some((key) => key !== "sessionId"))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  const sessionId = svc.field(body.sessionId, 64);
  if (!SESSION_ID.test(sessionId)) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  svc.grant(hash);
  svc.rate(`account-binding:${hash}`, 6);
  if (!svc.options.accountSessions)
    return { bound: false, reason: REMOTE_ERROR_CODES.accountUnavailable };
  let live: AccountSessions;
  try {
    live = await svc.options.accountSessions();
  } catch {
    return { bound: false, reason: REMOTE_ERROR_CODES.computerSignedOut };
  }
  const binding = queueAdmin(svc, async () => {
    await svc.expireCredentials();
    const credential = svc.credentials.find((c) => c.hash === hash);
    if (!credential || svc.browsers.get(hash)?.ended)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    const session = live.sessions.find((s) => s.id === sessionId && s.kind === "mobile");
    if (credential.account) {
      if (credential.account.accountId !== live.accountId || !session) {
        await svc.revokeCredentials([credential], "pairing-ended");
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
      }
    } else {
      if (!session) return { bound: false, reason: REMOTE_ERROR_CODES.sessionUnknown };
    }
    const account = { accountId: live.accountId, sessionId };
    await changeAuthorization(svc, {
      edits: [
        [
          credential,
          {
            account,
            expiresAt: Math.max(credential.expiresAt, Date.now() + MAX_AGE),
          },
        ],
      ],
      devices:
        credential.account?.accountId !== account.accountId ||
        credential.account.sessionId !== sessionId ||
        credential.account.id
          ? [credential]
          : [],
      persist: "after",
    });
    return { bound: true };
  });
  const result = await binding;
  svc.grant(hash);
  return result;
}

export function accountLoginRequired(svc: WebAccessService) {
  return (
    svc.options.mode !== "lan" &&
    svc.config.relay?.enabled === true &&
    (!!svc.relay?.accountLoginContext || svc.config.relay.brokerUrl === DEFAULT_RELAY_BROKER)
  );
}

export function officialRelayConfigured(svc: WebAccessService) {
  return (
    svc.options.mode !== "lan" &&
    svc.config.relay?.enabled === true &&
    svc.config.relay.brokerUrl === DEFAULT_RELAY_BROKER
  );
}

export function officialRelayNeedsAccount(svc: WebAccessService) {
  return (
    officialRelayConfigured(svc) &&
    (svc.relayAccountPaused || !svc.options.account?.accountId() || officialRelayOwnerChanged(svc))
  );
}

function officialRelayOwnerChanged(svc: WebAccessService) {
  return (
    officialRelayConfigured(svc) &&
    !!svc.relay &&
    svc.relay.status.phase !== "disabled" &&
    svc.relayOwnerAccountId !== undefined &&
    svc.relayOwnerAccountId !== svc.options.account?.accountId()
  );
}

export function cloudLoginContext(svc: WebAccessService) {
  const context = svc.relay?.accountLoginContext;
  if (
    !context ||
    officialRelayNeedsAccount(svc) ||
    (officialRelayConfigured(svc) && context.accountId !== svc.options.account?.accountId())
  )
    return;
  return context;
}

export function requireCloudLoginContext(svc: WebAccessService) {
  const context = cloudLoginContext(svc);
  if (!context) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accountLoginUnavailable);
  return context;
}

export function validCloudBinding(svc: WebAccessService, binding?: AccountBinding) {
  const context = svc.relay?.accountLoginContext;
  return (
    !!context &&
    !!binding?.id &&
    binding.accountId === context.accountId &&
    typeof binding.expiresAt === "number" &&
    binding.expiresAt > Date.now()
  );
}

async function bindCloudAccount(
  svc: WebAccessService,
  hash: string,
  body: Record<string, unknown>,
) {
  const browser = svc.browsers.get(hash);
  if (!browser || browser.ended) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
  const fields = ["code", "codeVerifier", "hostChallenge", "redemptionId"] as const;
  if (
    Object.keys(body).some((key) => !fields.includes(key as (typeof fields)[number])) ||
    fields.some(
      (key) =>
        typeof body[key] !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(body[key] as string),
    ) ||
    body.hostChallenge !== browser.accountChallenge
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAccountProof);
  requireCloudLoginContext(svc);
  svc.rate(`account-binding:${hash}`, 6);
  let proof: RemoteAccountBinding;
  try {
    proof = await svc.relay!.redeemAccountLogin(body as AccountLoginProof);
  } catch {
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accountLoginUnavailable);
  }
  const bound: AccountBinding = { ...proof, hostChallenge: browser.accountChallenge };
  return queueAdmin(svc, async () => {
    await svc.expireCredentials();
    requireCloudLoginContext(svc);
    if (
      svc.browsers.get(hash) !== browser ||
      browser.ended ||
      !svc.server ||
      !validCloudBinding(svc, bound)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    const credential = svc.credentials.find((row) => row.hash === hash);
    if (credential?.account?.id && credential.account.accountId !== bound.accountId) {
      await svc.revokeCredentials([credential], "pairing-ended");
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    }
    if (credential) {
      const next = svc.credentials.map((row) =>
        row === credential ? { ...row, account: bound } : row,
      );
      await changeAuthorization(svc, {
        credentials: next,
        devices: credential.account?.id === bound.id ? [] : [credential],
        persist: "before",
      });
    }
    browser.account = bound;
    return { bound: true };
  });
}

export async function checkAccountBindings(svc: WebAccessService) {
  if (svc.disposed) return;
  svc.checkCredentialExpiry();
  const relay = svc.relay;
  const official = officialRelayConfigured(svc);
  const isCurrent = () =>
    official === officialRelayConfigured(svc) &&
    (!official || (!!relay && relay === svc.relay && !officialRelayNeedsAccount(svc)));
  if (svc.disposed || !isCurrent()) return;
  type Renewal = readonly [Credential, Partial<Pick<Credential, "account" | "expiresAt">>];
  const bindings = new Map<string, { deviceId: string; bindingId: string }>();
  for (const credential of svc.credentials) {
    const bindingId = credential.account?.id;
    if (bindingId && !svc.credentialExpired(credential))
      bindings.set(credential.hash, { deviceId: credential.device.id, bindingId });
  }
  // Permission and push updates can replace a credential without replacing its login.
  const verifiedBinding = (credential: Credential) => {
    const binding = bindings.get(credential.hash);
    return (
      binding?.deviceId === credential.device.id && binding.bindingId === credential.account?.id
    );
  };
  if (bindings.size && svc.relay?.accountLoginContext) {
    let results: { id: string; active: boolean; expiresAt?: number }[];
    try {
      results = await svc.relay.verifyAccountLogins(
        [...bindings.values()].map(({ bindingId }) => bindingId),
      );
    } catch {
      return;
    }
    await queueAdmin(svc, async () => {
      if (svc.disposed || !isCurrent()) return;
      await svc.expireCredentials();
      const ended = svc.credentials.filter(
        (c) => verifiedBinding(c) && results.some((row) => row.id === c.account?.id && !row.active),
      );
      if (ended.length) await svc.revokeCredentials(ended, "pairing-ended");
      const now = Date.now();
      const edits: Renewal[] = [];
      for (const credential of svc.credentials) {
        const account = credential.account;
        if (!account || !verifiedBinding(credential)) continue;
        const result = results.find((row) => row.id === account.id && row.active);
        if (!result) continue;
        const bindingExpiry =
          result.expiresAt !== undefined && result.expiresAt > now
            ? result.expiresAt
            : account.expiresAt;
        const expiresAt =
          credential.expiresAt < now + MAX_AGE - RENEW_AFTER_MS
            ? now + MAX_AGE
            : credential.expiresAt;
        if (bindingExpiry === account.expiresAt && expiresAt === credential.expiresAt) continue;
        edits.push([credential, { account: { ...account, expiresAt: bindingExpiry }, expiresAt }]);
      }
      if (edits.length) await changeAuthorization(svc, { edits, persist: "after" });
    });
  }
  if (!svc.options.accountSessions) return;
  if (!svc.credentials.some((c) => c.account && !svc.credentialExpired(c))) return;
  let live: AccountSessions;
  try {
    live = await svc.options.accountSessions();
  } catch {
    return;
  }
  const ids = new Set(
    live.sessions.flatMap((session) => (session.kind === "mobile" ? [session.id] : [])),
  );
  await queueAdmin(svc, async () => {
    if (svc.disposed || !isCurrent()) return;
    await svc.expireCredentials();
    const ended = svc.credentials.filter(
      (c) =>
        c.account &&
        !c.account.id &&
        (c.account.accountId !== live.accountId || !ids.has(c.account.sessionId)),
    );
    const now = Date.now();
    const credentials = svc.credentials.filter((c) => !ended.includes(c));
    const edits = credentials.flatMap<Renewal>((c) =>
      c.account && !c.account.id && c.expiresAt < now + MAX_AGE - RENEW_AFTER_MS
        ? [[c, { expiresAt: now + MAX_AGE }]]
        : [],
    );
    if (ended.length || edits.length)
      await changeAuthorization(svc, {
        credentials,
        edits,
        devices: ended,
        source: "pairing-ended",
        persist: ended.length ? "revoke" : "after",
      });
  });
}

export function revokeCredentials(
  svc: WebAccessService,
  revoked: Credential[],
  source: ScheduleInvalidationSource,
) {
  return changeAuthorization(svc, {
    credentials: svc.credentials.filter((c) => !revoked.includes(c)),
    devices: revoked,
    source,
    persist: "revoke",
  });
}

export async function changeAuthorization(
  svc: WebAccessService,
  {
    config = svc.config,
    credentials = svc.credentials,
    initialized = svc.remotePairingInitialized,
    devices = [],
    source,
    restart,
    fenceExpiry = false,
    persist,
    retryDevices = [],
    edits = [],
    tierChange,
    resetRelayOutputs = false,
  }: {
    config?: WebConfig;
    credentials?: Credential[];
    initialized?: boolean;
    devices?: readonly Credential[];
    source?: ScheduleInvalidationSource;
    restart?: StreamTermination;
    fenceExpiry?: boolean;
    persist?: "before" | "after" | "revoke";
    retryDevices?: readonly string[];
    edits?: readonly (readonly [Credential, Partial<Pick<Credential, "account" | "expiresAt">>])[];
    tierChange?: { credential: Credential; access: WebAccessLevel };
    resetRelayOutputs?: boolean;
  },
) {
  const advanceDevice = ({ hash }: Credential) =>
    svc.deviceGrantEpochs.set(hash, (svc.deviceGrantEpochs.get(hash) ?? 0) + 1);
  if (tierChange) {
    const { credential, access } = tierChange;
    const previous = credential.device;
    credential.device = { ...previous, ...CODE_ACCESS_PERMISSIONS[access] };
    advanceDevice(credential);
    if (source) await svc.invalidateScheduledDevice(previous.id, source);
    try {
      await svc.save();
    } catch (error) {
      credential.device = previous;
      advanceDevice(credential);
      throw error;
    }
    // Keep the old stream and ticket behavior until the tier is saved. Only live
    // previews require control, while artifact tickets recheck file access.
    svc.endStreams(credential.hash, null);
    svc.livePreview?.revokeDevice(previous.id);
    if (accessLevelOf(previous) !== access) svc.scheduler?.authorizationChanged(previous.id);
    return;
  }
  if (persist === "before") await svc.save(config, initialized, credentials);
  if (config !== svc.config && JSON.stringify(config) !== JSON.stringify(svc.config))
    svc.serviceGrantEpoch += 1;
  svc.config = config;
  svc.credentials = credentials;
  svc.remotePairingInitialized = initialized;
  for (const [credential, values] of edits) Object.assign(credential, values);
  if (resetRelayOutputs) {
    svc.browsers.clear();
    svc.code = undefined;
    svc.endStreams();
    svc.artifacts?.clear();
    svc.livePreview?.clear();
  }
  if (restart) {
    svc.bootId = token();
    svc.contextArtifactRefs.clear();
    svc.endStreams(undefined, restart);
  }
  if (persist === "revoke") svc.revocationPending ||= devices.length > 0;
  const invalidations: Promise<void>[] = [];
  for (const credential of devices) {
    const { hash, device } = credential;
    const fenced = svc.expiringDeviceIds.has(device.id);
    if (fenceExpiry) svc.expiringDeviceIds.add(device.id);
    if (
      persist === "revoke" ||
      source === "lan-pairing-reset" ||
      source === "relay-provider-changed"
    )
      svc.expiringDeviceIds.delete(device.id);
    if (fenced) continue;
    advanceDevice(credential);
    if (source === "device-revoked" || source === "pairing-ended") {
      const browser = svc.browsers.get(hash);
      if (browser) browser.ended = true;
      svc.endStreams(hash);
      revokeCredentialOutputs(svc, credential);
    }
    if (source) invalidations.push(svc.invalidateScheduledDevice(device.id, source));
  }
  if (persist === "after" || persist === "revoke")
    invalidations.push(
      svc.save(config, initialized, credentials, persist === "revoke" && svc.revocationPending),
    );
  await Promise.all(invalidations);
  if (persist === "revoke") svc.revocationPending = false;
  for (const deviceId of retryDevices) svc.scheduler?.authorizationChanged(deviceId);
}

function revokeCredentialOutputs(svc: WebAccessService, credential: Credential) {
  const { device } = credential;
  svc.artifacts?.revokeDevice(device.id);
  svc.livePreview?.revokeDevice(device.id);
  for (const [id, reference] of svc.contextArtifactRefs)
    if (reference.deviceId === device.id) svc.contextArtifactRefs.delete(id);
}

export function save(
  svc: WebAccessService,
  config = svc.config,
  remotePairingInitialized = svc.remotePairingInitialized,
  credentials = svc.credentials,
  revoking = false,
) {
  const contents = JSON.stringify({ config, credentials, remotePairingInitialized });
  const result = svc.persistence
    .then(() => svc.accessSnapshot.save(svc.options.dataDir, contents, revoking))
    .catch((cause) => {
      if (
        cause instanceof Error &&
        cause.message === REMOTE_ERROR_CODES.invalidSavedConfiguration
      ) {
        svc.error = REMOTE_ERROR_CODES.invalidSavedConfiguration;
        throw cause;
      }
      throw new Error(REMOTE_ERROR_CODES.webStateSaveFailed, { cause });
    });
  svc.persistence = result.catch(() => undefined);
  return result;
}

export async function accountIdentity(svc: WebAccessService): Promise<Registration | undefined> {
  const directory = join(svc.options.dataDir, "relay", digest(DEFAULT_RELAY_BROKER).slice(0, 24));
  try {
    const value = JSON.parse(await readFile(join(directory, "registration.json"), "utf8"));
    if (value.brokerUrl !== DEFAULT_RELAY_BROKER) throw new Error("invalid_account_registration");
    return validateRegistration(value, DEFAULT_RELAY_BROKER);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("invalid_account_registration", { cause: error });
  }
}

export async function prepareAccountClaim(svc: WebAccessService, accountId: string): Promise<void> {
  const identity = await svc.accountIdentity();
  if (!identity) throw new Error("account_device_missing");
  if (identity.accountClaimPending && identity.accountClaimAccountId !== accountId)
    throw new Error("account_claim_pending");
  await svc.request({ operation: "relay-stop" });
  await writeAccountIdentity(svc, {
    ...identity,
    accountClaimPending: true,
    accountClaimAccountId: accountId,
  });
}

export async function bindAccountIdentity(svc: WebAccessService, accountId: string): Promise<void> {
  const identity = await svc.accountIdentity();
  if (!identity || (identity.accountId && identity.accountId !== accountId))
    throw new Error("account_device_conflict");
  if (identity.accountClaimPending && identity.accountClaimAccountId !== accountId)
    throw new Error("account_claim_pending");
  const {
    accountClaimPending: _pending,
    accountClaimAccountId: _pendingOwner,
    ...confirmed
  } = identity;
  await writeAccountIdentity(svc, { ...confirmed, accountId });
}

async function writeAccountIdentity(svc: WebAccessService, identity: Registration): Promise<void> {
  const value = validateRegistration(identity, DEFAULT_RELAY_BROKER);
  const file = join(
    svc.options.dataDir,
    "relay",
    digest(DEFAULT_RELAY_BROKER).slice(0, 24),
    "registration.json",
  );
  await writeFile(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
  await rename(file + ".tmp", file);
}
