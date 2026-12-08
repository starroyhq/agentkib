import { useEffect } from "react";
import { useUserTodos } from "@agentkib/session-ui";
import { useAppStore } from "@/stores/app-store";
import { useDesktopUserTodoGrantStatus } from "./DesktopUserTodoProvider";
import { useDesktopReadScope } from "./read-state-scope";

/**
 * Lives inside DesktopUserTodoProvider so cross-window turn_id navigation arms source-jump
 * without subscribing RootLayout / useAppNavigation to task summary updates.
 */
export function UserTodoNavigationBridge() {
  const userTodos = useUserTodos();
  const grantStatus = useDesktopUserTodoGrantStatus();
  const scope = useDesktopReadScope();
  const request = useAppStore((state) => state.todoSourceJumpRequest);
  const setRequest = useAppStore((state) => state.setTodoSourceJumpRequest);

  useEffect(() => {
    if (!request) return;
    if (request.turnId === undefined) {
      setRequest(undefined);
      if (userTodos?.sourceJump) userTodos.navigateToSource(request);
      return;
    }
    if (request.scopeKey !== undefined && scope.ready && scope.key !== request.scopeKey) {
      setRequest(undefined);
      return;
    }
    if (grantStatus?.state === "unavailable") {
      setRequest(undefined);
      return;
    }
    if (!userTodos) {
      if (request.scopeKey === undefined && scope.ready) {
        setRequest((current) =>
          current === request ? { ...current, scopeKey: scope.key } : current,
        );
      }
      return;
    }
    setRequest(undefined);
    userTodos.navigateToSource({ sessionId: request.sessionId, turnId: request.turnId });
  }, [grantStatus?.state, request, scope.key, scope.ready, setRequest, userTodos]);

  return null;
}
