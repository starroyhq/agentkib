import type { ComponentProps } from "react";
import type { Approval, UserQuestionRequest } from "@agentkib/web-client";
import { SessionDetailsDialog } from "../catalog/session-details-dialog";
import { PreferencesDialog } from "../preferences/preferences-dialog";

type Preferences = ComponentProps<typeof PreferencesDialog>;
type Metadata = ComponentProps<typeof SessionDetailsDialog>;
type DialogSessionAccess = {
  status?: string;
  device?: { accessMode?: string; send?: boolean; settings?: boolean };
};

export function resolveSessionPreferencesAccessMode(
  access?: DialogSessionAccess | null,
): "full" | "read" {
  if (!access?.device) return "read";
  if (access.status !== undefined && access.status !== "approved") return "read";
  if (access.device.send !== true) return "read";
  if (access.device.settings === false) return "read";
  return "full";
}

type DialogSession = Metadata["session"] & {
  access?: DialogSessionAccess | null;
  modal?: "preferences" | "metadata" | Approval | UserQuestionRequest;
  setModal: (modal: undefined) => void;
  t: Preferences["labels"];
  locale: Preferences["locale"];
  setLocale: Preferences["onLocaleChange"];
  theme: Preferences["theme"];
  setTheme: Preferences["onThemeChange"];
  accent: Preferences["accent"];
  setAccent: Preferences["onAccentChange"];
};

export function SessionDialogs({
  session,
  agentName,
}: {
  session: DialogSession;
  agentName: Metadata["agentName"];
}) {
  const { access, modal, setModal, t, locale, setLocale, theme, setTheme, accent, setAccent } =
    session;
  const close = () => setModal(undefined);
  if (modal === "metadata") {
    return <SessionDetailsDialog session={session} onClose={close} agentName={agentName} />;
  }
  if (modal === "preferences") {
    return (
      <PreferencesDialog
        labels={t}
        locale={locale}
        theme={theme}
        accent={accent}
        accessMode={resolveSessionPreferencesAccessMode(access)}
        onLocaleChange={setLocale}
        onThemeChange={setTheme}
        onAccentChange={setAccent}
        onClose={close}
      />
    );
  }
  // Approvals and questions live in the interaction dock.
  return null;
}
