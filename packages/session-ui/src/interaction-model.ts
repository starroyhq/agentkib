import { approvalRequiresFullCard, type SessionApprovalKind } from "@agentkib/web-client";
import {
  namedApprovalChoices,
  nativeApprovalChoices,
  networkHost,
  resolveApprovalPresentation,
  type LegacyApproval,
} from "./agents/session-approvals";
import { fillCopy, object, strings, text } from "./interaction-text";
import type { SessionSurface } from "./session-surface-copy";

export { fillCopy } from "./interaction-text";

export type InteractionLocale = "zh-CN" | "zh-Hant" | "en-US" | "ja-JP";

/** Only recognized final markers are display metadata. Callers still submit the original label. */
export function splitRecommendedOptionLabel(label: string) {
  const match = /\s*(?:\((?:推荐|推薦|推奨|Recommended)\)|（(?:推荐|推薦|推奨)）)$/u.exec(label);
  return match?.index ? { label: label.slice(0, match.index), recommended: true } : { label };
}

/** The fields of an approval the card reads; web-client's `Approval` satisfies it. */
export interface InteractionApproval {
  requestId: string | number;
  turnId: string;
  method: string;
  presentation?: SessionApprovalKind;
  toolName?: string;
  input?: unknown;
  context?: { description?: unknown; decisionReason?: unknown };
  toolCall?: unknown;
  options?: { optionId: string; name: string; kind: string }[];
  command?: unknown;
  cwd?: string | null;
  changes?: unknown;
  availableDecisions: string[];
  supported: boolean;
  unsupportedReason?: string | null;
  decisionOptions?: {
    id: string;
    label: string;
    decision: unknown;
    scope: "once" | "session" | "persistent";
  }[];
  requestContext?: Record<string, unknown>;
  proposedExecpolicyAmendment?: string[] | null;
  unsupportedMetadata?: { field: string; type: string }[];
}

/** The fields of a question request the card reads; web-client's `UserQuestionRequest` satisfies it. */
export interface InteractionQuestionRequest {
  requestId: string | number;
  turnId: string;
  supported: boolean;
  questions: {
    id: string;
    header?: string;
    question: string;
    options: { label: string; description?: string; preview?: string }[];
    isSecret?: boolean;
    secret?: boolean;
    multiSelect: boolean;
    allowCustom: boolean;
  }[];
}

