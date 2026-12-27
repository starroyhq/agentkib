import { UnknownPreservationCard } from "../../agents/antigravity/unknown-preservation-card";
import { ManagedSessionComposer, type SessionComposerProps } from "./session-composer";

export type { SessionComposerProps } from "./session-composer";

export function SessionComposer(props: SessionComposerProps) {
  const { unknownPreservation, onUnknownNewIntent, onUnknownRecheck } = props;
  if (unknownPreservation) {
    return (
      <UnknownPreservationCard
        projection={unknownPreservation}
        locale={props.session.locale}
        onNewIntent={onUnknownNewIntent}
        onRecheck={onUnknownRecheck}
      />
    );
  }
  return <ManagedSessionComposer {...props} />;
}
