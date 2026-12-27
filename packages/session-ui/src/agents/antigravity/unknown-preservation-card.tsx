import { useClipboardFeedback } from "../../message-actions";
import { projectAgentReasonPhrase } from "../../project-agent-reasons";
import { useState } from "react";
import type {
  UnknownPreservationProjection,
  UnknownPreservationState,
} from "./unknown-preservation-adapter";

type Locale = "zh-CN" | "zh-Hant" | "en-US" | "ja-JP";

const copy: Record<
  Locale,
  Record<
    | UnknownPreservationState
    | "copy"
    | "copied"
    | "newIntent"
    | "recheck"
    | "send"
    | "risk"
    | "riskConfirm"
    | "version"
    | "integrity"
    | "related"
    | "mime"
    | "size"
    | "hash"
    | "preservationReason"
    | "capabilityReason"
    | "preservationSource"
    | "observationWindow"
    | "copyOnly",
    string
  >
> = {
  "zh-CN": {
    "unknown-unproven": "发送结果未确认",
    "unknown-fenced": "来源或宿主已变化，当前只能查看",
    "observed-but-unsettled": "发现相关活动，但尚不能证明属于这次发送",
    "awaiting-explicit-action": "原消息仍可能已写入",
    "manual-hold": "需要人工核验，系统未自动重发",
    copy: "复制",
    copied: "已复制",
    newIntent: "作为新请求发送",
    recheck: "重新核验",
    send: "发送",
    risk: "原消息可能已经写入，继续发送可能造成第二次执行。",
    riskConfirm: "我已知悉可能重复执行",
    version: "证据版本",
    integrity: "读取完整性",
    related: "相关活动（未归属）",
    mime: "类型",
    size: "大小",
    hash: "校验摘要",
    preservationReason: "保全原因",
    capabilityReason: "能力状态",
    preservationSource: "来源事实",
    observationWindow: "观察窗口",
    copyOnly: "附件或引用只能以只读方式保留，请复制后手动加入新会话。",
  },
  "zh-Hant": {
    "unknown-unproven": "傳送結果未確認",
    "unknown-fenced": "來源或主機已變更，目前只能檢視",
    "observed-but-unsettled": "發現相關活動，但尚不能證明屬於這次傳送",
    "awaiting-explicit-action": "原訊息可能已寫入",
    "manual-hold": "需要人工核驗，系統未自動重新傳送",
    copy: "複製",
    copied: "已複製",
    newIntent: "作為新請求傳送",
    recheck: "重新核驗",
    send: "傳送",
    risk: "原訊息可能已寫入，繼續傳送可能造成第二次執行。",
    riskConfirm: "我已知悉可能重複執行",
    version: "證據版本",
    integrity: "讀取完整性",
    related: "相關活動（未歸屬）",
    mime: "類型",
    size: "大小",
    hash: "校驗摘要",
    preservationReason: "保全原因",
    capabilityReason: "能力狀態",
    preservationSource: "來源事實",
    observationWindow: "觀察窗口",
    copyOnly: "附件或引用僅能以唯讀方式保留，請複製後手動加入新會話。",
  },
  "en-US": {
    "unknown-unproven": "Send outcome unconfirmed",
    "unknown-fenced": "The source or host changed. This session is view-only.",
    "observed-but-unsettled":
      "Related activity was found, but it cannot be attributed to this send.",
    "awaiting-explicit-action": "The original message may have been written",
    "manual-hold": "Manual verification is needed. Nothing was resent automatically.",
    copy: "Copy",
    copied: "Copied",
    newIntent: "Send as a new request",
    recheck: "Recheck",
    send: "Send",
    risk: "The original message may have been written. Sending again may run it twice.",
    riskConfirm: "I understand it may run twice",
    version: "Evidence version",
    integrity: "Read integrity",
    related: "Related activity (unattributed)",
    mime: "Type",
    size: "Size",
    hash: "Integrity summary",
    preservationReason: "Preservation reason",
    capabilityReason: "Capability state",
    preservationSource: "Source fact",
    observationWindow: "Observation window",
    copyOnly:
      "Attachments or references are read-only here. Copy them into a new session manually.",
  },
  "ja-JP": {
    "unknown-unproven": "送信結果を確認できません",
    "unknown-fenced": "ソースまたはホストが変わったため、このセッションは閲覧のみです",
    "observed-but-unsettled": "関連する活動は見つかりましたが、この送信のものとは確認できません",
    "awaiting-explicit-action": "元のメッセージは書き込まれた可能性があります",
    "manual-hold": "手動確認が必要です。自動的に再送信していません",
    copy: "コピー",
    copied: "コピーしました",
    newIntent: "新しいリクエストとして送信",
    recheck: "再確認",
    send: "送信",
    risk: "元のメッセージは書き込まれた可能性があります。再送すると二重実行になる場合があります。",
    riskConfirm: "二重実行の可能性を理解しました",
    version: "証拠バージョン",
    integrity: "読み取り完全性",
    related: "関連アクティビティ（未帰属）",
    mime: "種類",
    size: "サイズ",
    hash: "整合性サマリー",
    preservationReason: "保全理由",
    capabilityReason: "能力状態",
    preservationSource: "ソース事実",
    observationWindow: "観測ウィンドウ",
    copyOnly:
      "添付ファイルや引用は読み取り専用です。コピーして新しいセッションに手動で追加してください。",
  },
};

