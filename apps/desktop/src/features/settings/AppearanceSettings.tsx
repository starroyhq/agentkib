import { cn } from "cn";
import { useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Check, CircleAlert, Info, Monitor, Moon, Sun } from "lucide-react";

import { api } from "@/core/api";
import { setLiquidGlassPreference, useLiquidGlass } from "@/core/liquid-glass";
import { Button } from "@agentkib/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  ACCENT_THEME_IDS,
  accentThemePreference,
  applyAccentTheme,
  applyTheme,
  beginManualAccentUpdate,
  cacheAccentTheme,
  clearRendererAccentTheme,
  resolveRuntimeAccentTheme,
  systemTheme,
} from "@/core/theme";
import type { AccentThemeId, EffectiveTheme, RuntimeInfo, ThemePreference } from "@/core/types";
import { localizeMessage } from "@/core/i18n";
import { withAsyncCleanup } from "@/lib/utils";

import {
  SettingsAnchor,
  SettingsCopy,
  SettingsNotice,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from "./components/SettingsLayout";

type AppearanceSettingsProps = {
  runtime?: RuntimeInfo;
  onChanged: (runtime: RuntimeInfo) => void;
};

type AccentPreview = {
  lightAccent: string;
  lightSoft: string;
  darkAccent: string;
  darkSoft: string;
};

const accentPreviews: Record<AccentThemeId, AccentPreview> = {
  "minimal-neutral": {
    lightAccent: "#181a20",
    lightSoft: "#e9ecf1",
    darkAccent: "#f3f4f6",
    darkSoft: "#2a2d35",
  },
  vtron: {
    lightAccent: "#2563eb",
    lightSoft: "#e8f0fe",
    darkAccent: "#2c6bf0",
    darkSoft: "#1c2840",
  },
  claude: {
    lightAccent: "#b94f2b",
    lightSoft: "#f9ebe5",
    darkAccent: "#e27d5a",
    darkSoft: "#36241f",
  },
  violet: {
    lightAccent: "#6d4aff",
    lightSoft: "#efeafd",
    darkAccent: "#8b6eff",
    darkSoft: "#27223d",
  },
  "ocean-breeze": {
    lightAccent: "#0f766e",
    lightSoft: "#e5f5f3",
    darkAccent: "#2dd4bf",
    darkSoft: "#183132",
  },
  sakura: {
    lightAccent: "#c93b6b",
    lightSoft: "#fceaf0",
    darkAccent: "#f4729e",
    darkSoft: "#38202a",
  },
};

const themePreferences: readonly ThemePreference[] = ["light", "dark", "system"];

const themeIcons: Record<ThemePreference, typeof Sun> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};

