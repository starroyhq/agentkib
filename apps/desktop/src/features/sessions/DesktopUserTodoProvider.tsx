import { publishUserTodoUpdate, UserTodoProvider } from "@agentkib/session-ui";
import type { Access } from "@agentkib/web-client";
import { useEffect, useState, type ReactNode } from "react";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import { useAppStore } from "@/stores/app-store";
import { useDesktopConversationWindow } from "./DesktopConversationWindow";
import { useDesktopReadScope } from "./read-state-scope";
import { SESSION_CATALOG_RUNTIME_CHANGED, SESSION_CATALOG_TODOS_CHANGED } from "./session-query";

export function DesktopUserTodoProvider({ children }: { children: ReactNode }) {
  const client = useDesktopConversationWindow()?.client;
  const scope = useDesktopReadScope();
  const runtime = useAppStore((state) => Boolean(state.runtime));
  const [grant, setGrant] = useState<{ key: string; access: Access }>();

  useEffect(() => {
    if (!runtime || !scope.ready || !client || !hasDesktopConversation()) return;
    let read: AbortController | undefined;
    const bind = () => {
      read?.abort();
      setGrant(undefined);
      const controller = new AbortController();
      read = controller;
      void client.access(controller.signal).then(
        (access) => {
          if (!controller.signal.aborted) setGrant({ key: scope.key, access });
        },
        () => {},
      );
    };
    const refreshTodos = () => publishUserTodoUpdate(client, "refresh");
    bind();
    window.addEventListener(SESSION_CATALOG_RUNTIME_CHANGED, bind);
    window.addEventListener(SESSION_CATALOG_TODOS_CHANGED, refreshTodos);
    return () => {
      read?.abort();
      window.removeEventListener(SESSION_CATALOG_RUNTIME_CHANGED, bind);
      window.removeEventListener(SESSION_CATALOG_TODOS_CHANGED, refreshTodos);
    };
  }, [client, runtime, scope.key, scope.ready]);

  if (!client) return children;
  return (
    <UserTodoProvider
      client={client}
      scope={scope.key}
      access={runtime && scope.ready && grant?.key === scope.key ? grant.access : undefined}
    >
      {children}
    </UserTodoProvider>
  );
}