// Titles, labels and option names follow the Codex app's own approval and question cards
// (its zh-CN, zh-Hant, en and ja language packs), with "conversation" written as AgentKib's "session".
const copy = {
  "zh-CN": {
    waitingApproval: "等待审批",
    waitingAnswer: "有问题待回答",
    answeredQuestion: "问题已回答",
    question: "问题",
    recommended: "推荐",
    multiSelectTag: "多选",
    details: "详情",
    collapse: "收起",
    expand: "展开",
    previous: "上一项",
    next: "下一项",
    nextQuestion: "下一步",
    back: "上一题",
    send: "发送",
    otherPlaceholder: "或自行撰写回复",
    replyPlaceholder: "回复…",
    note: "备注",
    notePlaceholder: "补充备注（可选）",
    showSecret: "显示内容",
    hideSecret: "隐藏内容",
    sending: "正在发送",
    commandTitle: "是否要让 {agent} 运行此命令？",
    longRuleOnce: "命令可以执行一次。",
    longRuleUnavailable: "规则参数过长，本次不能保存规则",
    longRuleCancel: "取消并停止本轮",
    filesTitle: "允许 {agent} 编辑以下文件吗？",
    networkTitle: "允许 {agent} 与 {host} 建立连接？",
    permissionsTitle: "{agent} 请求权限",
    toolTitle: "是否允许 {agent} 使用 {tool}？",
    mcpTitle: "{server} 需要你处理",
    mcpToolTitle: "是否允许 {server} 运行 {tool} 工具？",
    unknownTitle: "{agent} 有一个请求需要处理",
    unknownTool: "未知工具",
    terminal: "终端",
    fileEdits: "编辑文件",
    parameters: "参数",
    reason: "原因：",
    needs: "需要：",
    listSeparator: "、",
    runsIn: "在 {path} 中运行",
    moreFiles: "还有 {count} 个文件",
    needNetwork: "访问网络",
    needRead: "读取 {path}",
    needWrite: "写入 {path}",
    needDeny: "禁止访问 {path}",
    needRoot: "授权目录 {path}",
    allowOnce: "允许一次",
    allowSession: "允许此会话",
    alwaysAllow: "始终允许",
    alwaysDeny: "始终拒绝",
    deny: "拒绝",
    allow: "允许",
    moreOptions: "更多选项",
    accept: "接受",
    allowTurn: "允许本轮",
    allowAllEdits: "允许所有修改",
    denyAndStop: "拒绝并停止本轮",
    sessionCommandDetail: "本会话中这条命令不再询问",
    persistentCommandDetail: "以后以 {command} 开头的命令都不再询问",
    allEditsDetail: "本会话中这次及之后的文件编辑都不再询问",
    networkAllowDetail: "以后连接 {host} 不再询问",
    networkDenyDetail: "以后连接 {host} 直接拒绝",
    networkReason: "{host} 不在当前网络允许列表中",
    declineContinues: "拒绝后 {agent} 继续本轮",
    unsupportedOption: "这台电脑提供的这个选项暂不支持",
    sendFailed: "未送达",
    requestExpired: "已失效",
    handledElsewhere: "已在别处处理",
    uncertain: "核对中",
    outcomeUnconfirmed: "结果未确认",
    handled: "已处理",
    answeredElsewhere: "已在 {agent} 中处理",
    noApprovePermission: "这次访问没有审批权限，请在电脑上处理",
    noSendPermission: "这次访问没有回答权限，请在电脑上处理",
    unsupported: "AgentKib 还不能处理这类请求，请在 {agent} 中处理",
    terminalOccupied: "终端占用中",
    declineOnly: "需要填写表单或打开链接，AgentKib 还不支持",
    unavailableQuestion: "此问题已失效或暂时无法回答",
    tooLong: "每条回答最多 4096 个字符且不超过 8192 个 UTF-8 字节，请缩短回答。",
    noteTooLong: "每条备注不超过 8192 个 UTF-8 字节，请缩短备注",
    duplicate: "自定义回答与已选选项重复，请修改或取消重复项。",
    tooLarge: "回答总量超过请求上限，请减少选项或缩短回答。",
  },
  "zh-Hant": {
    waitingApproval: "等待核准",
    waitingAnswer: "有問題待回答",
    answeredQuestion: "問題已回答",
    question: "問題",
    recommended: "推薦",
    multiSelectTag: "多選",
    details: "詳細資料",
    collapse: "收合",
    expand: "展開",
    previous: "上一項",
    next: "下一項",
    nextQuestion: "下一步",
    back: "上一題",
    send: "傳送",
    otherPlaceholder: "或自行輸入回覆",
    replyPlaceholder: "回覆…",
    note: "備註",
    notePlaceholder: "補充備註（選填）",
    showSecret: "顯示內容",
    hideSecret: "隱藏內容",
    sending: "正在傳送",
    commandTitle: "你想要 {agent} 執行此命令嗎？",
    longRuleOnce: "指令可以執行一次。",
    longRuleUnavailable: "規則參數過長，這次無法儲存規則",
    longRuleCancel: "取消並停止本輪",
    filesTitle: "是否允許 {agent} 編輯下列檔案？",
    networkTitle: "允許 {agent} 連線到 {host} 嗎？",
    permissionsTitle: "{agent} 請求權限",
    toolTitle: "是否允許 {agent} 使用 {tool}？",
    mcpTitle: "{server} 需要你處理",
    mcpToolTitle: "允許 {server} 執行 {tool} 工具嗎？",
    unknownTitle: "{agent} 有一個請求需要處理",
    unknownTool: "未知工具",
    terminal: "終端機",
    fileEdits: "編輯檔案",
    parameters: "參數",
    reason: "原因：",
    needs: "需要：",
    listSeparator: "、",
    runsIn: "在 {path} 中執行",
    moreFiles: "還有 {count} 個檔案",
    needNetwork: "存取網路",
    needRead: "讀取 {path}",
    needWrite: "寫入 {path}",
    needDeny: "禁止存取 {path}",
    needRoot: "授權目錄 {path}",
    allowOnce: "允許一次",
    allowSession: "允許此對話",
    alwaysAllow: "一律允許",
    alwaysDeny: "一律拒絕",
    deny: "拒絕",
    allow: "允許",
    moreOptions: "更多選項",
    accept: "接受",
    allowTurn: "允許本輪",
    allowAllEdits: "允許所有編輯",
    denyAndStop: "拒絕並停止本輪",
    sessionCommandDetail: "此對話中這條命令不再詢問",
    persistentCommandDetail: "以後以 {command} 開頭的命令都不再詢問",
    allEditsDetail: "允許本次及此對話日後的檔案編輯，不再詢問",
    networkAllowDetail: "以後連線到 {host} 不再詢問",
    networkDenyDetail: "以後連線到 {host} 直接拒絕",
    networkReason: "{host} 不在目前的網路允許清單中",
    declineContinues: "拒絕後 {agent} 會繼續本輪",
    unsupportedOption: "這台電腦提供的這個選項暫不支援",
    sendFailed: "未送達",
    requestExpired: "已失效",
    handledElsewhere: "已在別處處理",
    uncertain: "核對中",
    outcomeUnconfirmed: "結果未確認",
    handled: "已處理",
    answeredElsewhere: "已在 {agent} 中處理",
    noApprovePermission: "這次存取沒有核准權限，請在電腦上處理",
    noSendPermission: "這次存取沒有回答權限，請在電腦上處理",
    unsupported: "AgentKib 尚無法處理這類請求，請在 {agent} 中處理",
    terminalOccupied: "終端機佔用中",
    declineOnly: "需要填寫表單或開啟連結，AgentKib 尚不支援",
    unavailableQuestion: "此問題已失效或暫時無法回答",
    tooLong: "每條回答最多 4096 個字元且不超過 8192 個 UTF-8 位元組，請縮短回答。",
    noteTooLong: "每條備註不超過 8192 個 UTF-8 位元組，請縮短備註",
    duplicate: "自訂回答與已選選項重複，請修改或取消重複項。",
    tooLarge: "回答總量超過請求上限，請減少選項或縮短回答。",
  },
  "en-US": {
    waitingApproval: "Approval required",
    waitingAnswer: "Question waiting",
    answeredQuestion: "Question answered",
    question: "Question",
    recommended: "Recommended",
    multiSelectTag: "Multi-select",
    details: "Details",
    collapse: "Collapse",
    expand: "Expand",
    previous: "Previous",
    next: "Next",
    nextQuestion: "Next",
    back: "Back",
    send: "Send",
    otherPlaceholder: "Or write your own response",
    replyPlaceholder: "Reply…",
    note: "Note",
    notePlaceholder: "Add a note (optional)",
    showSecret: "Show",
    hideSecret: "Hide",
    sending: "Sending",
    commandTitle: "Do you want {agent} to run this command?",
    longRuleOnce: "You can run the command once. ",
    longRuleUnavailable: "A rule argument is too long to save the rule",
    longRuleCancel: "Cancel and stop this turn",
    filesTitle: "Allow {agent} to edit the following files?",
    networkTitle: "Allow {agent} to connect to {host}?",
    permissionsTitle: "{agent} is asking for permissions",
    toolTitle: "Allow {agent} to use {tool}?",
    mcpTitle: "{server} needs your input",
    mcpToolTitle: "Allow {server} to run {tool} tool?",
    unknownTitle: "{agent} has a request for you",
    unknownTool: "Unknown tool",
    terminal: "Terminal",
    fileEdits: "Edit files",
    parameters: "Parameters",
    reason: "Reason: ",
    needs: "Needs: ",
    listSeparator: ", ",
    runsIn: "Runs in {path}",
    moreFiles: "{count} more files",
    needNetwork: "network access",
    needRead: "read {path}",
    needWrite: "write {path}",
    needDeny: "no access to {path}",
    needRoot: "granted folder {path}",
    allowOnce: "Allow once",
    allowSession: "Allow for this session",
    alwaysAllow: "Always allow",
    alwaysDeny: "Always deny",
    deny: "Deny",
    allow: "Allow",
    moreOptions: "More options",
    accept: "Accept",
    allowTurn: "Allow for this turn",
    allowAllEdits: "Allow all edits",
    denyAndStop: "Deny and stop this turn",
    sessionCommandDetail: "Don't ask again for this command in this session",
    persistentCommandDetail: "Don't ask again for commands that start with {command}",
    allEditsDetail: "Allow this and future file edits in this session without asking again",
    networkAllowDetail: "Don't ask again before connecting to {host}",
    networkDenyDetail: "Always refuse connections to {host}",
    networkReason: "{host} isn't on the current network allowlist",
    declineContinues: "{agent} continues this turn after you deny",
    unsupportedOption: "This computer offered an option AgentKib doesn't support yet",
    sendFailed: "Not delivered",
    requestExpired: "Expired",
    handledElsewhere: "Handled elsewhere",
    uncertain: "Checking",
    outcomeUnconfirmed: "Outcome unconfirmed",
    handled: "Handled",
    answeredElsewhere: "Handled in {agent}",
    noApprovePermission: "This access can't approve requests. Handle it on the computer.",
    noSendPermission: "This access can't answer questions. Handle it on the computer.",
    unsupported: "AgentKib can't handle this request yet. Handle it in {agent}.",
    terminalOccupied: "Terminal active",
    declineOnly: "This needs a form or a link, which AgentKib doesn't support yet",
    unavailableQuestion: "This question is no longer available or cannot be answered now",
    tooLong:
      "Each answer must fit within 4096 characters and 8192 UTF-8 bytes. Shorten your answer.",
    noteTooLong: "Each note must fit within 8192 UTF-8 bytes. Shorten your note",
    duplicate: "The custom answer duplicates a selected option. Change or deselect it.",
    tooLarge: "The answers exceed the request limit. Select fewer options or shorten your answers.",
  },
  "ja-JP": {
    waitingApproval: "承認待ち",
    waitingAnswer: "回答待ちの質問",
    answeredQuestion: "回答済みの質問",
    question: "質問",
    recommended: "推奨",
    multiSelectTag: "複数選択",
    details: "詳細",
    collapse: "折りたたむ",
    expand: "展開",
    previous: "前へ",
    next: "次へ",
    nextQuestion: "次へ",
    back: "戻る",
    send: "送信",
    otherPlaceholder: "または自分で回答を入力",
    replyPlaceholder: "返信…",
    note: "メモ",
    notePlaceholder: "メモを追加（任意）",
    showSecret: "表示",
    hideSecret: "非表示",
    sending: "送信中",
    commandTitle: "{agent} にこのコマンドを実行させますか？",
    longRuleOnce: "このコマンドは一度だけ実行できます。",
    longRuleUnavailable: "ルールの引数が長すぎるため、今回はルールを保存できません",
    longRuleCancel: "キャンセルしてこのターンを停止",
    filesTitle: "{agent} に次のファイルの編集を許可しますか？",
    networkTitle: "{agent} が {host} に接続することを許可しますか？",
    permissionsTitle: "{agent} が権限を求めています",
    toolTitle: "{agent} に {tool} の使用を許可しますか？",
    mcpTitle: "{server} からの入力依頼",
    mcpToolTitle: "{server} に {tool} ツールの実行を許可しますか？",
    unknownTitle: "{agent} から対応が必要なリクエストがあります",
    unknownTool: "不明なツール",
    terminal: "ターミナル",
    fileEdits: "ファイルを編集",
    parameters: "パラメーター",
    reason: "理由：",
    needs: "必要：",
    listSeparator: "、",
    runsIn: "{path} で実行",
    moreFiles: "ほか {count} 件のファイル",
    needNetwork: "ネットワークアクセス",
    needRead: "{path} の読み取り",
    needWrite: "{path} への書き込み",
    needDeny: "{path} へのアクセス禁止",
    needRoot: "許可するフォルダー {path}",
    allowOnce: "一度だけ許可",
    allowSession: "この会話で許可",
    alwaysAllow: "常に許可",
    alwaysDeny: "常に拒否",
    deny: "拒否",
    allow: "許可",
    moreOptions: "その他のオプション",
    accept: "承認",
    allowTurn: "このターンで許可",
    allowAllEdits: "すべての編集を許可",
    denyAndStop: "拒否してこのターンを停止",
    sessionCommandDetail: "この会話ではこのコマンドを確認しません",
    persistentCommandDetail: "今後 {command} で始まるコマンドは確認しません",
    allEditsDetail: "この会話で、今回および今後のファイル編集を確認なしで許可します",
    networkAllowDetail: "今後 {host} への接続は確認しません",
    networkDenyDetail: "今後 {host} への接続は常に拒否します",
    networkReason: "{host} は現在のネットワーク許可リストに含まれていません",
    declineContinues: "拒否すると {agent} はこのターンを続けます",
    unsupportedOption: "このコンピューターが提示した選択肢にはまだ対応していません",
    sendFailed: "未送信",
    requestExpired: "期限切れ",
    handledElsewhere: "他で対応済み",
    uncertain: "確認中",
    outcomeUnconfirmed: "結果未確認",
    handled: "対応済み",
    answeredElsewhere: "{agent} で対応済みです",
    noApprovePermission: "このアクセスでは承認できません。コンピューターで対応してください。",
    noSendPermission: "このアクセスでは回答できません。コンピューターで対応してください。",
    unsupported: "AgentKib ではまだこのリクエストを処理できません。{agent} で対応してください。",
    terminalOccupied: "ターミナル使用中",
    declineOnly: "フォームの入力やリンクを開く必要があり、AgentKib はまだ対応していません",
    unavailableQuestion: "この質問は無効か、現在回答できません",
    tooLong: "各回答は4096文字以内かつUTF-8で8192バイト以内にしてください。",
    noteTooLong: "各メモはUTF-8で8192バイト以内にしてください",
    duplicate: "自由回答が選択済みの項目と重複しています。変更または選択解除してください。",
    tooLarge: "回答の合計が上限を超えています。選択数を減らすか回答を短くしてください。",
  },
} satisfies Record<InteractionLocale, Record<string, string>>;
export type InteractionCardCopy = (typeof copy)["zh-CN"];

