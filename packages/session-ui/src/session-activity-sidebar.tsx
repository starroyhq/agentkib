import { useId } from "react";
import { SessionArtifactBrowser, type SessionArtifactBrowserProps } from "./artifact-browser";
import { useSessionActivitySelection } from "./session-activities";
import { SessionActivityHeading, SessionActivityHistory } from "./session-activity-history";

export function SessionActivitySidebar({
  session,
  open,
  onOpenChange,
  reference,
  linkRequest,
}: SessionArtifactBrowserProps) {
  const titleId = useId();
  const activity = useSessionActivitySelection();
  const entry = activity?.selected;
  const close = () => activity?.select(undefined);
  const content = entry && (
    <>
      <SessionActivityHeading
        id={titleId}
        title={entry.kind === "output" ? entry.artifact.name : entry.title}
        locale={session.locale}
        onBack={close}
      />
      {entry.kind === "subagent" ? (
        <SessionActivityHistory
          key={entry.childId}
          client={session.client}
          sessionId={session.selected}
          childId={entry.childId}
          title={entry.title}
          locale={session.locale}
        />
      ) : (
        <SessionArtifactBrowser
          key={entry.artifact.id}
          session={session}
          open
          showTrigger={false}
          previewOnly={entry.artifact}
        />
      )}
    </>
  );
  return (
    <SessionArtifactBrowser
      session={session}
      open={open}
      onOpenChange={onOpenChange}
      showTrigger={false}
      reference={reference}
      linkRequest={linkRequest}
      alternate={content ? { content, labelledBy: titleId, onClose: close } : undefined}
    />
  );
}
