import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ApiError,
  isLegacyPreparedReceipt,
  newSessionProvider,
  type ControlReceipt,
  type ManagedAgent,
  type ManagedOptions,
} from "@agentkib/web-client";
import {
  DEFAULT_NEW_SESSION_AGENT,
  isConfirmedNewSessionCreate,
  isConfirmedNewSessionCreateRefusal,
  isNewSessionPermissionFailure,
  newSessionCopy,
  requiredNewSessionPolicyProof,
  sessionCreationDescription,
  sessionDegradationAuthority,
  type NewSessionDraftStore,
  type NewSessionCreateFields,
  forgetPending,
  pendingCreateMatches,
  pendingScope,
  readPending,
  rememberPending,
  settleNewSessionCreateReceipt,
  startSessionOutcomeRetry,
  subscribePending,
  takeNewSessionDraftReceipt,
  trackNewSessionDraftReceipt,
  subscribeSessionForegroundRefresh,
  type PendingControl,
  type SessionContinuationClaim,
} from "@agentkib/session-ui";
import { useSession } from "@/features/conversation/web-session-context";
import { sessionReason } from "@/features/conversation/session-copy";
import { managedErrorCopyForSurface } from "@agentkib/session-ui";
import { subscribeSessionInvalidation } from "@agentkib/conversation-state";
import type { Locale } from "@/features/conversation/i18n";

/** Why nothing was created, in the words the old new-task form used, with the code as detail. */
export type NewSessionFailure = { reason: string; detail?: string };

export function failureOf(error: unknown, locale: Locale): NewSessionFailure {
  const copy = managedErrorCopyForSurface(locale, "web");
  if (!(error instanceof ApiError)) return { reason: copy.connection };
  const code = error.code.replaceAll("_", "-");
  if (isNewSessionPermissionFailure(code))
    return { reason: newSessionCopy(locale).startPermissionUnconfirmed, detail: code };
  const reason = sessionReason(locale, code, "web");
  return { reason: reason.technical ? copy.failed : reason.text, detail: error.code };
}

// The host reads an Agent's options from its own cache; this page keeps them a few minutes.
const OPTIONS_FRESH = 5 * 60_000;
const optionsCache = new Map<string, { at: number; value: ManagedOptions }>();
const optionsListeners = new Set<() => void>();

function subscribeOptions(listener: () => void) {
  optionsListeners.add(listener);
  return () => optionsListeners.delete(listener);
}

function notifyOptions() {
  for (const listener of optionsListeners) listener();
}

/**
 * Starts sessions from this browser's new-session composer through the host's managed create, as
 * the desktop does. A create whose outcome is unknown is never sent again: the host checks its
 * saved identity before another create for the same Agent and workspace.
 */