const webCopyOverrides: Record<
  InteractionLocale,
  Pick<InteractionCardCopy, "noApprovePermission" | "noSendPermission" | "unsupported">
> = {
  "zh-CN": {
    noApprovePermission: "当前访问未开启审批权限",
    noSendPermission: "当前访问未开启回答权限",
    unsupported: "AgentKib 暂不支持处理此类请求",
  },
  "zh-Hant": {
    noApprovePermission: "目前存取未開啟核准權限",
    noSendPermission: "目前存取未開啟回答權限",
    unsupported: "AgentKib 暫不支援處理此類請求",
  },
  "en-US": {
    noApprovePermission: "This access does not have permission to approve requests.",
    noSendPermission: "This access does not have permission to answer questions.",
    unsupported: "AgentKib can't handle this request yet.",
  },
  "ja-JP": {
    noApprovePermission: "このアクセスには承認権限がありません。",
    noSendPermission: "このアクセスには回答権限がありません。",
    unsupported: "AgentKib ではまだこのリクエストを処理できません。",
  },
};

export function interactionCardCopy(
  locale: InteractionLocale,
  surface: SessionSurface = "desktop",
): InteractionCardCopy {
  const base = copy[locale] ?? copy["en-US"];
  if (surface !== "web") return base;
  return { ...base, ...(webCopyOverrides[locale] ?? webCopyOverrides["en-US"]) };
}

