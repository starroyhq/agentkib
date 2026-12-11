/**
 * Single source of truth for primary desktop navigation routes and their keyboard shortcuts.
 * `⌘1`–`⌘4` follow the rail from top to bottom, with Quota at its foot last.
 */
export type GlobalNavigationRouteId = "home" | "catalog" | "insights" | "quota";

export type GlobalNavigationShortcutId =
  | "navigate-home"
  | "navigate-catalog"
  | "navigate-insights"
  | "navigate-quota";

export interface GlobalNavigationRoute {
  readonly id: GlobalNavigationRouteId;
  readonly label: string;
  readonly shortcutId: GlobalNavigationShortcutId;
  readonly shortcutKey: string;
  readonly nativeMac: true;
}

export const globalNavigationRoutes: readonly GlobalNavigationRoute[] = [
  {
    id: "home",
    label: "nav.workbench",
    shortcutId: "navigate-home",
    shortcutKey: "1",
    nativeMac: true,
  },
  {
    id: "catalog",
    label: "nav.catalog",
    shortcutId: "navigate-catalog",
    shortcutKey: "2",
    nativeMac: true,
  },
  {
    id: "insights",
    label: "nav.insights",
    shortcutId: "navigate-insights",
    shortcutKey: "3",
    nativeMac: true,
  },
  {
    id: "quota",
    label: "nav.quota",
    shortcutId: "navigate-quota",
    shortcutKey: "4",
    nativeMac: true,
  },
];
