import { shadowCurrentDecision } from "./session-scope-shadow-http";
import {
  currentReadRefusal,
  discardStagedRead,
  handoffReadOnce,
  hasReadRefusal,
  readHandoffStarted,
} from "./read-delivery";
import {
  REMOTE_CAPABILITIES,
  parseRemoteErrorCode,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  type ScopeWorkspace,
} from "@agentkib/runtime-protocol";
import { createServer, ServerResponse } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { ArtifactService, ArtifactError } from "./artifacts";
import { AttachmentError } from "./attachments";
import { LivePreviewService } from "./live-preview";
import { attachManagedWebSocket } from "./managed-websocket";
import { CLAUDE_LOCAL_OWNER } from "./local-claude";
import { HttpError } from "./http-error";
import { newPairingCode } from "./pairing-code";
import {
  readScopeRegistry,
  reservedPreviewPorts,
  resolveArtifactPage,
  resolveArtifactReference,
  startFilePreviewServer,
  workspaceFileScope,
  type WorkspaceFileLease,
} from "./workspace-file-scope";
import {
  LocalConversationResponse,
  responseControlOutcome,
  writeConversationJson,
  type ConversationRequest,
  type ConversationResponse,
} from "./conversation-transport";
import { snapshotField } from "./catalog-stream";
import { pairedControlIngress, pairedControlTransport } from "./relay/forwarding";
import { DEFAULT_RELAY_BROKER, RelayManager } from "./relay/manager";
import { validateWebConfig } from "./web-access-config";
import { type WebDevice, type ActionOutcome, digest } from "./service-types";
import {
  officialRelayConfigured,
  officialRelayNeedsAccount,
  changeAuthorization,
} from "./accounts-admin";
import type { WebAccessService } from "./service";

export function canDownloadDesktopArtifact(svc: WebAccessService, url: string) {
  return (
    svc.desktopArtifacts?.ownsTicketUrl(svc.localDevice.id, url) === true ||
    svc.desktopArtifacts?.ownsTicketUrl(CLAUDE_LOCAL_OWNER, url) === true
  );
}

export function artifactsFor(svc: WebAccessService, deviceId: string) {
  return deviceId === svc.localDevice.id ? svc.desktopArtifacts : svc.artifacts;
}

export function dispose(svc: WebAccessService): Promise<void> {
  svc.disposed = true;
  svc.receiptObservation.close(svc);
  clearInterval(svc.accountTimer);
  svc.accountTimer = undefined;
  svc.unregisterScheduler?.();
  svc.unregisterScheduler = undefined;
  const result = svc.adminQueue.then(() => svc.shutdown("application-quit"));
  svc.adminQueue = result.catch(() => undefined);
  return result;
}

export async function start(svc: WebAccessService, connectRelay = true, wakeSchedules = true) {
  if (svc.disposed) return;
  svc.error = undefined;
  if (
    svc.options.mode === "lan" &&
    !svc.addresses.some((entry) => entry.address === svc.config.lanAddress)
  ) {
    svc.error = REMOTE_ERROR_CODES.lanAddressUnavailable;
    return;
  }
  const server = createServer((req, res) => {
    const control = { request: false, dispatched: false, priorUncertain: false };
    svc.requestTraces.observe(
      req.method,
      req.url,
      res,
      control,
      pairedControlIngress(req)?.transport ?? pairedControlTransport(req.socket),
    );
    void svc.handle(req, res, control).catch((error) => {
      respondControlError(svc, res, control, error);
    });
  });
  svc.managedSocket = attachManagedWebSocket(server, {
    authorize: async (request) => {
      if (svc.options.mode === "lan" || svc.disposed) return false;
      const response = new LocalConversationResponse();
      const control: ActionOutcome = { request: false, dispatched: false, priorUncertain: false };
      svc.requestTraces.observe(request.method, request.url, response, control);
      try {
        await svc.handle(
          {
            headers: request.headers,
            method: "GET",
            url: `${REMOTE_ROUTE_BASE}${REMOTE_ROUTE.catalog}`,
            async *[Symbol.asyncIterator]() {},
          },
          response,
          control,
        );
      } catch (error) {
        if (error instanceof HttpError && error.status === 429) recordRateRejection(svc, control);
        svc.requestTraces.error(
          response,
          error,
          error instanceof HttpError ? error.status : 500,
          error instanceof HttpError ? error.responseBody() : undefined,
        );
        throw error;
      }
      return response.statusCode === 200;
    },
    rejectDelivery: (response, status, body, error) => {
      svc.options.scopeShadow?.complete(response, shadowCurrentDecision(status, body));
      svc.requestTraces.error(response, error, status, body);
    },
    dispatch: async (request, response, control, transport) => {
      svc.requestTraces.observe(request.method, request.url, response, control, transport);
      try {
        await svc.handle(request, response, control);
      } catch (error) {
        if (hasReadRefusal(response)) throw error;
        respondControlError(svc, response, control, error);
      }
    },
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 40;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(
        svc.config.port,
        svc.options.mode === "lan" ? svc.config.lanAddress : "127.0.0.1",
        () => {
          server.removeListener("error", reject);
          resolve();
        },
      );
    });
    svc.server = server;
    if (svc.options.mode !== "lan") await startPreview(svc);
    if (connectRelay && svc.config.relay?.enabled) svc.startRelay();
    if (svc.options.mode === "lan") {
      svc.lanAddressMisses = 0;
      svc.addressTimer = setInterval(() => {
        void svc.checkLanAddress();
      }, 30_000);
      svc.addressTimer.unref();
    }
    server.on("error", () => {
      svc.error = REMOTE_ERROR_CODES.webServerError;
    });
    if (wakeSchedules && svc.options.mode !== "lan") svc.scheduler?.authorizationChanged();
  } catch (error) {
    // A preview/relay initialization failure must not leave a half-started listener.
    if (svc.server === server) await svc.shutdown();
    svc.error =
      (error as NodeJS.ErrnoException).code === "EADDRINUSE"
        ? REMOTE_ERROR_CODES.portInUse
        : REMOTE_ERROR_CODES.webStartFailed;
  }
}

