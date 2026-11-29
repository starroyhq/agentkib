import { Navigate, Outlet, useLocation } from "@tanstack/react-router";
import { Settings2 } from "lucide-react";
import { presentHistoryFailure, SessionPlatformProvider } from "@agentkib/session-ui";
import { useEnvironment } from "@/providers/environment";
import { SessionProvider, useSession } from "@/features/conversation/web-session-context";
import { SessionDialogs } from "@/features/conversation/web-session-dialogs";
import { PairingPage } from "@/features/connection/pairing-page";
import { Button } from "@agentkib/ui/button";
import { Badge } from "@agentkib/ui/badge";
import { webSessionPlatform } from "@/features/conversation/session-platform";

export function SessionLayout() {
  const env = useEnvironment();
  if (env.hosted && !env.connection) return <Navigate to="/connect" replace />;
  return (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <SessionProvider
        key={env.attempt}
        connection={env.connection}
        initialLocale={env.locale}
        initialTheme={env.theme}
        disconnect={env.hosted || env.connection?.type === "lan-http" ? env.disconnect : undefined}
      >
        <SessionShell />
      </SessionProvider>
    </SessionPlatformProvider>
  );
}
function SessionShell() {
  const {
    t,
    locale,
    access,
    origin,
    connection,
    disconnect,
    error,
    historyFailure,
    incompatible,
    setIncompatible,
    refresh,
    setModal,
  } = useSession();
  const pathname = useLocation({ select: (location) => location.pathname });
  return (
    <div className="flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground">
      {access?.status !== "approved" && (
        <header className="flex h-16 shrink-0 items-center justify-between border-b px-5 md:px-7">
          <div className="flex items-center gap-3">
            <span className="grid size-8 place-items-center rounded-xl bg-foreground text-sm font-bold text-background">
              K
            </span>
            <strong className="text-sm tracking-tight">AgentKib</strong>
            <Badge variant="secondary" className="font-normal">
              Web
            </Badge>
            <span className="ml-3 hidden border-l pl-4 text-xs text-muted-foreground sm:block">
              {t.remote}
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t.preferences}
            onClick={() => setModal("preferences")}
          >
            <Settings2 />
          </Button>
        </header>
      )}
      {connection.type === "lan-http" && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b bg-muted/40 px-5 py-1 text-xs text-muted-foreground">
          <span className="truncate">
            {origin} · {t.lanPlaintextShort}
          </span>
          <Button variant="ghost" size="sm" className="shrink-0 text-xs" onClick={disconnect}>
            {t.changeBackend}
          </Button>
        </div>
      )}
      {error &&
        (() => {
          const failure = presentHistoryFailure(historyFailure, locale);
          const protocolMismatch = incompatible;
          const activeFailure = protocolMismatch ? undefined : failure;
          const phrase = activeFailure
            ? activeFailure.phrase
            : connection.type === "lan-http"
              ? protocolMismatch
                ? t.lanIncompatible
                : t.lanFailure
              : t.error;
          const showAction = !activeFailure || activeFailure.action !== "none";
          const actionLabel = activeFailure?.actionLabel ?? t.retry;
          return (
            <div
              role="alert"
              className="flex shrink-0 items-center justify-between gap-3 border-b border-destructive/20 bg-destructive/5 px-5 py-2 text-sm text-destructive-text"
            >
              <span>{phrase}</span>
              {showAction && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setIncompatible(false);
                    void refresh(true);
                  }}
                >
                  {actionLabel}
                </Button>
              )}
            </div>
          );
        })()}
      {access?.status === "approved" ? <Outlet /> : <PairingPage />}
      {access && access.status !== "approved" && pathname !== "/pair" && (
        <Navigate
          to="/pair"
          search={{
            session: pathname.startsWith("/sessions/")
              ? decodeURIComponent(pathname.slice(10))
              : undefined,
          }}
          replace
        />
      )}
      <SessionDialogs />
    </div>
  );
}
