import { StrictMode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { MenuBarPopover } from "@/features/menubar/MenuBarPopover";
import { WebPairingPrompt } from "@/features/remote/WebPairingPrompt";
import { DesktopConversationWindowProvider } from "@/features/sessions/DesktopConversationWindow";
import { DesktopUserTodoProvider } from "@/features/sessions/DesktopUserTodoProvider";
import { cachedEffectiveLocale, initializeI18n } from "./core/i18n";
import { applyPlatformAttribute } from "./core/platform";
import { desktopApi } from "./core/desktop";
import { initializeLiquidGlassStore } from "./core/liquid-glass";
import { registerDesktopNativeActionMenus } from "./core/native-action-menu-client";
import { openActivatedExternalLink } from "./core/external-links";
import { PathDisplayProvider } from "./lib/usePathDisplay";
import {
  accentThemePreference,
  applyAccentTheme,
  applyTheme,
  cacheAccentTheme,
  cachedEffectiveTheme,
} from "./core/theme";
import { createAppRouter } from "./router";
import "./styles.css";

applyPlatformAttribute(desktopApi().platform);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});

function BenchmarkCommitMarker() {
  useLayoutEffect(() => {
    void desktopApi()
      .benchmark.mark("renderer-first-commit")
      .catch(() => undefined);
  }, []);
  return null;
}

async function bootstrap() {
  const locale = cachedEffectiveLocale(navigator.language);
  applyTheme(cachedEffectiveTheme());
  const accentTheme = accentThemePreference();
  applyAccentTheme(accentTheme);
  cacheAccentTheme(accentTheme);
  await initializeI18n(locale);
  // The menu bar popover is its own window with the same bundle; it has no router.
  const popover = new URLSearchParams(window.location.search).get("surface") === "menubar";
  if (popover) {
    document.documentElement.dataset.surface = "menubar";
  } else {
    initializeLiquidGlassStore();
    registerDesktopNativeActionMenus();
    const openLink = (event: MouseEvent) =>
      openActivatedExternalLink(event, (url) => desktopApi().shell.openExternal(url));
    document.addEventListener("click", openLink);
    document.addEventListener("auxclick", openLink);
  }
  const app = popover ? (
    <DesktopConversationWindowProvider>
      <DesktopUserTodoProvider>
        <MenuBarPopover />
      </DesktopUserTodoProvider>
    </DesktopConversationWindowProvider>
  ) : (
    <RouterProvider router={createAppRouter()} />
  );
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        {!popover && <BenchmarkCommitMarker />}
        <PathDisplayProvider>
          <AppDialogProvider>
            {app}
            {!popover && <WebPairingPrompt />}
          </AppDialogProvider>
        </PathDisplayProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

void bootstrap();
