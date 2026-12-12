import { Component, type ReactNode } from "react";
import { transcriptProcessCopy } from "./transcript-process-copy";

export class MessageRenderBoundary extends Component<
  { children: ReactNode; errorContent: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  // React reports the caught error through the renderer root, as it does for route boundaries.
  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    // Plaintext fallback for a failed message render.
    return this.state.failed ? this.props.errorContent : this.props.children;
  }
}

export function PlainTextMessage({
  text,
  locale,
  eventId,
}: {
  text: string;
  locale: string;
  eventId?: string;
}) {
  return (
    <p
      data-event-id={eventId}
      className={`m-0 min-w-0 max-w-full select-text whitespace-pre-wrap break-words ${text ? "" : "text-muted-foreground"}`}
    >
      {text || transcriptProcessCopy(locale).messageUnavailable}
    </p>
  );
}
