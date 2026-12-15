import { Fragment, useId } from "react";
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
  let alternate: SessionArtifactBrowserProps["alternate"];
  if (activity?.presentation) {
    const { entry, exiting, id } = activity.presentation;
    const close = () => activity.returnFrom(id);
    alternate = {
      content: (
        <Fragment key={id}>
          <SessionActivityHeading
            id={titleId}
            title={entry.kind === "output" ? entry.artifact.name : entry.title}
            locale={session.locale}
            onBack={close}
            exiting={exiting}
          />
          {entry.kind === "subagent" ? (
            <SessionActivityHistory
              client={session.client}
              sessionId={session.selected}
              childId={entry.childId}
              title={entry.title}
              locale={session.locale}
            />
          ) : (
            <SessionArtifactBrowser
              session={session}
              open
              showTrigger={false}
              previewOnly={entry.artifact}
            />
          )}
        </Fragment>
      ),
      labelledBy: titleId,
      onClose: close,
      onExit: exiting ? () => activity.finishExit(id) : undefined,
    };
  }
  return (
    <SessionArtifactBrowser
      session={session}
      open={open}
      onOpenChange={onOpenChange}
      showTrigger={false}
      reference={reference}
      linkRequest={linkRequest}
      alternate={alternate}
    />
  );
}
