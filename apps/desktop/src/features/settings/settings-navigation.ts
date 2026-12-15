export const CANONICAL_SETTINGS_SECTIONS = [
  "agents",
  "sessions",
  "workspaces",
  "notifications",
  "remote",
  "appearance",
  "shortcuts",
  "diagnostics",
] as const;

export type CanonicalSettingsSection = (typeof CANONICAL_SETTINGS_SECTIONS)[number];

export const PRIOR_SETTINGS_SECTIONS = [
  "general",
  "discovery",
  "tools",
  "integrations",
  "privacy",
  "storage",
] as const;

export type PriorSettingsSection = (typeof PRIOR_SETTINGS_SECTIONS)[number];

export const ALL_SETTINGS_SECTIONS = [
  ...CANONICAL_SETTINGS_SECTIONS,
  ...PRIOR_SETTINGS_SECTIONS,
] as const;

export type SettingsSection = (typeof ALL_SETTINGS_SECTIONS)[number];

export const DEFAULT_SETTINGS_SECTION: CanonicalSettingsSection = "agents";

export const SETTINGS_SIDEBAR_DEFAULT_WIDTH = 256;

export type SettingsSidebarGroupId = "core" | "connect" | "diagnostics";

export const SETTINGS_SIDEBAR_GROUPS: ReadonlyArray<{
  id: SettingsSidebarGroupId;
  labelKey: string;
  sections: readonly CanonicalSettingsSection[];
}> = [
  {
    id: "core",
    labelKey: "settings.group.core",
    sections: ["agents", "sessions", "workspaces"],
  },
  {
    id: "connect",
    labelKey: "settings.group.connect",
    sections: ["notifications", "remote", "appearance", "shortcuts"],
  },
  {
    id: "diagnostics",
    labelKey: "settings.group.diagnostics",
    sections: ["diagnostics"],
  },
];

export const canonicalSettingsTargets = [
  "agents-list",
  "agents-quota-gateways",
  "sessions-messaging",
  "sessions-continuation",
  "sessions-approvals",
  "workspaces-list",
  "workspaces-search-index",
  "workspaces-storage",
  "notifications-channels",
  "notifications-categories",
  "notifications-quiet-hours",
  "remote-access",
  "remote-devices",
  "appearance-general",
  "appearance-mode",
  "appearance-theme",
  "shortcuts-list",
  "shortcuts-actions",
  "diagnostics-about",
  "diagnostics-overview",
  "diagnostics-quota",
  "diagnostics-providers",
  "diagnostics-sources",
  "diagnostics-activity",
] as const;

export type CanonicalSettingsTarget = (typeof canonicalSettingsTargets)[number];

export const priorSettingsTargets = [
  "general-interface",
  "general-quota",
  "sessions-quit-resume",
  "discovery-status",
  "discovery-sources",
  "discovery-roots",
  "discovery-excluded",
  "tools-app",
  "tools-environment",
  "tools-actions",
  "tools-accounts",
  "integrations-agents",
  "integrations-mcp",
  "integrations-gateways",
  "integrations-obsidian",
  "privacy-content-search",
  "privacy-local",
  "privacy-sessions",
  "storage-usage",
] as const;

export const settingsTargets = [...canonicalSettingsTargets, ...priorSettingsTargets] as const;

export type SettingsTarget = (typeof settingsTargets)[number];

export type SettingsDestination =
  | {
      kind: "settings";
      section: CanonicalSettingsSection;
      target: CanonicalSettingsTarget | undefined;
    }
  | {
      kind: "catalog";
      assetSection: "mcp";
      catalogTarget: "mcp-network";
    };

const CANONICAL_SECTION_SET = new Set<string>(CANONICAL_SETTINGS_SECTIONS);
const CANONICAL_TARGET_SET = new Set<string>(canonicalSettingsTargets);