const SHELL = /^(?:\S*\/)?(?:ba|z|da|k|fi)?sh$/;

/**
 * The command as the user would type it: Codex wraps commands in `<shell> -lc '<command>'`,
 * which says nothing about what will run, so the wrapper and its quoting are dropped.
 */
export function displayCommand(command: unknown): string | undefined {
  if (Array.isArray(command)) {
    const parts = strings(command);
    if (parts.length === 3 && SHELL.test(parts[0]) && /^-l?c$/.test(parts[1]))
      return text(parts[2]);
    return text(parts.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" "));
  }
  const value = text(command);
  if (!value) return undefined;
  const wrapped = /^(?:\S*\/)?(?:ba|z|da|k|fi)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(value);
  if (!wrapped) return value;
  return wrapped[1] === "'"
    ? wrapped[2].replace(/'\\''/g, "'")
    : wrapped[2].replace(/\\(["\\$`])/g, "$1");
}

function diffCounts(diff: unknown) {
  let added = 0,
    removed = 0;
  if (typeof diff === "string")
    for (const line of diff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) added++;
      else if (line.startsWith("-") && !line.startsWith("---")) removed++;
    }
  return { added, removed };
}

const MAX_FILES = 6;
/** One line per changed file, with its added and removed line counts when the diff is known. */
function fileLines(changes: unknown, t: InteractionCardCopy): string[] {
  // Codex sends either a list of `{path, kind, diff}` or a map keyed by path.
  const list: Record<string, unknown>[] = Array.isArray(changes)
    ? changes.map(object)
    : Object.entries(object(changes)).map(([path, value]) => ({ ...object(value), path }));
  const lines = list.flatMap((change) => {
    const path = text(change.path);
    if (!path) return [];
    const kind = object(change.kind);
    const moved = text(kind.move_path) ?? text(change.move_path);
    const { added, removed } = diffCounts(change.diff ?? change.unified_diff);
    return [
      `${path}${moved ? ` → ${moved}` : ""}${added || removed ? `   +${added} −${removed}` : ""}`,
    ];
  });
  return lines.length > MAX_FILES
    ? [...lines.slice(0, MAX_FILES), fillCopy(t.moreFiles, { count: lines.length - MAX_FILES })]
    : lines;
}

/** Tool parameters, one `key: value` per line, for tools the card has no special form for. */
function parameterLines(input: unknown): string[] {
  return Object.entries(object(input))
    .slice(0, 6)
    .map(([key, value]) => {
      const rendered = typeof value === "string" ? value : JSON.stringify(value);
      return `${key}: ${rendered && rendered.length > 160 ? `${rendered.slice(0, 159)}…` : rendered}`;
    });
}

/** What the request asks to be allowed, in plain words, one item per permission. */
function permissionNeeds(context: Record<string, unknown>, t: InteractionCardCopy): string[] {
  const needs: string[] = [];
  const root = text(context.grantRoot);
  if (root) needs.push(fillCopy(t.needRoot, { path: root }));
  for (const permissions of [object(context.permissions), object(context.additionalPermissions)]) {
    if (object(permissions.network).enabled === true) needs.push(t.needNetwork);
    const files = object(permissions.fileSystem);
    for (const path of strings(files.read)) needs.push(fillCopy(t.needRead, { path }));
    for (const path of strings(files.write)) needs.push(fillCopy(t.needWrite, { path }));
    if (Array.isArray(files.entries))
      for (const entry of files.entries) {
        const item = object(entry),
          location = object(item.path);
        const path = text(location.path) ?? text(location.pattern);
        if (!path) continue;
        needs.push(
          fillCopy(
            item.access === "write"
              ? t.needWrite
              : item.access === "read"
                ? t.needRead
                : t.needDeny,
            { path },
          ),
        );
      }
  }
  return [...new Set(needs)];
}

function trimSlash(path: string) {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}
/** The directory only when it is not the workspace itself, relative to the workspace if inside it. */
function locationLine(
  cwd: unknown,
  workspacePath: string | undefined,
  t: InteractionCardCopy,
): string | undefined {
  const path = text(cwd);
  if (!path) return undefined;
  const root = workspacePath ? trimSlash(workspacePath) : undefined;
  const current = trimSlash(path);
  if (root && current === root) return undefined;
  if (root && (current.startsWith(`${root}/`) || current.startsWith(`${root}\\`)))
    return fillCopy(t.runsIn, { path: current.slice(root.length + 1) });
  return fillCopy(t.runsIn, { path });
}

export type InteractionIcon = "command" | "files" | "network" | "permissions" | "tool" | "unknown";

export interface ApprovalChoice {
  key: string;
  label: string;
  detail?: string;
  /** An extended Codex decision, sent as `nativeDecision` exactly as offered. */
  nativeDecision?: unknown;
  /** A basic decision name, sent as `decision`. */
  decision?: string;
  disabled?: boolean;
  disabledReason?: string;
  /**
   * The one-click answers a compact card offers, such as the menu bar's: allow this request once,
   * or deny it ("stop" denies it and stops the turn, for requests that offer no plain denial).
   * Everything else is chosen on the full card.
   */
  quick?: "allow" | "deny" | "stop";
}

export interface ApprovalCardModel {
  icon: InteractionIcon;
  title: string;
  block?: { label: string; lines: string[] };
  message?: string;
  reason?: { label: string; text: string };
  needs?: { label: string; text: string };
  location?: string;
  choices: ApprovalChoice[];
  /** Said under the options when the only possible answer is to decline. */
  declineOnly?: string;
  /** The request as received, for the "Details" disclosure. */
  details: string;
  /** One line for the collapsed card and the pending list. */
  summary: string;
}

export interface ApprovalCardContext {
  locale: InteractionLocale;
  /** Display name of the session's agent, such as "Codex" or "Claude Code". */
  agent: string;
  workspacePath?: string;
  /**
   * Whether the composer offers Stop for this turn. Ordinary cards omit cancel when Stop is
   * available. A full card with a withdrawn rule keeps the original cancellation decision.
   */
  canStop: boolean;
}

function basicChoices(
  approval: InteractionApproval,
  t: InteractionCardCopy,
  canStop: boolean,
  kind: SessionApprovalKind,
  legacy: LegacyApproval | undefined,
): ApprovalChoice[] {
  if (legacy?.choices) return legacy.choices(approval, t);
  if (kind === "tool" && approval.options?.length) return namedApprovalChoices(approval);
  // An MCP form is filled in on the full card, never accepted in one click.
  const mcpForm = kind === "mcp" && object(approval.input).kind !== "tool-approval";
  return approval.availableDecisions.flatMap((decision): ApprovalChoice[] => {
    if (decision === "accept")
      return [
        mcpForm
          ? { key: decision, decision, label: t.accept }
          : { key: decision, decision, label: t.allowOnce, quick: "allow" },
      ];
    if (decision === "decline") return [{ key: decision, decision, label: t.deny, quick: "deny" }];
    if (decision === "cancel" && !canStop)
      return [{ key: decision, decision, label: t.denyAndStop, quick: "stop" }];
    return [];
  });
}

function compactJson(value: Record<string, unknown>): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).filter(([, item]) => item != null)),
    null,
    2,
  );
}

