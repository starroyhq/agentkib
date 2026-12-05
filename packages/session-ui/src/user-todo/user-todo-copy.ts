type UserTodoCopy = {
  groupTitle: string;
  archive: string;
  empty: string;
  pendingTitle: string;
  workspace: string;
  loadFailed: string;
  retry: string;
  more: string;
  kind: { decision: string; authorize: string; action: string; forward: string };
  blocking: string;
  onBehalfOf: string;
  original: string;
  leadNote: string;
  viewSource: string;
  sourceRemoved: string;
  recommended: string;
  custom: string;
  defer: string;
  submit: string;
  complete: string;
  reopen: string;
  copy: string;
  copied: string;
  copyFailed: string;
  delivering: string;
  notDelivered: string;
  chosenUnconfirmed: string;
  outcomeUnconfirmed: string;
  contentUpdated: string;
  saveFailed: string;
  notWritten: string;
  doneByUser: string;
  doneByLead: string;
  stale: string;
  withdrawn: string;
};

const copy: Record<"zh-CN" | "zh-Hant" | "en-US" | "ja-JP", UserTodoCopy> = {
  "zh-CN": {
    groupTitle: "待办",
    archive: "已结档案",
    empty: "暂无待办",
    pendingTitle: "等待审批 / 提问",
    workspace: "工作区",
    loadFailed: "读取失败",
    retry: "重试",
    more: "加载更多",
    kind: { decision: "拍板", authorize: "授权", action: "动手", forward: "转发" },
    blocking: "正挡着活",
    onBehalfOf: "主控代提交",
    original: "原话",
    leadNote: "主控附注",
    viewSource: "看原对话",
    sourceRemoved: "来源已解除",
    recommended: "推荐",
    custom: "自定义决定",
    defer: "暂不决定",
    submit: "提交决定",
    complete: "完成",
    reopen: "重新打开",
    copy: "复制",
    copied: "已复制",
    copyFailed: "复制失败",
    delivering: "送达中",
    notDelivered: "未送达",
    chosenUnconfirmed: "已选 · 送达未确认",
    outcomeUnconfirmed: "结果未确认",
    contentUpdated: "内容已更新",
    saveFailed: "操作失败",
    notWritten: "未回写",
    doneByUser: "已完成",
    doneByLead: "主控核实完成",
    stale: "已过时",
    withdrawn: "已撤回",
  },
  "zh-Hant": {
    groupTitle: "待辦",
    archive: "已結檔案",
    empty: "暫無待辦",
    pendingTitle: "等待審批 / 提問",
    workspace: "工作區",
    loadFailed: "讀取失敗",
    retry: "重試",
    more: "載入更多",
    kind: { decision: "拍板", authorize: "授權", action: "動手", forward: "轉發" },
    blocking: "正擋進度",
    onBehalfOf: "主控代提交",
    original: "原話",
    leadNote: "主控附註",
    viewSource: "看原對話",
    sourceRemoved: "來源已解除",
    recommended: "推薦",
    custom: "自訂決定",
    defer: "暫不決定",
    submit: "提交決定",
    complete: "完成",
    reopen: "重新開啟",
    copy: "複製",
    copied: "已複製",
    copyFailed: "複製失敗",
    delivering: "送達中",
    notDelivered: "未送達",
    chosenUnconfirmed: "已選 · 送達未確認",
    outcomeUnconfirmed: "結果未確認",
    contentUpdated: "內容已更新",
    saveFailed: "操作失敗",
    notWritten: "未回寫",
    doneByUser: "已完成",
    doneByLead: "主控核實完成",
    stale: "已過時",
    withdrawn: "已撤回",
  },
  "en-US": {
    groupTitle: "To-dos",
    archive: "Resolved",
    empty: "No to-dos",
    pendingTitle: "Waiting for approval / answer",
    workspace: "Workspace",
    loadFailed: "Couldn’t load",
    retry: "Retry",
    more: "Load more",
    kind: { decision: "Decision", authorize: "Approval", action: "Action", forward: "Forward" },
    blocking: "Blocking",
    onBehalfOf: "Via Lead",
    original: "Original",
    leadNote: "Lead note",
    viewSource: "View thread",
    sourceRemoved: "Source ended",
    recommended: "Recommended",
    custom: "Custom decision",
    defer: "Defer",
    submit: "Submit",
    complete: "Done",
    reopen: "Reopen",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Couldn’t copy",
    delivering: "Delivering",
    notDelivered: "Not delivered",
    chosenUnconfirmed: "Chosen · Delivery unconfirmed",
    outcomeUnconfirmed: "Outcome unconfirmed",
    contentUpdated: "Updated",
    saveFailed: "Action failed",
    notWritten: "Not sent back",
    doneByUser: "Done",
    doneByLead: "Closed by Lead",
    stale: "Stale",
    withdrawn: "Withdrawn",
  },
  "ja-JP": {
    groupTitle: "やること",
    archive: "完了履歴",
    empty: "やることなし",
    pendingTitle: "承認 / 回答待ち",
    workspace: "ワークスペース",
    loadFailed: "読み込み失敗",
    retry: "再試行",
    more: "さらに読み込む",
    kind: { decision: "判断", authorize: "承認", action: "手動対応", forward: "転送" },
    blocking: "進行停止中",
    onBehalfOf: "主控代理",
    original: "原文",
    leadNote: "主控メモ",
    viewSource: "元の会話へ",
    sourceRemoved: "元の主控解除",
    recommended: "おすすめ",
    custom: "自由回答",
    defer: "後で決める",
    submit: "決定を送信",
    complete: "完了",
    reopen: "再開",
    copy: "コピー",
    copied: "コピー済み",
    copyFailed: "コピー失敗",
    delivering: "送信中",
    notDelivered: "未送信",
    chosenUnconfirmed: "選択済・送信未確認",
    outcomeUnconfirmed: "結果未確認",
    contentUpdated: "内容が更新されました",
    saveFailed: "操作失敗",
    notWritten: "未返信",
    doneByUser: "完了",
    doneByLead: "主控確認済み",
    stale: "期限切れ",
    withdrawn: "取り下げ",
  },
};

export function userTodoCopy(locale: string): UserTodoCopy {
  if (locale === "zh-Hant" || locale === "zh-TW" || locale === "zh-HK") return copy["zh-Hant"];
  if (locale.startsWith("zh")) return copy["zh-CN"];
  return copy[locale.startsWith("ja") ? "ja-JP" : "en-US"];
}
