import { LoaderCircle } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useDelayedBusy } from "./delayed-busy";
import { extractProjectAgentFailure } from "./project-agent-reasons";
import { projectAgentRecoveryCopy, projectAgentRecoveryText } from "./project-agent-recovery-copy";
import { useClipboardFeedback } from "./message-actions";

type RecoveryView = {
  locale: string;
  evidence?: unknown;
};

export type ProjectAgentWorkerRecoveryAction = {
  scope: string;
  snapshot: number;
  issue: () => number;
  request: () => Promise<unknown>;
  withdraw: (removed: boolean) => void;
  refresh: () => void;
};

type RecoveryTarget = { sessionId: string; recoveryScope?: string };
type RecoveryScope = { authority: string };

export function useProjectAgentRecoveryOrder() {
  const next = useRef(0);
  const [withdrawals, setWithdrawals] = useState<{
    scope: RecoveryScope;
    before: Map<string, number>;
    retired: Set<string>;
  }>();
  const issue = useCallback(() => ++next.current, []);

  const withdraw = useCallback(
    (scope: RecoveryScope, target: RecoveryTarget, removed: boolean) => {
      // Earlier requests can still report the old assignment or the old access.
      const revision = issue();
      setWithdrawals((previous) => {
        const before = new Map(previous?.scope === scope ? previous.before : undefined);
        before.set(target.sessionId, revision);
        // Keep confirmed removals across transient presentation changes, such as reopening a drawer.
        const retired = new Set(
          previous?.scope.authority === scope.authority ? previous.retired : undefined,
        );
        if (removed && target.recoveryScope !== undefined) retired.add(target.recoveryScope);
        return { scope, before, retired };
      });
    },
    [issue],
  );

  function withdrawn(scope: RecoveryScope, target: RecoveryTarget, revision: number) {
    if (!withdrawals) return false;
    return (
      (withdrawals.scope === scope &&
        revision <= (withdrawals.before.get(target.sessionId) ?? 0)) ||
      (withdrawals.scope.authority === scope.authority &&
        target.recoveryScope !== undefined &&
        withdrawals.retired.has(target.recoveryScope))
    );
  }

  return { issue, withdraw, withdrawn };
}

type CheckState = {
  revision: number;
} & (
  | { status: "checking" | "failed" | "unsupported" | "revoked" }
  | { status: "answered"; evidence: unknown }
);

type RecoveryDetails = {
  original?: string;
  waitFor?: unknown[];
  coverage?: "truncated" | "unavailable";
};

function recoveryDetails(value: unknown): RecoveryDetails {
  if (!value || typeof value !== "object" || !("status" in value) || value.status !== "blocked")
    return {};
  const blocker = "blocker" in value ? value.blocker : undefined;
  const original =
    blocker &&
    typeof blocker === "object" &&
    "blockingRequestId" in blocker &&
    typeof blocker.blockingRequestId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      blocker.blockingRequestId,
    )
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
  const coverage =
    evidence &&
    typeof evidence === "object" &&
    "status" in evidence &&
    (evidence.status === "truncated" || evidence.status === "unavailable")
      ? evidence.status
      : undefined;
  return { original, waitFor, coverage };
}