function words(locale: string) {
  return copy[(locale as Locale) in copy ? (locale as Locale) : "en-US"];
}

export interface UnknownPreservationCardProps {
  projection: UnknownPreservationProjection;
  locale: string;
  onNewIntent?: () => void;
  onRecheck?: () => void;
}

/** Fixture-driven preservation surface. Ordinary send controls stay read-only here. */
export function UnknownPreservationCard({
  projection,
  locale,
  onNewIntent,
  onRecheck,
}: UnknownPreservationCardProps) {
  const c = words(locale);
  const reasonPhrase = (code: string) => projectAgentReasonPhrase(locale, code);
  const { feedback, copyText } = useClipboardFeedback();
  const draft = projection.draft;
  const hasDraft = !!draft?.text.length || !!draft?.items.length;
  const canNewIntent =
    projection.explicitNewIntentAvailable &&
    projection.continuationAvailable !== false &&
    !!onNewIntent &&
    hasDraft;
  const riskKey = JSON.stringify([
    projection.state,
    projection.requestId,
    projection.evidenceVersion,
    projection.unknownSince,
    projection.observationSequence,
    projection.source,
    projection.reason,
    projection.preservationReason,
    projection.capabilityReason,
    projection.preservationSource,
    projection.observationWindow,
    projection.version,
    projection.integrity,
    draft?.text,
    draft?.items.map((item) => [
      item.id,
      item.label,
      item.kind,
      item.mime,
      item.size,
      item.hash,
      item.version,
    ]),
    projection.relatedContent?.map((item) => [
      item.id,
      item.label,
      item.kind,
      item.mime,
      item.size,
      item.hash,
      item.version,
      item.observed,
    ]),
  ]);
  const [acknowledgedRiskKey, setAcknowledgedRiskKey] = useState<string>();
  const riskAcknowledged = acknowledgedRiskKey === riskKey;
  const canRecheck =
    projection.state === "manual-hold" && projection.recheckAvailable && !!onRecheck;

  return (
    <div
      data-session-preservation-root=""
      data-session-preservation-state={projection.state}
      className="mx-auto flex w-full max-w-3xl flex-col gap-2 rounded-2xl border border-amber-500/30 bg-amber-50 p-3 text-amber-950 dark:bg-amber-500/10 dark:text-amber-100"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p role="status" className="font-medium">
            {c[projection.state]}
          </p>
          {projection.source && (
            <p data-session-preservation-source="" className="mt-1 text-xs opacity-80">
              {projection.source}
            </p>
          )}
          {projection.preservationSource && (
            <p
              data-session-preservation-source-fact=""
              aria-label={c.preservationSource}
              className="mt-1 text-xs opacity-80"
            >
              {c.preservationSource}: {projection.preservationSource}
            </p>
          )}
          {projection.preservationReason && (
            <p
              data-session-preservation-reason=""
              aria-label={c.preservationReason}
              className="mt-1 text-xs opacity-80"
            >
              {c.preservationReason}: {reasonPhrase(projection.preservationReason)}
            </p>
          )}
          {projection.capabilityReason && (
            <p
              data-session-preservation-capability=""
              aria-label={c.capabilityReason}
              className="mt-1 text-xs opacity-80"
            >
              {c.capabilityReason}: {reasonPhrase(projection.capabilityReason)}
            </p>
          )}
          {projection.observationWindow && (
            <p
              data-session-preservation-observation-window=""
              aria-label={c.observationWindow}
              className="mt-1 text-xs opacity-80"
            >
              {c.observationWindow}: {projection.observationWindow}
            </p>
          )}
          {projection.version && (
            <p
              data-session-preservation-version=""
              aria-label={c.version}
              className="mt-1 text-xs opacity-80"
            >
              {c.version}: {projection.version}
            </p>
          )}
          {projection.integrity && (
            <p
              data-session-preservation-integrity=""
              aria-label={c.integrity}
              className="mt-1 text-xs opacity-80"
            >
              {c.integrity}: {projection.integrity}
            </p>
          )}
          {projection.reason && <p className="mt-1 text-xs opacity-80">{projection.reason}</p>}
        </div>
        {canRecheck && (
          <button
            type="button"
            data-session-preservation-action="recheck"
            className="shrink-0 rounded-md border border-current/30 px-2 py-1 text-xs"
            onClick={onRecheck}
          >
            {c.recheck}
          </button>
        )}
      </div>

      {hasDraft && (
        <div
          data-session-preservation-draft=""
          className="rounded-xl border border-current/15 bg-background/50 p-2"
        >
          <div className="max-h-40 overflow-auto whitespace-pre-wrap text-sm">
            {draft?.text}
            {draft?.items.length ? (
              <ul className="mt-2 list-disc pl-5">
                {draft.items.map((item) => (
                  <li
                    key={item.id}
                    role="listitem"
                    aria-label={item.label}
                    data-session-preservation-item-kind={item.kind}
                  >
                    {item.label}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <button
            type="button"
            data-session-preservation-action="send"
            disabled
            className="mt-2 rounded-md border border-current/30 px-2 py-1 text-xs opacity-50"
          >
            {c.send}
          </button>
          {!!draft?.text && (
            <button
              type="button"
              data-session-preservation-action="copy"
              className="mt-2 rounded-md border border-current/30 px-2 py-1 text-xs"
              onClick={() => void copyText(draft.text)}
            >
              {feedback ? (feedback === "copied" ? c.copied : c.copy) : c.copy}
            </button>
          )}
        </div>
      )}

      {projection.state === "observed-but-unsettled" && projection.relatedContent?.length ? (
        <section
          data-session-preservation-related=""
          aria-label={c.related}
          className="rounded-xl border border-current/15 bg-background/50 p-2"
        >
          <p className="text-xs font-medium">{c.related}</p>
          <ul className="mt-1 list-disc pl-5 text-xs">
            {projection.relatedContent.map((item) => (
              <li
                key={item.id}
                role="listitem"
                aria-label={item.label}
                data-session-preservation-related-item=""
              >
                <span>{item.label}</span>
                {item.mime && (
                  <span data-session-preservation-item-mime aria-label={`${c.mime}: ${item.mime}`}>
                    {` · ${c.mime}: ${item.mime}`}
                  </span>
                )}
                {item.size !== undefined && (
                  <span data-session-preservation-item-size aria-label={`${c.size}: ${item.size}`}>
                    {` · ${c.size}: ${item.size}`}
                  </span>
                )}
                {item.hash && (
                  <span data-session-preservation-item-hash aria-label={`${c.hash}: ${item.hash}`}>
                    {` · ${c.hash}: ${item.hash}`}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {projection.state === "awaiting-explicit-action" && hasDraft && (
        <p className="text-xs opacity-80">{c["awaiting-explicit-action"]}</p>
      )}

      {projection.continuationAvailable === false && hasDraft && (
        <p data-session-preservation-copy-only="" className="text-xs opacity-80">
          {c.copyOnly}
        </p>
      )}

      {canNewIntent && (
        <p
          id="session-preservation-risk"
          data-session-preservation-risk=""
          className="text-xs opacity-80"
        >
          {c.risk}
        </p>
      )}

      {canNewIntent && (
        <div className="flex flex-col items-start gap-2">
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              data-session-preservation-risk-confirm=""
              checked={riskAcknowledged}
              onChange={(event) =>
                setAcknowledgedRiskKey(event.target.checked ? riskKey : undefined)
              }
            />
            {c.riskConfirm}
          </label>
          <button
            type="button"
            data-session-preservation-action="new-intent"
            aria-describedby="session-preservation-risk"
            disabled={!riskAcknowledged}
            className="self-start rounded-md bg-amber-700 px-2.5 py-1.5 text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
            onClick={onNewIntent}
          >
            {c.newIntent}
          </button>
        </div>
      )}
    </div>
  );
}
