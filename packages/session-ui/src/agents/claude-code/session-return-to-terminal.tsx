import {
  ApiError,
  settledReceipt,
  type Access,
  type Live,
  type ManagedActionResult,
  type SessionCapabilities,
  type WebClient,
} from "@agentkib/web-client";
import { useEffect, useRef, useState } from "react";
import type { InteractionLocale } from "../../interaction-model";
import { useDelayedBusy } from "../../delayed-busy";
import { startSessionOutcomeRetry } from "../../conversation/sessions/use-session-outcome-retry";
import { useSessionPlatform } from "../../session-platform";

const copy = {
  "zh-CN": {
    release: "交还终端",
    released: "已交还终端",
    checking: "核对中",
    unknown: "交还结果未确认",
    failed: "暂时无法交还终端",
  },
  "zh-Hant": {
    release: "交還終端",
    released: "已交還終端",
    checking: "核對中",
    unknown: "交還結果未確認",
    failed: "暫時無法交還終端",
  },
  "en-US": {
    release: "Return to terminal",
    released: "Returned to terminal",
    checking: "Checking",
    unknown: "Return to terminal unconfirmed",
    failed: "Could not return to terminal",
  },
  "ja-JP": {
    release: "ターミナルに戻す",
    released: "ターミナルに戻しました",
    checking: "確認中",
    unknown: "ターミナルに戻したか未確認",
    failed: "ターミナルに戻せませんでした",
  },
};

type PendingRelease = {
  sessionId: string;
  requestId: string;
  runtimeBootId?: string;
  expectedRevision: number;
  kind: "release";
};

function completed(result: ManagedActionResult | null | undefined, entry: PendingRelease) {
  return (
    result?.accepted === true &&
    result.completed === true &&
    result.requestId === entry.requestId &&
    result.sessionId === entry.sessionId
  );
}

export function ClaudeReturnToTerminal({
  access,
  capabilities,
  live,
  client,
  locale,
  busy,
  explainReason,
  refresh,
}: {
  access: Access;
  capabilities?: SessionCapabilities;
  live: Live;
  client: Pick<WebClient, "managedAction" | "receipt">;
  locale: InteractionLocale;
  busy: boolean;
  explainReason: (reason: string) => string | undefined;
  refresh: () => Promise<void>;
}) {
  const {
    components: { Button },
  } = useSessionPlatform();
  const [working, setWorking] = useState(false);
  const [pending, setPending] = useState<PendingRelease>();
  const [pendingPhase, setPendingPhase] = useState<"checking" | "unconfirmed">("checking");
  const [failure, setFailure] = useState<string>();
  const [finished, setFinished] = useState(false);
  const releasing = useRef(false);
  const reconciling = useRef(false);
  const mounted = useRef(false);
  const clientRef = useRef(client);
  clientRef.current = client;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const explainReasonRef = useRef(explainReason);
  explainReasonRef.current = explainReason;
  const failedLabelRef = useRef(copy[locale].failed);
  failedLabelRef.current = copy[locale].failed;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const canManage =
    access.status === "approved" &&
    access.protocolVersion === 2 &&
    access.experimentalEnabled === true &&
    access.device?.manage === true;
  const feature =
    capabilities?.returnToTerminal === true &&
    capabilities.sessionId === live.sessionId &&
    capabilities.executionMode === "claude-managed"
      ? capabilities.features.release
      : undefined;
  const canRelease =
    feature?.available === true && Number.isSafeInteger(live.revision) && live.revision >= 0;
  const words = copy[locale];
  const checkingPending = Boolean(pending) && !finished && pendingPhase === "checking";
  const showChecking = useDelayedBusy(checkingPending);

  useEffect(() => {
    if (!pending || finished || !canManage || live.status === "released") return;
    const entry = pending;
    return startSessionOutcomeRetry(async () => {
      if (reconciling.current || !mounted.current) return;
      reconciling.current = true;
      let settled = false;
      try {
        // Read only the original request's receipt. An unknown outcome never resubmits release.
        const receipt = await clientRef.current.receipt(entry.requestId);
        if (!mounted.current) return;
        const matched =
          receipt.found &&
          (receipt.recovery === "legacy-prepared" ||
            (receipt.executionMode === "claude-managed" &&
              receipt.expectedRevision === entry.expectedRevision &&
              (entry.runtimeBootId === undefined ||
                receipt.runtimeBootId === entry.runtimeBootId)));
        if (!matched) {
          setPendingPhase("unconfirmed");
          return;
        }
        const proof = settledReceipt(receipt, entry);
        if (
          proof === "accepted" &&
          receipt.recovery !== "legacy-prepared" &&
          completed(receipt.ack, entry)
        ) {
          setFinished(true);
          setPending(undefined);
          settled = true;
        } else if (proof === "not-dispatched") {
          setPending(undefined);
          const reason =
            receipt.recovery === "legacy-prepared"
              ? undefined
              : (receipt.ack?.reason ?? receipt.ack?.error);
          setFailure((reason && explainReasonRef.current(reason)) || failedLabelRef.current);
          settled = true;
        } else {
          setPendingPhase("unconfirmed");
        }
      } catch {
        // Keep the original request pending for automatic read-only retry without resubmitting.
        if (mounted.current) setPendingPhase("unconfirmed");
      } finally {
        reconciling.current = false;
        if (settled && mounted.current) await refreshRef.current().catch(() => undefined);
      }
    });
  }, [pending, finished, canManage, live.status]);

  if (!canManage || live.status === "released" || (!feature && !pending && !finished)) return null;

  const fail = (reason?: string) => setFailure((reason && explainReason(reason)) || words.failed);

  async function releaseTerminal() {
    if (releasing.current || finished || busy || pending || !canRelease) return;
    releasing.current = true;
    setWorking(true);
    setFailure(undefined);
    const entry: PendingRelease = {
      sessionId: live.sessionId,
      requestId: crypto.randomUUID(),
      expectedRevision: live.revision,
      runtimeBootId: live.runtimeBootId,
      kind: "release",
    };
    try {
      const result = await client.managedAction("release", {
        sessionId: entry.sessionId,
        requestId: entry.requestId,
        expectedRevision: entry.expectedRevision,
        agent: "claude-code",
        bootId: access.bootId,
      });
      if (!mounted.current) return;
      if (result.controlOutcome === "accepted" && completed(result, entry)) setFinished(true);
      else {
        setPendingPhase("checking");
        setPending(entry);
      }
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.controlOutcome === "not-dispatched")
        fail(error.reason ?? error.code);
      else {
        setPendingPhase("checking");
        setPending(entry);
      }
    } finally {
      if (mounted.current) await refresh().catch(() => undefined);
      releasing.current = false;
      if (mounted.current) setWorking(false);
    }
  }

  const statusText = finished
    ? words.released
    : pending
      ? pendingPhase === "unconfirmed"
        ? words.unknown
        : showChecking
          ? words.checking
          : undefined
      : failure;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-end gap-2 px-3 text-xs text-muted-foreground">
      {statusText && <span role="status">{statusText}</span>}
      {!finished && !pending && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={working || busy || !canRelease}
          title={
            feature?.available === false && feature.reason
              ? explainReason(feature.reason)
              : undefined
          }
          onClick={() => void releaseTerminal()}
        >
          {words.release}
        </Button>
      )}
    </div>
  );
}
