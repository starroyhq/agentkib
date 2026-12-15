// Salvaged from feat/team-template-interfaces (0cd796e39) and extended for D1 7-tier preview
// per designs/architecture/2026-12-15-team-template-path.md and designs/ui-spec/team-template/README.md.
import { normalizeProjectAgentLocale } from "../../project-agent-reasons";

export interface ProjectAgentTeamCopy {
  opening: (role: string) => string;
  title: string;
  free: string;
  software: string;
  count: string;
  tier: (n: number) => string;
  delegate: string;
  cover: string;
  roster: string;
  vacant: string;
  assigned: string;
  quota: string;
  offline: string;
  paused: string;
  temporary: string;
  lead: string;
  leadNotCounted: string;
  parallel: string;
  userApproval: string;
  templateName: string;
  role: string;
  roleName: string;
  responsibility: string;
  judgment: string;
  rules: string;
  exampleRule: string;
  stage: string;
  edit: string;
  suggestion: string;
  locate: string;
  add: string;
  change: string;
  create: string;
  remove: string;
  fewer: string;
  more: string;
  configure: string;
  preview: string;
  draftPreview: string;
  added: string;
  closing: string;
  closingPositions: string;
  plannedDivision: string;
  actualPresence: string;
  awaitingSpecialist: string;
  leadOutsideTier: string;
  allRolesStaffed: string;
  dualDuty: (role: string) => string;
  reset: string;
  close: string;
  failed: string;
  removed: string;
  custom: string;
  save: string;
  cancel: string;
  retry: string;
  builtinRules: Readonly<Record<string, string>>;
}

