import { Component, type ErrorInfo, type ReactNode } from "react";

const fallbackCopy = {
  "zh-CN": "这条消息无法显示",
  "zh-Hant": "這則訊息無法顯示",
  "en-US": "This message can't be displayed",
  "ja-JP": "このメッセージを表示できません",
} as const;

function normalizeLocale(locale: string): keyof typeof fallbackCopy {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale.startsWith("zh")) return "zh-CN";
  if (locale.startsWith("ja")) return "ja-JP";
  return "en-US";
}

export function messageRenderFallbackText(locale: string): string {
  return fallbackCopy[normalizeLocale(locale)];
}

export function reportMessageRenderError(error: unknown): void {
  // Route-level fallback is the existing render error surface; renderer diagnostics
  // currently surface through the console/global error channel.
  console.error(error);
  if (typeof globalThis.reportError === "function") {
    try {
      globalThis.reportError(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // Reporting must not replace the original render failure.
    }
  }
}

type Props = {
  locale: string;
  fallbackText?: string;
  onError?: (error: unknown, info: ErrorInfo) => void;
  children: ReactNode;
};

type State = { hasError: boolean };

export class MessageErrorBoundary extends Component<Props, State> {
  override state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    if (this.props.onError) {
      this.props.onError(error, info);
      return;
    }
    reportMessageRenderError(error);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      const text = this.props.fallbackText?.trim() || messageRenderFallbackText(this.props.locale);
      return (
        <div
          data-message-render-error="true"
          role="note"
          className="w-full rounded-xl border border-border/70 bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
        >
          <p className="m-0 whitespace-pre-wrap break-words">{text}</p>
        </div>
      );
    }
    return this.props.children;
  }
}
