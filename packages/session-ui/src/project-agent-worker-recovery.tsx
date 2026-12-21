import { useLayoutEffect, useRef, useState } from "react";
import { extractProjectAgentFailure } from "./project-agent-reasons";
import { projectAgentRecoveryCopy, projectAgentRecoveryText } from "./project-agent-recovery-copy";
import { useClipboardFeedback } from "./message-actions";

type RecoveryView = {
  locale: string;
  evidence?: unknown;
};

export type ProjectAgentWorkerRecoveryAction = {
  scope: string;
  request: () => Promise<unknown>;
  refresh: () => void;
};

type CheckState =
  | { status: "idle" | "checking" | "failed" | "unsupported" | "revoked" }
  | { status: "answered"; evidence: unknown };

function recoveryDetails(value: unknown): { original?: string; waitFor?: unknown[] } {
  if (!value || typeof value !== "object" || !("status" in value) || value.status !== "blocked")
    return {};
  const blocker = "blocker" in value ? value.blocker : undefined;
  const original =
    blocker &&
    typeof blocker === "object" &&
    "blockingRequestId" in blocker &&
    typeof blocker.blockingRequestId === "string" &&
    blocker.blockingRequestId.trim()
      ? blocker.blockingRequestId
      : undefined;
  const evidence = "evidence" in value ? value.evidence : undefined;
  const waitFor =
    evidence &&
    typeof evidence === "object" &&
    "waitFor" in evidence &&
    Array.isArray(evidence.waitFor)
      ? evidence.waitFor
      : undefined;
  return { original, waitFor };
}

export function ProjectAgentWorkerRecovery({
  locale,
  evidence,
  action,
}: RecoveryView & { action?: ProjectAgentWorkerRecoveryAction }) {
  const { original, waitFor } = recoveryDetails(evidence);
  return action ? (
    <LocalRecovery
      key={JSON.stringify([
        action.scope,
        projectAgentRecoveryText("en-US", evidence),
        original,
        waitFor?.filter((entry) => typeof entry === "string"),
      ])}
      locale={locale}
      evidence={evidence}
      action={action}
    />
  ) : (
    <>
      <RecoveryEvidence locale={locale} evidence={evidence} />
      <RecoveryProofs locale={locale} waitFor={waitFor} />
    </>
  );
}

function RecoveryEvidence({ locale, evidence }: RecoveryView) {
  const text = projectAgentRecoveryText(locale, evidence);
  if (!text) return null;
  return (
    <p data-worker-recovery-evidence="" className="m-0 text-xs leading-4 text-muted-foreground">
      {text}
    </p>
  );
}

function RecoveryProofs({ locale, waitFor }: { locale: string; waitFor?: unknown[] }) {
  const copy = projectAgentRecoveryCopy(locale);
  const proofs = [...new Set(waitFor)].flatMap((entry) =>
    typeof entry === "string" && Object.hasOwn(copy.proofs, entry)
      ? [copy.proofs[entry as keyof typeof copy.proofs]]
      : [],
  );
  if (!proofs.length) return null;
  return (
    <details className="text-xs leading-4 text-muted-foreground">
      <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-ring">
        {copy.waitingFor}
      </summary>
      <ul className="my-1 list-disc pl-4">
        {proofs.map((proof) => (
          <li key={proof}>{proof}</li>
        ))}
      </ul>
    </details>
  );
}

function LocalRecovery({
  locale,
  evidence,
  action,
}: RecoveryView & { action: ProjectAgentWorkerRecoveryAction }) {
  const copy = projectAgentRecoveryCopy(locale);
  const [check, setCheck] = useState<CheckState>({ status: "idle" });
  const pending = useRef(false);
  const live = useRef(false);

  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  async function recheck() {
    if (
      !live.current ||
      pending.current ||
      check.status === "unsupported" ||
      check.status === "revoked"
    )
      return;
    pending.current = true;
    setCheck({ status: "checking" });
    try {
      const result = await action.request();
      if (!live.current) return;
      if (
        result &&
        typeof result === "object" &&
        "status" in result &&
        result.status === "unsupported"
      ) {
        setCheck({ status: "unsupported" });
      } else if (projectAgentRecoveryText(locale, result)) {
        setCheck({ status: "answered", evidence: result });
        if (
          result &&
          typeof result === "object" &&
          "status" in result &&
          result.status === "verified"
        )
          action.refresh();
      } else {
        setCheck({ status: "failed" });
      }
    } catch (error) {
      if (!live.current) return;
      const { code } = extractProjectAgentFailure(error, locale);
      const unsupported =
        error instanceof Error && /(?:^|:\s*)unsupported_operation$/.test(error.message);
      const lostTarget =
        code === "worker-not-assigned" ||
        code === "workspace_not_authorized" ||
        code === "access_changed" ||
        code === "access_ended";
      setCheck({ status: lostTarget ? "revoked" : unsupported ? "unsupported" : "failed" });
      if (lostTarget) action.refresh();
    } finally {
      pending.current = false;
    }
  }

  if (check.status === "revoked") return null;
  const displayedEvidence = check.status === "answered" ? check.evidence : evidence;
  const { original, waitFor } = recoveryDetails(displayedEvidence);
  const checkStatus =
    check.status === "checking" ? copy.checking : check.status === "failed" ? copy.failed : null;
  const actionClass =
    "rounded px-1.5 py-0.5 text-xs font-medium text-primary-text hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:text-muted-foreground";
  return (
    <div data-worker-recovery="" className="flex flex-col items-start gap-1">
      <div role="status">
        {checkStatus && (
          <p className="m-0 text-xs leading-4 text-muted-foreground">{checkStatus}</p>
        )}
        <RecoveryEvidence locale={locale} evidence={displayedEvidence} />
      </div>
      <RecoveryProofs locale={locale} waitFor={waitFor} />
      {check.status !== "unsupported" && (
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className={actionClass}
            disabled={check.status === "checking"}
            onClick={() => void recheck()}
          >
            {copy.recheck}
          </button>
          {original &&
            check.status !== "checking" &&
            typeof navigator.clipboard?.writeText === "function" && (
              <CopyOriginalReceipt
                key={original}
                locale={locale}
                original={original}
                className={actionClass}
              />
            )}
        </div>
      )}
    </div>
  );
}

function CopyOriginalReceipt({
  locale,
  original,
  className,
}: {
  locale: string;
  original: string;
  className: string;
}) {
  const copy = projectAgentRecoveryCopy(locale);
  const { feedback, copyText } = useClipboardFeedback();
  return (
    <>
      <button type="button" className={className} onClick={() => void copyText(original)}>
        {copy.copyRequest}
      </button>
      {feedback && (
        <span role="status" className="text-xs text-muted-foreground">
          {feedback === "copied" ? copy.copied : copy.copyFailed}
        </span>
      )}
    </>
  );
}