const copy: Record<"zh-CN" | "zh-Hant" | "ja-JP" | "en-US", ProjectAgentTeamCopy> = {
  "zh-CN": {
    opening: (role: string) => `你担任本项目的${role}，等待项目经理派活。`,
    title: "团队模板",
    free: "自由模式",
    software: "软件开发",
    count: "Worker 数量",
    tier: (n: number) => `${n} 人档`,
    delegate: "要转交",
    cover: "主控代行",
    roster: "角色排班",
    vacant: "空缺",
    assigned: "专职",
    quota: "额度已满",
    offline: "离线",
    paused: "已暂停",
    temporary: "临时代行",
    lead: "项目经理",
    leadNotCounted: "不占人数",
    parallel: "并行",
    userApproval: "用户确认",
    templateName: "模板名称",
    role: "角色",
    roleName: "角色名称",
    responsibility: "职责",
    judgment: "判断类别",
    rules: "派活规则",
    exampleRule: "示例规则",
    stage: "阶段",
    edit: "编辑模板",
    suggestion: "建议配置",
    locate: "查看会话",
    add: "拉入已有",
    change: "更换",
    create: "新建",
    remove: "移出",
    fewer: "减少 Worker",
    more: "增加 Worker",
    configure: "配置",
    preview: "预览",
    draftPreview: "草案预览",
    added: "新增",
    closing: "将收起",
    closingPositions: "将收起位置",
    plannedDivision: "建议分工",
    actualPresence: "实际在场",
    awaitingSpecialist: "待专职落位",
    leadOutsideTier: "本档外主控代行",
    allRolesStaffed: "全角色已设专职位",
    dualDuty: (role: string) => `兼${role}`,
    reset: "还原",
    close: "关闭",
    failed: "无法读取团队模板",
    removed: "移出 Worker？",
    custom: "新建自定义",
    save: "保存",
    cancel: "取消",
    retry: "重试",
    builtinRules: {
      "product-direction": "产品方向",
      interface: "界面改动",
      "cross-layer": "跨层功能",
      restructure: "结构重构",
      "bug-fix": "缺陷修复",
      release: "发布准备",
    },
  },
  "zh-Hant": {
    opening: (role: string) => `你擔任本專案的${role}，等待專案經理派工。`,
    title: "團隊範本",
    free: "自由模式",
    software: "軟體開發",
    count: "Worker 數量",
    tier: (n: number) => `${n} 人檔`,
    delegate: "需轉交",
    cover: "主控代行",
    roster: "角色排班",
    vacant: "空缺",
    assigned: "專職",
    quota: "額度已滿",
    offline: "離線",
    paused: "已暫停",
    temporary: "臨時代行",
    lead: "專案經理",
    leadNotCounted: "不計人數",
    parallel: "並行",
    userApproval: "使用者確認",
    templateName: "範本名稱",
    role: "角色",
    roleName: "角色名稱",
    responsibility: "職責",
    judgment: "判斷類別",
    rules: "派工規則",
    exampleRule: "範例規則",
    stage: "階段",
    edit: "編輯範本",
    suggestion: "建議設定",
    locate: "查看對話",
    add: "拉入既有",
    change: "更換",
    create: "新建",
    remove: "移出",
    fewer: "減少 Worker",
    more: "增加 Worker",
    configure: "設定",
    preview: "預覽",
    draftPreview: "草案預覽",
    added: "新增",
    closing: "將收起",
    closingPositions: "將收起位置",
    plannedDivision: "建議分工",
    actualPresence: "實際在場",
    awaitingSpecialist: "待專職落位",
    leadOutsideTier: "本檔外主控代行",
    allRolesStaffed: "全角色已設專職位",
    dualDuty: (role: string) => `兼${role}`,
    reset: "還原",
    close: "關閉",
    failed: "無法讀取團隊範本",
    removed: "移出 Worker？",
    custom: "新建自訂",
    save: "儲存",
    cancel: "取消",
    retry: "重試",
    builtinRules: {
      "product-direction": "產品方向",
      interface: "介面變更",
      "cross-layer": "跨層功能",
      restructure: "結構重構",
      "bug-fix": "缺陷修復",
      release: "發布準備",
    },
  },
  "ja-JP": {
    opening: (role: string) =>
      `このプロジェクトでは${role}を担当します。プロジェクトマネージャーの指示を待ってください。`,
    title: "チームテンプレート",
    free: "フリーモード",
    software: "ソフトウェア開発",
    count: "Worker 数",
    tier: (n: number) => `${n} 人構成`,
    delegate: "委任先",
    cover: "主控が代行",
    roster: "ロール配置",
    vacant: "空き",
    assigned: "担当",
    quota: "利用上限",
    offline: "オフライン",
    paused: "一時停止中",
    temporary: "一時的に代行",
    lead: "プロジェクトマネージャー",
    leadNotCounted: "人数に含めない",
    parallel: "並行",
    userApproval: "ユーザー確認",
    templateName: "テンプレート名",
    role: "ロール",
    roleName: "ロール名",
    responsibility: "担当範囲",
    judgment: "判断区分",
    rules: "割り当てルール",
    exampleRule: "例示ルール",
    stage: "段階",
    edit: "テンプレートを編集",
    suggestion: "推奨設定",
    locate: "会話を表示",
    add: "既存を割当",
    change: "変更",
    create: "新規作成",
    remove: "外す",
    fewer: "Worker を減らす",
    more: "Worker を増やす",
    configure: "設定",
    preview: "プレビュー",
    draftPreview: "ドラフトプレビュー",
    added: "追加",
    closing: "縮小対象",
    closingPositions: "縮小されるポジション",
    plannedDivision: "推奨分担",
    actualPresence: "現在の在席",
    awaitingSpecialist: "担当割当待ち",
    leadOutsideTier: "構成外の主控代行",
    allRolesStaffed: "全ロールに専任枠あり",
    dualDuty: (role: string) => `${role}兼任`,
    reset: "元に戻す",
    close: "閉じる",
    failed: "チームテンプレートを読み込めません",
    removed: "Worker を外しますか？",
    custom: "カスタムを作成",
    save: "保存",
    cancel: "キャンセル",
    retry: "再試行",
    builtinRules: {
      "product-direction": "プロダクト方針",
      interface: "インターフェース変更",
      "cross-layer": "横断機能",
      restructure: "構造リファクタリング",
      "bug-fix": "不具合修正",
      release: "リリース準備",
    },
  },
  "en-US": {
    opening: (role: string) =>
      `You are the ${role} for this project. Wait for assignments from the Project Manager.`,
    title: "Team template",
    free: "Free mode",
    software: "Software development",
    count: "Workers",
    tier: (n: number) => `${n}-worker tier`,
    delegate: "Delegate to",
    cover: "Lead covers",
    roster: "Role roster",
    vacant: "Open",
    assigned: "Assigned",
    quota: "Quota exhausted",
    offline: "Offline",
    paused: "Paused",
    temporary: "Cover temporarily",
    lead: "Project Manager",
    leadNotCounted: "Not in count",
    parallel: "Parallel",
    userApproval: "User approval",
    templateName: "Template name",
    role: "Role",
    roleName: "Role name",
    responsibility: "Responsibilities",
    judgment: "Decision category",
    rules: "Assignment rules",
    exampleRule: "Example rule",
    stage: "Stage",
    edit: "Edit template",
    suggestion: "Suggested settings",
    locate: "View session",
    add: "Assign existing",
    change: "Replace",
    create: "New",
    remove: "Remove",
    fewer: "Fewer workers",
    more: "More workers",
    configure: "Configure",
    preview: "Preview",
    draftPreview: "Draft preview",
    added: "Added",
    closing: "Closing",
    closingPositions: "Positions to close",
    plannedDivision: "Suggested division",
    actualPresence: "Current presence",
    awaitingSpecialist: "Awaiting specialist",
    leadOutsideTier: "Outside tier (Lead covers)",
    allRolesStaffed: "All roles staffed in tier",
    dualDuty: (role: string) => `+ ${role}`,
    reset: "Reset",
    close: "Close",
    failed: "Could not load team template",
    removed: "Remove workers?",
    custom: "New custom template",
    save: "Save",
    cancel: "Cancel",
    retry: "Retry",
    builtinRules: {
      "product-direction": "Product direction",
      interface: "Interface change",
      "cross-layer": "Cross-layer feature",
      restructure: "Structural refactor",
      "bug-fix": "Bug fix",
      release: "Release preparation",
    },
  },
};

export const projectAgentTeamCopy = (locale: string): ProjectAgentTeamCopy =>
  copy[normalizeProjectAgentLocale(locale)];
