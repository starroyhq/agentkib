import { Award, Gauge, Home, Library } from "lucide-react";
import type { ComponentType } from "react";
import type { SidebarEntry } from "@/components/AppSidebar";
import { AwardSolid, GaugeSolid, HomeSolid, LibrarySolid } from "@/components/SidebarActiveIcons";
import {
  globalNavigationRoutes,
  type GlobalNavigationRouteId,
} from "@/core/global-navigation-routes";
import type { GlobalPage } from "./app-route";

const routeIcons: Record<
  GlobalNavigationRouteId,
  { icon: ComponentType<{ size?: number }>; activeIcon: ComponentType<{ size?: number }> }
> = {
  home: { icon: Home, activeIcon: HomeSolid },
  catalog: { icon: Library, activeIcon: LibrarySolid },
  insights: { icon: Award, activeIcon: AwardSolid },
  quota: { icon: Gauge, activeIcon: GaugeSolid },
};

const globalNav: SidebarEntry<GlobalPage>[] = globalNavigationRoutes.map((route) => ({
  id: route.id,
  label: route.label,
  icon: routeIcons[route.id].icon,
  activeIcon: routeIcons[route.id].activeIcon,
  shortcut: route.shortcutId,
}));

export function createGlobalNavigation(pendingMemoryCount: number): SidebarEntry<GlobalPage>[] {
  return globalNav.map((entry) =>
    entry.id === "catalog" ? { ...entry, badge: pendingMemoryCount } : entry,
  );
}