/** Everything the approval card shows, derived from the request as the agent sent it. */
export function approvalCardModel(
  approval: InteractionApproval,
  context: ApprovalCardContext,
): ApprovalCardModel {
  const t = interactionCardCopy(context.locale);
  const agent = context.agent;
  const requestContext = object(approval.requestContext);
  const reasonText = text(requestContext.reason);
  const host = networkHost(requestContext);
  const input = object(approval.input);
  const { kind, legacy, nativeToolCall } = resolveApprovalPresentation(approval);
  const fullCard = approvalRequiresFullCard(approval);
  const omitCancel = context.canStop && !fullCard;
  const choices = approval.decisionOptions?.length
    ? nativeApprovalChoices(approval, t, omitCancel, kind)
    : basicChoices(approval, t, omitCancel, kind, legacy);
  let icon: InteractionIcon = "unknown";
  let title = fillCopy(t.unknownTitle, { agent });
  let block: ApprovalCardModel["block"];
  let message: string | undefined;
  let reason = reasonText ? { label: t.reason, text: reasonText } : undefined;
  let summary: string | undefined;
  let declineOnly: string | undefined;
  const tool = text(approval.toolName);
  switch (kind) {
    case "network":
    case "command": {
      const command =
        fullCard && typeof approval.command === "string"
          ? approval.command
          : displayCommand(approval.command);
      if (command) block = { label: t.terminal, lines: [command] };
      if (kind === "network" && host) {
        icon = "network";
        title = fillCopy(t.networkTitle, { agent, host });
        reason ??= { label: t.reason, text: fillCopy(t.networkReason, { host }) };
      } else {
        icon = "command";
        title = fillCopy(t.commandTitle, { agent });
      }
      summary = command ?? host;
      break;
    }
    case "files": {
      const lines = fileLines(approval.changes, t);
      icon = "files";
      title = fillCopy(t.filesTitle, { agent });
      if (lines.length) block = { label: t.fileEdits, lines };
      summary = lines[0]?.split("   ")[0];
      break;
    }
    case "permissions":
      icon = "permissions";
      title = fillCopy(t.permissionsTitle, { agent });
      break;
    case "tool": {
      if (nativeToolCall) {
        const call = object(approval.toolCall);
        const raw = object(call.rawInput);
        // A file approval must show the full target, even when its title is relative.
        const readPath =
          approval.supported &&
          call.kind === "read" &&
          Object.keys(raw).length === 1 &&
          typeof raw.path === "string"
            ? raw.path
            : undefined;
        const name =
          (readPath ? text(call.name) : undefined) ?? text(call.title) ?? tool ?? t.unknownTool;
        icon = "tool";
        title = fillCopy(t.toolTitle, { agent, tool: name });
        const lines = readPath
          ? [fillCopy(t.needRead, { path: readPath })]
          : parameterLines(call.rawInput);
        if (lines.length) block = { label: t.parameters, lines };
        summary = readPath ? lines[0] : name;
        break;
      }
      const command = text(input.command);
      const path = text(input.file_path) ?? text(input.notebook_path) ?? text(input.path);
      if (command) {
        icon = "command";
        title = fillCopy(t.commandTitle, { agent });
        block = { label: t.terminal, lines: [command] };
        summary = command;
      } else if (path && /edit|write/i.test(tool ?? "")) {
        icon = "files";
        title = fillCopy(t.filesTitle, { agent });
        block = { label: t.fileEdits, lines: [path] };
        summary = path;
      } else {
        icon = "tool";
        title = fillCopy(t.toolTitle, { agent, tool: tool ?? t.unknownTool });
        const lines = parameterLines(approval.input);
        if (lines.length) block = { label: t.parameters, lines };
        summary = tool;
      }
      const why = text(approval.context?.description) ?? text(approval.context?.decisionReason);
      if (why) reason = { label: t.reason, text: why };
      break;
    }
    case "mcp": {
      const server = text(input.serverName) ?? text(input.server) ?? agent;
      const toolLabel = text(input.tool);
      icon = "tool";
      message = text(input.message);
      if (input.kind === "tool-approval" && toolLabel) {
        title = fillCopy(t.mcpToolTitle, { server, tool: toolLabel });
        const lines = parameterLines(input.params);
        if (lines.length) block = { label: t.parameters, lines };
        summary = toolLabel;
      } else {
        title = fillCopy(t.mcpTitle, { server });
        summary = message ?? server;
      }
      if (!approval.availableDecisions.includes("accept")) declineOnly = t.declineOnly;
      break;
    }
  }
  if (fullCard) {
    for (const choice of choices) {
      delete choice.quick;
      if (choice.decision === "cancel" || choice.nativeDecision === "cancel")
        choice.label = t.longRuleCancel;
    }
    message =
      (approval.availableDecisions.includes("accept") ? t.longRuleOnce : "") +
      t.longRuleUnavailable;
  }
  const needs = permissionNeeds(requestContext, t);
  if (declineOnly)
    for (const choice of choices)
      if (choice.decision === "decline") choice.detail = fillCopy(t.declineContinues, { agent });
  return {
    icon,
    title,
    block,
    message,
    reason,
    needs: needs.length ? { label: t.needs, text: needs.join(t.listSeparator) } : undefined,
    location: locationLine(approval.cwd ?? requestContext.cwd, context.workspacePath, t),
    choices,
    declineOnly,
    details: compactJson({
      method: approval.method,
      toolName: approval.toolName,
      command: approval.command,
      cwd: approval.cwd,
      changes: approval.changes,
      input: approval.input,
      toolCall: approval.toolCall,
      context: approval.context,
      requestContext: approval.requestContext,
      proposedExecpolicyAmendment: approval.proposedExecpolicyAmendment,
      decisionOptions: approval.decisionOptions?.map((option) => option.decision),
    }),
    summary: summary ?? title,
  };
}