function respondControlError(
  svc: WebAccessService,
  res: ConversationResponse,
  control: ActionOutcome,
  failure: unknown,
) {
  discardStagedRead(res);
  if (readHandoffStarted(res)) {
    res.destroy();
    return;
  }
  const isProtected = hasReadRefusal(res);
  if (
    isProtected &&
    (res.destroyed ||
      (res instanceof ServerResponse && pairedControlIngress(res.req)?.current() === false))
  ) {
    res.destroy();
    return;
  }
  const error = currentReadRefusal(res, failure);
  const known =
    error instanceof HttpError ||
    error instanceof ArtifactError ||
    error instanceof AttachmentError;
  const status = known ? error.status : 500;
  const body = {
    ...(error instanceof HttpError
      ? error.responseBody()
      : {
          error: known ? error.code : REMOTE_ERROR_CODES.requestFailed,
          ...(error instanceof AttachmentError && error.reason && { reason: error.reason }),
        }),
    ...responseControlOutcome(control),
  };
  if (!isProtected) svc.requestTraces.error(res, error, status, body);
  if (res.headersSent) {
    res.end();
    return;
  }
  if (known && error.status === 429) recordRateRejection(svc, control);
  if (error instanceof HttpError && error.retryAfter !== undefined)
    res.setHeader("Retry-After", String(error.retryAfter));
  if (isProtected) {
    handoffReadOnce(res, () => writeConversationJson(res, status, body, false));
    svc.options.scopeShadow?.complete(res, shadowCurrentDecision(status, body));
    svc.requestTraces.error(res, error, status, body);
  } else svc.json(res, status, body);
}

function recordRateRejection(svc: WebAccessService, control: ActionOutcome) {
  const diagnostic = control.rateDiagnostic;
  if (diagnostic)
    svc.rateDiagnostics.reject(diagnostic.deviceId, diagnostic.category, diagnostic.at);
}

export async function checkLanAddress(svc: WebAccessService): Promise<void> {
  if (svc.options.mode !== "lan" || !svc.server) return;
  if (svc.addresses.some((entry) => entry.address === svc.config.lanAddress)) {
    svc.lanAddressMisses = 0;
    return;
  }
  // VPN/TUN 代理切换时网卡列表可能短暂缺少该地址；连续 3 次检查都缺失才停止监听。
  if (++svc.lanAddressMisses < 3) return;
  svc.error = REMOTE_ERROR_CODES.lanAddressUnavailable;
  await svc.shutdown();
}

