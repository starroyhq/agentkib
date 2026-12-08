import { parseRemoteErrorCode, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { lookupRegisteredReasonPhrase } from "@agentkib/session-ui";
import { setUiDefaultCloseLabelSource } from "@agentkib/ui/config";
import i18n, { type TOptions } from "i18next";
import { initReactI18next } from "react-i18next";
import enUS from "../locales/en-US.json";
import jaJP from "../locales/ja-JP.json";
import zhCN from "../locales/zh-CN.json";
import zhHant from "../locales/zh-Hant.json";
import type { LocalizedMessage, SupportedLocale } from "./types";

export type LocalePreference = "system" | SupportedLocale;

export const supportedLocales: SupportedLocale[] = ["zh-CN", "zh-Hant", "ja-JP", "en-US"];
export const localeResources = {
  "en-US": enUS,
  "zh-CN": zhCN,
  "zh-Hant": zhHant,
  "ja-JP": jaJP,
} as const;
const conversationKeys = [
  "lanAddress",
  "lanPlaintextShort",
  "lanRisk",
  "lanAcknowledge",
  "lanPermission",
  "lanFailure",
  "lanInvalid",
  "lanIncompatible",
  "changeBackend",
  "connect",
  "cwd",
  "localExecution",
  "policyProposal",
  "remote",
  "pairTitle",
  "pairInfo",
  "code",
  "name",
  "pair",
  "scope",
  "pending",
  "verify",
  "expires",
  "cancel",
  "ended",
  "endedInfo",
  "again",
  "sessions",
  "search",
  "empty",
  "untitled",
  "history",
  "live",
  "refresh",
  "logout",
  "back",
  "details",
  "close",
  "earlier",
  "loading",
  "offline",
  "retry",
  "unknown",
  "controlUnconfirmed",
  "idle",
  "running",
  "unavailable",
  "openOriginalClient",
  "unverifiedInstallation",
  "antigravityCliUnavailable",
  "antigravityAppSession",
  "unsupportedControl",
  "process",
  "tools",
  "failed",
  "incomplete",
  "attachments",
  "truncated",
  "unknownTool",
  "indexDisabled",
  "error",
  "send",
  "stop",
  "message",
  "experimental",
  "controlInfo",
  "accepted",
  "uncertain",
  "notDispatched",
  "approval",
  "accept",
  "allow",
  "claudeContextInfo",
  "deny",
  "claudeDecisionInfo",
  "streamingReply",
  "streamingReplyTruncated",
  "decline",
  "cancelTurn",
  "approvalFallback",
  "decisionInfo",
  "language",
  "theme",
  "system",
  "light",
  "dark",
  "accent",
  "neutral",
  "blue",
  "terracotta",
  "violet",
  "teal",
  "sakura",
  "preferences",
  "sendWhileRunning",
  "sendWhileRunningQueue",
  "sendWhileRunningSteer",
  "sessionPreferences",
  "keyboardShortcuts",
  "alternateFollowUp",
  "metadata",
  "metadataOnly",
  "agent",
  "workspace",
  "workspaceId",
  "sessionId",
  "status",
  "warnings",
  "readOnly",
  "noSendPermission",
  "device",
  "safety",
] as const;

export type ConversationWords = {
  [K in (typeof conversationKeys)[number]]: string;
};

/**
 * Some conversation helpers still consume a typed object. The values come
 * from Desktop's global locale resources rather than a feature-local dictionary.
 */
export function conversationWords(locale: SupportedLocale): ConversationWords {
  if (!i18n.isInitialized) {
    const resources = localeResources[locale] as Record<string, unknown>;
    return Object.fromEntries(
      conversationKeys.map((key) => [key, String(resources[`conversation.${key}`] ?? key)]),
    ) as ConversationWords;
  }
  const translate = i18n.getFixedT(locale);
  return Object.fromEntries(
    conversationKeys.map((key) => [key, String(translate(`conversation.${key}`))]),
  ) as ConversationWords;
}

const EFFECTIVE_LOCALE_STORAGE_KEY = "agentkib.effective-locale";
const LOCALE_PREFERENCE_STORAGE_KEY = "agentkib.cached-locale-preference";

export function normalizeLocale(locale?: string | null): SupportedLocale {
  if (!locale) return "en-US";
  const normalized = locale.replaceAll("_", "-").toLowerCase();
  if (/^zh-(hant|tw|hk|mo)(-|$)/.test(normalized)) return "zh-Hant";
  if (/^zh-(hans|cn|sg)(-|$)/.test(normalized) || normalized === "zh") return "zh-CN";
  if (normalized === "ja" || normalized.startsWith("ja-")) return "ja-JP";
  if (normalized === "en" || normalized.startsWith("en-")) return "en-US";
  return "en-US";
}

export function cachedEffectiveLocale(fallback?: string | null): SupportedLocale {
  try {
    if (window.localStorage.getItem(LOCALE_PREFERENCE_STORAGE_KEY) === "system") {
      return normalizeLocale(fallback);
    }
    const stored = window.localStorage.getItem(EFFECTIVE_LOCALE_STORAGE_KEY);
    // Traditional Chinese was cached as "zh-TW" before it became "zh-Hant".
    const value = stored === "zh-TW" ? "zh-Hant" : stored;
    if (supportedLocales.includes(value as SupportedLocale)) return value as SupportedLocale;
  } catch {
    // The system locale remains a safe fallback in restricted webviews.
  }
  return normalizeLocale(fallback);
}

export function cacheEffectiveLocale(locale: SupportedLocale, preference?: LocalePreference) {
  try {
    window.localStorage.setItem(EFFECTIVE_LOCALE_STORAGE_KEY, locale);
    if (preference) window.localStorage.setItem(LOCALE_PREFERENCE_STORAGE_KEY, preference);
  } catch {
    // Startup locale caching is best-effort.
  }
}

export async function initializeI18n(locale: SupportedLocale) {
  if (!i18n.isInitialized) {
    await i18n.use(initReactI18next).init({
      lng: locale,
      fallbackLng: "en-US",
      supportedLngs: supportedLocales,
      resources: Object.fromEntries(
        Object.entries(localeResources).map(([key, value]) => [key, { translation: value }]),
      ),
      interpolation: { escapeValue: false },
      returnNull: false,
    });
  } else {
    await i18n.changeLanguage(locale);
  }
  document.documentElement.lang = locale;
}

export async function changeLocale(locale: SupportedLocale) {
  await i18n.changeLanguage(locale);
  document.documentElement.lang = locale;
}

export function currentLocale(): SupportedLocale {
  return normalizeLocale(i18n.resolvedLanguage ?? i18n.language);
}

export function tr(key: string, options?: Record<string, unknown>): string {
  const translate = i18n.t as unknown as (
    translationKey: string,
    translationOptions?: TOptions,
  ) => unknown;
  return String(translate(key, options as TOptions | undefined));
}

export function formatCompactNumber(value: number, locale = currentLocale()) {
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatNumber(value: number, locale = currentLocale()) {
  return new Intl.NumberFormat(locale).format(value);
}

export function formatDateTime(value: string | Date, locale = currentLocale()) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

export function formatRelativeTime(value: string | Date, locale = currentLocale()) {
  const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}

const ipcErrorPrefix = /^Error invoking remote method '[^'\r\n]+':\s*/;
const errorClassPrefix = /^(?:(?:Error|RuntimeRequestError|RuntimeUnavailableError):\s*)+/;
const rpcErrorPrefix = /^AgentKib command failed(?::\s*|$)/;

export function localizeMessage(
  message: unknown,
  translate = tr,
  defaultMessageKey?: string,
): string {
  if (
    typeof message === "object" &&
    message !== null &&
    "key" in message &&
    typeof message.key === "string" &&
    Object.hasOwn(enUS, message.key)
  ) {
    const localized = message as LocalizedMessage;
    if (defaultMessageKey === undefined) {
      const label = translate(localized.key, localized.params);
      return localized.detail
        ? translate("errors.withDetail", { message: label, detail: localized.detail })
        : label;
    }
    // Read surfaces accept fixed labels. Interpolations can carry diagnostic text.
    const label = enUS[message.key as keyof typeof enUS];
    if (!label.includes("{{")) return translate(localized.key);
  }

  const text =
    typeof message === "string" ? message : message instanceof Error ? message.message : "";
  // Electron preserves the envelope text but drops the error class and RPC data.
  const plain = text.replace(/^(?:Error:\s*)+/, "");
  const body = plain
    .replace(ipcErrorPrefix, "")
    .replace(errorClassPrefix, "")
    .replace(rpcErrorPrefix, "");
  const record = typeof message === "object" && message !== null ? message : undefined;
  const code =
    parseRemoteErrorCode(record && "reason" in record ? record.reason : undefined) ??
    parseRemoteErrorCode(record && "code" in record ? record.code : undefined) ??
    parseRemoteErrorCode(body);
  if (code === REMOTE_ERROR_CODES.queueFull || code === REMOTE_ERROR_CODES.operationBusy)
    return translate("errors.requestBusy");
  const phrase = code && lookupRegisteredReasonPhrase(code, currentLocale());
  if (phrase) return phrase;

  const localText =
    typeof message === "string" || (message instanceof Error && message.name === "Error");
  if (defaultMessageKey === undefined && code === undefined && body === plain && localText) {
    return String(message);
  }
  return translate(defaultMessageKey ?? "errors.generic");
}

setUiDefaultCloseLabelSource({
  subscribe(listener) {
    i18n.on("initialized", listener);
    i18n.on("languageChanged", listener);
    return () => {
      i18n.off("initialized", listener);
      i18n.off("languageChanged", listener);
    };
  },
  getSnapshot() {
    return i18n.isInitialized ? tr("common.close") : "Close";
  },
});

export default i18n;
