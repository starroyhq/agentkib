import { publishUserTodoUpdate, UserTodoProvider } from "@agentkib/session-ui";
import type { Access } from "@agentkib/web-client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import { useAppStore } from "@/stores/app-store";
import { useDesktopConversationWindow } from "./DesktopConversationWindow";
import { useDesktopReadScope } from "./read-state-scope";
import { SESSION_CATALOG_RUNTIME_CHANGED, SESSION_CATALOG_TODOS_CHANGED } from "./session-query";

export interface DesktopUserTodoGrantStatus {
  state: "pending" | "ready" | "unavailable";
  scopeKey?: string;
}

const DesktopUserTodoGrantContext = createContext<DesktopUserTodoGrantStatus | undefined>(
  undefined,
);

export function useDesktopUserTodoGrantStatus(): DesktopUserTodoGrantStatus | undefined {
  return useContext(DesktopUserTodoGrantContext);
}

type GrantState =
  | { key: string; status: "ready"; access: Access }
  | { key: string; status: "unavailable" };

export function DesktopUserTodoProvider({ children }: { children: ReactNode }) {
  const client = useDesktopConversationWindow()?.client;
  const scope = useDesktopReadScope();
  const runtime = useAppStore((state) => Boolean(state.runtime));
  const [grant, setGrant] = useState<GrantState>();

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
          if (controller.signal.aborted) return;
          if (access.status === "approved" && access.taskSummaryVersion === 1) {
            setGrant({ key: scope.key, status: "ready", access });
          } else {
            setGrant({ key: scope.key, status: "unavailable" });
          }
        },
        () => {
          if (!controller.signal.aborted) setGrant({ key: scope.key, status: "unavailable" });
        },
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
  const currentGrant = runtime && scope.ready && grant?.key === scope.key ? grant : undefined;
  const grantStatus: DesktopUserTodoGrantStatus = !currentGrant
    ? { state: "pending", scopeKey: scope.ready ? scope.key : undefined }
    : currentGrant.status === "ready"
      ? { state: "ready", scopeKey: scope.key }
      : { state: "unavailable", scopeKey: scope.key };

  return (
    <DesktopUserTodoGrantContext.Provider value={grantStatus}>
      <UserTodoProvider
        client={client}
        scope={scope.key}
        access={currentGrant?.status === "ready" ? currentGrant.access : undefined}
      >
        {children}
      </UserTodoProvider>
    </DesktopUserTodoGrantContext.Provider>
  );
}