export async function shutdown(
  svc: WebAccessService,
  invalidation?: "application-quit" | "lan-pairing-reset",
) {
  const server = svc.server;
  svc.server = undefined;
  svc.managedSocket?.close();
  svc.managedSocket = undefined;
  svc.relayEpoch += 1;
  clearInterval(svc.addressTimer);
  svc.addressTimer = undefined;
  const reset = invalidation === "lan-pairing-reset";
  await changeAuthorization(svc, {
    credentials: reset ? [] : undefined,
    restart: reset ? "access-ended" : "unavailable",
    source: invalidation,
    devices: invalidation ? svc.credentials : [],
  });
  await svc.relay?.stop();
  await Promise.all([svc.previewStarting, svc.desktopPreviewStarting]).catch(() => undefined);
  svc.artifacts?.clear();
  svc.desktopArtifacts?.clear();
  svc.livePreview?.close();
  const keepDesktopPreview =
    svc.options.desktopOrigin === "app://bundle" && invalidation !== "application-quit";
  const previews = [svc.previewServer, keepDesktopPreview ? undefined : svc.desktopPreviewServer];
  svc.previewServer = undefined;
  if (!keepDesktopPreview) svc.desktopPreviewServer = undefined;
  svc.artifacts = undefined;
  svc.desktopArtifacts = undefined;
  svc.livePreview = undefined;
  for (const preview of previews)
    if (preview) {
      preview.closeAllConnections();
      await new Promise<void>((resolve) => preview.close(() => resolve()));
    }
  if (server)
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  // An expired grant can enqueue an atomic snapshot write without waiting for it.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      svc.persistence,
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, 2_000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

export function runtimeUnavailable(svc: WebAccessService) {
  void changeAuthorization(svc, { restart: REMOTE_ERROR_CODES.runtimeUnavailable });
}

export async function suspendRelay(svc: WebAccessService) {
  await svc.relay?.suspend();
}

export async function resumeRelay(svc: WebAccessService) {
  await svc.relay?.resume();
}

export function relayTargets(svc: WebAccessService) {
  const address = svc.previewServer?.address();
  if (!svc.server?.listening || !address || typeof address === "string")
    throw new Error("web_not_running");
  return {
    control: { host: "127.0.0.1" as const, port: svc.config.port },
    preview: { host: "127.0.0.1" as const, port: address.port },
  };
}

export function startRelay(svc: WebAccessService, inviteCode?: string, reenroll?: boolean) {
  if (svc.disposed) return;
  const config = svc.config.relay;
  if (
    !config?.enabled ||
    officialRelayNeedsAccount(svc) ||
    (officialRelayConfigured(svc) && !svc.options.account?.signedIn())
  )
    return;
  const targets = svc.relayTargets();
  const epoch = ++svc.relayEpoch;
  svc.relay = new RelayManager({
    brokerUrl: config.brokerUrl,
    frpcPath: config.frpcPath || svc.options.bundledFrpcPath || "",
    trustedFrpcPath: svc.options.bundledFrpcPath || "",
    createCsr:
      svc.options.createRelayCsr ?? (() => Promise.reject(new Error("runtime_unavailable"))),
    ...(config.brokerUrl === DEFAULT_RELAY_BROKER ? {} : { inviteCode }),
    ...(config.brokerUrl === DEFAULT_RELAY_BROKER
      ? {
          authorizeAccount: async (accountId?: string) => {
            if (!svc.options.account?.signedIn())
              throw new Error(REMOTE_ERROR_CODES.accountLoginRequired);
            await svc.options.account.ensureDeviceOwner(accountId);
          },
          ...(svc.options.account?.signedIn()
            ? {
                registrationAccountId: svc.options.account.accountId(),
                registerAccount: (input: { registrationId: string; credential: string }) =>
                  svc.options.account!.registerDevice(input),
              }
            : {}),
        }
      : {}),
    reenroll,
    stateDirectory: join(svc.options.dataDir, "relay", digest(config.brokerUrl).slice(0, 24)),
    target: targets.control,
    controlServer: svc.server,
    preview: targets.preview,
    directAddresses: () => svc.addresses.map(({ address }) => address),
    onOrigins: ({ publicUrl, previewUrl }) => {
      const update = svc.adminQueue.then(async () => {
        if (epoch !== svc.relayEpoch || !svc.config.relay?.enabled) return;
        await svc.setRelayOrigins(publicUrl, previewUrl);
      });
      svc.adminQueue = update.catch(() => undefined);
      return update;
    },
    onStatus: (status) => {
      if (status.phase !== "ready" || epoch !== svc.relayEpoch) return;
      svc.pushEvents.emit("changed");
      const update = svc.adminQueue.then(async () => {
        if (
          epoch !== svc.relayEpoch ||
          !svc.config.relay?.enabled ||
          svc.relay?.status.phase !== "ready" ||
          svc.remotePairingInitialized
        )
          return;
        // Persist the one-time onboarding marker before issuing a code. Reconnects
        // and restarts never rotate it; an expired/missing code is refreshed manually.
        await svc.save(svc.config, true);
        if (
          epoch !== svc.relayEpoch ||
          !svc.config.relay?.enabled ||
          svc.relay?.status.phase !== "ready"
        ) {
          await svc.save(svc.config, false);
          return;
        }
        await changeAuthorization(svc, { initialized: true });
        if (svc.error === REMOTE_ERROR_CODES.webStateSaveFailed) svc.error = undefined;
        if (!svc.code || svc.code.expiresAt <= Date.now()) svc.code = newPairingCode();
      });
      svc.adminQueue = update.catch(() => {
        if (svc.error !== REMOTE_ERROR_CODES.invalidSavedConfiguration)
          svc.error = REMOTE_ERROR_CODES.webStateSaveFailed;
      });
    },
  });
  svc.relayOwnerAccountId =
    config.brokerUrl === DEFAULT_RELAY_BROKER ? svc.options.account?.accountId() : undefined;
  // Status polling reports certificate/connection progress; it must not block desktop settings.
  void svc.relay.start().catch(() => undefined);
}

export async function setRelayOrigins(
  svc: WebAccessService,
  appOrigin: string,
  previewOrigin: string,
) {
  if (svc.options.mode === "lan") throw new Error("relay_requires_local_service");
  const normalized = validateWebConfig(
    { ...svc.config, externalOrigin: appOrigin },
    svc.options.mode,
    svc.options.acceptanceSessionId,
  );
  const preview = new URL(previewOrigin);
  if (
    preview.protocol !== "https:" ||
    preview.origin !== previewOrigin ||
    previewOrigin === appOrigin
  )
    throw new Error("invalid_preview_origin");
  const saved = changeAuthorization(svc, { config: normalized, persist: "after" });
  svc.previewOrigin = previewOrigin;
  svc.artifacts?.setOrigins(appOrigin, previewOrigin, [`http://127.0.0.1:${svc.config.port}`]);
  await saved;
}

export function desktopArtifactOrigin(svc: WebAccessService) {
  return svc.desktopArtifacts?.previewOrigin;
}

export function previewPorts(svc: WebAccessService) {
  return reservedPreviewPorts(svc.config.port, svc.previewServer, svc.desktopPreviewServer);
}

export async function startPreview(svc: WebAccessService, desktop = false) {
  if (desktop ? svc.desktopArtifacts : svc.previewServer) return;
  if (desktop)
    return (svc.desktopPreviewStarting ??= createPreview(svc, true).finally(() => {
      svc.desktopPreviewStarting = undefined;
    }));
  return (svc.previewStarting ??= createPreview(svc).finally(() => {
    svc.previewStarting = undefined;
  }));
}

async function createPreview(svc: WebAccessService, desktop = false) {
  let artifacts: ArtifactService;
  // The desktop app frames local pages directly; only remote browsers need the proxy.
  const live = desktop
    ? undefined
    : new LivePreviewService({
        origins: () => ({
          preview: artifacts.previewOrigin,
          ancestors: artifacts.frameAncestors(),
        }),
        authorize: (deviceId) => livePreviewAllowed(svc, deviceId),
        reservedPorts: () => svc.previewPorts(),
      });
  const { server, previewOrigin } = await startFilePreviewServer(
    () => (desktop ? svc.desktopArtifacts : artifacts),
    live,
    svc.json.bind(svc),
    desktop ? svc.desktopPreviewServer : undefined,
  );
  artifacts = new ArtifactService({
    bytesPerSecond: svc.config.previewBytesPerSecond,
    allowHttpLoopback: true,
    appOrigin: (!desktop && svc.config.externalOrigin) || `http://127.0.0.1:${svc.config.port}`,
    previewOrigin,
    desktopAppOrigin: desktop ? svc.options.desktopOrigin : undefined,
    workspaceLease: svc.workspaceFileLease,
    authorize: async (scope, verifyRegistry, lease) => {
      try {
        const view = verifyRegistry || !lease ? "verified" : lease;
        if (scope.deviceId === CLAUDE_LOCAL_OWNER) {
          const { scope: verified, root } = await svc.localArtifactScope(
            svc.field(scope.sessionId),
            view,
          );
          if (verified.workspaceId !== scope.workspaceId)
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
          return { root, epoch: digest(`${svc.bootId}|${root}|${scope.sessionId}`) };
        }
        const credential =
          scope.deviceId === svc.localDevice.id
            ? { hash: "desktop-local", device: svc.localDevice }
            : svc.credentials.find((c) => c.device.id === scope.deviceId);
        if (!credential) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
        svc.grant(credential.hash, REMOTE_CAPABILITIES.device.files);
        const roots = await fileRoots(svc, credential.device, view);
        const root = roots.find((item) => item.id === scope.workspaceId);
        if (!root) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
        svc.grant(credential.hash, REMOTE_CAPABILITIES.device.files);
        return {
          root: root.path,
          epoch: digest(
            `${credential.hash}|${root.path}|${JSON.stringify(svc.config.allowedWorkspaceIds)}|${JSON.stringify(svc.config.extraRoots)}`,
          ),
        };
      } catch (error) {
        if (error instanceof HttpError)
          throw new ArtifactError(
            error.status,
            parseRemoteErrorCode(error.message) ?? REMOTE_ERROR_CODES.requestFailed,
          );
        throw error;
      }
    },
  });
  if (desktop) {
    // This listener and its tickets are never handed to the public relay.
    svc.desktopPreviewServer = server;
    svc.desktopArtifacts = artifacts;
  } else {
    svc.previewServer = server;
    svc.previewOrigin = previewOrigin;
    svc.artifacts = artifacts;
    svc.livePreview = live;
  }
}

/** Checked again on every proxied request: full access with advanced control. */
function livePreviewAllowed(svc: WebAccessService, deviceId: string) {
  const credential = svc.credentials.find(
    (c) => c.device.id === deviceId && !svc.credentialExpired(c),
  );
  if (!svc.server || !credential || svc.browsers.get(credential.hash)?.ended) return false;
  const device = credential.device;
  return (
    svc.isFullAccess(device) &&
    device.advancedControl === true &&
    svc.controlsEnabled(undefined, device)
  );
}

export function fileWorkspaces(svc: WebAccessService, view?: WorkspaceFileLease | "verified") {
  return view === "verified"
    ? registeredWorkspaces(svc)
    : (view?.workspaces ?? svc.workspaceDetails());
}

export async function fileRoots(
  svc: WebAccessService,
  device: WebDevice,
  view?: WorkspaceFileLease | "verified",
) {
  return [
    ...(await fileWorkspaces(svc, view)).filter(
      (w) => svc.isFullAccess(device) || svc.config.allowedWorkspaceIds?.includes(w.id),
    ),
    ...(svc.config.extraRoots ?? []),
  ];
}

export async function registeredWorkspaces(svc: WebAccessService) {
  const replica = svc.options.scopeReplica?.();
  if (replica) return (await readScopeRegistry(replica, true)).workspaces;
  return svc.workspaceDetails();
}

export async function workspaceDetails(svc: WebAccessService) {
  if (svc.options.workspaceRequest) return svc.options.workspaceRequest();
  const catalog = (await svc.scopeCatalog()) as { workspaces?: ScopeWorkspace[] };
  return catalog.workspaces ?? [];
}

export async function files(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  path: string,
  url: URL,
) {
  const grant = () => svc.grant(hash, REMOTE_CAPABILITIES.device.files);
  const device = grant();
  const lease = path === REMOTE_ROUTE.filesWorkspaces ? undefined : await svc.workspaceFileLease();
  const result = await svc.readFiles(device, path, url, lease).catch(async (error: unknown) => {
    if (lease) await lease.confirm();
    grant();
    throw error;
  });
  if (path === REMOTE_ROUTE.diff && url.searchParams.get("context") === "1") {
    const current = grant();
    const workspaceId = svc.field(url.searchParams.get("workspaceId"));
    if (!(await svc.workspaceAllowed(workspaceId, current)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    if (grant() !== current) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
  }
  if (lease) await lease.confirm();
  grant();
  return svc.json(res, 200, result);
}

export async function readFiles(
  svc: WebAccessService,
  device: WebDevice,
  path: string,
  url: URL,
  lease?: WorkspaceFileLease,
) {
  if (path === REMOTE_ROUTE.filesWorkspaces) {
    const roots = await fileRoots(svc, device);
    return { workspaces: roots.map(({ id, name }) => ({ id, name })) };
  }
  const workspaceId = svc.field(url.searchParams.get("workspaceId"));
  const roots = await fileRoots(svc, device, lease);
  const scope = workspaceFileScope(device.id, workspaceId, roots);
  if (path === REMOTE_ROUTE.diff) {
    if (!(await svc.workspaceAllowed(workspaceId, device)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    const kind = url.searchParams.get("kind") ?? "worktree";
    if (!["worktree", "staged", "commit"].includes(kind))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidDiffKind);
    return svc.runtime({
      operation: "diff",
      workspaceId,
      kind,
      path: url.searchParams.get("path") ?? undefined,
      oid: url.searchParams.get("oid") ?? undefined,
      ...(url.searchParams.get("context") === "1" ? { context: true } : {}),
    });
  }
  const artifacts = artifactsFor(svc, scope.deviceId);
  if (!artifacts) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.previewUnavailable);
  if (path === REMOTE_ROUTE.filesList)
    return artifacts.list(scope, url.searchParams.get("directoryId") ?? undefined, lease);
  if (path === REMOTE_ROUTE.filesText)
    return artifacts.readText(
      scope,
      svc.field(url.searchParams.get("artifactId")),
      url.searchParams.get("revision") ?? undefined,
      lease,
    );
  if (path !== REMOTE_ROUTE.artifacts && path !== REMOTE_ROUTE.artifactsResolve)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  const sessionId = svc.field(url.searchParams.get("sessionId"));
  const catalog = (await svc.scopeCatalog()) as {
    sessions: { id: string; workspace_id: string }[];
  };
  if (!catalog.sessions.some((s) => s.id === sessionId && s.workspace_id === workspaceId))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionWorkspaceMismatch);
  const directory = await sessionDirectory(svc, sessionId);
  if (path === REMOTE_ROUTE.artifactsResolve)
    return resolveArtifactReference(
      artifacts,
      scope,
      svc.field(url.searchParams.get("reference"), 4096),
      directory,
      lease,
    );
  // 只要这一页的文件引用，不为下一页保留游标，免得挤掉客户端翻页用的游标。
  const page = (await svc.runtime({
    operation: "events",
    sessionId,
    limit: 50,
    cursor: url.searchParams.get("cursor") ?? undefined,
    retainCursor: false,
  })) as { events: { content?: string }[]; next_cursor?: string };
  return resolveArtifactPage(artifacts, scope, page, directory, lease);
}

/**
 * 会话的工作目录，只用来摆放回复里的相对路径，不扩大文件授权。
 * 读不到时返回 undefined，相对路径按工作区根目录解析，与以前一致。
 */
export async function sessionDirectory(
  svc: WebAccessService,
  sessionId: string,
): Promise<string | undefined> {
  try {
    const cwd = snapshotField(
      await svc.runtime({ operation: "session-directory", sessionId }),
      "cwd",
    );
    return typeof cwd === "string" && cwd ? cwd : undefined;
  } catch {
    return undefined;
  }
}

export async function serveStatic(
  svc: WebAccessService,
  req: ConversationRequest,
  res: ConversationResponse,
) {
  if (req.method !== "GET" && req.method !== "HEAD")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.methodNotAllowed);
  let pathname: string;
  try {
    pathname = decodeURIComponent((req.url || "/").split("?")[0]);
  } catch {
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidPath);
  }
  if (pathname.includes("\\") || pathname.includes("\0") || pathname.split("/").includes(".."))
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.invalidPath.http.overrides.invalidRemoteRequestTarget,
      REMOTE_ERROR_CODES.invalidPath,
    );
  const root = await realpath(svc.options.staticDir);
  const candidate = resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
  let file: string;
  try {
    file = await realpath(candidate);
  } catch {
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  }
  const rel = relative(root, file);
  if (rel === ".." || rel.startsWith(`..${sep}`) || resolve(root, rel) !== file)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.invalidPath.http.overrides.invalidRemoteRequestTarget,
      REMOTE_ERROR_CODES.invalidPath,
    );
  // 先看元数据：目录直接 404，超大文件在读入内存之前就拒绝。
  const info = await stat(file);
  if (!info.isFile()) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  if (info.size > 16 * 1024 * 1024)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.assetTooLarge);
  const data = await readFile(file);
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2",
    ".ico": "image/x-icon",
  };
  res.writeHead(200, {
    "Content-Type": mime[extname(file)] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  res.end(req.method === "HEAD" ? undefined : data);
}
