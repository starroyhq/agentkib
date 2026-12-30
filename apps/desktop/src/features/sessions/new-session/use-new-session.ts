import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import {
  ApiError,
  isLegacyPreparedReceipt,
  sessionProviderCapabilities,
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
import type { useDesktopNewSessionAccess } from "./desktop-new-session-access";
import type { SupportedLocale } from "@/core/types";
import { sessionReason } from "../conversation/session-copy";
import { isPendingLoginReturnReason } from "@/features/settings/agent-account-login-reasons";
import { managedErrorCopy } from "@agentkib/session-ui";

export const newSessionOptionsKey = (agent: ManagedAgent, workspaceId?: string) =>
  workspaceId ? ["new-session-options", agent, workspaceId] : ["new-session-options", agent];

type OptionsSnapshot = ManagedOptions & { accessDenied?: true };

/** Why nothing was created, in the words the old new-task form used, with the code as detail. */
export type NewSessionFailure = { reason: string; detail?: string };

export function failureOf(error: unknown, locale: SupportedLocale): NewSessionFailure {
  if (!(error instanceof ApiError)) return { reason: managedErrorCopy[locale].connection };
  const code = error.code.replaceAll("_", "-");
  const copy = newSessionCopy(locale);
  if (isNewSessionPermissionFailure(code))
    return { reason: copy.startPermissionUnconfirmed, detail: code };
  if (code === "dsh-create-model-not-applied")
    return { reason: copy.startModelUnconfirmed, detail: code };
  if (code === "dsh-create-model-selection-unsupported")
    return { reason: copy.startModelUpgrade, detail: code };
  if (code === "dsh-models-unavailable")
    return { reason: copy.startModelUnavailable, detail: code };
  if (code === "claude-startup-models-unavailable")
    return { reason: copy.claudeStartupModelsUnavailable, detail: code };
  const reason = sessionReason(locale, code);
  return {
    reason: reason.technical ? managedErrorCopy[locale].failed : reason.text,
    detail: error.code,
  };
}

/**
 * Starts sessions from the new-session composer through the same managed create as the old
 * new-task form. A create whose outcome is unknown is never sent again: the host checks its
 * saved identity before another create for the same Agent and workspace.
 */
export function useNewSession({
  connection,
  agent,
  workspaceId,
  locale,
  continuedDraft,
  readOptions = true,
}: {
  connection: ReturnType<typeof useDesktopNewSessionAccess>;
  agent: ManagedAgent;
  workspaceId?: string;
  locale: SupportedLocale;
  continuedDraft?: NewSessionDraftStore;
  /**
   * Whether to read the Agent's options now. The menu bar waits until the person starts typing:
   * the first Codex read starts an app-server.
   */
  readOptions?: boolean;
}) {
  const { client, access } = connection;
  const controls =
    access?.status === "approved" && !!access.device?.manage && !!access.experimentalEnabled;
  const disabledSessionProviders = access?.disabledSessionProviders;
  const providerDisabled = !!disabledSessionProviders?.[agent];
  const scope =
    access?.status === "approved" && access.device?.id
      ? pendingScope(client.origin, access.device.id)
      : undefined;
  // The host reads an Agent's options from its own cache: the first Codex read starts an
  // app-server once, later ones answer at once.
  const workspaceCatalog = sessionProviderCapabilities(agent)?.create.catalogScope === "workspace";
  const catalogWorkspace = workspaceCatalog ? workspaceId : undefined;
  const canReadOptions =
    controls && !providerDisabled && readOptions && (!workspaceCatalog || !!catalogWorkspace);
  const cache = useQueryClient();
  const optionsKey = [
    ...newSessionOptionsKey(agent, catalogWorkspace),
    client.origin,
    access?.bootId,
    access?.device?.id,
  ];
  const options = useQuery({
    queryKey: optionsKey,
    queryFn: async ({ signal }): Promise<OptionsSnapshot> => {
      try {
        return await (catalogWorkspace
          ? client.managedOptions(agent, signal, catalogWorkspace)
          : client.managedOptions(agent, signal));
      } catch (error) {
        // Replace a usable cache entry on explicit denial, even if a subsequent read fails.
        if (error instanceof ApiError && [401, 403].includes(error.status))
          return { available: false, reason: error.code, workspaces: [], accessDenied: true };
        throw error;
      }
    },
    enabled: canReadOptions,
    staleTime: 5 * 60_000,
    retry: false,
  });

  // Settle an old request by identity without navigating away from a different draft.
  const continuationAuthority = continuedDraft
    ? sessionDegradationAuthority(access ?? undefined)
    : undefined;
  const loginTargets = useRef(new Map<string, { queryKey: QueryKey; agent: ManagedAgent }>());
  const currentOptionsKeyId = JSON.stringify(optionsKey);
  function refreshOptionsOnReturn() {
    loginTargets.current.set(currentOptionsKeyId, { queryKey: optionsKey, agent });
  }
  function cancelLoginOptionsRefresh(targetAgent?: ManagedAgent) {
    if (!targetAgent) {
      loginTargets.current.delete(currentOptionsKeyId);
      return;
    }
    for (const [key, entry] of loginTargets.current)
      if (entry.agent === targetAgent) loginTargets.current.delete(key);
  }
  useEffect(() => {
    if (options.status !== "success" || !options.data) return;
    const entry = loginTargets.current.get(currentOptionsKeyId);
    if (!entry) return;
    if (
      options.data.available === true ||
      !isPendingLoginReturnReason(entry.agent, options.data.reason)
    )
      loginTargets.current.delete(currentOptionsKeyId);
  }, [currentOptionsKeyId, options.data, options.dataUpdatedAt, options.status]);
  useEffect(() => {
    const targets = loginTargets.current;
    const stop = subscribeSessionForegroundRefresh(() => {
      for (const [key, entry] of targets) {
        void cache.invalidateQueries({ queryKey: entry.queryKey, exact: true }).then(() => {
          const state = cache.getQueryState<OptionsSnapshot>(entry.queryKey);
          const data = state?.data;
          if (
            state?.status === "success" &&
            (data?.available === true || !isPendingLoginReturnReason(entry.agent, data?.reason))
          )
            targets.delete(key);
        });
      }
    });
    return () => {
      stop();
      for (const entry of targets.values())
        void cache.invalidateQueries({
          queryKey: entry.queryKey,
          exact: true,
          refetchType: "none",
        });
      targets.clear();
    };
  }, [cache]);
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
                (reason === "dsh-create-model-not-applied" ||
                  isNewSessionPermissionFailure(reason) ||
                  (reason === "session-busy" && sessionCreationDescription(visit.agent)?.busy))
                  ? failureOf(new ApiError(409, reason, "not-dispatched"), locale)
                  : { reason: managedErrorCopy[locale].failed },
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
    const unsubscribe = window.desktopConversation?.onControlChanged(() => void check());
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
    messageTextLimitBytes: access?.messageTextLimitBytes,
    disabledSessionProviders,
    providerDisabled,
    client,
    resourceAuthority: JSON.stringify([access?.bootId, access?.device?.id]),
    fullAccess: controls && access.device?.accessMode === "full",
    advancedAccess:
      controls && access.device?.accessMode === "full" && access.device.advancedControl === true,
    options,
    refreshOptionsOnReturn,
    cancelLoginOptionsRefresh,
    optionsData: controls && !providerDisabled ? options.data : undefined,
    optionsAccessDenied: options.data?.accessDenied === true,
    optionsLoading: access === undefined || (canReadOptions && options.isPending),
    busy,
    failure: failure?.visit === visit ? failure.value : undefined,
    /** A create whose outcome is not known yet. */
    unknown: !!pendingRequest,
    create,
  };
}