const TARGET_REDIRECTS: Record<(typeof priorSettingsTargets)[number], SettingsDestination> = {
  "general-interface": {
    kind: "settings",
    section: "appearance",
    target: "appearance-general",
  },
  "general-quota": {
    kind: "settings",
    section: "agents",
    target: "agents-quota-gateways",
  },
  "sessions-quit-resume": {
    kind: "settings",
    section: "sessions",
    target: "sessions-continuation",
  },
  "discovery-status": {
    kind: "settings",
    section: "diagnostics",
    target: "diagnostics-sources",
  },
  "discovery-sources": {
    kind: "settings",
    section: "diagnostics",
    target: "diagnostics-sources",
  },
  "discovery-roots": {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-list",
  },
  "discovery-excluded": {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-list",
  },
  "tools-app": {
    kind: "settings",
    section: "diagnostics",
    target: "diagnostics-about",
  },
  "tools-environment": {
    kind: "settings",
    section: "agents",
    target: "agents-list",
  },
  "tools-actions": {
    kind: "settings",
    section: "agents",
    target: "agents-list",
  },
  "tools-accounts": {
    kind: "settings",
    section: "agents",
    target: "agents-list",
  },
  "integrations-agents": {
    kind: "settings",
    section: "agents",
    target: "agents-list",
  },
  "integrations-mcp": {
    kind: "catalog",
    assetSection: "mcp",
    catalogTarget: "mcp-network",
  },
  "integrations-gateways": {
    kind: "settings",
    section: "agents",
    target: "agents-quota-gateways",
  },
  "integrations-obsidian": {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-list",
  },
  "privacy-content-search": {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-search-index",
  },
  "privacy-sessions": {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-search-index",
  },
  "privacy-local": {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-storage",
  },
  "storage-usage": {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-storage",
  },
};

const PRIOR_SECTION_DEFAULTS: Record<PriorSettingsSection, SettingsDestination> = {
  general: {
    kind: "settings",
    section: "appearance",
    target: "appearance-general",
  },
  tools: {
    kind: "settings",
    section: "agents",
    target: "agents-list",
  },
  integrations: {
    kind: "settings",
    section: "agents",
    target: "agents-list",
  },
  discovery: {
    kind: "settings",
    section: "diagnostics",
    target: "diagnostics-sources",
  },
  privacy: {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-search-index",
  },
  storage: {
    kind: "settings",
    section: "workspaces",
    target: "workspaces-storage",
  },
};

export function isCanonicalSettingsSection(
  value: string | undefined,
): value is CanonicalSettingsSection {
  return Boolean(value && CANONICAL_SECTION_SET.has(value));
}

export function isCanonicalSettingsTarget(
  value: string | undefined,
): value is CanonicalSettingsTarget {
  return Boolean(value && CANONICAL_TARGET_SET.has(value));
}

/**
 * Resolve any canonical or prior settings route/target to its current canonical destination
 * so every existing deep link stays valid without blank pages or dead anchors (S-V4).
 */
export function resolveSettingsDestination(
  section?: SettingsSection,
  target?: SettingsTarget,
): SettingsDestination {
  if (target) {
    if (Object.hasOwn(TARGET_REDIRECTS, target)) {
      return TARGET_REDIRECTS[target as keyof typeof TARGET_REDIRECTS];
    }
    if (isCanonicalSettingsTarget(target)) {
      const targetSection = target.split("-")[0] as CanonicalSettingsSection;
      return {
        kind: "settings",
        section: isCanonicalSettingsSection(targetSection)
          ? targetSection
          : isCanonicalSettingsSection(section)
            ? section
            : DEFAULT_SETTINGS_SECTION,
        target,
      };
    }
  }
  if (!section) {
    return { kind: "settings", section: DEFAULT_SETTINGS_SECTION, target: undefined };
  }
  if (isCanonicalSettingsSection(section)) {
    return { kind: "settings", section, target: undefined };
  }
  return PRIOR_SECTION_DEFAULTS[section];
}

