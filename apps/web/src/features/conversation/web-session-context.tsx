import { useSessionNavigate } from "./web-session-navigation";
import {
  createSessionContext,
  followUpPreferenceObservation,
  SendWhileRunningProvider,
  createSessionMenuCapabilitiesCache,
  SessionMenuCapabilitiesCacheProvider,
  UserTodoProvider,
} from "@agentkib/session-ui";
import { useEffect, useState, type ReactNode } from "react";
import {
  useSessionController,
  type SessionController,
  type SessionOptions,
} from "./web-session-controller";
import { webSessionPlatform } from "./session-platform";

const { SessionContextProvider, useSession } = createSessionContext<SessionController>();

export { useSession };

export function SessionProvider({
  children,
  ...options
}: SessionOptions & { children: ReactNode }) {
  const session = useSessionController(options);
  const navigate = useSessionNavigate();
  const [menuCapabilitiesCache] = useState(createSessionMenuCapabilitiesCache);
  const cacheScope = `${session.access?.status ?? ""}:${session.access?.bootId ?? ""}:${session.access?.device?.id ?? ""}`;
  useEffect(() => {
    menuCapabilitiesCache.clear();
  }, [menuCapabilitiesCache, cacheScope]);
  const Toaster = webSessionPlatform.notifications.Toaster;
  const settingsClient =
    session.access?.status === "approved" &&
    session.access.experimentalEnabled &&
    session.access.device?.accessMode === "full" &&
    session.access.device.settings
      ? followUpPreferenceObservation(session.client).source
      : undefined;
  return (
    <SessionMenuCapabilitiesCacheProvider value={menuCapabilitiesCache}>
      <SessionContextProvider
        session={session}
        onOpenSession={(source) =>
          navigate({ to: "/sessions/$sessionId", params: { sessionId: source.id } })
        }
        notifications={Toaster && <Toaster locale={session.locale} />}
      >
        <UserTodoProvider client={session.client} access={session.access} online={session.online}>
          <SendWhileRunningProvider scopeKey={cacheScope} source={settingsClient}>
            {children}
          </SendWhileRunningProvider>
        </UserTodoProvider>
      </SessionContextProvider>
    </SessionMenuCapabilitiesCacheProvider>
  );
}
