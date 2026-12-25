import type {
  ConversationCatalog,
  ConversationSessionSummary,
  WebClient,
  WebConnection,
} from "@agentkib/web-client";
import type { InteractionLocale as Locale } from "../../interaction-model";
import type { settingsNoticeGroup, SettingsFeedback } from "../../session-control-receipts";
import type { SessionPlatform } from "../../session-platform";
import type { unavailableReasonText } from "../live-status";
import type { createSessionImageScope } from "./session-image-scope";

type SettingsTarget = ReturnType<typeof settingsNoticeGroup>;
export type SettingsNotice = {
  group?: SettingsTarget;
  target?: SettingsTarget;
  sessionId?: string;
  scope?: string;
  status: SettingsFeedback["status"];
  reason?: string;
};

export type ControllerWords = Readonly<Record<string, string>> &
  Parameters<typeof unavailableReasonText>[1];

export type ControllerBindings<Words extends ControllerWords> = {
  usePlatform(client: WebClient): SessionPlatform;
  words(locale: Locale): Words;
  sessionImages: ReturnType<typeof createSessionImageScope>;
  displaySessionTitle(title: string | null | undefined, untitled: string): string;
  isSessionListed(session: ConversationSessionSummary, visibility: { execution: boolean }): boolean;
};

export type SessionOptions = {
  origin?: string;
  connection?: WebConnection;
  disconnect?: () => void;
  initialLocale?: Locale;
  initialTheme?: string;
  initialSessionId?: string;
  readInitialCatalog?: (sessionId: string) => ConversationCatalog | undefined;
  /** The containing desktop window already observes and scopes its directory. */
  observeCatalog?: (receive: (catalog: ConversationCatalog) => void) => () => void;
  client?: WebClient;
  embedded?: boolean;
  /** Also list and open program-started sessions (the directory option). */
  showExecution?: boolean;
};

export interface SessionControlPending {
  requestId: string;
  sessionId?: string;
  kind: string;
}

export interface ActiveControlReceipt {
  scope: string;
  generation: number;
  bootId?: string;
}

export interface LastControlReceipt {
  sessionId: string;
  requestId: string;
  turnId?: string;
  observedActive: boolean;
}

export interface SettingsInFlight {
  sessionId: string;
  generation: number;
  requestId: string;
  runtimeBootId: string | undefined;
  expectedRevision: number;
  controlChanged?: boolean;
}

export interface ConnectionNoticeState<Notice = string, Reason = string, Source = string> {
  online: boolean;
  notice?: Notice;
  reason?: Reason;
  source?: Source;
}
