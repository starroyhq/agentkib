import { normalizeProjectAgentLocale, type ProjectAgentLocale } from "./project-agent-reasons";

const copies = {
  "zh-CN": {
    recheck: "重新核验",
    checking: "正在核验…",
    failed: "暂时无法核验工位状态。",
    copyRequest: "复制原请求号",
    copied: "已复制原请求号",
    copyFailed: "无法复制原请求号",
    unknownBlocker: "工位所需的恢复证据尚未核实。",
    eligible: "核验通过，可在发送时接回原会话。",
    resident: "已确认会话连接。",
    oldBindingOutcome: "尚未核实旧任务的会话和原槽，也未确认旧工作已结束或失去写入权限。",
    waitingFor: "待核实的证据",
    coverage: {
      truncated: "仅核实了部分记录。",
      unavailable: "暂时无法读取待核实的记录。",
    },
    proofs: {
      "execution-identity": "旧任务对应的原生会话与执行记录",
      "parent-terminal": "旧任务的结束状态",
      "descendant-write-rights": "关联工作已失去冲突写入权限",
      "startup-no-revival": "启动原槽不会恢复旧工作",
      "resume-no-revival": "接回会话不会恢复旧工作",
    },
    reasons: {
      "old-binding-unverified": "尚未核实上次任务使用的会话及其原槽。",
      "old-outcome-unconfirmed": "尚未确认上次任务没有写入，或旧工作已结束且无法继续写入。",
      "derived-work-unverified": "尚未确认关联工作无法继续写入，且接回后不会恢复这些工作。",
      "first-write-unverified": "尚未核实首次发送没有写入原会话。",
      "binding-unverified": "尚未核实原指派和工作区。",
      "native-store-unverified": "尚未核实原会话的历史来源。",
      "ledger-unavailable": "暂时无法读取恢复所需的记录。",
      "repair-unconfirmed": "尚未确认上次关闭或接回的结果。",
      "settings-unverified": "接回时会话设置与保存的设置不一致。",
      "antigravity-login-required": "Antigravity 需要登录后才能接回原会话。",
      "session-unavailable": "Antigravity 暂时无法接回原会话。",
      "slot-startup-unverified": "尚未核实原槽的启动状态。",
      "connection-unverified": "尚未核实原槽连接仍有效。",
    },
  },
  "zh-Hant": {
    recheck: "重新核驗",
    checking: "正在核驗…",
    failed: "暫時無法核驗工位狀態。",
    copyRequest: "複製原請求編號",
    copied: "已複製原請求編號",
    copyFailed: "無法複製原請求編號",
    unknownBlocker: "工位所需的恢復證據尚未核實。",
    eligible: "核驗通過，可在傳送時接回原對話。",
    resident: "已確認對話連線。",
    oldBindingOutcome: "尚未核實舊任務的對話和原槽，也未確認舊工作已結束或失去寫入權限。",
    waitingFor: "待核實的證據",
    coverage: {
      truncated: "僅核實了部分記錄。",
      unavailable: "暫時無法讀取待核實的記錄。",
    },
    proofs: {
      "execution-identity": "舊任務對應的原生對話與執行記錄",
      "parent-terminal": "舊任務的結束狀態",
      "descendant-write-rights": "關聯工作已失去衝突寫入權限",
      "startup-no-revival": "啟動原槽不會恢復舊工作",
      "resume-no-revival": "接回對話不會恢復舊工作",
    },
    reasons: {
      "old-binding-unverified": "尚未核實上次任務使用的對話及其原槽。",
      "old-outcome-unconfirmed": "尚未確認上次任務沒有寫入，或舊工作已結束且無法繼續寫入。",
      "derived-work-unverified": "尚未確認關聯工作無法繼續寫入，且接回後不會恢復這些工作。",
      "first-write-unverified": "尚未核實首次傳送沒有寫入原對話。",
      "binding-unverified": "尚未核實原指派和工作區。",
      "native-store-unverified": "尚未核實原對話的歷史來源。",
      "ledger-unavailable": "暫時無法讀取恢復所需的記錄。",
      "repair-unconfirmed": "尚未確認上次關閉或接回的結果。",
      "settings-unverified": "接回時對話設定與儲存的設定不一致。",
      "antigravity-login-required": "Antigravity 需要登入後才能接回原對話。",
      "session-unavailable": "Antigravity 暫時無法接回原對話。",
      "slot-startup-unverified": "尚未核實原槽的啟動狀態。",
      "connection-unverified": "尚未核實原槽連線仍有效。",
    },
  },
  "en-US": {
    recheck: "Check again",
    checking: "Checking…",
    failed: "Unable to check the worker right now.",
    copyRequest: "Copy original request ID",
    copied: "Original request ID copied",
    copyFailed: "Unable to copy the original request ID",
    unknownBlocker: "The evidence needed to recover this worker is unconfirmed.",
    eligible: "Verified. Sending can reconnect to the original session.",
    resident: "Session connection verified.",
    oldBindingOutcome:
      "The original session and slot are unverified. Earlier work may still be able to write.",
    waitingFor: "Evidence still needed",
    coverage: {
      truncated: "Only some records could be checked.",
      unavailable: "The records to check are currently unreadable.",
    },
    proofs: {
      "execution-identity": "The native session and execution record for the earlier task",
      "parent-terminal": "Confirmation that the earlier task ended",
      "descendant-write-rights":
        "Confirmation that related work can no longer make conflicting writes",
      "startup-no-revival":
        "Confirmation that starting the original slot cannot revive earlier work",
      "resume-no-revival": "Confirmation that reconnecting cannot revive earlier work",
    },
    reasons: {
      "old-binding-unverified": "The session and slot used for the previous task are unverified.",
      "old-outcome-unconfirmed":
        "It is unclear whether the previous task made any changes or whether it has stopped and can no longer write.",
      "derived-work-unverified":
        "Related work may still be able to write or may resume after reconnection.",
      "first-write-unverified":
        "It is unconfirmed whether the first send wrote to the original session.",
      "binding-unverified": "The original assignment and workspace are unverified.",
      "native-store-unverified": "The source of the original session history is unverified.",
      "ledger-unavailable": "The records needed for recovery are currently unreadable.",
      "repair-unconfirmed": "The previous shutdown or reconnection is unconfirmed.",
      "settings-unverified":
        "The session settings returned on reconnect differ from the saved settings.",
      "antigravity-login-required": "Sign in to Antigravity to reconnect to the original session.",
      "session-unavailable": "Antigravity cannot reconnect to the original session right now.",
      "slot-startup-unverified": "Startup of the original slot is unverified.",
      "connection-unverified": "The original slot connection is unverified.",
    },
  },
  "ja-JP": {
    recheck: "再確認",
    checking: "確認中…",
    failed: "現在、Worker の状態を確認できません。",
    copyRequest: "元のリクエスト ID をコピー",
    copied: "元のリクエスト ID をコピーしました",
    copyFailed: "元のリクエスト ID をコピーできません",
    unknownBlocker: "この Worker の復旧に必要な証拠を確認できていません。",
    eligible: "確認済みです。送信時に元のセッションへ再接続できます。",
    resident: "セッションの接続を確認しました。",
    oldBindingOutcome:
      "前のタスクのセッションと元のスロットは未確認です。前の処理がまだ書き込める可能性があります。",
    waitingFor: "確認が必要な情報",
    coverage: {
      truncated: "一部の記録のみ確認できました。",
      unavailable: "確認が必要な記録を現在読み取れません。",
    },
    proofs: {
      "execution-identity": "前のタスクのネイティブセッションと実行記録",
      "parent-terminal": "前のタスクが終了したこと",
      "descendant-write-rights": "関連するタスクが競合する書き込みを行えないこと",
      "startup-no-revival": "元のスロットの起動で前の処理が再開しないこと",
      "resume-no-revival": "再接続で前の処理が再開しないこと",
    },
    reasons: {
      "old-binding-unverified": "前のタスクで使ったセッションと元のスロットを確認できていません。",
      "old-outcome-unconfirmed":
        "前のタスクが何も書き込まなかったか、処理が終了して書き込めなくなったかを確認できていません。",
      "derived-work-unverified":
        "関連する処理が引き続き書き込めるか、再接続後に再開する可能性があります。",
      "first-write-unverified": "最初の送信で元のセッションに書き込まれたかを確認できていません。",
      "binding-unverified": "元の割り当てとワークスペースを確認できていません。",
      "native-store-unverified": "元のセッション履歴の取得元を確認できていません。",
      "ledger-unavailable": "復旧に必要な記録を現在読み取れません。",
      "repair-unconfirmed": "前回の終了または再接続の結果を確認できていません。",
      "settings-unverified": "再接続したセッションの設定が保存済みの設定と一致しません。",
      "antigravity-login-required":
        "元のセッションに再接続するには、Antigravity にログインしてください。",
      "session-unavailable": "現在、Antigravity は元のセッションに再接続できません。",
      "slot-startup-unverified": "元のスロットの起動状態を確認できていません。",
      "connection-unverified": "元のスロットへの接続を確認できていません。",
    },
  },
} satisfies Record<
  ProjectAgentLocale,
  { reasons: Record<string, string> } & Record<string, string | Record<string, string>>
>;

export function projectAgentRecoveryCopy(locale: string) {
  return copies[normalizeProjectAgentLocale(locale)];
}

export function projectAgentRecoveryText(locale: string, value: unknown): string | undefined {
  if (!value || typeof value !== "object" || !("status" in value)) return undefined;
  const copy = projectAgentRecoveryCopy(locale);
  if (value.status === "verified" && "attachment" in value) {
    if (value.attachment === "resident") return copy.resident;
    if (value.attachment === "eligible-for-send" || value.attachment === "eligible-for-recovery")
      return copy.eligible;
  }
  if (value.status !== "blocked") return undefined;
  const blocker = "blocker" in value ? value.blocker : undefined;
  if (!blocker || typeof blocker !== "object" || !("reason" in blocker)) return copy.unknownBlocker;
  const reason = blocker.reason;
  if (
    reason === "old-binding-unverified" &&
    "outcomeUnconfirmed" in blocker &&
    blocker.outcomeUnconfirmed === true
  )
    return copy.oldBindingOutcome;
  return typeof reason === "string" && Object.hasOwn(copy.reasons, reason)
    ? copy.reasons[reason as keyof typeof copy.reasons]
    : copy.unknownBlocker;
}