export interface SettingsSearchEntry {
  id: string;
  section: CanonicalSettingsSection;
  target: CanonicalSettingsTarget;
  labelKey: string;
  keywordKeys: readonly string[];
  aliases: readonly string[];
}

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  {
    id: "agents-list",
    section: "agents",
    target: "agents-list",
    labelKey: "settings.section.agents",
    keywordKeys: [
      "nav.agents",
      "settings.section.tools",
      "settings.section.integrations",
      "settings.tools.localEnvironment",
      "settings.tools.updateNow",
      "settings.tools.executeAllUpdates",
      "settings.tools.installNow",
      "settings.search.updateActions",
    ],
    aliases: [
      "工具",
      "更新",
      "cli",
      "升级",
      "帳號",
      "账号",
      "登录",
      "登入",
      "accounts",
      "login",
      "agy",
      "antigravity",
      "claude",
      "codex",
      "devin",
      "dsh",
      "AGY 共享连接槽",
      "AGY 共享連線槽",
      "Antigravity 共享连接槽",
      "共享连接槽",
      "共享連線槽",
      "共享槽",
      "shared slot",
      "shared connection slot",
      "新建默认模型",
      "新建会话默认模型",
      "新增對話預設模型",
      "新規会話の既定モデル",
      "默认模型",
      "預設模型",
      "default model",
      "new session default model",
      "default model for new sessions",
      "tools",
      "integrations",
    ],
  },
  {
    id: "agents-quota-gateways",
    section: "agents",
    target: "agents-quota-gateways",
    labelKey: "settings.quotaAutoRefresh",
    keywordKeys: [
      "settings.automaticUpdates",
      "settings.localAutoRefresh",
      "gateway.title",
      "gateway.add",
      "gateway.auth.token",
    ],
    aliases: [
      "额度",
      "額度",
      "quota",
      "网关",
      "閘道",
      "gateway",
      "gateways",
      "openclaw",
      "hermes",
      "常规",
      "general",
    ],
  },
  {
    id: "sessions-messaging",
    section: "sessions",
    target: "sessions-messaging",
    labelKey: "conversation.sendWhileRunning",
    keywordKeys: [
      "settings.sessionMessaging",
      "conversation.sendWhileRunningQueue",
      "conversation.sendWhileRunningSteer",
      "shortcuts.alternateWebLinkOpen",
    ],
    aliases: [
      "排队",
      "排隊",
      "引导",
      "引導",
      "queue",
      "steer",
      "点击网页链接",
      "點擊網頁連結",
      "网页链接",
      "網頁連結",
      "open web links",
      "web link",
      "Web リンクを開く",
      "会话",
      "对话",
      "sessions",
    ],
  },
  {
    id: "sessions-continuation-limit",
    section: "sessions",
    target: "sessions-continuation",
    labelKey: "settings.usageLimitAutoContinue",
    keywordKeys: ["settings.sessionContinuation"],
    aliases: ["使用上限", "自动继续", "usage limit", "auto continue"],
  },
  {
    id: "sessions-continuation",
    section: "sessions",
    target: "sessions-continuation",
    labelKey: "settings.quitResume",
    keywordKeys: [
      "settings.sessionContinuation",
      "settings.quitResume.continue",
      "settings.quitResume.stop",
    ],
    aliases: ["退出恢复", "退出重开", "quit", "resume"],
  },
  {
    id: "sessions-approvals",
    section: "sessions",
    target: "sessions-approvals",
    labelKey: "settings.approvalOversight.title",
    keywordKeys: [
      "settings.approvalOversight.rules",
      "settings.approvalOversight.audit",
      "settings.approvalOversight.revoke",
    ],
    aliases: [
      "审批",
      "核准",
      "自动允许",
      "自动允许规则",
      "自動允許",
      "自動允許規則",
      "审批记录",
      "審批記錄",
      "核准記錄",
      "编排",
      "編排",
      "approval",
      "approvals",
      "auto-allow",
      "audit",
      "orchestration",
    ],
  },
  {
    id: "workspaces-obsidian",
    section: "workspaces",
    target: "workspaces-list",
    labelKey: "obsidian.title",
    keywordKeys: ["obsidian.addVault", "obsidian.open", "obsidian.workspaceTitle"],
    aliases: ["obsidian", "vault", "笔记", "工作区", "workspaces"],
  },
  {
    id: "workspaces-list",
    section: "workspaces",
    target: "workspaces-list",
    labelKey: "settings.scanRoots",
    keywordKeys: ["settings.excluded", "settings.addFolder", "settings.maxDepth"],
    aliases: [
      "工作区",
      "工作區",
      "发现",
      "探索",
      "扫描",
      "掃描",
      "排除",
      "workspace",
      "workspaces",
      "discovery",
      "scan",
      "excluded",
    ],
  },
  {
    id: "workspaces-search-index",
    section: "workspaces",
    target: "workspaces-search-index",
    labelKey: "settings.search.contentSearch",
    keywordKeys: [
      "conversations.settingsTitle",
      "conversations.indexSetting",
      "conversations.clearIndex",
      "settings.section.privacy",
    ],
    aliases: [
      "会话正文搜索",
      "對話正文搜尋",
      "会话正文全文搜索",
      "對話正文全文搜尋",
      "正文搜索",
      "全文搜索",
      "全文搜尋",
      "本文全文検索",
      "索引",
      "隐私",
      "隱私",
      "privacy",
      "index",
      "content search",
      "session content search",
      "full-text",
      "full-text message search",
      "history search",
    ],
  },
  {
    id: "workspaces-storage",
    section: "workspaces",
    target: "workspaces-storage",
    labelKey: "settings.section.storage",
    keywordKeys: [
      "settings.localData",
      "settings.dataLocation",
      "settings.appDataAccess",
      "storage.mapTitle",
      "storage.scanAgain",
      "storage.openLocation",
      "storage.metric.allocated",
    ],
    aliases: [
      "磁盘",
      "磁碟",
      "树图",
      "空間",
      "空间",
      "存储",
      "数据位置",
      "隐私",
      "disk",
      "storage",
      "treemap",
      "space",
      "local data",
      "privacy",
    ],
  },
  {
    id: "notifications-channels",
    section: "notifications",
    target: "notifications-channels",
    labelKey: "settings.notifications.channels",
    keywordKeys: [
      "settings.notifications.desktop",
      "settings.notifications.phone",
      "settings.notifications.onlyAway",
    ],
    aliases: ["通知", "推送", "desktop notification", "push", "notifications"],
  },
  {
    id: "notifications-categories",
    section: "notifications",
    target: "notifications-categories",
    labelKey: "settings.notifications.categories",
    keywordKeys: [
      "settings.notifications.approval",
      "settings.notifications.question",
      "settings.notifications.completed",
      "settings.notifications.failed",
      "settings.notifications.workerResults",
    ],
    aliases: ["worker", "审批通知", "提问", "notifications"],
  },
  {
    id: "notifications-quiet-hours",
    section: "notifications",
    target: "notifications-quiet-hours",
    labelKey: "settings.notifications.quietHours",
    keywordKeys: [
      "settings.notifications.quietInterval",
      "settings.notifications.start",
      "settings.notifications.end",
    ],
    aliases: ["安静时段", "安靜時段", "免打扰", "quiet hours"],
  },
  {
    id: "remote-access",
    section: "remote",
    target: "remote-access",
    labelKey: "remote.access",
    keywordKeys: ["remote.pair", "remote.address", "settings.section.remote"],
    aliases: ["远程", "遠端", "手机", "配对", "中继", "remote", "phone", "pair", "web"],
  },
  {
    id: "remote-devices",
    section: "remote",
    target: "remote-devices",
    labelKey: "remote.authorized",
    keywordKeys: ["remote.revoke", "remote.connections"],
    aliases: ["已授权设备", "设备", "局域网", "devices", "authorized"],
  },
  {
    id: "appearance-general",
    section: "appearance",
    target: "appearance-general",
    labelKey: "settings.interface",
    keywordKeys: [
      "settings.section.general",
      "settings.language",
      "settings.closeBehavior",
      "settings.appIcon",
    ],
    aliases: [
      "常规",
      "一般",
      "语言",
      "語言",
      "关闭窗口",
      "托盘",
      "应用图标",
      "general",
      "language",
      "close behavior",
      "tray",
      "app icon",
    ],
  },
  {
    id: "appearance-mode",
    section: "appearance",
    target: "appearance-mode",
    labelKey: "settings.theme",
    keywordKeys: ["settings.theme.light", "settings.theme.dark", "settings.theme.system"],
    aliases: ["深色", "浅色", "外观", "外觀", "dark", "light", "appearance"],
  },
  {
    id: "appearance-theme",
    section: "appearance",
    target: "appearance-theme",
    labelKey: "settings.accentTheme",
    keywordKeys: [
      "settings.accentTheme.minimal-neutral",
      "settings.accentTheme.vtron",
      "settings.accentTheme.claude",
      "settings.accentTheme.violet",
      "settings.accentTheme.ocean-breeze",
      "settings.accentTheme.sakura",
    ],
    aliases: ["主题色", "配色", "靛紫", "theme", "accent", "violet"],
  },
  {
    id: "shortcuts-list",
    section: "shortcuts",
    target: "shortcuts-list",
    labelKey: "shortcuts.group.navigation",
    keywordKeys: [
      "shortcuts.title",
      "shortcuts.openHelp",
      "shortcuts.toggleSidebar",
      "nav.workbench",
    ],
    aliases: ["快捷键", "快捷鍵", "热键", "shortcuts", "keybindings"],
  },
  {
    id: "shortcuts-actions",
    section: "shortcuts",
    target: "shortcuts-actions",
    labelKey: "shortcuts.group.actions",
    keywordKeys: ["shortcuts.title", "shortcuts.back", "shortcuts.forward"],
    aliases: ["快捷键", "快捷鍵", "shortcuts", "actions"],
  },
  {
    id: "shortcuts-alternate-follow-up",
    section: "shortcuts",
    target: "shortcuts-actions",
    labelKey: "conversation.alternateFollowUp",
    keywordKeys: ["shortcuts.group.actions"],
    aliases: ["反向发送", "后续消息", "alternate follow-up"],
  },
  {
    id: "diagnostics-about",
    section: "diagnostics",
    target: "diagnostics-about",
    labelKey: "settings.search.about",
    keywordKeys: [
      "settings.checkForUpdates",
      "settings.updateDownloadInstall",
      "settings.tools.releaseNotes",
      "settings.onboarding",
      "settings.onboardingRestart",
    ],
    aliases: [
      "关于",
      "關於",
      "应用更新",
      "版本",
      "引导",
      "引導",
      "工具",
      "about",
      "update",
      "version",
      "onboarding",
      "tools",
    ],
  },
  {
    id: "diagnostics-overview",
    section: "diagnostics",
    target: "diagnostics-overview",
    labelKey: "settings.search.overallHealth",
    keywordKeys: ["settings.diagnostics.healthStatus", "settings.diagnostics.export"],
    aliases: ["诊断", "診斷", "健康", "日志", "diagnostics", "health", "logs"],
  },
  {
    id: "diagnostics-quota",
    section: "diagnostics",
    target: "diagnostics-quota",
    labelKey: "quota.diagnostics",
    keywordKeys: ["quota.configSource", "quota.cost.title"],
    aliases: ["额度诊断", "quota diagnostics"],
  },
  {
    id: "diagnostics-providers",
    section: "diagnostics",
    target: "diagnostics-providers",
    labelKey: "settings.providerStatus",
    keywordKeys: ["insights.title", "insights.providerUnavailable"],
    aliases: ["agent状态", "provider status", "runtime health"],
  },
  {
    id: "diagnostics-sources",
    section: "diagnostics",
    target: "diagnostics-sources",
    labelKey: "settings.discoverySources",
    keywordKeys: ["settings.discoveryStatus", "settings.discovery", "settings.section.discovery"],
    aliases: ["发现来源", "發現來源", "discovery", "sources"],
  },
  {
    id: "diagnostics-activity",
    section: "diagnostics",
    target: "diagnostics-activity",
    labelKey: "activity.title",
    keywordKeys: ["activity.emptyText", "home.noActivity"],
    aliases: ["活动", "活動", "日志", "activity", "audit", "logs"],
  },
];

export const SETTINGS_MCP_SEARCH_ALIASES = [
  "mcp",
  "端口",
  "port",
  "本机服务",
  "本機服務",
  "local service",
  "mcp hub",
  "mcp 服务中心",
] as const;

export const SETTINGS_EXPORT_SEARCH_ALIASES = [
  "导出",
  "匯出",
  "export",
  "日志",
  "日誌",
  "log",
  "logs",
  "诊断",
  "診斷",
  "diagnostics",
] as const;