const previewStyles = {
  themeChoiceCard:
    "theme-choice-card group/theme-choice grid w-full items-stretch justify-stretch overflow-hidden appearance-none cursor-pointer border border-border rounded-[0.9rem] bg-card text-card-foreground text-left transition-[border-color,box-shadow,transform,translate] duration-180 ease-[ease] hover:border-[color-mix(in_oklch,var(--primary)_48%,var(--border))] hover:shadow-[0_0.5rem_1.25rem_color-mix(in_srgb,var(--foreground)_7%,transparent)] hover:-translate-y-px active:translate-y-px focus-visible:border-ring focus-visible:shadow-[0_0_0_3px_color-mix(in_srgb,var(--ring)_25%,transparent)] focus-visible:outline-none aria-pressed:border-primary aria-pressed:shadow-[0_0_0_2px_color-mix(in_srgb,var(--primary)_18%,transparent)] disabled:cursor-wait disabled:translate-none motion-reduce:transition-none",
  themeChoiceCardFooter:
    "theme-choice-card-footer flex min-h-13 items-center justify-between gap-3 py-3 px-3.5 text-foreground text-sm font-semibold group-disabled/theme-choice:text-muted-foreground [&>svg]:shrink-0 [&>svg]:text-primary group-disabled/theme-choice:[&>svg]:text-muted-foreground",
  themeModePreview:
    "theme-mode-preview relative grid min-h-33 gap-[0.45rem] overflow-hidden pt-[1.35rem] px-[0.65rem] pb-[0.65rem] grid-cols-[29%_minmax(0,1fr)] bg-[var(--preview-canvas)]",
  themeAccentPreview:
    "theme-accent-preview relative grid min-h-33 gap-[0.45rem] overflow-hidden pt-[1.35rem] px-[0.65rem] pb-[0.65rem] grid-cols-[27%_minmax(0,1fr)] bg-[var(--preview-canvas)]",
  themeModePreviewSidebar:
    "theme-mode-preview-sidebar grid content-start gap-[0.45rem] min-w-0 rounded-[0.45rem] p-[0.55rem] bg-[var(--preview-sidebar)]",
  themeModePreviewContent:
    "theme-mode-preview-content grid content-start gap-[0.45rem] min-w-0 rounded-[0.45rem] p-[0.55rem] bg-[color-mix(in_srgb,var(--preview-canvas)_88%,var(--preview-sidebar))]",
  themeAccentPreviewSidebar:
    "theme-accent-preview-sidebar grid content-start gap-[0.42rem] min-w-0 rounded-[0.45rem] p-[0.55rem] bg-[var(--preview-sidebar)]",
  themeAccentPreviewContent:
    "theme-accent-preview-content grid content-start gap-[0.42rem] min-w-0 rounded-[0.45rem] p-[0.55rem] bg-[var(--preview-card)]",
  themePreviewDot: "theme-preview-dot block size-4 rounded-[0.32rem] bg-[var(--preview-accent)]",
  themePreviewLogo:
    "theme-preview-logo block size-[1.15rem] mb-1 rounded-[0.38rem] bg-[var(--preview-accent)] shadow-[0_0_0_0.2rem_color-mix(in_srgb,var(--preview-accent)_16%,transparent)]",
  themePreviewLine:
    "theme-preview-line block w-full h-[0.35rem] rounded-full bg-[var(--preview-line)]",
  themePreviewLineShort: "theme-preview-line-short w-[62%]",
  themePreviewLineMedium: "theme-preview-line-medium w-[78%]",
  themePreviewLineTitle: "theme-preview-line-title w-[44%] h-[0.42rem] bg-[var(--preview-strong)]",
  themePreviewToolbar: "theme-preview-toolbar flex items-center justify-between gap-[0.4rem]",
  themePreviewCardRow: "theme-preview-card-row flex items-center justify-between gap-[0.4rem] mt-1",
  themePreviewAction:
    "theme-preview-action block w-[1.4rem] h-[0.55rem] rounded-full bg-[var(--preview-accent)]",
  themePreviewChart:
    "theme-preview-chart flex h-7 items-end gap-[0.24rem] mt-[0.22rem] py-[0.3rem] px-[0.4rem] rounded-[0.35rem] bg-[color-mix(in_srgb,var(--preview-accent-soft)_48%,var(--preview-canvas))]",
  themePreviewChartBar:
    "theme-preview-chart-bar block flex-1 h-[42%] rounded-t-[0.15rem] rounded-b-[0.08rem] bg-[color-mix(in_srgb,var(--preview-accent)_52%,var(--preview-canvas))]",
  themePreviewChartBarShort: "theme-preview-chart-bar-short h-[27%]",
  themePreviewChartBarMedium: "theme-preview-chart-bar-medium h-[60%]",
  themePreviewChartBarTall: "theme-preview-chart-bar-tall h-[82%] bg-[var(--preview-accent)]",
  themePreviewCard:
    "theme-preview-card block w-[48%] h-8 border border-[color-mix(in_srgb,var(--preview-muted)_38%,transparent)] rounded-[0.35rem] bg-[color-mix(in_srgb,var(--preview-sidebar)_56%,var(--preview-canvas))]",
  themePreviewCardAccent:
    "theme-preview-card-accent border-[color-mix(in_srgb,var(--preview-accent)_40%,transparent)] bg-[var(--preview-accent-soft)]",
} as const;

