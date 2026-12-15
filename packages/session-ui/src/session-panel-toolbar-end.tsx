import type { ReactNode } from "react";
import "./session-panel-toolbar-end.css";

/** Desktop portals the toggle here. Web supplies it directly. A record can dock without it. */
export function SessionPanelToolbarEnd({ children }: { children?: ReactNode }) {
  return (
    <div data-session-window-files-slot="" className="session-panel-toolbar-end">
      <span className="session-panel-toolbar-space">
        <span data-session-panel-divider="" aria-hidden="true" />
      </span>
      {children}
    </div>
  );
}