export function useNewSession({
  agent,
  workspaceId,
  continuedDraft,
}: {
  agent: ManagedAgent;
  workspaceId?: string;
  continuedDraft?: NewSessionDraftStore;
}) {
  const { client, access, origin, locale } = useSession();
  const controls = !!access?.device?.manage && !!access.experimentalEnabled;
  const providerDisabled = !!access?.disabledSessionProviders?.[agent];
  const scope =
    access?.status === "approved" && access.device?.id
      ? pendingScope(origin, access.device.id)
      : undefined;
  const workspaceCatalog = newSessionProvider(agent)?.create.catalogScope === "workspace";
  const catalogWorkspaceId = workspaceCatalog ? workspaceId : undefined;
  const canReadOptions =
    !!scope && controls && !providerDisabled && (!workspaceCatalog || !!catalogWorkspaceId);
  const cacheKey = JSON.stringify([
    origin,
    access?.bootId,
    access?.device?.id,
    access?.device?.accessMode,
    agent,
    catalogWorkspaceId,
  ]);
  const [failedOptions, setFailedOptions] = useState<{ key: string; error: unknown }>();
  const readOptions = useCallback(
    () => (canReadOptions ? optionsCache.get(cacheKey) : undefined),
    [canReadOptions, cacheKey],
  );
  // Inspect the requested scope during render so a cache hit has no loading frame.
  const options = useSyncExternalStore(subscribeOptions, readOptions)?.value;
  const optionsError =
    canReadOptions && !options && failedOptions?.key === cacheKey ? failedOptions.error : undefined;
  useEffect(() => {
    if (!canReadOptions) return;
    const cached = optionsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < OPTIONS_FRESH) return;
    const controller = new AbortController();
    setFailedOptions(undefined);
    client.managedOptions(agent, controller.signal, catalogWorkspaceId).then(
      (value) => {
        if (controller.signal.aborted) return;
        optionsCache.set(cacheKey, { at: Date.now(), value });
        notifyOptions();
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          if (optionsCache.delete(cacheKey)) notifyOptions();
        }
        setFailedOptions({ key: cacheKey, error });
      },
    );
    return () => controller.abort();
  }, [client, agent, canReadOptions, cacheKey, catalogWorkspaceId]);

  // Settle an old request by identity without navigating away from a different draft.
  const continuationAuthority = continuedDraft
    ? sessionDegradationAuthority(access ?? undefined)
    : undefined;
  const visit = useMemo(
    () => ({
      client,
      scope,
      agent,
      workspaceId,
      bootId: access?.bootId,
      continuedDraft,
      continuationAuthority,
    }),
    [client, scope, agent, workspaceId, access?.bootId, continuedDraft, continuationAuthority],
  );
  const currentVisit = useRef<typeof visit>(undefined);
  useLayoutEffect(() => {
    currentVisit.current = visit;
    return () => {
      currentVisit.current = undefined;
    };
  }, [visit]);

  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ visit: typeof visit; value: NewSessionFailure }>();
  const flight = useRef(false);
  const getPendingRequest = useCallback(() => {
    if (!scope || !workspaceId) return undefined;
    try {
      return readPending(scope).find((entry) => pendingCreateMatches(entry, agent, workspaceId))
        ?.requestId;
    } catch {
      // Admission still checks the durable store before dispatching a create.
      return undefined;
    }
  }, [scope, agent, workspaceId]);
  const savedRequest = useSyncExternalStore(subscribePending, getPendingRequest);
  const pendingRequest = busy || flight.current ? undefined : savedRequest;
  useEffect(() => {
    if (!scope || !pendingRequest) return;
    const abort = new AbortController();
    let checking = false;
    let checkAgain = false;
    let settled = false;
    const check = async () => {
      if (settled || abort.signal.aborted) return;
      if (checking) {
        checkAgain = true;
        return;
      }
      checking = true;
      try {
        do {
          checkAgain = false;
          const result: ControlReceipt | undefined = await client
            .receipt(pendingRequest, AbortSignal.any([abort.signal, AbortSignal.timeout(6_000)]))
            .catch(() => undefined);
          if (
            abort.signal.aborted ||
            currentVisit.current !== visit ||
            !result?.found ||
            result.requestId !== pendingRequest
          )
            continue;
          if (
            !isLegacyPreparedReceipt(result, pendingRequest) &&
            (result.recovery !== undefined ||
              result.operation !== "create" ||
              (result.workspaceId != null && result.workspaceId !== workspaceId) ||
              (result.status === "accepted" && !result.sessionId))
          )
            continue;
          if (result.status !== "accepted" && result.status !== "not-dispatched") continue;
          if (!settleNewSessionCreateReceipt(scope, pendingRequest, workspaceId, result)) continue;
          forgetPending(scope, pendingRequest);
          settled = true;
          const submission = takeNewSessionDraftReceipt(scope, pendingRequest);
          const ack = "ack" in result ? result.ack : undefined;
          const permissionUnconfirmed =
            result.status === "accepted" &&
            submission?.policyId &&
            ack?.policyId !== submission.policyId;
          if (result.status === "not-dispatched" || permissionUnconfirmed) {
            const reason = permissionUnconfirmed ? "create-permission-unconfirmed" : ack?.reason;
            setFailure({
              visit,
              value:
                reason &&
                (isNewSessionPermissionFailure(reason) ||
                  (reason === "session-busy" && sessionCreationDescription(visit.agent)?.busy))
                  ? failureOf(new ApiError(409, reason, "not-dispatched"), locale)
                  : { reason: managedErrorCopyForSurface(locale, "web").failed },
            });
          } else if (result.sessionId) {
            await submission?.accept(result.sessionId);
          }
        } while (!settled && !abort.signal.aborted && checkAgain);
      } catch {
        // Keep the saved identity for the next receipt check.
      } finally {
        checking = false;
      }
    };
    const stopRetry = startSessionOutcomeRetry(check);
    const stopForeground = subscribeSessionForegroundRefresh(() => void check());
    // The host wakes receipt checks when a managed request settles, even after its HTTP timeout.
    const unsubscribe = subscribeSessionInvalidation(client, (_id, domains) => {
      if (domains.some((domain) => ["receipts", "ownership"].includes(domain))) void check();
    });
    return () => {
      abort.abort();
      stopRetry();
      stopForeground();
      unsubscribe?.();
    };
  }, [scope, pendingRequest, client, locale, visit, workspaceId]);

  const create = useCallback(
    async (
      fields: NewSessionCreateFields,
      onAccepted: (sessionId: string, active: boolean) => void | Promise<void>,
      continuation?: SessionContinuationClaim,
    ) => {
      if (
        flight.current ||
        savedRequest ||
        !controls ||
        providerDisabled ||
        !access ||
        !scope ||
        currentVisit.current !== visit ||
        fields.workspaceId !== workspaceId ||
        (fields.agent ?? DEFAULT_NEW_SESSION_AGENT) !== agent
      )
        return;
      flight.current = true;
      setBusy(true);
      setFailure(undefined);
      const requestId = crypto.randomUUID();
      const entry: PendingControl = {
        requestId,
        kind: "create",
        agent,
        workspaceId,
      };
      const policyId = requiredNewSessionPolicyProof(agent, fields.policyId);
      let accepted: (() => Promise<void>) | undefined;
      try {
        try {
          rememberPending(scope, entry);
        } catch {
          throw new ApiError(409, "pending_storage_unavailable", "not-dispatched");
        }
        const takeSubmission = trackNewSessionDraftReceipt(
          scope,
          requestId,
          policyId,
          () => currentVisit.current === visit,
          onAccepted,
          continuation,
          agent,
        );
        if (
          continuation &&
          (currentVisit.current !== visit || !continuation.start(requestId, access))
        )
          throw new ApiError(409, "session-unavailable", "not-dispatched");
        const result = await client.managedAction("create", {
          ...fields,
          bootId: access.bootId,
          requestId,
        });
        if (continuation) {
          if (!isConfirmedNewSessionCreate(result, requestId, fields.workspaceId)) {
            continuation.settle(requestId, "unknown");
            return;
          }
          continuation.settle(requestId, "accepted");
        }
        forgetPending(scope, requestId);
        const submission = takeSubmission();
        if (policyId && result.policyId !== policyId) {
          if (currentVisit.current === visit)
            setFailure({
              visit,
              value: {
                reason: newSessionCopy(locale).startPermissionUnconfirmed,
                detail: "create-permission-unconfirmed",
              },
            });
          return;
        }
        if (submission && result.sessionId) {
          const sessionId = result.sessionId;
          accepted = () => submission.accept(sessionId);
        }
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.controlOutcome === "not-dispatched" &&
          (!continuation ||
            isConfirmedNewSessionCreateRefusal(error, requestId, fields.workspaceId))
        ) {
          continuation?.settle(requestId, "not-dispatched");
          try {
            forgetPending(scope, requestId);
            takeNewSessionDraftReceipt(scope, requestId);
          } catch {
            // Storage that cannot be written keeps the entry; the receipt check settles it.
          }
          if (currentVisit.current === visit)
            setFailure({ visit, value: failureOf(error, locale) });
        } else {
          continuation?.settle(requestId, "unknown");
        }
        return undefined;
      } finally {
        flight.current = false;
        setBusy(false);
      }
      await accepted?.();
    },
    [
      access,
      agent,
      client,
      controls,
      locale,
      providerDisabled,
      savedRequest,
      scope,
      visit,
      workspaceId,
    ],
  );

  return {
    ready: controls && !providerDisabled,
    providerDisabled,
    options,
    optionsError,
    optionsLoading: canReadOptions && !options && !optionsError,
    busy,
    failure: failure?.visit === visit ? failure.value : undefined,
    /** A create whose outcome is not known yet. */
    unknown: !!pendingRequest,
    create,
  };
}