function ThemeModePreview({ mode }: { mode: ThemePreference }) {
  return (
    <div className={previewStyles.themeModePreview} data-preview-mode={mode} aria-hidden="true">
      <span className="theme-preview-chrome" />
      <div className={previewStyles.themeModePreviewSidebar}>
        <span className={previewStyles.themePreviewDot} />
        <span className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineShort)} />
        <span className={previewStyles.themePreviewLine} />
        <span className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineShort)} />
      </div>
      <div className={previewStyles.themeModePreviewContent}>
        <span className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineTitle)} />
        <span className={previewStyles.themePreviewLine} />
        <span
          className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineMedium)}
        />
        <div className={previewStyles.themePreviewChart}>
          <span className={previewStyles.themePreviewChartBar} />
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarMedium,
            )}
          />
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarTall,
            )}
          />
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarShort,
            )}
          />
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarMedium,
            )}
          />
        </div>
      </div>
    </div>
  );
}

function AccentThemePreview({ theme, mode }: { theme: AccentThemeId; mode: EffectiveTheme }) {
  const preview = accentPreviews[theme];
  const dark = mode === "dark";
  const style = {
    "--preview-accent": dark ? preview.darkAccent : preview.lightAccent,
    "--preview-accent-soft": dark ? preview.darkSoft : preview.lightSoft,
    "--preview-canvas": dark ? "#111215" : "#f7f8fa",
    "--preview-card": dark ? "#191b20" : "#ffffff",
    "--preview-sidebar": dark ? "#15171b" : "#f2f4f7",
    "--preview-line": dark ? "#343844" : "#d4d8e0",
  } as CSSProperties;

  return (
    <div
      className={previewStyles.themeAccentPreview}
      data-preview-mode={mode}
      style={style}
      aria-hidden="true"
    >
      <span className="theme-preview-chrome" />
      <div className={previewStyles.themeAccentPreviewSidebar}>
        <span className={previewStyles.themePreviewLogo} />
        <span className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineShort)} />
        <span className={previewStyles.themePreviewLine} />
        <span
          className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineMedium)}
        />
      </div>
      <div className={previewStyles.themeAccentPreviewContent}>
        <div className={previewStyles.themePreviewToolbar}>
          <span
            className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineTitle)}
          />
          <span className={previewStyles.themePreviewAction} />
        </div>
        <span className={previewStyles.themePreviewLine} />
        <span
          className={cn(previewStyles.themePreviewLine, previewStyles.themePreviewLineMedium)}
        />
        <div className={previewStyles.themePreviewChart}>
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarShort,
            )}
          />
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarTall,
            )}
          />
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarMedium,
            )}
          />
          <span className={previewStyles.themePreviewChartBar} />
          <span
            className={cn(
              previewStyles.themePreviewChartBar,
              previewStyles.themePreviewChartBarTall,
            )}
          />
        </div>
        <div className={previewStyles.themePreviewCardRow}>
          <span className={previewStyles.themePreviewCard} />
          <span
            className={cn(previewStyles.themePreviewCard, previewStyles.themePreviewCardAccent)}
          />
        </div>
      </div>
    </div>
  );
}