export const MAX_ANSWER_LENGTH = 4096;
export const MAX_ANSWER_BYTES = 8192;
export type AnswerContext = { sessionId: string; bootId: string; expectedRevision: number };

/** Keeps only non-empty notes attached to a selected single-choice option that has a preview. */
export function sanitizedAnswerNotes(
  request: InteractionQuestionRequest,
  answers: Record<string, string[]>,
  answerNotes?: Record<string, string>,
): Record<string, string> | undefined {
  if (!answerNotes) return undefined;
  const entries: [string, string][] = [];
  for (const q of request.questions) {
    if (q.multiSelect) continue;
    const note = ownValue(answerNotes, q.id);
    if (typeof note !== "string") continue;
    const trimmed = note.trim();
    if (!trimmed) continue;
    const selected = ownValue(answers, q.id);
    if (!selected || selected.length !== 1) continue;
    const option = q.options.find((item) => item.label === selected[0]);
    if (!option?.preview) continue;
    entries.push([q.id, trimmed]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function answerRequestBody(
  request: InteractionQuestionRequest,
  answers: Record<string, string[]>,
  context: AnswerContext,
  requestId: string,
  answerNotes?: Record<string, string>,
) {
  const notes = sanitizedAnswerNotes(request, answers, answerNotes);
  return {
    ...context,
    requestId,
    turnId: request.turnId,
    questionId: request.requestId,
    answers,
    ...(notes ? { answerNotes: notes } : {}),
  };
}

export function ownValue<T>(values: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

function validQuestionRequest(request: InteractionQuestionRequest): boolean {
  if (!Array.isArray(request.questions) || !request.questions.length) return false;
  const ids = new Set<string>();
  return request.questions.every((q) => {
    if (
      !q ||
      typeof q.id !== "string" ||
      !q.id ||
      ids.has(q.id) ||
      typeof q.question !== "string" ||
      !q.question ||
      (q.header != null && typeof q.header !== "string") ||
      typeof q.multiSelect !== "boolean" ||
      typeof q.allowCustom !== "boolean" ||
      !Array.isArray(q.options) ||
      (!q.options.length && !q.allowCustom)
    )
      return false;
    ids.add(q.id);
    const labels = new Set<string>();
    return q.options.every((option) => {
      if (
        !option ||
        typeof option.label !== "string" ||
        !option.label ||
        labels.has(option.label) ||
        (option.description != null && typeof option.description !== "string") ||
        (option.preview != null && typeof option.preview !== "string")
      )
        return false;
      labels.add(option.label);
      return true;
    });
  });
}

/** The terminal can report questions without granting this client permission to answer. */
export function observedQuestionRequest(request: InteractionQuestionRequest): boolean {
  return request.supported === false && validQuestionRequest(request);
}

/** Native requests outside the supported contract stay readable, never answerable. */
export function supportedQuestionRequest(request: InteractionQuestionRequest): boolean {
  return request.supported && validQuestionRequest(request);
}

/**
 * Why these answers cannot be sent, checked against the host's limits. The body size counts the
 * complete wire shape, including a 36-character request ID, because the HTTP limit counts UTF-8
 * JSON bytes rather than characters.
 */
export function answerProblem(
  request: InteractionQuestionRequest,
  answers: Record<string, string[]>,
  context: AnswerContext | undefined,
  locale: InteractionLocale,
  answerNotes?: Record<string, string>,
): string | undefined {
  const t = interactionCardCopy(locale);
  const values = Object.values(answers);
  const notes = sanitizedAnswerNotes(request, answers, answerNotes);
  const body = answerRequestBody(
    request,
    answers,
    context ?? { sessionId: "", bootId: "", expectedRevision: 0 },
    "0".repeat(36),
    notes,
  );
  if (
    values.some((items) =>
      items.some(
        (value) =>
          value.length > MAX_ANSWER_LENGTH ||
          new TextEncoder().encode(value).byteLength > MAX_ANSWER_BYTES,
      ),
    )
  )
    return t.tooLong;
  if (
    notes &&
    Object.values(notes).some(
      (note) => new TextEncoder().encode(note).byteLength > MAX_ANSWER_BYTES,
    )
  )
    return t.noteTooLong;
  if (values.some((items) => new Set(items).size !== items.length)) return t.duplicate;
  if (
    Object.keys(answers).length > 32 ||
    Object.keys(answers).some((id) => id.length > 4096) ||
    values.some((items) => items.length > 64) ||
    new TextEncoder().encode(JSON.stringify(body)).byteLength > 64 * 1024
  )
    return t.tooLarge;
  return undefined;
}
