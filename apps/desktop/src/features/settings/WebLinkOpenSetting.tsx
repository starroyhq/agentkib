import { useState } from "react";
import { useI18n } from "@/core/useI18n";
import { readWebLinkPreference, writeWebLinkPreference } from "@/core/web-link-preference";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@agentkib/ui/select";
import { SettingsCopy, SettingsRow } from "./components/SettingsLayout";

const labels = {
  "zh-CN": ["点击网页链接", "在右侧面板打开", "在默认浏览器中打开"],
  "zh-Hant": ["點擊網頁連結", "在右側面板開啟", "在預設瀏覽器中開啟"],
  "en-US": ["Open web links", "In the right panel", "In the default browser"],
  "ja-JP": ["Web リンクを開く", "右側のパネルで開く", "既定のブラウザーで開く"],
} as const;

export function WebLinkOpenSetting({ controlClassName }: { controlClassName: string }) {
  const { locale } = useI18n();
  const [title, panel, external] = labels[locale];
  const [value, setValue] = useState(readWebLinkPreference);
  return (
    <SettingsRow>
      <SettingsCopy>
        <strong>{title}</strong>
      </SettingsCopy>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next !== "panel" && next !== "external") return;
          writeWebLinkPreference(next);
          setValue(next);
        }}
      >
        <SelectTrigger className={controlClassName} aria-label={title}>
          <SelectValue>{value === "panel" ? panel : external}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="panel">{panel}</SelectItem>
          <SelectItem value="external">{external}</SelectItem>
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}