export function AppearanceSettings({ runtime, onChanged }: AppearanceSettingsProps) {
  const { t: tr } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [updatingGlass, setUpdatingGlass] = useState(false);
  const [error, setError] = useState("");
  const liquidGlass = useLiquidGlass();
  const selectedMode = runtime?.theme_preference ?? "system";
  const selectedAccent = runtime
    ? resolveRuntimeAccentTheme(runtime.accent_theme_preference)
    : accentThemePreference();
  const effectiveTheme = runtime?.effective_theme ?? systemTheme();

  const updateTheme = async (preference: ThemePreference) => {
    if (preference === selectedMode || busy) return;
    setBusy(true);
    setError("");
    await withAsyncCleanup(
      async () => {
        try {
          const nextRuntime = await api.setThemePreference(preference);
          applyTheme(nextRuntime.effective_theme);
          onChanged(nextRuntime);
        } catch (reason) {
          setError(localizeMessage(reason));
        }
      },
      () => setBusy(false),
    );
  };

  const updateAccent = async (preference: AccentThemeId) => {
    if (preference === selectedAccent || busy) return;
    const finishAccentUpdate = beginManualAccentUpdate();
    setBusy(true);
    setError("");
    await withAsyncCleanup(
      async () => {
        try {
          const nextRuntime = await api.setAccentThemePreference(preference);
          const nextAccent = nextRuntime.accent_theme_preference ?? preference;
          applyAccentTheme(nextAccent);
          cacheAccentTheme(nextAccent);
          clearRendererAccentTheme();
          onChanged(nextRuntime);
        } catch (reason) {
          setError(localizeMessage(reason));
        }
      },
      () => {
        finishAccentUpdate();
        setBusy(false);
      },
    );
  };

  const toggleLiquidGlass = async (checked: boolean) => {
    if (!liquidGlass.supported || updatingGlass || checked === liquidGlass.enabled) return;
    setUpdatingGlass(true);
    setError("");
    await withAsyncCleanup(
      async () => {
        try {
          await setLiquidGlassPreference(checked);
        } catch (reason) {
          setError(localizeMessage(reason));
        }
      },
      () => setUpdatingGlass(false),
    );
  };

  return (
    <SettingsPage variant="form">
      <SettingsPageHeader title={tr("settings.section.appearance")} />

      <SettingsSection title={tr("settings.theme")} target="appearance-mode">
        <div className="grid gap-3 p-4 sm:grid-cols-3">
          {themePreferences.map((mode) => {
            const Icon = themeIcons[mode];
            const selected = selectedMode === mode;
            return (
              <Button
                key={mode}
                type="button"
                variant="bare"
                size="content"
                className={previewStyles.themeChoiceCard}
                aria-pressed={selected}
                disabled={busy || !runtime}
                onClick={() => void updateTheme(mode)}
              >
                <ThemeModePreview mode={mode} />
                <span className={previewStyles.themeChoiceCardFooter}>
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Icon size={16} aria-hidden="true" />
                    <span className="truncate">{tr(`settings.theme.${mode}`)}</span>
                  </span>
                  {selected && <Check size={16} aria-hidden="true" />}
                </span>
              </Button>
            );
          })}
        </div>
      </SettingsSection>

      <SettingsSection title={tr("settings.accentTheme")} target="appearance-theme">
        <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3">
          {ACCENT_THEME_IDS.map((theme) => {
            const selected = selectedAccent === theme;
            return (
              <Button
                key={theme}
                type="button"
                variant="bare"
                size="content"
                className={previewStyles.themeChoiceCard}
                aria-pressed={selected}
                disabled={busy || !runtime}
                onClick={() => void updateAccent(theme)}
              >
                <AccentThemePreview theme={theme} mode={effectiveTheme} />
                <span className={previewStyles.themeChoiceCardFooter}>
                  <span className="truncate">{tr(`settings.accentTheme.${theme}`)}</span>
                  {selected && <Check size={16} aria-hidden="true" />}
                </span>
              </Button>
            );
          })}
        </div>
      </SettingsSection>

      <SettingsAnchor target="appearance-liquid-glass">
        <div className="overflow-hidden rounded-xl border border-border/70 bg-card text-card-foreground">
          <SettingsRow border={false}>
            <SettingsCopy>
              <span className="inline-flex items-center gap-1.5">
                <strong>{tr("settings.liquidGlass.label")}</strong>
                <TooltipProvider delay={100}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="bare"
                          size="content"
                          aria-label={tr("settings.liquidGlass.tooltip")}
                          className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                      }
                    >
                      <Info size={14} aria-hidden="true" />
                    </TooltipTrigger>
                    <TooltipContent side="top">{tr("settings.liquidGlass.tooltip")}</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </span>
            </SettingsCopy>
            <Switch
              aria-label={tr("settings.liquidGlass.label")}
              checked={liquidGlass.supported ? liquidGlass.enabled : false}
              disabled={!liquidGlass.supported || updatingGlass}
              onCheckedChange={(checked) => void toggleLiquidGlass(checked)}
            />
          </SettingsRow>
        </div>
      </SettingsAnchor>

      {error && (
        <SettingsNotice tone="error" role="alert">
          <CircleAlert size={14} />
          {error}
        </SettingsNotice>
      )}
    </SettingsPage>
  );
}
