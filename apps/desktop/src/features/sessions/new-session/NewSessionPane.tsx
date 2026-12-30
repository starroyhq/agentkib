import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useSessionHub } from "../SessionHubContext";
import { useSessionViewStore } from "../session-view-store";
import { NewSessionComposer } from "./NewSessionComposer";
import {
  initialDesktopNewSessionTarget,
  isNewSessionWorkspace,
  type useDesktopNewSessionEntry,
} from "./desktop-new-session-entry";
import { useAddWorkspace } from "./use-add-workspace";
import { useOpenWhenListed } from "./use-open-when-listed";
import type { NewSessionDraftStore } from "@agentkib/session-ui";

export function NewSessionPane({
  notInstalled,
  disabled,
  continuedDraft,
  onContinuedDraftConsumed,
}: Pick<ReturnType<typeof useDesktopNewSessionEntry>, "notInstalled" | "disabled"> & {
  continuedDraft?: NewSessionDraftStore;
  onContinuedDraftConsumed?: () => void;
}) {
  const hub = useSessionHub();
  const navigate = useNavigate();
  const addWorkspace = useAddWorkspace();
  const workspaces = hub.workspaces.filter(isNewSessionWorkspace);
  const [initial] = useState(() =>
    initialDesktopNewSessionTarget({
      from: useSessionViewStore.getState().creatingFrom,
      filter: useSessionViewStore.getState(),
      workspaces,
      notInstalled,
      disabled,
    }),
  );
  const focus = useSessionViewStore((view) => view.newSessionFocus);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!focus) return;
    // Restore focus after the drawer has finished its own focus cleanup.
    const frame = requestAnimationFrame(() => {
      const input = editor.current;
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [focus]);

  const openWhenListed = useOpenWhenListed(hub.sessions, (session) => {
    useSessionViewStore.getState().revealSession(session);
    hub.select(session.id);
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 pt-8 pb-[max(2rem,8vh)] max-[600px]:px-4 max-[600px]:py-5 [@media(max-height:519px)]:justify-start">
      <div className="w-full max-w-3xl">
        <NewSessionComposer
          workspaces={workspaces}
          sessions={hub.sessions}
          notInstalled={notInstalled}
          initial={initial}
          continuedDraft={continuedDraft}
          onContinuedDraftConsumed={onContinuedDraftConsumed}
          editorRef={editor}
          onCreated={openWhenListed}
          onAddWorkspace={addWorkspace}
          onOpenSettings={(target) =>
            void navigate({
              to: "/settings",
              search: target
                ? { settingsSection: "tools", settingsTarget: target }
                : { settingsSection: "tools" },
            })
          }
        />
      </div>
    </div>
  );
}
