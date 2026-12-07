import enUS from "../../src/locales/en-US.json";
import jaJP from "../../src/locales/ja-JP.json";
import zhCN from "../../src/locales/zh-CN.json";
import zhHant from "../../src/locales/zh-Hant.json";
import type { SupportedLocale } from "../../src/core/types";

const messages: Record<SupportedLocale, Record<string, string>> = {
  "en-US": enUS,
  "ja-JP": jaJP,
  "zh-CN": zhCN,
  "zh-Hant": zhHant,
};

export function normalizeSystemLocale(locale: string | undefined): SupportedLocale {
  const normalized = locale?.replaceAll("_", "-").toLowerCase() ?? "";
  if (/^(zh|yue)-(hant|tw|hk|mo)(-|$)/.test(normalized)) return "zh-Hant";
  if (/^zh-(hans|cn|sg)(-|$)/.test(normalized) || normalized === "zh") return "zh-CN";
  if (normalized === "ja" || normalized.startsWith("ja-")) return "ja-JP";
  return "en-US";
}

export function translateNativeShell(
  locale: SupportedLocale,
  key: string,
  params: Record<string, string | number> = {},
): string {
  const template = messages[locale][key] ?? messages["en-US"][key] ?? key;
  return Object.entries(params).reduce(
    (value, [name, replacement]) => value.replaceAll(`{{${name}}}`, String(replacement)),
    template,
  );
}
