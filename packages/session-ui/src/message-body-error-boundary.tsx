import { Component, type ReactNode } from "react";

export function PlainTextMessageBody({ text }: { text: string }) {
  return (
    <div data-markdown-plain-text="" className="whitespace-pre-wrap break-words">
      {text}
    </div>
  );
}

export interface MessageBodyErrorBoundaryProps {
  text: string;
  resetKey?: string;
  children: ReactNode;
}

interface MessageBodyErrorBoundaryState {
  hasError: boolean;
  text: string;
  resetKey?: string;
}

/**
 * Isolates render exceptions for a single message body and falls back to plain text without
 * adding explanatory notices, keeping the rest of the transcript rendered normally.
 */
export class MessageBodyErrorBoundary extends Component<
  MessageBodyErrorBoundaryProps,
  MessageBodyErrorBoundaryState
> {
  state: MessageBodyErrorBoundaryState = {
    hasError: false,
    text: this.props.text,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(): Partial<MessageBodyErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: MessageBodyErrorBoundaryProps,
    state: MessageBodyErrorBoundaryState,
  ): MessageBodyErrorBoundaryState | null {
    if (props.text !== state.text || props.resetKey !== state.resetKey) {
      return {
        hasError: false,
        text: props.text,
        resetKey: props.resetKey,
      };
    }
    return null;
  }

  render() {
    if (this.state.hasError) {
      return <PlainTextMessageBody text={this.props.text} />;
    }
    return this.props.children;
  }
}
