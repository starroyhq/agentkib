import { ApiError, type Access, type WebClient } from "@agentkib/web-client";
import { useMemo, useSyncExternalStore } from "react";
import { inlineArtifactImageCache } from "../../inline-artifact-image-cache";
import { clearMessageImageCache, type MessageImageLoader } from "../../message-image-cache";
import type { SessionPlatform } from "../../session-platform";
import { capabilityAccessBinding } from "../../use-session-capabilities";

function clearSessionImageCaches(scope?: string) {
  clearMessageImageCache(scope);
  inlineArtifactImageCache.clear(scope);
}

type Owner = {
  client: WebClient;
  connection: string;
  authority?: string;
  binding?: string;
  private: boolean;
  access?: Access;
  indexEnabled: boolean;
  verified: boolean;
  accessProof?: number;
  failedAccessProof?: number;
  readAfterPending: boolean;
  mounts: number;
  verify?: () => void;
};
type SessionScope = { base: string; sessionId: string; scope: string; blocked: boolean };
type ImageReadScope = Pick<
  SessionPlatform["readScope"],
  "getImageSnapshot" | "subscribeImageInvalidation" | "imageInvalidationSource"
>;

export function createSessionImageScope(kind: SessionPlatform["kind"], readScope: ImageReadScope) {
  let owner: Owner | undefined;
  let revision = 0;
  let nextNonce = 0;
  let installedWindow: Window | undefined;
  let verificationScheduled = false;
  let accessReadOrder = 0;
  let imageInvalidationSource: object | undefined;
  let stopImageInvalidation: (() => void) | undefined;
  const sessionScopes = new Map<string, SessionScope>();
  const accessListeners = new Set<() => void>();

  function sessionImageAccessState(client: WebClient) {
    if (!owner || owner.client !== client || !owner.mounts) return;
    if (owner.verified) return "verified";
    return owner.failedAccessProof === revision ? "failed" : "verifying";
  }
  function publishImageAccess() {
    for (const listener of accessListeners) listener();
  }
  function subscribeImageAccess(listener: () => void) {
    accessListeners.add(listener);
    return () => {
      accessListeners.delete(listener);
    };
  }
  function setAccessFailure(current: Owner, proof: number | undefined) {
    if (current.failedAccessProof === proof) return;
    current.failedAccessProof = proof;
    publishImageAccess();
  }

  function connectionKey(client: WebClient) {
    return JSON.stringify([kind, client.connection.type, client.origin || location.origin]);
  }
  function authority(client: WebClient, access: Access | undefined) {
    if (
      access?.status !== "approved" ||
      !access.bootId ||
      !access.device?.id ||
      (access.accountLogin?.required && !access.accountLogin.bound)
    )
      return;
    const platform = readScope.getImageSnapshot(access);
    if (!platform.ready || platform.indexEnabled === false) return;
    const identity =
      access.accountLogin?.required && !access.accountLogin.accountId
        ? undefined
        : platform.identityKey;
    // An older host may prove the current account grant without exposing its ID.
    // Its fresh bytes are readable, but must use a private proof, never a shared identity.
    if (!identity && !(access.accountLogin?.required && access.accountLogin.bound)) return;
    return {
      reusable: !!identity,
      key: JSON.stringify([
        connectionKey(client),
        access.bootId,
        access.device.id,
        identity ?? "private-account-proof",
        access.accountLogin?.accountId,
        access.accountLogin?.deviceId,
        access.accountLogin?.bound,
        access.historySearchScope,
        capabilityAccessBinding(access),
      ]),
    };
  }
  function binding(client: WebClient, access: Access | undefined) {
    const next = authority(client, access);
    if (
      !next ||
      owner?.client !== client ||
      owner.authority !== next.key ||
      (owner.private && owner.access !== access)
    )
      return;
    return owner.binding;
  }
  function abortImageRead(): never {
    throw new DOMException("Image scope changed", "AbortError");
  }
  function scheduleVerification() {
    if (verificationScheduled) return;
    verificationScheduled = true;
    queueMicrotask(() => {
      verificationScheduled = false;
      if (owner?.mounts) owner.verify?.();
    });
  }
  function clearPrivateScopes(base: string | undefined) {
    if (!base) return;
    for (const [key, state] of sessionScopes)
      if (state.base === base) {
        clearSessionImageCaches(state.scope);
        sessionScopes.delete(key);
      }
  }
  function invalidateSessionImages(client?: WebClient) {
    if (client && owner?.client !== client) return;
    revision++;
    if (owner) {
      owner.verified = false;
      if (owner.client.connection.type === "lan-http") owner.readAfterPending = true;
    }
    clearSessionImageCaches();
    sessionScopes.clear();
    publishImageAccess();
  }
  function externalBoundary() {
    invalidateSessionImages();
    const platform = readScope.getImageSnapshot(owner?.access);
    if (platform.ready && platform.indexEnabled !== false) scheduleVerification();
  }
  function installGlobalEvents() {
    if (installedWindow !== window) {
      installedWindow = window;
      window.addEventListener("storage", (event) => {
        // Theme, locale and composer preferences are not identity changes.
        if (
          event.key === null ||
          /^agentkib\.(?:remote\.login|account|auth|connections?)(?:\.|$)/.test(event.key)
        )
          externalBoundary();
      });
      window.addEventListener("hashchange", (event) => {
        // The Environment may already have consumed and rewritten the legacy link.
        const hash = event.newURL ? new URL(event.newURL, location.href).hash : location.hash;
        if (new URLSearchParams(hash.replace(/^#/, "")).has("connect")) externalBoundary();
      });
    }
    const source = readScope.imageInvalidationSource?.();
    if (source && imageInvalidationSource !== source) {
      stopImageInvalidation?.();
      imageInvalidationSource = source;
      stopImageInvalidation = readScope.subscribeImageInvalidation?.(externalBoundary);
    }
  }

  /** Keep verified bytes across navigation; a new controller must verify access again. */
  function mountSessionImages(client: WebClient, verify?: () => void) {
    installGlobalEvents();
    const connection = connectionKey(client);
    if (owner && owner.connection !== connection) invalidateSessionImages();
    if (owner?.client !== client) {
      const previous = owner?.connection === connection ? owner : undefined;
      revision++;
      owner = {
        client,
        connection,
        authority: previous?.authority,
        binding: previous?.binding,
        private: previous?.private ?? false,
        indexEnabled: previous?.indexEnabled ?? true,
        verified: false,
        readAfterPending: false,
        mounts: 0,
      };
    }
    const current = owner!;
    current.mounts++;
    current.verify = verify;
    publishImageAccess();
    return () => {
      if (owner !== current) return;
      current.mounts--;
      if (!current.mounts) {
        revision++;
        current.verified = false;
        if (current.private) clearPrivateScopes(current.binding);
        if (client.connection.type === "lan-http") current.readAfterPending = true;
        current.verify = undefined;
        publishImageAccess();
      }
    };
  }
  function sessionImageRevision(client: WebClient) {
    return owner && owner.client === client ? revision : -1;
  }
  function needsFreshSessionImageAccess(client: WebClient) {
    return owner?.client === client && owner.readAfterPending;
  }
  async function readSessionImageAccess(client: WebClient): Promise<Access> {
    const current = owner?.client === client ? owner : undefined,
      proof = revision;
    const order = current && ++accessReadOrder;
    if (current) setAccessFailure(current, undefined);
    try {
      let access = await client.access();
      if (
        current &&
        current === owner &&
        proof === revision &&
        current.readAfterPending &&
        access.status === "approved"
      ) {
        // LAN access() may share a read started before the owner boundary.
        await Promise.resolve();
        access = await client.access();
      }
      if (current && current === owner && proof === revision) current.readAfterPending = false;
      return access;
    } catch (error) {
      if (
        current &&
        current === owner &&
        current.mounts &&
        !current.verified &&
        proof === revision &&
        order === accessReadOrder
      )
        setAccessFailure(current, proof);
      throw error;
    }
  }
  function acceptSessionImageAccess(client: WebClient, access: Access) {
    if (owner?.client !== client || !owner.mounts) return;
    accessReadOrder++;
    const previous = sessionImageAccessState(client);
    const next = authority(client, access);
    const blocked =
      next && !next.reusable && owner.private && owner.authority === next.key
        ? [...sessionScopes.values()]
            .filter((state) => state.base === owner!.binding && state.blocked)
            .map((state) => state.sessionId)
        : [];
    if (owner.authority !== undefined && owner.authority !== next?.key)
      invalidateSessionImages(client);
    if (next && !next.reusable) {
      clearPrivateScopes(owner.binding);
      revision++;
    }
    owner.access = access;
    owner.authority = next?.key;
    owner.private = !!next && !next.reusable;
    owner.binding = next
      ? next.reusable
        ? next.key
        : JSON.stringify(["private-proof", ++nextNonce, next.key])
      : undefined;
    owner.accessProof = revision;
    owner.failedAccessProof = undefined;
    owner.verified = !!next && owner.indexEnabled;
    for (const id of blocked) sessionScope(owner.binding!, id).blocked = true;
    if (previous !== sessionImageAccessState(client)) publishImageAccess();
  }
  function setSessionImageIndexEnabled(client: WebClient, enabled: boolean) {
    if (owner?.client !== client) return;
    if (!enabled) invalidateSessionImages(client);
    owner.indexEnabled = enabled;
    owner.verified =
      enabled &&
      owner.accessProof === revision &&
      !!binding(client, owner.access) &&
      owner.binding === binding(client, owner.access);
  }
  function sessionScope(base: string, sessionId: string) {
    const key = JSON.stringify([base, sessionId]);
    let state = sessionScopes.get(key);
    if (!state) {
      state = {
        base,
        sessionId,
        blocked: false,
        scope: JSON.stringify([base, sessionId, ++nextNonce]),
      };
    } else sessionScopes.delete(key);
    sessionScopes.set(key, state);
    if (sessionScopes.size > 256) {
      const oldest = sessionScopes.keys().next().value!;
      clearSessionImageCaches(sessionScopes.get(oldest)!.scope);
      sessionScopes.delete(oldest);
    }
    return state;
  }
  function advanceSessionScope(state: SessionScope, sessionId: string, blocked: boolean) {
    clearSessionImageCaches(state.scope);
    state.scope = JSON.stringify([state.base, sessionId, ++nextNonce]);
    state.blocked = blocked;
  }
  function forgetSessionImages(client: WebClient, sessionId: string) {
    if (owner?.client !== client || !owner.binding) return;
    const key = JSON.stringify([owner.binding, sessionId]);
    clearSessionImageCaches(key);
    const state = sessionScopes.get(key);
    if (state && !state.blocked) advanceSessionScope(state, sessionId, true);
  }
  function restoreSessionImages(client: WebClient, sessionId: string) {
    if (owner?.client !== client || !owner.binding) return;
    const state = sessionScopes.get(JSON.stringify([owner.binding, sessionId]));
    if (state?.blocked) advanceSessionScope(state, sessionId, false);
  }
  // The directory transport and the session execution can report different runtime boots.
  let runtimeBoots: { connection: string; session?: string; catalog?: string } | undefined;
  function noteSessionImageBoot(
    client: WebClient,
    boot: string | undefined,
    source: "session" | "catalog",
  ) {
    if (!boot || owner?.client !== client) return;
    const connection = connectionKey(client);
    if (runtimeBoots?.connection !== connection) runtimeBoots = { connection };
    const previous = runtimeBoots[source];
    runtimeBoots[source] = boot;
    if (previous !== undefined && previous !== boot) externalBoundary();
  }
  function sessionImageCacheScope(
    client: WebClient,
    access: Access | undefined,
    sessionId: string,
    indexEnabled: boolean,
  ) {
    if (
      !owner ||
      owner.client !== client ||
      !owner.mounts ||
      !owner.verified ||
      owner.accessProof !== revision ||
      !sessionId ||
      !indexEnabled
    )
      return;
    const base = binding(client, access);
    if (!base || owner.binding !== base) return;
    const state = sessionScope(base, sessionId);
    return state.blocked ? undefined : state.scope;
  }
  function createSessionImageLoader(
    client: WebClient,
    access: Access | undefined,
    sessionId: string,
    indexEnabled: boolean,
    isCurrent: () => boolean,
  ): MessageImageLoader {
    const cacheScope = sessionImageCacheScope(client, access, sessionId, indexEnabled);
    const currentOwner = owner;
    const isScopeCurrent = () =>
      isCurrent() && sessionImageCacheScope(client, access, sessionId, indexEnabled) === cacheScope;
    const inlineArtifactScope =
      cacheScope && access?.device?.files
        ? {
            key: cacheScope,
            isCurrent: isScopeCurrent,
            invalidate: () => {
              if (isScopeCurrent()) invalidateSessionImages(client);
            },
          }
        : undefined;
    const awaitingAccess =
      !cacheScope &&
      !!owner &&
      owner.client === client &&
      owner.mounts > 0 &&
      !owner.verified &&
      !!sessionId &&
      indexEnabled &&
      access?.status === "approved";
    const retryAccess =
      awaitingAccess && currentOwner?.verify && currentOwner.failedAccessProof === revision
        ? () => {
            if (
              currentOwner !== owner ||
              currentOwner.failedAccessProof !== revision ||
              !isCurrent()
            )
              return;
            setAccessFailure(currentOwner, undefined);
            currentOwner.verify?.();
          }
        : undefined;
    return Object.assign(
      async (imageId: string, signal: AbortSignal) => {
        const proof = revision;
        const current = () => proof === revision && !signal.aborted && isScopeCurrent();
        if (!cacheScope || !current()) abortImageRead();
        try {
          const result = await client.sessionImage(sessionId, imageId, signal);
          if (!current()) abortImageRead();
          return result;
        } catch (error) {
          if (!current()) abortImageRead();
          if (
            error instanceof ApiError &&
            (error.status === 401 || error.status === 403 || error.code === "access_ended")
          )
            invalidateSessionImages(client);
          throw error;
        }
      },
      { cacheScope, awaitingAccess, retryAccess, inlineArtifactScope },
    );
  }
  return {
    invalidateSessionImages,
    mountSessionImages,
    sessionImageRevision,
    needsFreshSessionImageAccess,
    sessionImageAccessState,
    subscribeImageAccess,
    readSessionImageAccess,
    acceptSessionImageAccess,
    setSessionImageIndexEnabled,
    forgetSessionImages,
    restoreSessionImages,
    noteSessionImageBoot,
    sessionImageCacheScope,
    createSessionImageLoader,
  };
}

type SessionImageScope = ReturnType<typeof createSessionImageScope>;

export function useSessionImageLoader({
  images,
  client,
  access,
  sessionId,
  indexEnabled,
  requestVersion,
  scopeKey,
  getScope,
}: {
  images: SessionImageScope;
  client: WebClient;
  access: Access | undefined;
  sessionId: string;
  indexEnabled?: boolean;
  requestVersion?: () => number;
  scopeKey?: string;
  getScope?: () => { key: string };
}) {
  // The authority and visit revision can change while the input objects stay the same.
  "use no memo";
  const revision = images.sessionImageRevision(client);
  const readAccessState = () => images.sessionImageAccessState(client);
  const accessState = useSyncExternalStore(
    images.subscribeImageAccess,
    readAccessState,
    readAccessState,
  );
  const version = requestVersion?.();
  const cacheScope = images.sessionImageCacheScope(
    client,
    access,
    sessionId,
    indexEnabled !== false,
  );
  return useMemo(() => {
    return images.createSessionImageLoader(
      client,
      access,
      sessionId,
      indexEnabled !== false,
      () =>
        images.sessionImageRevision(client) === revision &&
        images.sessionImageCacheScope(client, access, sessionId, indexEnabled !== false) ===
          cacheScope &&
        (!getScope || getScope().key === scopeKey) &&
        requestVersion?.() === version,
    );
  }, [
    images,
    client,
    access,
    sessionId,
    indexEnabled,
    requestVersion,
    version,
    getScope,
    scopeKey,
    revision,
    accessState,
    cacheScope,
  ]);
}