export function ProjectAgentWorkerRecovery({
  locale,
  evidence,
  action,
}: RecoveryView & { action?: ProjectAgentWorkerRecoveryAction }) {
  return action ? (
    <LocalRecovery key={action.scope} locale={locale} evidence={evidence} action={action} />
  ) : (
    <>
      <RecoveryEvidence locale={locale} evidence={evidence} />
      <RecoveryProofs locale={locale} details={recoveryDetails(evidence)} />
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

function RecoveryProofs({ locale, details }: { locale: string; details: RecoveryDetails }) {
  const copy = projectAgentRecoveryCopy(locale);
  const proofs = [...new Set(details.waitFor)].flatMap((entry) =>
    typeof entry === "string" && Object.hasOwn(copy.proofs, entry)
      ? [copy.proofs[entry as keyof typeof copy.proofs]]
      : [],
  );
  const coverage = details.coverage && copy.coverage[details.coverage];
  return (
    <>
      {coverage && <p className="m-0 text-xs leading-4 text-muted-foreground">{coverage}</p>}
      {proofs.length > 0 && (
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
      )}
    </>
  );
}

function LocalRecovery({
  locale,
  evidence,
  action,
}: RecoveryView & { action: ProjectAgentWorkerRecoveryAction }) {
  const copy = projectAgentRecoveryCopy(locale);
  const [check, setCheck] = useState<CheckState>();
  const pending = useRef(false);
  const overview = useRef<number | undefined>(undefined);
  const current = check && check.revision >= action.snapshot ? check : undefined;
  const checking = check?.status === "checking";
  const showChecking = useDelayedBusy(checking);

  useLayoutEffect(() => {
    overview.current = action.snapshot;
    return () => {
      overview.current = undefined;
    };
  }, [action.snapshot]);

  async function recheck() {
    if (
      overview.current !== action.snapshot ||
      pending.current ||
      current?.status === "unsupported" ||
      current?.status === "revoked"
    )
      return;
    const revision = action.issue();
    const isLatest = () => overview.current !== undefined && revision >= overview.current;
    pending.current = true;
    setCheck({ status: "checking", revision });
    try {
      const result = await action.request();
      if (!isLatest()) return;
      if (
        result &&
        typeof result === "object" &&
        "status" in result &&
        result.status === "unsupported"
      ) {
        setCheck({ status: "unsupported", revision });
      } else if (projectAgentRecoveryText(locale, result)) {
        setCheck({ status: "answered", evidence: result, revision });
        if (
          result &&
          typeof result === "object" &&
          "status" in result &&
          result.status === "verified"
        )
          action.refresh();
      } else {
        setCheck({ status: "failed", revision });
      }
    } catch (error) {
      if (overview.current === undefined) return;
      const { code } = extractProjectAgentFailure(error, locale);
      const lostTarget =
        code === "worker-not-assigned" ||
        code === "workspace_not_authorized" ||
        code === "access_changed" ||
        code === "access_ended";
      if (lostTarget) {
        setCheck({ status: "revoked", revision: overview.current });
        action.withdraw(code === "worker-not-assigned");
        action.refresh();
      } else if (isLatest()) {
        const unsupported =
          error instanceof Error && /(?:^|:\s*)unsupported_operation$/.test(error.message);
        setCheck({ status: unsupported ? "unsupported" : "failed", revision });
      }
    } finally {
      pending.current = false;
      if (overview.current !== undefined && !isLatest()) {
        setCheck((state) =>
          state?.status === "checking" && state.revision === revision ? undefined : state,
        );
      }
    }
  }

  if (current?.status === "revoked") return null;
  const displayedEvidence =
    current?.status === "answered"
      ? current.evidence
      : current?.status === "failed"
        ? undefined
        : evidence;
  const details = recoveryDetails(displayedEvidence);
  const { original } = details;
  const actionClass =
    "rounded px-1.5 py-0.5 text-xs font-medium text-primary-text hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:text-muted-foreground";
  return (
    <div data-worker-recovery="" className="flex flex-col items-start gap-1">
      <div role="status">
        {current?.status === "failed" && (
          <p className="m-0 text-xs leading-4 text-muted-foreground">{copy.failed}</p>
        )}
        <RecoveryEvidence locale={locale} evidence={displayedEvidence} />
      </div>
      <RecoveryProofs locale={locale} details={details} />
      {current?.status !== "unsupported" && (
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className={actionClass}
            aria-busy={checking}
            disabled={checking}
            onClick={() => void recheck()}
          >
            {showChecking && (
              <LoaderCircle
                aria-label={copy.checking}
                role="img"
                className="mr-1 inline size-3 animate-spin motion-reduce:animate-none"
              />
            )}
            {copy.recheck}
          </button>
          {original && !checking && typeof navigator.clipboard?.writeText === "function" && (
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
