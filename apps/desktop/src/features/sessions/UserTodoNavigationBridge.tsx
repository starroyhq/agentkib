import { useEffect } from "react";
import { useUserTodos } from "@agentkib/session-ui";
import { useAppStore } from "@/stores/app-store";

/**
 * Lives inside DesktopUserTodoProvider so cross-window turn_id navigation arms source-jump
 * without subscribing RootLayout / useAppNavigation to task summary updates.
 */
export function UserTodoNavigationBridge() {
  const userTodos = useUserTodos();
  const request = useAppStore((state) => state.todoSourceJumpRequest);
  const setRequest = useAppStore((state) => state.setTodoSourceJumpRequest);

  useEffect(() => {
    if (!request) return;
    setRequest(undefined);
    if (request.turnId !== undefined || userTodos?.sourceJump) {
      userTodos?.navigateToSource(request);
    }
  }, [request, setRequest, userTodos]);

  return null;
}
